// 使い方:
//   npm run ask -- "会社のPCをなくした。いつまでに誰に連絡する？"
//   npm run ask -- --k 5 "質問"
//   npm run ask -- --search-only "質問"     （検索結果だけ表示。LLM は呼ばない）
//   npm run ask -- --rewrite "質問"         （質問を LLM で言い換えてから検索する）
//   npm run ask -- --rewrite-headings "質問"（言い換えのときに手順書の見出し一覧を渡す）
import { pool } from "./lib/db.js";
import { search, searchWithRewrite, answer } from "./lib/rag.js";

const args = process.argv.slice(2);
let k = 3;
let searchOnly = false;
let rewrite = false;
let withHeadings = false;
const words: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--k") k = Number(args[++i]);
  else if (args[i] === "--search-only") searchOnly = true;
  else if (args[i] === "--rewrite") rewrite = true;
  else if (args[i] === "--rewrite-headings") {
    rewrite = true;
    withHeadings = true;
  }
  else words.push(args[i]);
}
const question = words.join(" ").trim();
if (!question || !Number.isInteger(k) || k < 1) {
  console.error('使い方: npm run ask -- [--k 3] [--search-only] [--rewrite | --rewrite-headings] "質問"');
  process.exit(1);
}

try {
  let hits;
  if (rewrite) {
    const r = await searchWithRewrite(question, k, { withHeadings });
    hits = r.hits;
    console.log(`\n# 言い換え\n${r.rewrite.query}`);
  } else {
    hits = await search(question, k);
  }
  console.log(`\n# 検索結果（K=${k}）`);
  for (const h of hits) console.log(`${h.rank}. (${h.score.toFixed(3)}) ${h.sourceKey}`);

  if (!searchOnly) {
    const { result, usage } = await answer(question, hits);
    console.log("\n# 回答");
    console.log(JSON.stringify(result, null, 2));
    console.log(`\n入力 ${usage.inputTokens} トークン / 出力 ${usage.outputTokens} トークン`);
  }
} finally {
  await pool.end();
}
