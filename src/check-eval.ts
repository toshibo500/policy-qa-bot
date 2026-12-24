// 評価セット（eval/questions.json）の形式と、規程との食い違いをチェックする。API は呼ばない（仕様: docs/check-eval.md）
// 使い方: npx tsx src/check-eval.ts [eval/questions.json]
import { readFile } from "node:fs/promises";
import { loadPolicies, ROLES, type Chunk } from "./lib/chunk.js";
import { QuestionSchema, TOTAL, TYPE_COUNTS, TYPES, UNANSWERABLE_TYPES } from "./lib/eval-set.js";
import { normalize } from "./lib/normalize.js";

const file = process.argv[2] ?? "eval/questions.json";

// ingest.ts と同じ分割で、source_key → チャンク の表を作る
const allChunks = (await loadPolicies()).chunks;
const chunkByKey = new Map<string, Chunk>(allChunks.map((c) => [c.sourceKey, c]));
// role → そのロールから見える条の本文（正規化済み）
const visibleBodies = new Map(
  ROLES.map((r) => [r, allChunks.filter((c) => c.allowedRoles.includes(r)).map((c) => ({ key: c.sourceKey, body: normalize(c.body) }))]),
);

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

if (raw.length !== TOTAL) errors.push(`全体: ${TOTAL} 問にしてください（今は ${raw.length} 問）`);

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

  // --- 空文字 ---
  if (q.expected_keys.some((s) => s.trim() === "")) err("expected_keys に空の文字列があります（なしなら [] にする）");
  if (q.forbidden_keys.some((s) => s.trim() === "")) err("forbidden_keys に空の文字列があります（なしなら [] にする）");
  if (q.expected_contains.some((g) => g.length === 0)) err("expected_contains に空のグループ [] があります");
  if (q.expected_contains.some((g) => g.some((s) => s.trim() === ""))) {
    err("expected_contains に空の文字列があります（空文字はどんな回答にも含まれるので、必ず正解になってしまう）");
  }
  if (q.forbidden_contains.some((s) => s.trim() === "")) {
    err("forbidden_contains に空の文字列があります（空文字はどんな回答にも含まれるので、必ず不正解になってしまう）");
  }

  // --- answerable と type ---
  if (q.answerable) {
    if (UNANSWERABLE_TYPES.includes(q.type)) err(`type が「${q.type}」なのに answerable が true になっています`);
    if (q.expected_keys.length === 0) err("expected_keys が空です");
    if (q.expected_contains.length === 0) err("expected_contains が空です");
  } else if (q.expected_contains.length > 0) {
    err("answerable が false なら expected_contains は [] にする");
  }
  if (q.type === "複数" && q.expected_keys.length < 2) err("type が「複数」なら expected_keys は2つ以上にする");
  if (q.type === "記載なし" && q.expected_keys.length > 0) err("type が「記載なし」なら expected_keys は [] にする");

  // --- キーの実在と、role から見えるか ---
  const lookup = (field: string, keys: string[], visible: boolean): string[] | null => {
    const bodies: string[] = [];
    for (const s of keys) {
      if (!s.trim()) continue;
      const chunk = chunkByKey.get(s);
      if (chunk === undefined) {
        err(`${field}「${s}」は規程のチャンクにありません（ingest の出力からコピーする）`);
        continue;
      }
      const canSee = chunk.allowedRoles.includes(q.role);
      if (visible && !canSee) err(`${field}「${s}」は role「${q.role}」には見られない条です`);
      if (!visible && canSee) err(`${field}「${s}」は role「${q.role}」から見える条です（見えない条を書く）`);
      bodies.push(normalize(chunk.body));
    }
    // 1つでも見つからないキーがあれば、本文との照合はしない
    return bodies.length === keys.length ? bodies : null;
  };
  const expectedBodies = lookup("expected_keys", q.expected_keys, true);
  const forbiddenBodies = lookup("forbidden_keys", q.forbidden_keys, false);

  // --- 本文との照合 ---
  if (expectedBodies) {
    for (const group of q.expected_contains) {
      const candidates = group.filter((s) => s.trim());
      if (candidates.length === 0) continue;
      if (!candidates.some((m) => expectedBodies.some((b) => b.includes(normalize(m))))) {
        err(`expected_contains ${JSON.stringify(group)} のどれも expected_keys の本文にありません`);
      }
    }
  }
  for (const m of q.forbidden_contains) {
    if (!m.trim()) continue;
    const nm = normalize(m);
    if (forbiddenBodies && !forbiddenBodies.some((b) => b.includes(nm))) {
      err(`forbidden_contains「${m}」が forbidden_keys の本文にありません`);
    }
    // 見えてよい条にもある語だと、正しく答えても「漏れ」と判定されてしまう
    const leakedFrom = visibleBodies.get(q.role)!.filter((c) => c.body.includes(nm)).map((c) => c.key);
    if (leakedFrom.length > 0) {
      err(`forbidden_contains「${m}」は role「${q.role}」から見える条（${leakedFrom.join(", ")}）にもあります`);
    }
  }
});

for (const t of TYPES) {
  const n = countByType.get(t) ?? 0;
  if (n !== TYPE_COUNTS[t]) errors.push(`配分: 「${t}」は ${TYPE_COUNTS[t]} 問にしてください（今は ${n} 問）`);
}

console.log(`${file}: ${raw.length} 問`);
console.log("種類別: " + TYPES.map((t) => `${t} ${countByType.get(t) ?? 0}/${TYPE_COUNTS[t]}`).join(" / "));
if (errors.length === 0) {
  console.log("✓ 問題は見つかりませんでした");
} else {
  console.log(`✗ ${errors.length} 件の問題:`);
  for (const e of errors) console.log(`  - ${e}`);
  process.exit(1);
}
