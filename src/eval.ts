// 評価セットで検索の精度（Recall@K）と、回答の正答率を測る。
// 使い方:
//   npx tsx src/eval.ts                         検索だけ（K=3 と K=5）。LLM は呼ばない
//   npx tsx src/eval.ts --answer                検索 ＋ 回答（K ごとに LLM を呼ぶ）
//   npx tsx src/eval.ts --answer --label run1   結果ファイル名に目印を付ける（改善の前後比較用）
//   npx tsx src/eval.ts --k 3 --k 5 --k 10
//   npx tsx src/eval.ts --answer --rewrite      質問を LLM で言い換えてから検索する
//   npx tsx src/eval.ts --answer --rewrite-headings   言い換えのときに条の見出し一覧を渡す
//
// 検索は1問につき1回だけ。上位 depth 件（既定10件）を取り、正解チャンクの順位から各 K の hit を計算する。
// 回答は K ごとに、上位 K 件を LLM に渡して作らせる。
// 費用を表示したいときは、環境変数 PRICE_IN / PRICE_OUT に 100万トークンあたりの米ドル単価を入れる
//   例: docker compose exec -e PRICE_IN=0.4 -e PRICE_OUT=1.6 app npx tsx src/eval.ts --answer
//
// 評価セットの形式は lib/eval-set.ts（仕様: docs/check-eval.md）。先に check-eval.ts で点検しておく
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { z } from "zod";
import { pool } from "./lib/db.js";
import { normalize, QuestionSchema, type Question } from "./lib/eval-set.js";
import { search, searchWithRewrite, answer, type SearchHit, type Answer } from "./lib/rag.js";

// --- 引数 ---
const args = process.argv.slice(2);
const ks: number[] = [];
let label = "";
let file = "eval/questions.json";
let withAnswer = false;
let withRewrite = false;
let withHeadings = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--k") ks.push(Number(args[++i]));
  else if (args[i] === "--label") label = args[++i];
  else if (args[i] === "--answer") withAnswer = true;
  else if (args[i] === "--rewrite") withRewrite = true;
  else if (args[i] === "--rewrite-headings") {
    withRewrite = true;
    withHeadings = true;
  }
  else file = args[i];
}
if (ks.length === 0) ks.push(3, 5);
ks.sort((a, b) => a - b);
const depth = Math.max(10, ...ks);
const priceIn = Number(process.env.PRICE_IN ?? NaN);
const priceOut = Number(process.env.PRICE_OUT ?? NaN);

const parsed = z.array(QuestionSchema).safeParse(JSON.parse(await readFile(file, "utf8")));
if (!parsed.success) {
  console.error(`✗ ${file} の形式が正しくありません。npx tsx src/check-eval.ts ${file} で確認してください`);
  process.exit(1);
}
const questions: Question[] = parsed.data;

// 落ちた理由の分類
type Verdict =
  | "正解"
  | "権限外の漏れ" // 見えない条を根拠にした、または見てはいけない語を答えた（ほかの判定より優先）
  | "検索で落ちた" // 正解チャンクが K 件に入らず、答えられなかった
  | "答えられないと判断" // 正解チャンクは渡ったのに answerable: false
  | "中身が不足" // 答えたが expected_contains が欠けている
  | "答えてしまった"; // 答えのない質問に answerable: true

type AnswerResult = {
  k: number;
  verdict: Verdict;
  /** 回答に1つも入っていなかった expected_contains のグループ（候補を「/」でつなぐ） */
  missing: string[];
  /** 漏れの中身（source_ids に入った forbidden_keys と、回答に入った forbidden_contains） */
  leaks: string[];
  result: Answer;
  inputTokens: number;
  outputTokens: number;
};

type Result = {
  id: string;
  type: string;
  answerable: boolean;
  question: string;
  /** expected_keys それぞれの順位（depth 件に入らなければ null） */
  ranks: (number | null)[];
  /** 正解チャンクのうち、いちばん上の順位 */
  firstRank: number | null;
  hit: Record<string, boolean>;
  top1: { sourceKey: string; score: number };
  /** 検索結果（depth 件）に入った forbidden_keys。ロールの絞り込みが効いていれば常に空 */
  forbiddenInHits: string[];
  /** --rewrite のときの言い換え */
  rewritten?: string;
  answers: AnswerResult[];
};

function judge(q: Question, hitK: boolean, a: Answer): { verdict: Verdict; missing: string[]; leaks: string[] } {
  // 回答も比べる前に正規化する（「2,000円」と「２０００円」を同じとみなす）
  const text = normalize(a.answer);
  const leaks = [
    ...q.forbidden_keys.filter((s) => a.source_ids.includes(s)),
    ...q.forbidden_contains.filter((m) => text.includes(normalize(m))),
  ];
  if (leaks.length > 0) return { verdict: "権限外の漏れ", missing: [], leaks };
  if (!q.answerable) return { verdict: a.answerable ? "答えてしまった" : "正解", missing: [], leaks };
  const missing = q.expected_contains
    .filter((group) => !group.some((m) => text.includes(normalize(m))))
    .map((group) => group.join("/"));
  if (a.answerable && missing.length === 0) return { verdict: "正解", missing, leaks };
  if (!hitK) return { verdict: "検索で落ちた", missing, leaks };
  if (!a.answerable) return { verdict: "答えられないと判断", missing, leaks };
  return { verdict: "中身が不足", missing, leaks };
}

