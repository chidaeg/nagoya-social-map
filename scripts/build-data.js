#!/usr/bin/env node
/**
 * 名古屋市 障がい福祉社会資源マップ - 実データ生成スクリプト（ハイブリッド）
 *
 * 主データ : 名古屋市「ウェルネットなごや」障害福祉サービス事業所検索の一覧CSV
 *            （export_items エンドポイント / サービス種別ごとに取得 / Shift_JIS）
 *            → 最新・名古屋市独自事業(移動支援/地域活動支援)・対象者情報を含む。座標は無し。
 * 座標     : WAM NET オープンデータ(全国CSV・緯度経度付き)を事業所番号で突き合わせて補完。
 *            突き合わない分のみ 国土地理院ジオコーディングAPI(無料)で住所から付与。
 * 隣接市町 : 名古屋市に接する16市町村の事業所はWAM全国CSVから直接取り込み
 *            （座標・URL付き。対象者/給食・入浴・送迎はウェルネット独自項目のため空）。
 *
 * 使い方:
 *   node scripts/build-data.js
 *
 * キャッシュ:
 *   scripts/.cache/wel/      … ウェルネットの種別別CSV
 *   scripts/.cache/<WAM版>/  … WAMの種別別ZIP/CSV
 *   scripts/.cache/geocode.json … ジオコーディング結果（住所→座標）
 *
 * 出典: 名古屋市 介護・障害情報提供システム（ウェルネットなごや） /
 *       独立行政法人福祉医療機構 WAM NET / 国土地理院 地理院地図ジオコーディング
 */
"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const { execSync } = require("child_process");
const { syncNagoyaEvents, loadNagoyaEvents } = require("./nagoya-sources");

// 座標補完に使うWAM版（YYYYMM）。WAMは年2回（3月・9月）更新されるため、
// 実行時に公開ページから最新版を自動検出する。検出できなければ下の既定値を使う。
// 環境変数 WAM_VERSION で明示指定も可能。
const WAM_VERSION_FALLBACK = "202609";
const WAM_INDEX = "https://www.wam.go.jp/content/wamnet/pcpub/top/sfkopendata/";
let WAM_VERSION = WAM_VERSION_FALLBACK;
const WEL_EXPORT =
  "https://www.kaigo-wel.city.nagoya.jp/view/wel/jigyosho/export_items";
const wamBase = () => `https://www.wam.go.jp/content/files/pcpub/top/sfkopendata/${WAM_VERSION}`;
const GSI_API = "https://msearch.gsi.go.jp/address-search/AddressSearch";

const CACHE = path.join(__dirname, ".cache");
const WEL_CACHE = path.join(CACHE, "wel");
const wamCache = () => path.join(CACHE, WAM_VERSION);
const GEOCODE_CACHE = path.join(CACHE, "geocode.json");
const OUT = path.join(__dirname, "..", "data", "facilities.json");
const AICHI_EVENTS = path.join(__dirname, "..", "data", "aichi-events.tsv");
const CHANGES = path.join(__dirname, "..", "data", "changes.json");
const CHANGES_KEEP = 60; // changes.json に残す更新回数（月2回で約2年半）
// 1回の更新で消える件数がこれを超えたら、取得失敗などの異常とみなして止める。
// WAM の版切り替え（年2回）でも実績は数十件。意図的なら ALLOW_MASS_REMOVAL=1 で実行する。
const MAX_REMOVED = 300;

// ウェルネットの種別番号(kind) -> 当サイトの表示カテゴリ。
// 基準該当/共生型は基本カテゴリへ集約。市独自事業(移動支援/地域活動支援)も含む。
const KIND_CATEGORY = {
  54: "計画相談支援",
  55: "障害児相談支援",
  56: "地域移行支援",
  57: "地域定着支援",
  58: "居宅介護",
  59: "重度訪問介護",
  60: "行動援護",
  61: "同行援護",
  62: "移動支援",
  84: "重度障害者等包括支援",
  92: "就労定着支援",
  93: "自立生活援助",
  94: "居宅介護",        // 基準該当
  95: "重度訪問介護",    // 基準該当
  96: "居宅介護",        // 共生型
  97: "重度訪問介護",    // 共生型
  64: "生活介護",
  65: "自立訓練（機能訓練）",
  66: "自立訓練（生活訓練）",
  67: "就労移行支援",    // 一般型
  107: "就労選択支援",
  68: "就労移行支援",    // 資格取得型
  69: "就労継続支援A型",
  70: "就労継続支援B型",
  71: "療養介護",
  72: "地域活動支援",
  74: "医療型児童発達支援",
  73: "児童発達支援",
  98: "居宅訪問型児童発達支援",
  76: "保育所等訪問支援",
  75: "放課後等デイサービス",
  89: "生活介護",        // 基準該当
  90: "自立訓練（機能訓練）", // 基準該当
  91: "自立訓練（生活訓練）", // 基準該当
  87: "児童発達支援",    // 基準該当
  88: "放課後等デイサービス", // 基準該当
  99: "生活介護",        // 共生型
  100: "自立訓練（機能訓練）", // 共生型
  101: "自立訓練（生活訓練）", // 共生型
  102: "児童発達支援",   // 共生型
  103: "放課後等デイサービス", // 共生型
  77: "共同生活援助（グループホーム）",
  78: "共同生活援助（グループホーム）", // 外部サービス利用型
  104: "共同生活援助（グループホーム）", // 日中サービス支援型
  79: "短期入所",
  80: "宿泊型自立訓練",
  81: "施設入所支援",
  82: "福祉型障害児入所施設",
  83: "医療型障害児入所施設",
  105: "短期入所",       // 基準該当
  106: "短期入所",       // 共生型
};

