// docs/manuals/*.md を見出しごとに分割し、埋め込んで chunks テーブルに全件入れ直す
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { splitMarkdown, textForEmbedding, type Chunk } from "./lib/chunk.js";
import { pool, SCHEMA_SQL } from "./lib/db.js";
import { openai, EMBEDDING_MODEL, toVector } from "./lib/openai.js";

const MANUAL_DIR = "docs/manuals";

const files = (await readdir(MANUAL_DIR)).filter((f) => f.endsWith(".md")).sort();
const chunks: Chunk[] = [];
for (const f of files) {
  const md = await readFile(path.join(MANUAL_DIR, f), "utf8");
  chunks.push(...splitMarkdown(md, path.basename(f, ".md")));
}

// source_key は評価の正解に使うので、重複は許さない
const seen = new Set<string>();
for (const c of chunks) {
  if (seen.has(c.sourceKey)) throw new Error(`source_key が重複しています: ${c.sourceKey}`);
  seen.add(c.sourceKey);
}

// 全チャンクを1回の API 呼び出しで埋め込む
const emb = await openai.embeddings.create({
  model: EMBEDDING_MODEL,
  input: chunks.map(textForEmbedding),
});

const client = await pool.connect();
try {
  await client.query("BEGIN");
  await client.query(SCHEMA_SQL);
  for (const [i, c] of chunks.entries()) {
    await client.query(
      `INSERT INTO chunks (source_key, doc_title, heading, content, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)`,
      [c.sourceKey, c.docTitle, c.heading, c.content, toVector(emb.data[i].embedding)],
    );
  }
  await client.query("COMMIT");
} catch (e) {
  await client.query("ROLLBACK");
  throw e;
} finally {
  client.release();
}

console.log(`${files.length} 文書 → ${chunks.length} チャンクを登録しました（埋め込みトークン: ${emb.usage.total_tokens}）`);
for (const c of chunks) console.log(`  - ${c.sourceKey}`);
await pool.end();