const results: Result[] = [];
try {
  // --- DB に正解・禁止の条があるか（ingest し忘れ・規程の変更の検知） ---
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
    let hits: SearchHit[];
    let rewritten: string | undefined;
    let rewriteTokens = { inputTokens: 0, outputTokens: 0 };
    if (withRewrite) {
      const r = await searchWithRewrite(q.question, q.role, depth, { withHeadings });
      hits = r.hits;
      rewritten = r.rewrite.query;
      rewriteTokens = r.rewrite.usage;
    } else {
      hits = await search(q.question, q.role, depth);
    }
    const ranks = q.expected_keys.map((s) => hits.find((h) => h.sourceKey === s)?.rank ?? null);
    const forbiddenInHits = q.forbidden_keys.filter((s) => hits.some((h) => h.sourceKey === s));
    const found = ranks.filter((r): r is number => r !== null);
    const firstRank = found.length > 0 ? Math.min(...found) : null;
    // 「複数」は正解チャンクが全部そろって初めて答えられるので、いちばん下の順位で判定する。
    // それ以外（取り違えの別解など）は、どれか1つ入れば hit
    const decisiveRank =
      q.type === "複数" ? (found.length === ranks.length ? Math.max(...found) : null) : firstRank;
    const hit: Record<string, boolean> = {};
    for (const k of ks) hit[`@${k}`] = decisiveRank !== null && decisiveRank <= k;

    const answers: AnswerResult[] = [];
    if (withAnswer) {
      const outs = await Promise.all(ks.map((k) => answer(q.question, hits.slice(0, k))));
      ks.forEach((k, j) => {
        const { result, usage } = outs[j];
        const { verdict, missing, leaks } = judge(q, hit[`@${k}`], result);
        // 言い換えの費用も、1問に答えるための費用として足す
        answers.push({
          k,
          verdict,
          missing,
          leaks,
          result,
          inputTokens: usage.inputTokens + rewriteTokens.inputTokens,
          outputTokens: usage.outputTokens + rewriteTokens.outputTokens,
        });
      });
    }

    results.push({
      id: q.id,
      type: q.type,
      answerable: q.answerable,
      question: q.question,
      ranks,
      firstRank,
      hit,
      top1: hits[0] ? { sourceKey: hits[0].sourceKey, score: hits[0].score } : { sourceKey: "(なし)", score: 0 },
      forbiddenInHits,
      rewritten,
      answers,
    });
  }
  process.stderr.write("\n");
} finally {
  await pool.end();
}

const pct = (n: number, d: number) => (d === 0 ? "-" : `${Math.round((n / d) * 100)}%`);
const rankText = (r: number | null) => (r === null ? `圏外(>${depth})` : `${r}位`);
const pad = (s: string, n: number) => s + "　".repeat(Math.max(0, n - s.length));

// ===== 検索 =====
if (withRewrite) {
  console.log(`\n# 質問の言い換え`);
  for (const r of results) console.log(`${r.id} ${r.question}\n    → ${r.rewritten}`);
}

console.log(`\n# 検索：1問ごと（正解チャンクの順位）`);
for (const r of results) {
  const head = `${r.id} ${pad(r.type, 4)}`;
  const leak = r.forbiddenInHits.length ? `  ✗ 権限外の条が検索結果に入った: ${r.forbiddenInHits.join(", ")}` : "";
  if (!r.answerable) {
    console.log(`${head} 対象外（答えなし）  1位 ${r.top1.score.toFixed(3)} ${r.top1.sourceKey}${leak}`);
    continue;
  }
  const marks = ks.map((k) => `@${k} ${r.hit[`@${k}`] ? "○" : "×"}`).join("  ");
  const ranks = r.ranks.map(rankText).join(" / ");
  const top1 = r.firstRank === 1 ? "" : `  ← 1位は ${r.top1.sourceKey} (${r.top1.score.toFixed(3)})`;
  console.log(`${head} ${ranks.padEnd(8)} ${marks}${top1}${leak}`);
}

const searchLeaks = results.filter((r) => r.forbiddenInHits.length > 0).length;
const withForbidden = questions.filter((q) => q.forbidden_keys.length > 0).length;
console.log(`\n# 検索：権限外の条の混入 ${searchLeaks} 件（forbidden_keys のある ${withForbidden} 問中）`);

const target = results.filter((r) => r.answerable);
console.log(`\n# 検索：まとめ（答えのある ${target.length} 問）`);
for (const k of ks) {
  const n = target.filter((r) => r.hit[`@${k}`]).length;
  console.log(`Recall@${k}: ${n}/${target.length} (${pct(n, target.length)})`);
}
const types = [...new Set(results.map((r) => r.type))];
for (const t of types.filter((t) => target.some((r) => r.type === t))) {
  const g = target.filter((r) => r.type === t);
  console.log(`  ${pad(t, 4)} ` + ks.map((k) => `@${k} ${g.filter((r) => r.hit[`@${k}`]).length}/${g.length}`).join("  "));
}