// WAM側の座標補完に使う種別ファイル番号（全国CSV）
const WAM_NUMS = [
  11, 12, 13, 14, 15, 21, 22, 24, 32, 33, 34, 41, 42, 45, 46, 52, 53, 54,
  60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70,
];

const NAGOYA_WARDS = [
  "千種区", "東区", "北区", "西区", "中村区", "中区",
  "昭和区", "瑞穂区", "熱田区", "中川区", "港区", "南区",
  "守山区", "緑区", "名東区", "天白区",
];
const WARD_SET = new Set(NAGOYA_WARDS);
// 名古屋市＋隣接市町を含む範囲（座標の妥当性チェック用）
const LAT_RANGE = [34.95, 35.35];
const LNG_RANGE = [136.75, 137.2];

// 名古屋市に隣接する市町。matchはWAMの住所（愛知県を除いた部分）の先頭一致に使う。
// 町村は「愛知郡東郷町」のように郡名を挟むため match と表示名(ward)を分けて持つ。
const ADJACENT_CITIES = [
  { match: "瀬戸市", ward: "瀬戸市" },
  { match: "春日井市", ward: "春日井市" },
  { match: "清須市", ward: "清須市" },
  { match: "北名古屋市", ward: "北名古屋市" },
  { match: "西春日井郡豊山町", ward: "豊山町" },
  { match: "尾張旭市", ward: "尾張旭市" },
  { match: "長久手市", ward: "長久手市" },
  { match: "日進市", ward: "日進市" },
  { match: "愛知郡東郷町", ward: "東郷町" },
  { match: "豊明市", ward: "豊明市" },
  { match: "大府市", ward: "大府市" },
  { match: "東海市", ward: "東海市" },
  { match: "あま市", ward: "あま市" },
  { match: "海部郡大治町", ward: "大治町" },
  { match: "海部郡蟹江町", ward: "蟹江町" },
  { match: "海部郡飛島村", ward: "飛島村" },
];

// WAMの「サービス種別」-> 当サイトの表示カテゴリ（隣接市町の取り込み用）。
// WAM側はＡ/Ｂが全角、共同生活援助に「（グループホーム）」が付かない等の表記差を吸収する。
const WAM_SVC_CATEGORY = {
  "居宅介護": "居宅介護",
  "重度訪問介護": "重度訪問介護",
  "同行援護": "同行援護",
  "行動援護": "行動援護",
  "重度障害者等包括支援": "重度障害者等包括支援",
  "生活介護": "生活介護",
  "短期入所": "短期入所",
  "療養介護": "療養介護",
  "就労継続支援Ａ型": "就労継続支援A型",
  "就労継続支援Ｂ型": "就労継続支援B型",
  "就労移行支援": "就労移行支援",
  "就労定着支援": "就労定着支援",
  "就労選択支援": "就労選択支援",
  "自立訓練（機能訓練）": "自立訓練（機能訓練）",
  "自立訓練（生活訓練）": "自立訓練（生活訓練）",
  "児童発達支援": "児童発達支援",
  "医療型児童発達支援": "医療型児童発達支援",
  "放課後等デイサービス": "放課後等デイサービス",
  "居宅訪問型児童発達支援": "居宅訪問型児童発達支援",
  "保育所等訪問支援": "保育所等訪問支援",
  "共同生活援助": "共同生活援助（グループホーム）",
  "施設入所支援": "施設入所支援",
  "宿泊型自立訓練": "宿泊型自立訓練",
  "自立生活援助": "自立生活援助",
  "福祉型障害児入所施設": "福祉型障害児入所施設",
  "医療型障害児入所施設": "医療型障害児入所施設",
  "計画相談支援": "計画相談支援",
  "地域相談支援（地域移行支援）": "地域移行支援",
  "地域相談支援（地域定着支援）": "地域定着支援",
  "障害児相談支援": "障害児相談支援",
};

