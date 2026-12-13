#!/usr/bin/env node
// aichi-snippet.js で取り出した県の指定・廃止の行（TSV）を data/aichi-events.tsv に追記し、
// 「# 最終確認:」の日付を今日にする（0 行でも日付は更新する＝その月の確認が済んだ印）。
//   node scripts/aichi-append.js < 取り出した.tsv
//   echo -n "" | node scripts/aichi-append.js      （新しい行が無かった月）
// 最終確認の日付は scripts/check-sources.js（毎週の定期確認）が「今月の取り込みが済んだか」の判定に使う。
"use strict";
const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "..", "data", "aichi-events.tsv");
const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const MARK = "# 最終確認: ";

const input = fs.readFileSync(0, "utf8");
const lines = fs.readFileSync(FILE, "utf8").replace(/\n+$/, "").split("\n");
const key = (l) => l.split("\t").slice(0, 4).join("|");
const known = new Set(lines.filter((l) => l.trim() && !l.startsWith("#")).map(key));

const rows = [];
const bad = [];
for (const raw of input.split("\n")) {
  const l = raw.replace(/\r$/, "");
  if (!l.trim() || /^\d+ 行$/.test(l.trim())) continue; // スニペットの見出し「N 行」
  const c = l.split("\t");
  if (c.length < 6 || !/^[sh]$/.test(c[0]) || !/^\d{4}-\d{2}-\d{2}$/.test(c[1]) || !/^\d{10}$/.test(c[2])) {
    bad.push(l);
    continue;
  }
  if (known.has(key(l))) continue;
  known.add(key(l));
  rows.push(c.slice(0, 6).join("\t"));
}
if (bad.length) {
  console.error(`形式が違う行があるため中止しました（${bad.length} 行）:\n` + bad.slice(0, 5).join("\n"));
  process.exit(1);
}

const markLine = MARK + today;
const i = lines.findIndex((l) => l.startsWith(MARK));
if (i >= 0) lines[i] = markLine;
else lines.splice(lines.findIndex((l) => !l.startsWith("#")), 0, markLine); // ヘッダーの末尾に入れる
fs.writeFileSync(FILE, [...lines, ...rows].join("\n") + "\n");
console.log(`追記 ${rows.length} 行（指定 ${rows.filter((r) => r[0] === "s").length} / 廃止 ${rows.filter((r) => r[0] === "h").length}）・最終確認 ${today}`);