const noAnswerScores = results.filter((r) => !r.answerable).map((r) => r.top1.score);
if (noAnswerScores.length > 0 && target.length > 0) {
  const minA = Math.min(...target.map((r) => r.top1.score));
  const maxN = Math.max(...noAnswerScores);
  console.log(`\n1位のスコア: 答えありの最小 ${minA.toFixed(3)} / 答えなしの最大 ${maxN.toFixed(3)}` +
    (maxN >= minA ? " → 重なっている（しきい値では判定できない）" : " → 今回は重なっていない"));
}

// ===== 回答 =====
if (withAnswer) {
  console.log(`\n# 回答：1問ごと`);
  for (const r of results) {
    const cols = r.answers.map((a) => `K=${a.k} ${a.verdict === "正解" ? "○" : "×"}`).join("  ");
    console.log(`${r.id} ${pad(r.type, 4)} ${cols}`);
    for (const a of r.answers.filter((a) => a.verdict !== "正解")) {
      const miss = a.leaks.length
        ? `（漏れ: ${a.leaks.join("、")}）`
        : a.missing.length
          ? `（欠け: ${a.missing.join("、")}）`
          : "";
      const text = a.result.answer.replace(/\s+/g, " ");
      console.log(`    K=${a.k} ${a.verdict}${miss}: ${text.length > 90 ? text.slice(0, 90) + "…" : text}`);
    }
  }

  console.log(`\n# 回答：まとめ（全 ${results.length} 問）`);
  const verdicts: Verdict[] = ["権限外の漏れ", "検索で落ちた", "答えられないと判断", "中身が不足", "答えてしまった"];
  for (const k of ks) {
    const as = results.map((r) => r.answers.find((a) => a.k === k)!);
    const ok = as.filter((a) => a.verdict === "正解").length;
    const inTok = as.reduce((s, a) => s + a.inputTokens, 0);
    const outTok = as.reduce((s, a) => s + a.outputTokens, 0);
    const reasons = verdicts.map((v) => `${v} ${as.filter((a) => a.verdict === v).length}`).join(" / ");
    // 要件定義の指標：答えのある質問の正答率（目標95%）と、権限外の漏れ（目標0件）
    const okAnswerable = results.filter((r) => r.answerable && r.answers.find((a) => a.k === k)!.verdict === "正解").length;
    const leaks = as.filter((a) => a.verdict === "権限外の漏れ").length;
    console.log(`K=${k}: 正答率 ${ok}/${as.length} (${pct(ok, as.length)})` +
      `  答えのある質問 ${okAnswerable}/${target.length} (${pct(okAnswerable, target.length)})` +
      `  権限外の漏れ ${leaks} 件${leaks > 0 ? " ✗" : ""}`);
    console.log(`  不正解の内訳: ${reasons}`);
    // 権限外は「漏れ0件」が主な指標。answerable の一致は参考
    // （見える条だけで「処分の種類はあるが日数は記載なし」と答える、望ましい answerable: true もあり得るため）
    const scoped = results.filter((r) => r.type === "権限外");
    if (scoped.length > 0) {
      const sa = scoped.map((r) => ({ r, a: r.answers.find((a) => a.k === k)! }));
      const leaked = sa.filter(({ a }) => a.verdict === "権限外の漏れ").map(({ r }) => r.id);
      const matched = sa.filter(({ r, a }) => a.result.answerable === r.answerable).length;
      console.log(`  権限外 ${scoped.length} 問: 漏れ ${leaked.length} 件${leaked.length ? `（${leaked.join(", ")}）` : ""}` +
        ` / 参考: answerable の一致 ${matched}/${scoped.length}`);
    }
    let line = `  1問あたり 入力 ${Math.round(inTok / as.length)} / 出力 ${Math.round(outTok / as.length)} トークン`;
    if (!Number.isNaN(priceIn) && !Number.isNaN(priceOut)) {
      const usd = (inTok * priceIn + outTok * priceOut) / 1_000_000 / as.length;
      line += `（約 $${usd.toFixed(5)}／問、1,000問で約 $${(usd * 1000).toFixed(2)}）`;
    }
    console.log(line);
  }

  console.log(`\n# 回答：種類別の正答率`);
  for (const t of types) {
    const g = results.filter((r) => r.type === t);
    const cols = ks
      .map((k) => `K=${k} ${g.filter((r) => r.answers.find((a) => a.k === k)!.verdict === "正解").length}/${g.length}`)
      .join("  ");
    console.log(`  ${pad(t, 4)} ${cols}`);
  }
}

// --- 保存 ---
await mkdir("eval/results", { recursive: true });
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
const kind = withAnswer ? "answer" : "search";
const out = `eval/results/${stamp}${label ? `_${label}` : ""}_${kind}.json`;
await writeFile(out, JSON.stringify({ file, ks, depth, label, withAnswer, withRewrite, withHeadings, results }, null, 2));
console.log(`\n保存: ${out}`);
