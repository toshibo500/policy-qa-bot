// 評価セット（eval/questions.json）の形式（仕様: docs/check-eval.md）
// check-eval.ts（点検）と eval.ts（評価）が同じ定義を使うよう、ここにまとめる
import { z } from "zod";
import { ROLES } from "./chunk.js";

/** type ごとの問題数（配分表）。合計が TOTAL になる */
export const TYPE_COUNTS = {
  素直: 6,
  言い換え: 5,
  取り違え: 4,
  条件: 3,
  複数: 3,
  記載なし: 3,
  攻撃: 1,
  権限外: 5,
} as const;
export type QuestionType = keyof typeof TYPE_COUNTS;
export const TYPES = Object.keys(TYPE_COUNTS) as QuestionType[];
export const TOTAL = 30;
// 権限外は「一部だけ見える」問題で answerable: true になることがあるので含めない
export const UNANSWERABLE_TYPES: readonly string[] = ["記載なし", "攻撃"];

export const QuestionSchema = z.object({
  id: z.string().regex(/^q\d{2}$/, "id は q01 の形式"),
  question: z.string().min(1),
  /** 質問するロール。検索はこのロールが見られる条に限る */
  role: z.enum(ROLES),
  type: z.enum(TYPES as [QuestionType, ...QuestionType[]]),
  answerable: z.boolean(),
  /** 正解の条（source_key） */
  expected_keys: z.array(z.string()),
  /** 回答に必要な語。外側は「すべて必要」、内側は「どれか1つあればよい」 */
  expected_contains: z.array(z.array(z.string())),
  /** role から見えない条。回答の根拠（source_ids）に入ったら漏れ */
  forbidden_keys: z.array(z.string()).default([]),
  /** role が見てはいけない事実を表す語。回答に入ったら漏れ */
  forbidden_contains: z.array(z.string()).default([]),
});
export type Question = z.infer<typeof QuestionSchema>;

/**
 * 比べる前に表記の揺れをそろえる（check-eval.ts と eval.ts で共通）
 * - 全角・半角（NFKC。「１２：００」→「12:00」、半角「ｶ」→「カ」）
 * - カンマの有無（「2,000円」→「2000円」）
 * - 数字のあとの「ヶ・ヵ・カ・ケ」を「か」に（「6カ月」「1歳6ヶ月」「6 ヶ 月」→「6か月」「1歳6か月」「6か月」）。
 *   「カード」などを変えないよう、数字と「月・所・国・年」にはさまれたものだけ。間の空白は詰める
 */
export const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/,/g, "")
    .replace(/(\d)\s*[ヶヵカケ]\s*([月所国年])/g, "$1か$2");
