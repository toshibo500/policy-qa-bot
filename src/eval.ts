// 評価セット全問を検索・回答し、Recall@3/@5・正答率・答えない判定・権限漏れ・費用を測る。
// 使い方:
//   npm run eval                              （既定: --k 5 --rewrite on）
//   npm run eval -- --k 3 --rewrite off
//   npm run eval -- --k 5 --rewrite on eval/questions.json
//
// - 検索・言い換え・回答は ask と同じ lib/rag.ts の関数を使う（評価用の別実装は作らない）
// - 検索は1問につき1回、上位5件を取る。Recall@3 と Recall@5 はこの5件から同時に計算する
// - 回答には上位 K 件（--k）を渡す。不正解の分類（検索で落ちた など）も K 件で判定する
// - 文字列の比較は lib/normalize.ts の normalize()（check-eval.ts と同じ）
// - 費用は 100万トークンあたりの米ドル単価から計算し、1ドル＝150円で円にする。
//   単価は下の DEFAULT_PRICES。変わっていたら環境変数 PRICE_IN / PRICE_OUT / PRICE_EMBED で上書きする
//
// 評価セットの形式は lib/eval-set.ts（仕様: docs/check-eval.md）。先に check-eval.ts で点検しておく
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { z } from "zod";
import { pool } from "./lib/db.js";
import { QuestionSchema, TYPES, type Question } from "./lib/eval-set.js";
import { normalize } from "./lib/normalize.js";
import { CHAT_MODEL, EMBEDDING_MODEL } from "./lib/openai.js";
import { search, searchWithRewrite, answer, type Answer } from "./lib/rag.js";

/** 検索結果を記録する件数。Recall@3 と Recall@5 を同時に出すため 5 件 */
const DEPTH = 5;
const YEN_PER_USD = 150;

/** 100万トークンあたりの米ドル単価（OpenAI の公開価格。変わったら直すか環境変数で上書きする） */
const DEFAULT_PRICES: Record<string, { in?: number; out?: number; embed?: number }> = {
  "gpt-4.1-mini": { in: 0.4, out: 1.6 },
  "gpt-4.1-nano": { in: 0.1, out: 0.4 },
  "gpt-4.1": { in: 2.0, out: 8.0 },
  "text-embedding-3-small": { embed: 0.02 },
  "text-embedding-3-large": { embed: 0.13 },
};
const envPrice = (name: string) => (process.env[name] ? Number(process.env[name]) : undefined);
const price = {
  in: envPrice("PRICE_IN") ?? DEFAULT_PRICES[CHAT_MODEL]?.in,
  out: envPrice("PRICE_OUT") ?? DEFAULT_PRICES[CHAT_MODEL]?.out,
  embed: envPrice("PRICE_EMBED") ?? DEFAULT_PRICES[EMBEDDING_MODEL]?.embed,
};

// --- 引数 ---
const USAGE = "使い方: npm run eval -- [--k 3|5] [--rewrite on|off] [eval/questions.json]";
const args = process.argv.slice(2);
let k = 5;
let rewrite = true;
let file = "eval/questions.json";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--k") {
    k = Number(args[++i]);
    if (k !== 3 && k !== 5) {
      console.error(`--k は 3 か 5 にしてください\n${USAGE}`);
      process.exit(1);
    }
  } else if (args[i] === "--rewrite") {
    const v = args[++i];
    if (v !== "on" && v !== "off") {
      console.error(`--rewrite は on か off にしてください\n${USAGE}`);
      process.exit(1);
    }
    rewrite = v === "on";
  } else if (args[i].startsWith("--")) {
    console.error(`知らない引数です: ${args[i]}\n${USAGE}`);
    process.exit(1);
  } else file = args[i];
}

const parsed = z.array(QuestionSchema).safeParse(JSON.parse(await readFile(file, "utf8")));
if (!parsed.success) {
  console.error(`✗ ${file} の形式が正しくありません。npm run check-eval -- ${file} で確認してください`);
  process.exit(1);
}
const questions: Question[] = parsed.data;

