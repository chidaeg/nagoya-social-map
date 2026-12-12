#!/usr/bin/env node
// 愛知県の指定・廃止情報を取り込むためのブラウザ用コードを生成して標準出力に出す。
// data/aichi-events.tsv の記録済みの行を KNOWN として埋め込むので、出力は新しい行だけになる。
//   node scripts/aichi-snippet.js [年度 例: r8]   （省略時は今日の日付から判定）
"use strict";
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const tsv = fs.readFileSync(path.join(root, "data", "aichi-events.tsv"), "utf8");
const known = tsv.split("\n").filter((l) => l.trim() && !l.startsWith("#"))
  .map((l) => l.split("\t").slice(0, 4).join("|"));

const now = new Date(Date.now() + 9 * 3600e3);
const fiscal = now.getUTCMonth() < 3 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
const fy = process.argv[2] || "r" + (fiscal - 2018);
// 2026-12-01 以前の指定は初回取り込み（2026-12-13）で確認済み（WAM 掲載分は記録していない）
const SHITEI_SINCE = "2026-12-01";

const tpl = fs.readFileSync(path.join(__dirname, "aichi-extract.browser.js"), "utf8");
process.stdout.write(
  "await " + tpl.slice(tpl.indexOf("(async () => {"))
    .replace("__FY__", fy)
    .replace("__KNOWN__", JSON.stringify(known))
    .replace("__SHITEI_SINCE__", SHITEI_SINCE)
);