// ---------- 汎用 ----------
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function httpGet(url, dest) {
  return new Promise((resolve, reject) => {
    const file = dest ? fs.createWriteStream(dest) : null;
    const chunks = [];
    https
      .get(url, { headers: { "User-Agent": "nagoya-social-map/1.0" } }, (res) => {
        if (res.statusCode !== 200) {
          if (file) { file.close(); fs.existsSync(dest) && fs.unlinkSync(dest); }
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        res.on("data", (d) => { if (file) file.write(d); else chunks.push(d); });
        res.on("end", () => {
          if (file) file.end(() => resolve());
          else resolve(Buffer.concat(chunks).toString("utf8"));
        });
      })
      .on("error", (err) => {
        if (file) { file.close(); fs.existsSync(dest) && fs.unlinkSync(dest); }
        reject(err);
      });
  });
}

function parseCsv(text) {
  text = text.replace(/^﻿/, "");
  const rows = [];
  let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else {
      if (c === '"') q = true;
      else if (c === ",") { row.push(cur); cur = ""; }
      else if (c === "\n") { row.push(cur); rows.push(row); row = []; cur = ""; }
      else if (c === "\r") { /* skip */ }
      else cur += c;
    }
  }
  if (cur.length || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

function extractWard(addr) {
  const m = (addr || "").match(/名古屋市([^\s0-9０-９]{1,3}区)/);
  if (m && WARD_SET.has(m[1])) return m[1];
  return "";
}

// 漢数字(十まで対応)を半角数字へ。「三丁目」「十一」等を 3 / 11 に。
function kanjiToNum(s) {
  const d = { 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  return s.replace(/[〇一二三四五六七八九十]+/g, (run) => {
    let total = 0, cur = 0, has = false;
    for (const ch of run) {
      if (ch === "十") { cur = cur === 0 ? 1 : cur; total += cur * 10; cur = 0; has = true; }
      else { cur = d[ch]; has = true; }
    }
    total += cur;
    return has ? String(total) : run;
  });
}

// 住所をWAM/ウェルネット間で突き合わせ可能な正規形にする。
// 県・市を除去 → 建物名(最初の空白以降)を切り落とし → 全角/漢数字を半角に
// → 丁目/番地/番/号/の を「-」に統一。
function normAddr(addr) {
  if (!addr) return "";
  let s = addr.replace(/^愛知県/, "").replace(/名古屋市/, "");
  s = s.split(/[\s　]/)[0]; // 建物名・部屋番号を除去
  s = s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  s = kanjiToNum(s);
  s = s
    .replace(/丁目/g, "-")
    .replace(/番地|番/g, "-")
    .replace(/号/g, "")
    .replace(/の/g, "-")
    .replace(/[ー‐−–—\-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/-$/, "");
  return s;
}

function inArea(lat, lng) {
  return (
    lat >= LAT_RANGE[0] && lat <= LAT_RANGE[1] &&
    lng >= LNG_RANGE[0] && lng <= LNG_RANGE[1]
  );
}

// ---------- WAM: 最新版の検出 ----------
async function resolveWamVersion() {
  if (process.env.WAM_VERSION) {
    WAM_VERSION = process.env.WAM_VERSION;
    console.log(`   WAM版: ${WAM_VERSION}（環境変数で指定）`);
    return;
  }
  try {
    const html = await httpGet(WAM_INDEX);
    const vers = [...html.matchAll(/sfkopendata\/(20\d{4})\//g)].map((m) => m[1]);
    if (vers.length) {
      WAM_VERSION = vers.sort().at(-1);
      console.log(`   WAM版: ${WAM_VERSION}（公開ページから自動検出）`);
      return;
    }
    console.log(`   WAM版の自動検出に失敗（版が見つからない）→ 既定値 ${WAM_VERSION}`);
  } catch (e) {
    console.log(`   WAM版の自動検出に失敗（${e.message}）→ 既定値 ${WAM_VERSION}`);
  }
}

// ---------- WAM: 事業所番号/住所 -> 座標・URL ----------
async function buildWamCoordMap() {
  const WAM_CACHE = wamCache();
  fs.mkdirSync(WAM_CACHE, { recursive: true });
  let loaded = 0;
  const byNo = new Map();
  const byAddr = new Map();
  const urlByNo = new Map(); // 事業所番号 -> 公式サイトURL（事業所URL優先、無ければ法人URL）
  for (const num of WAM_NUMS) {
    const zip = path.join(WAM_CACHE, `sfkopendata_${WAM_VERSION}_${num}.zip`);
    const csv = path.join(WAM_CACHE, `csvdownload0${num}.csv`);
    if (!fs.existsSync(zip) && !fs.existsSync(csv)) {
      try {
        await httpGet(`${wamBase()}/sfkopendata_${WAM_VERSION}_${num}.zip`, zip);
      } catch (e) { console.log(`   WARN WAM ${num} 取得失敗 (${e.message})`); continue; }
    }
    if (!fs.existsSync(csv) && fs.existsSync(zip)) {
      try { execSync(`unzip -o -q "${zip}" -d "${WAM_CACHE}"`); } catch (e) { continue; }
    }
    if (!fs.existsSync(csv)) continue;
    loaded++;
    const rows = parseCsv(fs.readFileSync(csv, "utf8"));
    const H = rows[0];
    const cNo = H.indexOf("事業所番号");
    const cCity = H.indexOf("事業所住所（市区町村）");
    const cAddr = H.indexOf("事業所住所（番地以降）");
    const cLat = H.indexOf("事業所緯度");
    const cLng = H.indexOf("事業所経度");
    const cUrl = H.indexOf("事業所URL");
    const cCorpUrl = H.indexOf("法人URL");
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      const lat = parseFloat(r[cLat]);
      const lng = parseFloat(r[cLng]);
      if (!isFinite(lat) || !isFinite(lng) || !inArea(lat, lng)) continue;
      const coord = { lat, lng };
      const no = (r[cNo] || "").trim();
      if (no && !byNo.has(no)) byNo.set(no, coord);
      const key = normAddr((r[cCity] || "") + (r[cAddr] || ""));
      if (key && !byAddr.has(key)) byAddr.set(key, coord);
      const url = ((r[cUrl] || "").trim() || (r[cCorpUrl] || "").trim());
      if (no && url && /^https?:\/\//.test(url) && !urlByNo.has(no)) {
        urlByNo.set(no, url);
      }
    }
  }
  // WAMが取れないまま続けると、隣接市町が丸ごと消え座標もほぼ全件ジオコーディング頼みになる。
  // 劣化したデータを公開しないよう、ここで止める（自動更新ではジョブ失敗として通知される）。
  if (loaded < WAM_NUMS.length / 2 || byNo.size === 0) {
    throw new Error(
      `WAM ${WAM_VERSION} の読み込みが不十分です（${loaded}/${WAM_NUMS.length} 種別, 座標 ${byNo.size} 件）`
    );
  }
  return { byNo, byAddr, urlByNo };
}

// ---------- WAM: 隣接市町の事業所を直接取り込み ----------
// ウェルネットは名古屋市内のみのため、隣接市町はWAM全国CSV（座標・URL付き）から作る。
// 対象者(身体/知的等)・給食/入浴/送迎はウェルネット独自項目のため空になる。
function matchAdjacentCity(cityAddr) {
  const rest = (cityAddr || "").replace(/^愛知県/, "");
  for (const c of ADJACENT_CITIES) {
    if (rest.startsWith(c.match)) return c;
  }
  return null;
}

// WAMの「番地以降」には市町名や住所全体が重複して入っていることがあるため除去する。
// 例: 「あま市坂牧北浦88」「甚目寺飛殿５０番地２愛知県あま市甚目寺飛殿50-2」
function cleanWamBanchi(banchi, city) {
  let s = (banchi || "").trim();
  s = s.replace(/^愛知県/, "");
  if (s.startsWith(city.match)) s = s.slice(city.match.length);
  if (s.startsWith(city.ward)) s = s.slice(city.ward.length);
  const i = s.indexOf("愛知県");
  if (i > 0 && (s.slice(i + 3).startsWith(city.match) || s.slice(i + 3).startsWith(city.ward))) {
    s = s.slice(0, i); // 住所全体の繰り返しを切り落とす
  }
  return s.trim();
}

// excludeBizNos: 名古屋市側（ウェルネット）に既に居る事業所番号。
// 移転等でWAM側の所在地が古い場合があるため、鮮度の高いウェルネットを優先する。
function collectAdjacentFacilities(excludeBizNos) {
  const exclude = excludeBizNos || new Set();
  const out = [];
  const seen = new Set();
  for (const num of WAM_NUMS) {
    const csv = path.join(wamCache(), `csvdownload0${num}.csv`);
    if (!fs.existsSync(csv)) continue;
    const rows = parseCsv(fs.readFileSync(csv, "utf8"));
    const H = rows[0];
    const c = (n) => H.indexOf(n);
    const cSvc = c("サービス種別");
    const cName = c("事業所の名称");
    const cNo = c("事業所番号");
    const cCorp = c("法人の名称");
    const cCity = c("事業所住所（市区町村）");
    const cAddr = c("事業所住所（番地以降）");
    const cTel = c("事業所電話番号");
    const cUrl = c("事業所URL");
    const cCorpUrl = c("法人URL");
    const cLat = c("事業所緯度");
    const cLng = c("事業所経度");
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      const city = matchAdjacentCity(r[cCity]);
      if (!city) continue;
      const category = WAM_SVC_CATEGORY[(r[cSvc] || "").trim()];
      if (!category) continue;
      const name = (r[cName] || "").trim();
      if (!name) continue;
      const lat = parseFloat(r[cLat]);
      const lng = parseFloat(r[cLng]);
      if (!isFinite(lat) || !isFinite(lng) || !inArea(lat, lng)) continue;
      const bizNo = (r[cNo] || "").trim();
      if (bizNo && exclude.has(bizNo)) continue;
      const id = "wam_" + (bizNo || "n" + num + "_" + i) + "_" + category;
      if (seen.has(id)) continue;
      seen.add(id);
      const url = (r[cUrl] || "").trim() || (r[cCorpUrl] || "").trim();
      out.push({
        id,
        no: /^\d{10}$/.test(bizNo) ? bizNo : "",
        name,
        category,
        ward: city.ward,
        address: city.ward + cleanWamBanchi(r[cAddr], city),
        corp: (r[cCorp] || "").trim(),
        lat: Math.round(lat * 1e6) / 1e6,
        lng: Math.round(lng * 1e6) / 1e6,
        approx: false,
        tel: (r[cTel] || "").trim(),
        url: /^https?:\/\//.test(url) ? url : "",
        target: [],
        features: [],
        note: "",
      });
    }
  }
  return out;
}

// ---------- 愛知県の指定・廃止情報（隣接市町） ----------
// WAM は年2回の更新なので、その間の新規指定・廃止を県の公表（data/aichi-events.tsv）で補う。
// 県サイトはスクリプトから取得できないため、TSV は人（Claude in Chrome）が月1回追記する。
// 大府市・名古屋市・中核市は市が指定するため県の一覧には載らない。

// 県・市の公表でのサービス名（全角・半角混在、「(一般型)」「(共生型)」等の付記あり）→ 表示カテゴリ
const CATEGORY_SET = new Set([...Object.values(WAM_SVC_CATEGORY), ...Object.values(KIND_CATEGORY)]);
const CATEGORY_ALIAS = { "特定相談支援": "計画相談支援", "地域活動支援センター": "地域活動支援" };
function prefCategory(svc) {
  let s = (svc || "")
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, "");
  s = s.replace(/\((共生型|基準該当|一般型|資格取得型|介護サービス包括型|外部サービス利用型|日中サービス支援型)\)/g, "");
  s = s.replace(/\(([AB])型\)/, "$1型");
  if (s === "共同生活援助") return "共同生活援助（グループホーム）";
  if (CATEGORY_ALIAS[s]) return CATEGORY_ALIAS[s];
  s = s.replace(/\(/g, "（").replace(/\)/g, "）");
  return CATEGORY_SET.has(s) ? s : null;
}

function loadAichiEvents() {
  if (!fs.existsSync(AICHI_EVENTS)) return [];
  const events = [];
  for (const line of fs.readFileSync(AICHI_EVENTS, "utf8").split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [kind, date, no, svc, name, address] = line.split("\t");
    const category = prefCategory(svc);
    if (!category) { console.log(`   WARN 県データのサービス名を判別できず: ${svc}（${name}）`); continue; }
    events.push({ kind, date, no, category, name: (name || "").trim(), address: (address || "").trim() });
  }
  return events;
}

// 隣接市町の配列に県の指定・廃止を反映する。事業所番号×カテゴリごとに最新の出来事で判断。
// 戻り値: 県の廃止届で除いた事業所の id → 理由（changes.json の理由表示用）
async function applyAichiEvents(adjacent, nagoyaBizNos) {
  const latest = new Map();
  for (const e of loadAichiEvents()) {
    const k = e.no + "_" + e.category;
    const cur = latest.get(k);
    if (!cur || e.date >= cur.date) latest.set(k, e);
  }
  const closedIds = new Map();
  let removed = 0, added = 0, failed = 0;
  for (const e of latest.values()) {
    const id = "wam_" + e.no + "_" + e.category;
    const idx = adjacent.findIndex((x) => x.id === id);
    if (e.kind === "h") {
      if (idx >= 0) { adjacent.splice(idx, 1); removed++; }
      closedIds.set(id, `愛知県に廃止の届出（${e.date}）`);
      continue;
    }
    if (idx >= 0 || nagoyaBizNos.has(e.no)) continue; // WAM に既にある
    const city = matchAdjacentCity(e.address);
    if (!city) continue;
    const head = e.address.split(/[\s　]/)[0];
    const g = await geocode("愛知県" + head);
    if (!g) { failed++; console.log(`   WARN 県の新規指定の座標が取れず: ${e.name} ${e.address}`); continue; }
    adjacent.push({
      id,
      no: e.no,
      name: e.name,
      category: e.category,
      ward: city.ward,
      address: city.ward + cleanWamBanchi(e.address, city),
      corp: "",
      lat: Math.round(g.lat * 1e6) / 1e6,
      lng: Math.round(g.lng * 1e6) / 1e6,
      approx: !g.precise,
      tel: "",
      url: "",
      target: [],
      features: [],
      note: `愛知県 ${e.date} 指定（WAM未掲載）`,
    });
    added++;
  }
  console.log(`   県の指定・廃止を反映: 廃止で除外 ${removed} / 新規指定を追加 ${added}` +
    (failed ? ` / 座標取得失敗 ${failed}` : ""));
  return closedIds;
}

// ---------- 名古屋市の新規指定・廃止（ウェルネットの新規指定PDF・市公報の廃止告示） ----------
// data/nagoya-events.tsv は scripts/nagoya-sources.js が毎回自動で追記する。
const NEW_DESIGNATION_DAYS = 180; // 新規指定PDFから補うのは指定日から半年以内（それ以上一覧CSVに出ないものは追わない）

function withCategory(events) {
  const out = [];
  for (const e of events) {
    const category = prefCategory(e.svc);
    if (category) out.push({ ...e, category });
  }
  return out;
}

// out: 名古屋市分を含む一覧（破壊的に変更）。welSince: id → 一覧CSVの指定年月日（YYYY-MM-DD）
async function applyNagoyaEvents(out, nagoyaBizNos, welSince) {
  const latest = new Map();
  for (const e of withCategory(loadNagoyaEvents())) {
    const k = e.no + "_" + e.category;
    const cur = latest.get(k);
    if (!cur || e.date >= cur.date) latest.set(k, e);
  }
  const closedIds = new Map();
  const cutoff = new Date(Date.now() - NEW_DESIGNATION_DAYS * 864e5).toISOString().slice(0, 10);
  let removed = 0, added = 0, failed = 0;
  for (const e of latest.values()) {
    const same = (x) => WARD_SET.has(x.ward) && x.no === e.no && x.category === e.category;
    if (e.kind === "h") {
      // 一覧CSVにまだ残っていて、指定年月日が廃止日より前なら外す（廃止後に同じ番号で再指定された事業所は残す）
      for (let i = out.length - 1; i >= 0; i--) {
        if (!same(out[i])) continue;
        const since = welSince.get(out[i].id);
        if (since && since >= e.date) continue;
        closedIds.set(out[i].id, `名古屋市に廃止の届出（${e.date}）`);
        out.splice(i, 1);
        removed++;
      }
      continue;
    }
    if (e.date < cutoff || out.some(same)) continue;
    const ward = extractWard("名古屋市" + e.address.replace(/^名古屋市/, ""));
    if (!ward) continue;
    const head = e.address.split(/[\s　]/)[0];
    const g = await geocode("愛知県" + head);
    if (!g) { failed++; console.log(`   WARN 名古屋市の新規指定の座標が取れず: ${e.name} ${e.address}`); continue; }
    out.push({
      id: `${e.no}_new_${e.category}`,
      no: e.no,
      name: e.name,
      category: e.category,
      ward,
      address: e.address,
      corp: e.corp || "",
      lat: Math.round(g.lat * 1e6) / 1e6,
      lng: Math.round(g.lng * 1e6) / 1e6,
      approx: !g.precise,
      tel: e.tel || "",
      url: "",
      target: [],
      features: [],
      note: `名古屋市 ${e.date} 新規指定（事業所検索への反映待ち）`,
    });
    nagoyaBizNos.add(e.no);
    added++;
  }
  console.log(`   名古屋市の新規指定・廃止を反映: 廃止で除外 ${removed} / 新規指定を追加 ${added}` +
    (failed ? ` / 座標取得失敗 ${failed}` : ""));
  return closedIds;
}

// 事業所番号_カテゴリ → 公式の廃止理由（愛知県・名古屋市の公表）。changes.json の理由をあとから補うのに使う
function closureReasons() {
  const map = new Map();
  for (const e of loadAichiEvents()) {
    if (e.kind === "h") map.set(e.no + "_" + e.category, `愛知県に廃止の届出（${e.date}）`);
  }
  for (const e of withCategory(loadNagoyaEvents())) {
    if (e.kind === "h") map.set(e.no + "_" + e.category, `名古屋市に廃止の届出（${e.date}）`);
  }
  return map;
}

// ---------- 変更履歴（消えた・増えた事業所） ----------
function todayJST() {
  return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
}
const GENERIC_REASON = "元データから消えた（廃止・休止・番号変更などの可能性）";
// 事業所番号。no が無い古いデータは id（"2310100124_58" / "wam_2310100124_居宅介護"）から取る
const numOf = (x) => x.no || (String(x.id).match(/^(?:wam_)?(\d{10})_/) || [])[1] || null;
// 同じ事業所・サービスでも出どころ（一覧CSV / 新規指定PDF / WAM）で id が変わるため、
// id も「事業所番号＋カテゴリ」も一致しないものだけを消えた・増えたとみなす。
const numKey = (x) => (numOf(x) ? numOf(x) + "_" + x.category : x.id);
function recordChanges(prev, next, closedIds) {
  const brief = (x) => ({
    id: x.id,
    wam: numOf(x),
    name: x.name,
    category: x.category,
    ward: x.ward,
    address: x.address,
  });
  const prevIds = new Set(prev.map((x) => x.id)), nextIds = new Set(next.map((x) => x.id));
  const prevKeys = new Set(prev.map(numKey)), nextKeys = new Set(next.map(numKey));
  const removed = prev.filter((x) => !nextIds.has(x.id) && !nextKeys.has(numKey(x))).map((x) => ({
    ...brief(x),
    reason: closedIds.get(x.id) || GENERIC_REASON,
  }));
  const added = next.filter((x) => !prevIds.has(x.id) && !prevKeys.has(numKey(x))).map(brief);
  if (removed.length > MAX_REMOVED && process.env.ALLOW_MASS_REMOVAL !== "1") {
    throw new Error(
      `前回から ${removed.length} 件が消えています（上限 ${MAX_REMOVED}）。取得失敗の可能性があるため書き出しを中止しました。` +
      `意図した変更なら ALLOW_MASS_REMOVAL=1 で再実行してください。`
    );
  }
  const log = fs.existsSync(CHANGES) ? JSON.parse(fs.readFileSync(CHANGES, "utf8")) : [];
  if (removed.length || added.length) {
    log.unshift({ date: todayJST(), wamVersion: WAM_VERSION, removed, added });
  }
  // 公式の廃止告示は消えてから数か月後に出るので、過去の「元データから消えた」にも理由を補う
  const reasons = closureReasons();
  let annotated = 0;
  for (const entry of log) {
    for (const r of entry.removed || []) {
      if (r.reason !== GENERIC_REASON) continue;
      const why = r.wam && reasons.get(r.wam + "_" + r.category);
      if (why) { r.reason = why; annotated++; }
    }
  }
  if (removed.length || added.length || annotated) {
    fs.writeFileSync(CHANGES, JSON.stringify(log.slice(0, CHANGES_KEEP), null, 1) + "\n");
  }
  return { removed: removed.length, added: added.length, annotated };
}

// ---------- ウェルネット: 種別ごとにCSV取得 ----------
async function fetchWelKind(kind) {
  fs.mkdirSync(WEL_CACHE, { recursive: true });
  const csv = path.join(WEL_CACHE, `wel_${kind}.csv`);
  if (!fs.existsSync(csv)) {
    const bin = path.join(WEL_CACHE, `wel_${kind}.bin`);
    const url = `${WEL_EXPORT}?kind%5B${kind}%5D=true`;
    let ok = false;
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      try { await httpGet(url, bin); ok = true; }
      catch (e) { await sleep(1500); }
    }
    if (!ok) throw new Error(`ウェルネット取得失敗 kind=${kind}`);
    execSync(`iconv -f CP932 -t UTF-8 "${bin}" > "${csv}"`);
    fs.unlinkSync(bin);
    await sleep(400); // 連続アクセスを控えめに
  }
  return parseCsv(fs.readFileSync(csv, "utf8"));
}

// ---------- ジオコーディング（キャッシュ付き） ----------
let geocodeCache = {};
let geocodeDirty = 0;
function loadGeocodeCache() {
  if (fs.existsSync(GEOCODE_CACHE)) {
    try { geocodeCache = JSON.parse(fs.readFileSync(GEOCODE_CACHE, "utf8")); } catch (e) {}
  }
}
function saveGeocodeCache() {
  fs.writeFileSync(GEOCODE_CACHE, JSON.stringify(geocodeCache));
}
// プロジェクト直下の .env（gitignore済み）があれば読み込む。環境変数が優先。
(function loadDotEnv() {
  const envPath = path.join(__dirname, "..", ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"#]*)"?\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].trim();
  }
})();

const GOOGLE_KEY = process.env.GOOGLE_GEOCODING_KEY || "";
const GOOGLE_API = "https://maps.googleapis.com/maps/api/geocode/json";
const googleMemo = new Map(); // Google結果は規約(30日)順守のためディスクに永続化しない

// 戻り値: { lat, lng, precise } または null
async function geocode(addr) {
  if (GOOGLE_KEY) return geocodeGoogle(addr);
  return geocodeGsi(addr);
}

// GSI: 無料・永続保存可。番地が無い地域は町丁目止まり(precise=false)。
async function geocodeGsi(addr) {
  if (addr in geocodeCache) return geocodeCache[addr];
  let result = null;
  try {
    const json = await httpGet(`${GSI_API}?q=${encodeURIComponent(addr)}`);
    const arr = JSON.parse(json);
    if (Array.isArray(arr) && arr.length && arr[0].geometry) {
      const [lng, lat] = arr[0].geometry.coordinates;
      if (inArea(lat, lng)) result = { lat, lng, precise: false };
    }
  } catch (e) { /* null */ }
  geocodeCache[addr] = result;
  if (++geocodeDirty % 25 === 0) saveGeocodeCache();
  await sleep(150);
  return result;
}

// Google: 高精度。location_type=ROOFTOP/RANGE_INTERPOLATED を precise とみなす。
async function geocodeGoogle(addr) {
  if (googleMemo.has(addr)) return googleMemo.get(addr);
  let result = null;
  try {
    const url = `${GOOGLE_API}?address=${encodeURIComponent(
      addr
    )}&language=ja&region=jp&key=${GOOGLE_KEY}`;
    const json = await httpGet(url);
    const data = JSON.parse(json);
    if (data.status === "OK" && data.results.length) {
      const g = data.results[0].geometry;
      const lat = g.location.lat, lng = g.location.lng;
      if (inArea(lat, lng)) {
        const precise =
          g.location_type === "ROOFTOP" || g.location_type === "RANGE_INTERPOLATED";
        result = { lat, lng, precise };
      }
    } else if (data.status === "OVER_QUERY_LIMIT" || data.status === "REQUEST_DENIED") {
      throw new Error("Google Geocoding: " + data.status + " " + (data.error_message || ""));
    }
  } catch (e) {
    if (/REQUEST_DENIED|OVER_QUERY_LIMIT/.test(e.message)) throw e;
  }
  googleMemo.set(addr, result);
  await sleep(60);
  return result;
}

// ---------- approx再ジオコーディング ----------
// 位置不確実(approx)のうち番地のある住所をGoogleで引き直し、
// 番地確定(ROOFTOP/RANGE_INTERPOLATED)が返ったものだけ座標を差し替えて解除する。
// WAMの粗い代表点座標や町丁目止まりのジオコーディング結果の救済用。
async function refineApproxWithGoogle(out) {
  let fixed = 0, skipped = 0, tried = 0;
  for (const x of out) {
    if (!x.approx) continue;
    const head = x.address.split(/[\s　]/)[0]; // 建物名を除く
    if (!/[0-9０-９]/.test(head)) { skipped++; continue; } // 番地なしは救済不可
    tried++;
    if (tried % 100 === 0) console.log(`   ...${tried} 件処理`);
    const g = await geocodeGoogle("愛知県" + head);
    if (g && g.precise) {
      x.lat = Math.round(g.lat * 1e6) / 1e6;
      x.lng = Math.round(g.lng * 1e6) / 1e6;
      x.approx = false;
      fixed++;
    }
  }
  return { fixed, skipped, tried };
}

// ---------- メイン ----------
async function main() {
  loadGeocodeCache();
  console.log(
    `ジオコーダ: ${GOOGLE_KEY ? "Google Geocoding API（高精度）" : "国土地理院 GSI（無料）"}`
  );
  console.log("① WAMの座標テーブルを構築中...");
  await resolveWamVersion();
  const { byNo: wamByNo, byAddr: wamByAddr, urlByNo: wamUrlByNo } = await buildWamCoordMap();
  console.log(`   WAM座標: 事業所番号 ${wamByNo.size} / 住所 ${wamByAddr.size} / URL ${wamUrlByNo.size}`);

  console.log("①-2 名古屋市の新規指定・廃止の公表を確認中...");
  await syncNagoyaEvents();

  console.log("② ウェルネットの一覧を取得中（種別ごと）...");
  const out = [];
  const welSince = new Map(); // id → 指定年月日（廃止告示との前後判定用）
  const seen = new Set();
  const nagoyaBizNos = new Set(); // 隣接市町取り込み時の重複除外用
  const stats = {};
  let viaNo = 0, viaAddr = 0, geocoded = 0, dropped = 0;
  const kinds = Object.keys(KIND_CATEGORY);

  for (const kind of kinds) {
    const category = KIND_CATEGORY[kind];
    let rows;
    // 1種別でも取れないまま続けると、その種別がまるごと「消えた（廃止）」扱いになるため止める。
    try { rows = await fetchWelKind(kind); }
    catch (e) { throw new Error(`ウェルネット kind=${kind}（${category}）の取得に失敗: ${e.message}`); }
    const H = rows[0];
    const c = (n) => H.indexOf(n);
    const cName = c("施設・サービス名");
    const cNo = c("障害福祉サービス等事業所番号");
    const cCorp = c("法人の名称");
    const cAddr = c("所在地");
    const cTel = c("電話番号");
    const cId = c("ID");
    const cSince = c("指定年月日");
    const cAlt = c("移動・地域活動支援事業所番号"); // 移動支援・地域活動支援は事業所番号がこちらにだけ入る
    const targetCols = ["身体", "知的", "精神", "難病", "障害児"].map((t) => [t, c(t)]);
    const featCols = ["給食", "入浴", "送迎"].map((t) => [t, c(t)]);

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      const name = (r[cName] || "").trim();
      if (!name) continue;
      const addr = (r[cAddr] || "").replace(/^愛知県/, "").trim();
      const ward = extractWard(r[cAddr]);
      if (!ward) continue; // 名古屋市16区以外（市外データ等）は除外

      const bizNo = (r[cNo] || "").replace(/"/g, "").trim();
      const altNo = (r[cAlt] || "").replace(/"/g, "").trim();
      const id = (bizNo || `wel${r[cId]}`) + "_" + kind; // id は既存のリンク互換のため変えない（番号は no に持つ）
      if (seen.has(id)) continue;
      seen.add(id);

      // 座標の決定順:
      //   1) 事業所番号でWAM一致（公式座標）
      //   2) 住所一致でWAM座標を再利用（併設サービスの公式座標）
      //   3) 建物名を除いた住所でジオコーディング（推定 = approx）
      let coord = null;
      let approx = false;
      if (bizNo && wamByNo.has(bizNo)) { coord = wamByNo.get(bizNo); viaNo++; }
      if (!coord) {
        const key = normAddr(r[cAddr]);
        if (key && wamByAddr.has(key)) { coord = wamByAddr.get(key); viaAddr++; }
      }
      if (!coord) {
        const g = await geocode(addr.split(/[\s　]/)[0]); // 建物名を除いて精度向上
        if (g) {
          coord = { lat: g.lat, lng: g.lng };
          approx = !g.precise; // Googleで番地確定(ROOFTOP等)なら正確扱い
          geocoded++;
        }
      }
      if (!coord) { dropped++; continue; }

      const target = targetCols.filter(([, idx]) => (r[idx] || "").trim() === "1").map(([t]) => t);
      const features = featCols.filter(([, idx]) => (r[idx] || "").trim() === "1").map(([t]) => t);

      out.push({
        id,
        no: /^\d{10}$/.test(bizNo) ? bizNo : /^\d{10}$/.test(altNo) ? altNo : "",
        name,
        category,
        ward,
        address: addr,
        corp: (r[cCorp] || "").trim(),
        lat: Math.round(coord.lat * 1e6) / 1e6,
        lng: Math.round(coord.lng * 1e6) / 1e6,
        approx,
        tel: (r[cTel] || "").trim(),
        url: (bizNo && wamUrlByNo.get(bizNo)) || "",
        target,
        features,
        note: "",
      });
      stats[category] = (stats[category] || 0) + 1;
      if (bizNo) nagoyaBizNos.add(bizNo);
      if (altNo) nagoyaBizNos.add(altNo);
      const sm = (r[cSince] || "").match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/);
      if (sm) welSince.set(id, `${sm[1]}-${sm[2].padStart(2, "0")}-${sm[3].padStart(2, "0")}`);
    }
  }
  saveGeocodeCache();

  console.log("③ 隣接市町の事業所をWAMから取り込み中...");
  const nagoyaClosed = await applyNagoyaEvents(out, nagoyaBizNos, welSince);
  const adjacent = collectAdjacentFacilities(nagoyaBizNos);
  const closedIds = new Map([...nagoyaClosed, ...(await applyAichiEvents(adjacent, nagoyaBizNos))]);
  const adjStats = {};
  adjacent.forEach((x) => {
    out.push(x);
    stats[x.category] = (stats[x.category] || 0) + 1;
    adjStats[x.ward] = (adjStats[x.ward] || 0) + 1;
  });
  console.log(
    `   隣接市町 ${adjacent.length} 件: ` +
      ADJACENT_CITIES.map((c) => `${c.ward} ${adjStats[c.ward] || 0}`).join(" / ")
  );

  // 位置不確実の判定:
  // 同一座標に「異なる住所」が3件以上集まっている点は、番地を特定できず代表点
  // (区役所・町丁目の中心など)に落ちた粗い座標とみなし approx=true にする。
  // ※ 同一法人・同一事業所が複数サービスを行うケースは住所が同じなので対象外。
  const addrByCoord = {};
  out.forEach((x) => {
    const k = x.lat + "," + x.lng;
    (addrByCoord[k] = addrByCoord[k] || new Set()).add(x.address);
  });
  let coarse = 0;
  out.forEach((x) => {
    const k = x.lat + "," + x.lng;
    if (addrByCoord[k].size >= 3) { x.approx = true; coarse++; }
  });

  if (GOOGLE_KEY) {
    console.log("④ 位置不確実(approx)をGoogleで再ジオコーディング中...");
    const { fixed, skipped, tried } = await refineApproxWithGoogle(out);
    console.log(`   番地確定で修正 ${fixed} / 試行 ${tried} / 番地なしスキップ ${skipped}`);
  }

  out.sort(
    (a, b) =>
      a.ward.localeCompare(b.ward, "ja") ||
      a.category.localeCompare(b.category, "ja") ||
      a.name.localeCompare(b.name, "ja")
  );
  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : [];
  const ch = recordChanges(prev, out, closedIds); // 異常に多く消える場合はここで止まる
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");
  console.log(`変更: 消えた ${ch.removed} 件 / 増えた ${ch.added} 件（data/changes.json に記録）` +
    (ch.annotated ? ` / 過去の「消えた」に公式の廃止理由を補記 ${ch.annotated} 件` : ""));

  console.log("\n=== カテゴリ別件数 ===");
  Object.entries(stats).sort().forEach(([k, v]) => console.log(`  ${k}: ${v}`));
  console.log(`\n座標の出所: 事業所番号一致 ${viaNo} / 住所一致 ${viaAddr} / ジオコーディング(推定) ${geocoded} / 取得失敗で除外 ${dropped}`);
  console.log(`位置不確実(approx)としてマーク: ${out.filter((x) => x.approx).length} 件（うち粗い代表点 ${coarse} 件）`);
  console.log(`✅ 合計 ${out.length} 件を ${path.relative(process.cwd(), OUT)} に書き出しました`);
}

main().catch((e) => { console.error(e); process.exit(1); });
