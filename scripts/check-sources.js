#!/usr/bin/env node
// 指定・廃止情報の取り込みが定期的に回っているかを確認し、対応が要る項目を Markdown で標準出力に出す。
// 何も無ければ何も出さない。.github/workflows/source-check.yml が毎週実行し、出力があれば Issue にする。
//   node scripts/check-sources.js
// 環境変数 LAST_REGEN（最後に成功した Regenerate data の ISO 日時。workflow が gh で渡す）があれば、それも確認する。
"use strict";
const fs = require("fs");
const path = require("path");

const DATA = path.join(__dirname, "..", "data");
const now = new Date(Date.now() + 9 * 3600e3); // JST
const today = now.toISOString().slice(0, 10);
const daysSince = (ymd) => Math.floor((Date.parse(today) - Date.parse(ymd)) / 864e5);
const ymd = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
const out = [];

// ① 愛知県（半自動）: 県は毎月1日ごろ Excel を更新する。5日を過ぎて今月分の確認が済んでいなければ知らせる
const aichi = fs.readFileSync(path.join(DATA, "aichi-events.tsv"), "utf8");
const checked = (aichi.match(/^# 最終確認: (\d{4}-\d{2}-\d{2})/m) || [])[1] || "2026-12-13";
const monthStart = today.slice(0, 8) + "01";
if (checked < monthStart && now.getUTCDate() >= 5) {
  out.push(
    `## 愛知県の指定・廃止の取り込み（${today.slice(0, 7)} 分）\n\n` +
    `前回の確認は ${checked}。県サイトはスクリプトから取得できないため、手元で取り込みが必要です。\n\n` +
    `- Claude Code（nagoya-map-test を触れるセッション）で「**県の指定・廃止を取り込んで**」と頼む\n` +
    `- 手順は README「愛知県の指定・廃止情報」。新しい行が無かった月も \`node scripts/aichi-append.js\` で確認日を記録する\n` +
    `- 取り込んで push すると、次の定期確認でこの項目は消える`
  );
}

// ② 名古屋市（自動）: 取得が黙って止まっていないか
const processed = Object.keys(JSON.parse(fs.readFileSync(path.join(DATA, "nagoya-sources.json"), "utf8")).processed || {});
const latest = (re) => processed.map((u) => (u.match(re) || [])[1]).filter(Boolean).sort().pop();
const wel = latest(/kaigo-wel\.city\.nagoya\.jp\/view\/wel\/docs\/(\d{8})/); // 文書IDの先頭8桁＝掲載日
const kou = latest(/\/(\d{8})_rg\.html$/);
const stale = [];
if (!wel || daysSince(ymd(wel)) > 60) {
  stale.push(`- ウェルネットの新規指定一覧: 最後に読んだのは ${wel ? ymd(wel) + " 掲載分" : "（なし）"}（毎月出るはずが60日以上空いている）`);
}
if (!kou || daysSince(ymd(kou)) > 30) {
  stale.push(`- 名古屋市公報: 最後に読んだ号は ${kou ? ymd(kou) : "（なし）"}（30日以上空いている）`);
}
if (process.env.LAST_REGEN) {
  const d = new Date(Date.parse(process.env.LAST_REGEN) + 9 * 3600e3).toISOString().slice(0, 10);
  if (daysSince(d) > 20) stale.push(`- 定期再生成（Regenerate data）: 最後の成功は ${d}（月2回のはずが20日以上空いている）`);
}
if (stale.length) {
  out.push(
    `## 名古屋市の自動取り込みが止まっている可能性\n\n${stale.join("\n")}\n\n` +
    `サイトの構成が変わった、または取得に失敗している可能性があります。Actions の「Regenerate data」のログ` +
    `（「①-2」の行の WARN）を確認してください。Claude Code に「社会資源マップの定期確認の Issue を見て直して」と頼めば調べます。`
  );
}

if (out.length) process.stdout.write(out.join("\n\n") + "\n");
