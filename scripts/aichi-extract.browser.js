// 愛知県「障害福祉サービス事業所等の指定／廃止について」の Excel から、
// 隣接市町の行のうち data/aichi-events.tsv にまだ無いものだけを TSV で取り出すブラウザ用スニペット（テンプレート）。
//
// 県サイトはボット対策（Incapsula）でスクリプトからの取得を拒否するため、人が開いた Chrome のタブ
// （www.pref.aichi.jp 上のページ）で実行する。直接は使わず、
//   node scripts/aichi-snippet.js
// で既知の行（KNOWN）を埋め込んだ実行用コードを生成して使う。手順は README「愛知県の指定・廃止情報」。
// 戻り値: TSV（列は data/aichi-events.tsv と同じ: 種別 日付 事業所番号 サービス名 事業所名 住所）
(async () => {
  const FY = "__FY__"; // 令和の年度（ページURL r8-shitei.html / r8-haishi.html）
  const KNOWN = new Set(__KNOWN__); // 記録済みの行（種別|日付|事業所番号|サービス名）
  const SHITEI_SINCE = "__SHITEI_SINCE__"; // これ以前の指定は取り込み済み（初回は WAM 掲載分を省いたため）
  const CITIES = [
    "瀬戸市", "春日井市", "清須市", "北名古屋市", "豊山町", "尾張旭市", "長久手市", "日進市",
    "東郷町", "豊明市", "大府市", "東海市", "あま市", "大治町", "蟹江町", "飛島村",
  ];

  async function unzip(buf) {
    const dv = new DataView(buf);
    let eocd = buf.byteLength - 22;
    while (dv.getUint32(eocd, true) !== 0x06054b50) eocd--;
    const n = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const files = {};
    for (let i = 0; i < n; i++) {
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
      const off = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(new Uint8Array(buf, p + 46, nl));
      const lnl = dv.getUint16(off + 26, true), lel = dv.getUint16(off + 28, true);
      const data = new Uint8Array(buf, off + 30 + lnl + lel, csize);
      files[name] = method === 0 ? data : new Uint8Array(await new Response(
        new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
      p += 46 + nl + el + cl;
    }
    return files;
  }

  // ふりがな（<rPh>）を除いた文字列。
  const text = (el) => [...el.childNodes].filter((n) => n.nodeName !== "rPh")
    .map((n) => [...(n.nodeName === "t" ? [n] : n.getElementsByTagName("t"))].map((t) => t.textContent).join(""))
    .join("");

  async function readXlsx(url) {
    const f = await unzip(await fetch(url).then((r) => r.arrayBuffer()));
    const P = (b) => new DOMParser().parseFromString(new TextDecoder().decode(b), "application/xml");
    const ss = f["xl/sharedStrings.xml"]
      ? [...P(f["xl/sharedStrings.xml"]).getElementsByTagName("si")].map(text) : [];
    const rows = [];
    for (const s of Object.keys(f).filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))) {
      for (const r of P(f[s]).getElementsByTagName("row")) {
        const row = {};
        for (const c of r.getElementsByTagName("c")) {
          const v = c.getElementsByTagName("v")[0];
          let x = v ? v.textContent : (c.getElementsByTagName("is")[0] ? text(c.getElementsByTagName("is")[0]) : "");
          if (c.getAttribute("t") === "s") x = ss[+x];
          row[c.getAttribute("r").replace(/\d+/, "")] = (x || "").trim();
        }
        rows.push(row);
      }
    }
    return rows;
  }

  const fyYear = 2018 + Number(FY.slice(1)); // 令和n年度の4月の西暦
  const half = (s) => (s || "").replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ").replace(/[\t\r\n]+/g, " ").trim();
  // Excel のシリアル値か「4月30日」形式（年度内の月日）を YYYY-MM-DD に
  const toDate = (v) => {
    if (/^\d+(\.\d+)?$/.test(v)) return new Date(Date.UTC(1899, 11, 30) + Math.floor(+v) * 864e5).toISOString().slice(0, 10);
    const m = half(v).match(/(\d{1,2})月(\d{1,2})日/);
    if (!m) return half(v);
    const mo = +m[1];
    return `${mo <= 3 ? fyYear + 1 : fyYear}-${String(mo).padStart(2, "0")}-${String(+m[2]).padStart(2, "0")}`;
  };

  const out = [];
  for (const kind of ["shitei", "haishi"]) {
    const page = `/soshiki/shogai/${FY}-${kind}.html`;
    const doc = new DOMParser().parseFromString(await fetch(page).then((r) => r.text()), "text/html");
    const links = [...doc.querySelectorAll("a")].map((a) => a.getAttribute("href") || "")
      .filter((h) => /\.xlsx$/i.test(h));
    for (const href of links) {
      for (const r of await readXlsx(href)) {
        if (!/^\d{10}$/.test(r.G || "")) continue; // 見出し行など
        const addr = half(r.E).replace(/^愛知県/, "");
        if (!CITIES.some((c) => addr.includes(c))) continue;
        const k = kind[0], date = toDate(r.A), svc = half(r.F);
        if (KNOWN.has([k, date, r.G, svc].join("|"))) continue;
        if (k === "s" && date <= SHITEI_SINCE) continue;
        out.push([k, date, r.G, svc, half(r.D), addr].join("\t"));
      }
    }
  }
  window.__aichiNew = out; // 出力が長いときは window.__aichiNew.slice(i, j) で分けて読む
  return out.length + " 行\n" + out.join("\n");
})();
