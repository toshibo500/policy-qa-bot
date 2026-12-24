// 使い方（--role は必須。employee / manager / hr）:
//   npm run ask -- --role employee "課長は飛行機でビジネスクラスに乗れる？"
//   npm run ask -- --role employee --k 5 "質問"
//   npm run ask -- --role employee --search-only "質問"     （検索結果だけ表示。LLM は呼ばない）
//   npm run ask -- --role employee --rewrite "質問"         （質問を LLM で言い換えてから検索する）
//   npm run ask -- --role employee --rewrite-headings "質問"（言い換えのときに条の見出し一覧を渡す）
import { z } from "zod";
import { ROLES } from "./lib/chunk.js";
import { pool } from "./lib/db.js";
import { search, searchWithRewrite, answer, hitTitle } from "./lib/rag.js";

const args = process.argv.slice(2);
let k = 3;
let roleArg = "";
let searchOnly = false;
let rewrite = false;
let withHeadings = false;
const words: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--k") k = Number(args[++i]);
  else if (args[i] === "--role") roleArg = args[++i] ?? "";
  else if (args[i] === "--search-only") searchOnly = true;
  else if (args[i] === "--rewrite") rewrite = true;
  else if (args[i] === "--rewrite-headings") {
    rewrite = true;
    withHeadings = true;
  }
  else words.push(args[i]);
}
const question = words.join(" ").trim();
// ロールは frontmatter の allowed_roles と同じ ROLES で、同じく Zod で検証する
const parsedRole = z.enum(ROLES).safeParse(roleArg);
if (!question || !Number.isInteger(k) || k < 1 || !parsedRole.success) {
  console.error(`使い方: npm run ask -- --role <${ROLES.join(" | ")}> [--k 3] [--search-only] [--rewrite | --rewrite-headings] "質問"`);
  process.exit(1);
}
const role = parsedRole.data;

try {
  let hits;
  if (rewrite) {
    const r = await searchWithRewrite(question, role, k, { withHeadings });
    hits = r.hits;
    console.log(`\n# 言い換え\n${r.rewrite.query}`);
  } else {
    hits = (await search(question, role, k)).hits;
  }
  console.log(`\n# 検索結果（role=${role}, K=${k}）`);
  for (const h of hits) console.log(`${h.rank}. (${h.score.toFixed(3)}) ${h.sourceKey}  ${hitTitle(h)}`);

  if (!searchOnly) {
    const { result, usage } = await answer(question, hits);
    console.log("\n# 回答");
    console.log(JSON.stringify(result, null, 2));
    // 根拠は LLM の出力ではなく、DB の本文を表示する
    for (const id of result.source_ids) {
      const h = hits.find((h) => h.sourceKey === id)!;
      console.log(`\n## 根拠: ${hitTitle(h)}\n${h.body}`);
    }
    console.log(`\n入力 ${usage.inputTokens} トークン / 出力 ${usage.outputTokens} トークン`);
  }
} finally {
  await pool.end();
}