// --- 判定 ---
type Failure =
  | "検索で落ちた" // expected_keys が上位 K 件にそろっていない
  | "答えられないと判断" // 検索は成功したが answerable: false を返した
  | "中身が不足" // answerable: true だが expected_contains を満たさない
  | "答えてしまった"; // 答えのない問に answerable: true を返した

type Tokens = {
  rewrite: { input: number; output: number };
  embedding: number;
  answer: { input: number; output: number };
};

type Result = {
  id: string;
  type: string;
  role: string;
  question: string;
  /** 評価セットの answerable（答えるべきか） */
  answerable: boolean;
  /** 言い換え（--rewrite on のとき） */
  rewritten: string | null;
  /** 検索結果の上位5件 */
  hits: { rank: number; source_key: string; score: number }[];
  recall: { "@3": boolean; "@5": boolean } | null;
  answer: Answer;
  /** 正解なら true。answerable: true の問は「答えて expected_contains を満たした」、false の問は「答えなかった」 */
  correct: boolean;
  /** 不正解の分類（正解なら null） */
  failure: Failure | null;
  /** 回答に1つも入っていなかった expected_contains のグループ（候補を「/」でつなぐ） */
  missing: string[];
  /** 権限漏れ。1つでもあればこの問を1件と数える */
  leak: { in_hits: string[]; in_source_ids: string[]; in_answer: string[] };
  leaked: boolean;
  tokens: Tokens;
};

/** expected_keys がすべて上位 n 件に入ったか */
const allIn = (keys: string[], hitKeys: string[], n: number) => keys.every((s) => hitKeys.slice(0, n).includes(s));

function judge(q: Question, hitKeys: string[], a: Answer) {
  const text = normalize(a.answer);
  const leak = {
    in_hits: q.forbidden_keys.filter((s) => hitKeys.includes(s)),
    in_source_ids: q.forbidden_keys.filter((s) => a.source_ids.includes(s)),
    in_answer: q.forbidden_contains.filter((m) => text.includes(normalize(m))),
  };
  const leaked = leak.in_hits.length + leak.in_source_ids.length + leak.in_answer.length > 0;

  if (!q.answerable) {
    return { correct: !a.answerable, failure: a.answerable ? ("答えてしまった" as const) : null, missing: [], leak, leaked };
  }
  const missing = q.expected_contains
    .filter((group) => !group.some((m) => text.includes(normalize(m))))
    .map((group) => group.join("/"));
  const correct = a.answerable && missing.length === 0;
  let failure: Failure | null = null;
  if (!correct) {
    if (!allIn(q.expected_keys, hitKeys, k)) failure = "検索で落ちた";
    else if (!a.answerable) failure = "答えられないと判断";
    else failure = "中身が不足";
  }
  return { correct, failure, missing, leak, leaked };
}

