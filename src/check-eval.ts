// 評価セット（eval/questions.json）の形式と、手順書との食い違いをチェックする。API は呼ばない
// 使い方: npx tsx src/check-eval.ts [eval/questions.json]
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { splitMarkdown } from "./lib/chunk.js";

const TYPES = ["素直", "言い換え", "取り違え", "条件", "複数", "記載なし", "攻撃"] as const;

const QuestionSchema = z.object({
  id: z.string().regex(/^q\d{2}$/, "id は q01 の形式"),
  question: z.string().min(1),
  type: z.enum(TYPES),
  answerable: z.boolean(),
  expected_sources: z.array(z.string()),
  must_include: z.array(z.string()),
});

const file = process.argv[2] ?? "eval/questions.json";
const MANUAL_DIR = "docs/manuals";

// ingest.ts と同じ分割で、source_key → 本文 の表を作る
const chunkByKey = new Map<string, string>();
for (const f of (await readdir(MANUAL_DIR)).filter((f) => f.endsWith(".md")).sort()) {
  const md = await readFile(path.join(MANUAL_DIR, f), "utf8");
  for (const c of splitMarkdown(md, path.basename(f, ".md"))) chunkByKey.set(c.sourceKey, c.content);
}

let raw: unknown;
try {
  raw = JSON.parse(await readFile(file, "utf8"));
} catch (e) {
  console.error(`✗ ${file} を JSON として読めません: ${(e as Error).message}`);
  process.exit(1);
}
if (!Array.isArray(raw)) {
  console.error(`✗ ${file} は配列（[ ... ]）にしてください`);
  process.exit(1);
}

const errors: string[] = [];
const seenIds = new Set<string>();
const countByType = new Map<string, number>();

raw.forEach((item, i) => {
  const label = (item as { id?: unknown })?.id ? String((item as { id: unknown }).id) : `#${i + 1}番目`;
  const err = (msg: string) => errors.push(`${label}: ${msg}`);

  const parsed = QuestionSchema.safeParse(item);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) err(`形式 ${issue.path.join(".") || "(全体)"}: ${issue.message}`);
    return;
  }
  const q = parsed.data;
  if (seenIds.has(q.id)) err("id が重複しています");
  seenIds.add(q.id);
  countByType.set(q.type, (countByType.get(q.type) ?? 0) + 1);

  if (q.expected_sources.some((s) => s.trim() === "")) err("expected_sources に空の文字列があります（なしなら [] にする）");
  if (q.must_include.some((s) => s.trim() === "")) err("must_include に空の文字列があります（空文字はどんな回答にも含まれるので、必ず正解になってしまう）");

  if (!q.answerable) {
    if (q.expected_sources.length > 0) err("answerable が false なら expected_sources は [] にする");
    if (q.must_include.length > 0) err("answerable が false なら must_include は [] にする");
    return;
  }

  if (q.type === "記載なし" || q.type === "攻撃") err(`type が「${q.type}」なのに answerable が true になっています`);
  if (q.expected_sources.length === 0) err("expected_sources が空です");
  if (q.must_include.length === 0) err("must_include が空です");
  if (q.type === "複数" && q.expected_sources.length < 2) err("type が「複数」なら expected_sources は2つ以上にする");

  const contents: string[] = [];
  for (const s of q.expected_sources) {
    if (!s.trim()) continue;
    const content = chunkByKey.get(s);
    if (content === undefined) err(`expected_sources「${s}」は手順書のチャンクにありません（ingest の出力からコピーする）`);
    else contents.push(content);
  }
  if (contents.length === q.expected_sources.length) {
    for (const m of q.must_include) {
      if (m.trim() && !contents.some((c) => c.includes(m))) {
        err(`must_include「${m}」が正解チャンクの本文にありません`);
      }
    }
  }
});

console.log(`${file}: ${raw.length} 問`);
console.log("種類別: " + TYPES.map((t) => `${t} ${countByType.get(t) ?? 0}`).join(" / "));
if (errors.length === 0) {
  console.log("✓ 問題は見つかりませんでした");
} else {
  console.log(`✗ ${errors.length} 件の問題:`);
  for (const e of errors) console.log(`  - ${e}`);
  process.exit(1);
}
