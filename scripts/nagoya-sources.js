/**
 * 名古屋市の新規指定・廃止情報を集めて data/nagoya-events.tsv に追記する（build-data.js から呼ぶ）。
 *
 * 新規指定: ウェルネットなごや「新着情報」の「令和◯年◯月◯日付障害福祉サービス事業所等の新規指定（登録）について」
 *           に付く一覧PDF（毎月1日ごろ）。事業所検索（＝ウェルネットの一覧CSV）への反映は1〜2か月遅れるため、
 *           その間をこのPDFで補う。障害児通所支援はこのPDFに載らない（市の公報も2か月遅れで、一覧CSVの方が早い）。
 * 廃止    : 名古屋市公報の告示「指定障害福祉サービス事業の廃止について」「指定障害児通所支援事業の廃止について」
 *           「指定特定相談支援事業の廃止について」「指定一般相談支援事業等の廃止について」など。
 *           告示は廃止から2〜5か月後に出る（そのころには一覧CSVからは消えていることが多い）ため、主な用途は
 *           「消えた事業所」に公式の理由（名古屋市に廃止の届出）を付けること。
 *
 * PDF は poppler の `pdftotext -tsv`（単語ごとの座標）で読み、表の列を x 座標で切り分ける。
 * 取得済みのページは data/nagoya-sources.json に記録し、次回からは新しいページだけを読む。
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const EVENTS = path.join(ROOT, "data", "nagoya-events.tsv");
const SOURCES = path.join(ROOT, "data", "nagoya-sources.json");
const WEL_DOCS = "https://www.kaigo-wel.city.nagoya.jp/view/wel/docs/";
const KOUHOU_INDEX = "https://www.city.nagoya.jp/shikouhou/curr_rg/index.html";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const half = (s) =>
  (s || "")
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/　/g, " ")
    .replace(/[\t\r\n]+/g, " ")
    .trim();

// ---------- 取得（リトライ・リダイレクト対応。市のサーバーは連続アクセスで接続を切ることがある） ----------
function getOnce(url, asBuffer) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "User-Agent": "nagoya-social-map/1.0" }, timeout: 30000 }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          return resolve(getOnce(new URL(res.headers.location, url).href, asBuffer));
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          resolve(asBuffer ? buf : buf.toString("utf8"));
        });
        res.on("error", reject);
      })
      .on("timeout", function () { this.destroy(new Error("timeout")); })
      .on("error", reject);
  });
}
async function get(url, asBuffer = false) {
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await getOnce(url, asBuffer);
      if (!asBuffer && !/<\/html>/i.test(r)) throw new Error("incomplete html");
      await sleep(700);
      return r;
    } catch (e) { last = e; await sleep(1500 * (i + 1)); }
  }
  throw new Error(`${url}: ${last.message}`);
}

function links(html, base) {
  const out = [];
  for (const m of html.matchAll(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const text = m[2].replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
    out.push({ href: new URL(m[1], base).href, text });
  }
  return out;
}

// ---------- PDF → 単語（座標つき） ----------
function hasPdftotext() {
  try { execFileSync("pdftotext", ["-v"], { stdio: "ignore" }); return true; } catch { return false; }
}
function pdfWords(buf) {
  const tmp = path.join(os.tmpdir(), `ngy-${process.pid}-${Date.now()}.pdf`);
  fs.writeFileSync(tmp, buf);
  try {
    const tsv = execFileSync("pdftotext", ["-tsv", tmp, "-"], { encoding: "utf8", maxBuffer: 64 << 20 });
    const words = [];
    for (const line of tsv.split("\n").slice(1)) {
      const c = line.split("\t");
      if (c[0] !== "5" || !c[11] || c[11].startsWith("###")) continue;
      words.push({ page: +c[1], x: +c[6], y: +c[7], text: c[11] });
    }
    return words;
  } finally { fs.unlinkSync(tmp); }
}

// 単語を行（y）ごとにまとめて連結
function joinLines(ws) {
  const lines = [];
  for (const w of [...ws].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const l = lines.find((l) => Math.abs(l.y - w.y) < 3);
    if (l) l.words.push(w); else lines.push({ y: w.y, words: [w] });
  }
  return lines.map((l) => l.words.sort((a, b) => a.x - b.x).map((w) => w.text).join(" "));
}

// サービス名の連結文字列（折り返しを含む）から既知のサービス名を取り出す
const SERVICE_NAMES = [
  "居宅訪問型児童発達支援", "医療型児童発達支援", "児童発達支援", "放課後等デイサービス", "保育所等訪問支援",
  "重度障害者等包括支援", "重度訪問介護", "居宅介護", "同行援護", "行動援護", "生活介護", "短期入所", "療養介護",
  "施設入所支援", "共同生活援助", "自立生活援助", "就労継続支援A型", "就労継続支援B型", "就労移行支援",
  "就労定着支援", "就労選択支援", "宿泊型自立訓練", "自立訓練(機能訓練)", "自立訓練(生活訓練)",
  "計画相談支援", "特定相談支援", "障害児相談支援", "地域移行支援", "地域定着支援", "移動支援", "地域活動支援",
];
function splitServices(text) {
  let s = half(text).replace(/\s+/g, "").replace(/（/g, "(").replace(/）/g, ")")
    .replace(/就労継続支援\(?([AB])型\)?/g, "就労継続支援$1型");
  const found = [];
  for (const name of [...SERVICE_NAMES].sort((a, b) => b.length - a.length)) {
    while (s.includes(name)) {
      found.push({ i: s.indexOf(name), name });
      s = s.replace(name, "\u0000".repeat(name.length)); // 短い名前が長い名前の一部に当たらないよう伏せる
    }
  }
  return found.sort((a, b) => a.i - b.i).map((f) => f.name);
}

// ---------- ウェルネットの新規指定一覧PDF ----------
// 列: 番号 / 事業所番号 / 事業所名称 / サービス種類1〜4 / 事業所住所 / 電話番号 / FAX番号 / 法人の名称
// セルは縦中央揃えなので、各行は「事業所番号の y」に一番近い単語を集める。
function parseWelNewPdf(words) {
  const rows = [];
  for (const page of [...new Set(words.map((w) => w.page))]) {
    const ws = words.filter((w) => w.page === page);
    const hdr = (t) => ws.find((w) => w.text === t);
    const hNo = hdr("事業所番号"), hName = hdr("事業所名称"), hSvc = hdr("サービス種類1");
    const hAddr = hdr("事業所住所"), hTel = hdr("電話番号"), hFax = hdr("ＦＡＸ番号"), hCorp = hdr("法人の名称");
    if (!hNo || !hName || !hSvc || !hAddr || !hTel || !hFax || !hCorp) continue;
    const top = hNo.y + 5;
    const col = (x) =>
      x < hNo.x - 9 ? null : x < hName.x - 33 ? "no" : x < hSvc.x - 3 ? "name" : x < hAddr.x - 36 ? "svc"
        : x < hTel.x - 12 ? "addr" : x < hFax.x - 7 ? "tel" : x < hCorp.x - 32 ? "fax" : "corp";
    const anchors = ws.filter((w) => w.y > top && col(w.x) === "no" && /^\d{10}$/.test(w.text))
      .sort((a, b) => a.y - b.y);
    if (!anchors.length) continue;
    const cells = anchors.map(() => ({ no: [], name: [], svc: [], addr: [], tel: [], fax: [], corp: [] }));
    for (const w of ws) {
      if (w.y <= top) continue;
      const c = col(w.x);
      if (!c || c === "no") continue;
      let best = 0;
      anchors.forEach((a, i) => { if (Math.abs(a.y - w.y) < Math.abs(anchors[best].y - w.y)) best = i; });
      cells[best][c].push(w);
    }
    anchors.forEach((a, i) => {
      const c = cells[i];
      rows.push({
        no: a.text,
        name: half(joinLines(c.name).join("")),
        services: splitServices(joinLines(c.svc).join(" ")),
        address: half(joinLines(c.addr).join("")).replace(/^愛知県/, ""),
        tel: half(joinLines(c.tel).join("")),
        corp: half(joinLines(c.corp).join("")),
      });
    });
  }
  return rows;
}

// ---------- 名古屋市公報の廃止告示PDF ----------
// 列: 事業者の名称及び所在地 / 事業所の名称及び所在地 / サービス等の種類 / 事業所番号 / 廃止年月日
// セルは上揃えなので、各行は「事業所番号の y」から次の事業所番号の手前まで。年月日が空の行は前の行と同じ。
function parseKouhouClosurePdf(words) {
  const rows = [];
  let lastDate = "";
  let cols = null; // 2ページ目以降は見出しが無いので、前のページの列位置を使う
  for (const page of [...new Set(words.map((w) => w.page))]) {
    const ws = words.filter((w) => w.page === page);
    const hFac = ws.find((w) => w.text.startsWith("事業所（施設）"));
    const hSvc = ws.find((w) => w.text.startsWith("サービス等の"));
    const hNo = ws.find((w) => w.text === "事業所番号");
    const hDate = ws.find((w) => /^(廃止|休止)年月/.test(w.text));
    let top = -Infinity;
    if (hFac && hSvc && hNo && hDate) {
      cols = { fac: hFac.x, svc: hSvc.x, no: hNo.x, date: hDate.x };
      top = hNo.y + 30;
    }
    if (!cols) continue;
    const footer = ws.find((w) => w.y > top && /局.*課$/.test(w.text));
    const bottom = footer ? footer.y - 2 : Infinity;
    const col = (x) => x < cols.fac - 3 ? "corp" : x < cols.svc - 3 ? "fac" : x < cols.no - 3 ? "svc" : x < cols.date - 3 ? "no" : "date";
    const anchors = ws.filter((w) => w.y > top && w.y < bottom && col(w.x) === "no" && /^\d{10}$/.test(w.text))
      .sort((a, b) => a.y - b.y);
    anchors.forEach((a, i) => {
      const y0 = a.y - 2, y1 = i + 1 < anchors.length ? anchors[i + 1].y - 2 : bottom;
      const inRow = ws.filter((w) => w.y >= y0 && w.y < y1);
      const facLines = joinLines(inRow.filter((w) => col(w.x) === "fac")).map(half);
      const k = facLines.findIndex((l) => /^名古屋市/.test(l.replace(/\s/g, "")));
      const name = (k >= 0 ? facLines.slice(0, k) : facLines).join("").replace(/\s+/g, " ").trim();
      const dateText = half(joinLines(inRow.filter((w) => col(w.x) === "date")).join("")).replace(/\s/g, "");
      const m = dateText.match(/令和(\d+)年(\d+)月(\d+)日/);
      if (m) lastDate = `${2018 + +m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
      rows.push({
        no: a.text,
        name,
        services: splitServices(joinLines(inRow.filter((w) => col(w.x) === "svc")).join("")),
        date: lastDate,
      });
    });
  }
  return rows;
}

// ---------- 記録の読み書き ----------
function loadSources() {
  return fs.existsSync(SOURCES) ? JSON.parse(fs.readFileSync(SOURCES, "utf8")) : { processed: {} };
}
function saveSources(s) {
  fs.writeFileSync(SOURCES, JSON.stringify(s, null, 1) + "\n");
}
// 列: 種別(s|h) 日付 事業所番号 サービス名 事業所名 住所 電話 法人 出典URL
function loadNagoyaEvents() {
  if (!fs.existsSync(EVENTS)) return [];
  return fs.readFileSync(EVENTS, "utf8").split("\n")
    .filter((l) => l.trim() && !l.startsWith("#"))
    .map((l) => {
      const [kind, date, no, svc, name, address, tel, corp, source] = l.split("\t");
      return { kind, date, no, svc, name, address, tel, corp, source };
    });
}
function appendEvents(events) {
  if (!events.length) return;
  if (!fs.existsSync(EVENTS)) {
    fs.writeFileSync(EVENTS,
      "# 名古屋市の新規指定(s)・廃止(h)の記録（scripts/nagoya-sources.js が自動で追記する。手で編集しない）\n" +
      "# 列: 種別\t日付\t事業所番号\tサービス名\t事業所名\t住所\t電話\t法人\t出典\n");
  }
  fs.appendFileSync(EVENTS, events.map((e) =>
    [e.kind, e.date, e.no, e.svc, e.name, e.address || "", e.tel || "", e.corp || "", e.source]
      .map((v) => String(v).replace(/[\t\n]/g, " ")).join("\t")).join("\n") + "\n");
}

const CLOSURE_TITLE = /^指定(障害福祉サービス|障害児通所支援|特定相談支援|一般相談支援|障害児相談支援).*の廃止について/;

/** 新しいページだけを読んで data/nagoya-events.tsv に追記する。取得の失敗は警告にとどめる（地図の更新は続ける） */
async function syncNagoyaEvents() {
  if (!hasPdftotext()) {
    console.log("   WARN pdftotext が無いため名古屋市の新規指定・廃止の取り込みを省略（poppler-utils を入れてください）");
    return;
  }
  const sources = loadSources();
  const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const added = [];

  // ① ウェルネットの新規指定
  try {
    const docs = links(await get(WEL_DOCS), WEL_DOCS).filter((l) => /新規指定（登録）について/.test(l.text));
    for (const d of docs) {
      if (sources.processed[d.href]) continue;
      const m = half(d.text).match(/令和(\d+)年(\d+)月(\d+)日付/);
      if (!m) continue;
      const date = `${2018 + +m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
      const pdfs = links(await get(d.href), d.href).filter((l) => /\.pdf$/i.test(l.href) && /新規指定/.test(l.text));
      let n = 0;
      for (const p of pdfs) {
        for (const r of parseWelNewPdf(pdfWords(await get(p.href, true)))) {
          for (const svc of r.services) {
            added.push({ kind: "s", date, no: r.no, svc, name: r.name, address: r.address, tel: r.tel, corp: r.corp, source: p.href });
            n++;
          }
        }
      }
      if (!pdfs.length || !n) { console.log(`   WARN 新規指定PDFを読めず: ${d.text}`); continue; }
      sources.processed[d.href] = today;
      console.log(`   ウェルネット ${d.text.slice(0, 20)}…: ${n} 件`);
    }
  } catch (e) { console.log(`   WARN ウェルネットの新規指定を取得できず: ${e.message}`); }

  // ② 公報の廃止告示（号ページは公開後に変わらないので一度読めば済む）
  // 号一覧は年度ごと（4月始まり）。年度替わり直後に前年度末の号を取りこぼさないよう、
  // 現年度の一覧に加えて直前の年度の一覧（YYYY_rg/index.html の最新）も読む。
  try {
    const top = links(await get(KOUHOU_INDEX), KOUHOU_INDEX);
    const prevIndex = top.map((l) => l.href).filter((h) => /\/\d{4}_rg\/index\.html$/.test(h)).sort().pop();
    const pages = [...top];
    if (prevIndex) pages.push(...links(await get(prevIndex), prevIndex));
    const issues = pages
      .filter((l) => /\/\d{4}_rg\/\d{8}_rg\.html$/.test(l.href))
      .map((l) => l.href).filter((v, i, a) => a.indexOf(v) === i).sort()
      .filter((u) => u.match(/(\d{8})_rg/)[1] >= "20260401"); // これより前は運用開始前（backfill 対象外）
    let read = 0;
    for (const url of issues) {
      if (sources.processed[url]) continue;
      const notices = links(await get(url), url)
        .filter((l) => /\.pdf$/i.test(l.href))
        .map((l) => ({ ...l, title: l.text.replace(/^第\d+号\s*/, "").replace(/（PDF.*$/, "").trim() }))
        .filter((l) => CLOSURE_TITLE.test(l.title));
      for (const n of notices) {
        const rows = parseKouhouClosurePdf(pdfWords(await get(n.href, true)));
        let k = 0;
        for (const r of rows) {
          for (const svc of r.services.length ? r.services : ["(不明)"]) {
            added.push({ kind: "h", date: r.date, no: r.no, svc, name: r.name, source: n.href });
            k++;
          }
        }
        console.log(`   公報 ${url.match(/(\d{8})_rg/)[1]} ${n.title}: ${k} 件`);
        if (!rows.length) console.log(`   WARN 告示の表を読めず: ${n.href}`);
      }
      sources.processed[url] = today;
      read++;
    }
    if (read) console.log(`   公報: 新しい号 ${read} 件を確認`);
  } catch (e) { console.log(`   WARN 公報を取得できず: ${e.message}`); }

  appendEvents(added);
  saveSources(sources);
}

module.exports = { syncNagoyaEvents, loadNagoyaEvents, parseWelNewPdf, parseKouhouClosurePdf, pdfWords, splitServices };
