// docs/policies/*.md を条ごとに分割し、埋め込んで chunks テーブルに全件入れ直す（仕様: docs/ingest.md）
import { loadPolicies, PolicyError } from "./lib/chunk.js";
import { pool, SCHEMA_SQL } from "./lib/db.js";
import { openai, EMBEDDING_MODEL, toVector } from "./lib/openai.js";

let loaded: Awaited<ReturnType<typeof loadPolicies>>;
try {
  loaded = await loadPolicies();
} catch (e) {
  if (!(e instanceof PolicyError)) throw e;
  console.error(e.message);
  await pool.end();
  process.exit(1);
}
const { policies, chunks } = loaded;

// 全チャンクを1回の API 呼び出しで埋め込む
const emb = await openai.embeddings.create({
  model: EMBEDDING_MODEL,
  input: chunks.map((c) => c.embedText),
});

// テーブルを作り直して全件入れ直す
const client = await pool.connect();
try {
  await client.query("BEGIN");
  await client.query(SCHEMA_SQL);
  for (const [i, c] of chunks.entries()) {
    await client.query(
      `INSERT INTO chunks (source_key, policy_title, chapter, article_no, article_label, heading, body, allowed_roles, embed_text, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::vector)`,
      [c.sourceKey, c.policyTitle, c.chapter, c.articleNo, c.articleLabel, c.heading, c.body, c.allowedRoles, c.embedText, toVector(emb.data[i].embedding)],
    );
  }
  await client.query("COMMIT");
} catch (e) {
  await client.query("ROLLBACK");
  throw e;
} finally {
  client.release();
  await pool.end();
}

console.log(`${policies.length} 規程 → ${chunks.length} チャンクを登録しました（埋め込みトークン: ${emb.usage.total_tokens}）`);
for (const p of policies) console.log(`  - ${p.fileKey}（${p.title}）: ${p.chunks.length}`);
console.log(`  合計: ${chunks.length}`);