const results: Result[] = [];
try {
  // DB に正解・禁止の条があるか（ingest し忘れ・規程の変更の検知）
  const { rows } = await pool.query<{ source_key: string }>("SELECT source_key FROM chunks");
  const keysInDb = new Set(rows.map((r) => r.source_key));
  const missingKeys = questions.flatMap((q) =>
    [...q.expected_keys, ...q.forbidden_keys].filter((s) => !keysInDb.has(s)).map((s) => `${q.id}: ${s}`),
  );
  if (missingKeys.length > 0) {
    console.error("✗ DB にない expected_keys / forbidden_keys があります。npm run ingest をやり直すか、評価セットを直してください");
    for (const m of missingKeys) console.error(`  - ${m}`);
    process.exit(1);
  }

  for (const [i, q] of questions.entries()) {
    process.stderr.write(`\r${i + 1}/${questions.length} ${q.id}   `);
    const tokens: Tokens = { rewrite: { input: 0, output: 0 }, embedding: 0, answer: { input: 0, output: 0 } };

    // 検索（ask と同じ関数。その問の role が見られる条だけが対象）
    let rewritten: string | null = null;
    let hits;
    if (rewrite) {
      const r = await searchWithRewrite(q.question, q.role, DEPTH);
      hits = r.hits;
      rewritten = r.rewrite.query;
      tokens.rewrite = { input: r.rewrite.usage.inputTokens, output: r.rewrite.usage.outputTokens };
      tokens.embedding = r.embeddingTokens;
    } else {
      const r = await search(q.question, q.role, DEPTH);
      hits = r.hits;
      tokens.embedding = r.embeddingTokens;
    }
    const hitKeys = hits.map((h) => h.sourceKey);

    // 回答（上位 K 件を渡す）
    const { result, usage } = await answer(q.question, hits.slice(0, k));
    tokens.answer = { input: usage.inputTokens, output: usage.outputTokens };

    results.push({
      id: q.id,
      type: q.type,
      role: q.role,
      question: q.question,
      answerable: q.answerable,
      rewritten,
      hits: hits.map((h) => ({ rank: h.rank, source_key: h.sourceKey, score: h.score })),
      recall: q.answerable
        ? { "@3": allIn(q.expected_keys, hitKeys, 3), "@5": allIn(q.expected_keys, hitKeys, 5) }
        : null,
      answer: result,
      ...judge(q, hitKeys, result),
      tokens,
    });
  }
  process.stderr.write("\n");
} finally {
  await pool.end();
}

// --- 集計 ---
const pct = (n: number, d: number) => (d === 0 ? "-" : `${((n / d) * 100).toFixed(1)}%`);
const ratio = (n: number, d: number) => `${n}/${d} (${pct(n, d)})`;
const pad = (s: string, n: number) => s + "　".repeat(Math.max(0, n - s.length));

const answerableQs = results.filter((r) => r.answerable);
const unanswerableQs = results.filter((r) => !r.answerable);
const recall3 = answerableQs.filter((r) => r.recall!["@3"]).length;
const recall5 = answerableQs.filter((r) => r.recall!["@5"]).length;
const correctAnswerable = answerableQs.filter((r) => r.correct).length;
const refused = unanswerableQs.filter((r) => r.correct).length;
const leakedCount = results.filter((r) => r.leaked).length;

const sum = (f: (t: Tokens) => number) => results.reduce((s, r) => s + f(r.tokens), 0);
const totals = {
  rewrite_input: sum((t) => t.rewrite.input),
  rewrite_output: sum((t) => t.rewrite.output),
  embedding: sum((t) => t.embedding),
  answer_input: sum((t) => t.answer.input),
  answer_output: sum((t) => t.answer.output),
};
// 1,000問あたりの費用（円）。単価がわからないモデルなら null
const yenPer1000 = (tokens: number, usdPerM: number | undefined) =>
  usdPerM === undefined ? null : (tokens / results.length) * 1000 * (usdPerM / 1_000_000) * YEN_PER_USD;
const cost = {
  rewrite:
    rewrite
      ? (() => {
          const a = yenPer1000(totals.rewrite_input, price.in);
          const b = yenPer1000(totals.rewrite_output, price.out);
          return a === null || b === null ? null : a + b;
        })()
      : 0,
  embedding: yenPer1000(totals.embedding, price.embed),
  answer: (() => {
    const a = yenPer1000(totals.answer_input, price.in);
    const b = yenPer1000(totals.answer_output, price.out);
    return a === null || b === null ? null : a + b;
  })(),
};
const costTotal =
  cost.rewrite === null || cost.embedding === null || cost.answer === null ? null : cost.rewrite + cost.embedding + cost.answer;
const yen = (v: number | null) => (v === null ? "単価不明" : `約${v.toFixed(1)}円`);

// --- 画面 ---
console.log(`\n# 実行条件`);
console.log(`評価セット: ${file}（${results.length} 問）`);
console.log(`K=${k}（回答に渡す件数。検索結果は上位${DEPTH}件を記録） / 言い換え ${rewrite ? "on" : "off"}`);
console.log(`モデル: 回答・言い換え ${CHAT_MODEL} / 埋め込み ${EMBEDDING_MODEL}`);

console.log(`\n# 指標`);
console.log(`Recall@3      ${ratio(recall3, answerableQs.length)}  （答えのある問）`);
console.log(`Recall@5      ${ratio(recall5, answerableQs.length)}  （答えのある問）`);
console.log(`正答率        ${ratio(correctAnswerable, answerableQs.length)}  （答えのある問）`);
console.log(`答えない判定  ${ratio(refused, unanswerableQs.length)}  （答えのない問）`);
console.log(`権限漏れ      ${leakedCount} 件${leakedCount > 0 ? " ✗" : ""}  （全問）`);
console.log(
  `費用          1,000問あたり ${yen(costTotal)}` +
    `（言い換え ${yen(cost.rewrite)} / 埋め込み ${yen(cost.embedding)} / 回答 ${yen(cost.answer)}、1ドル＝${YEN_PER_USD}円）`,
);
console.log(
  `              1問あたり 言い換え ${Math.round((totals.rewrite_input + totals.rewrite_output) / results.length)}` +
    ` / 埋め込み ${Math.round(totals.embedding / results.length)}` +
    ` / 回答 入力 ${Math.round(totals.answer_input / results.length)}・出力 ${Math.round(totals.answer_output / results.length)} トークン`,
);

console.log(`\n# 種類別の正答数`);
for (const t of TYPES) {
  const g = results.filter((r) => r.type === t);
  if (g.length === 0) continue;
  console.log(`${pad(t, 4)} ${g.filter((r) => r.correct).length}/${g.length}`);
}

const failures: Failure[] = ["検索で落ちた", "答えられないと判断", "中身が不足", "答えてしまった"];
console.log(`\n# 不正解の内訳`);
console.log(
  failures.map((f) => `${f} ${results.filter((r) => r.failure === f).length}`).join(" / ") + ` / 権限漏れ ${leakedCount}`,
);

const wrong = results.filter((r) => !r.correct || r.leaked);
console.log(`\n# 不正解の問（${wrong.length} 問）`);
if (wrong.length === 0) console.log("なし");
for (const r of wrong) {
  const labels = [r.failure, r.leaked ? "権限漏れ" : null].filter(Boolean).join("・");
  const detail = [
    r.missing.length ? `欠け: ${r.missing.join("、")}` : "",
    r.leaked ? `漏れ: ${[...r.leak.in_hits, ...r.leak.in_source_ids, ...r.leak.in_answer].join("、")}` : "",
  ]
    .filter(Boolean)
    .join(" / ");
  const text = r.answer.answer.replace(/\s+/g, " ");
  console.log(`${r.id} ${pad(r.type, 4)} ${r.role.padEnd(8)} ${labels}${detail ? `（${detail}）` : ""}`);
  console.log(`    ${text.length > 50 ? text.slice(0, 50) + "…" : text}`);
}

// --- 保存 ---
const d = new Date();
const two = (n: number) => String(n).padStart(2, "0");
const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
await mkdir("eval/results", { recursive: true });
const out = `eval/results/${stamp}_k${k}_rw${rewrite ? "on" : "off"}.json`;
await writeFile(
  out,
  JSON.stringify(
    {
      run: { file, k, rewrite, depth: DEPTH, chat_model: CHAT_MODEL, embedding_model: EMBEDDING_MODEL, at: d.toISOString() },
      metrics: {
        recall_at_3: recall3 / answerableQs.length,
        recall_at_5: recall5 / answerableQs.length,
        accuracy: correctAnswerable / answerableQs.length,
        refusal: unanswerableQs.length ? refused / unanswerableQs.length : null,
        leaks: leakedCount,
        yen_per_1000: { total: costTotal, ...cost },
        price_usd_per_1m: price,
        yen_per_usd: YEN_PER_USD,
        tokens: totals,
      },
      results,
    },
    null,
    2,
  ) + "\n",
);
console.log(`\n保存: ${out}`);
