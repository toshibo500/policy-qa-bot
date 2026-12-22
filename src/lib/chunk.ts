// 規程の Markdown を読み、1条 = 1チャンクに分割する（仕様: docs/ingest.md）
// ingest.ts と check-eval.ts が同じ分割を使うよう、ここにまとめる
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const POLICY_DIR = "docs/policies";

export const ROLES = ["employee", "manager", "hr"] as const;
export type Role = (typeof ROLES)[number];

export const FrontmatterSchema = z.object({
  title: z.string().trim().min(1),
  allowed_roles: z.array(z.enum(ROLES)).min(1),
});
export type Frontmatter = z.infer<typeof FrontmatterSchema>;

export type Chunk = {
  /** 「ファイル名#第n条」（例: travel#第5条）。評価セットの正解はこのキーで書く */
  sourceKey: string;
  policyTitle: string;
  chapter: string;
  articleNo: number;
  /** 「第5条」 */
  articleLabel: string;
  /** 「航空機の利用」 */
  heading: string;
  /** 条の本文。画面に根拠として表示するのはこれ */
  body: string;
  allowedRoles: Role[];
  /** 「規程名 > 章 > 第n条（見出し）\n本文」 */
  embedText: string;
};

export type Policy = { fileKey: string; title: string; chunks: Chunk[] };

/** 規程ファイルの形式の誤り。ingest はこれを表示してエラー終了する */
export class PolicyError extends Error {}

/** 先頭の --- で囲まれた frontmatter を読む。「key: value」と「key: [a, b]」だけを扱う */
export function parseFrontmatter(md: string): { data: Record<string, unknown>; content: string } | null {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return null;
  const data: Record<string, unknown> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const raw = kv[2].trim();
    const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, "$2");
    data[kv[1]] = raw.startsWith("[") && raw.endsWith("]")
      ? raw.slice(1, -1).split(",").map(unquote).filter((s) => s !== "")
      : unquote(raw);
  }
  return { data, content: md.slice(m[0].length) };
}

/** 「## 」を章、「### 第n条（見出し）」を条として読み、1条 = 1チャンクにする */
export function splitArticles(content: string, fileKey: string, fm: Frontmatter): Chunk[] {
  const chunks: Chunk[] = [];
  let chapter = "";
  let current: { articleNo: number; heading: string; chapter: string; lines: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    const body = current.lines.join("\n").trim();
    const articleLabel = `第${current.articleNo}条`;
    if (!body) throw new PolicyError(`本文が空の条があります: ${fileKey}#${articleLabel}`);
    chunks.push({
      sourceKey: `${fileKey}#${articleLabel}`,
      policyTitle: fm.title,
      chapter: current.chapter,
      articleNo: current.articleNo,
      articleLabel,
      heading: current.heading,
      body,
      allowedRoles: fm.allowed_roles,
      embedText: `${fm.title} > ${current.chapter} > ${articleLabel}（${current.heading}）\n${body}`,
    });
    current = null;
  };

  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith("### ")) {
      flush();
      const m = line.match(/^### 第(\d+)条（(.+)）\s*$/);
      if (!m) throw new PolicyError(`条の見出しとして読めません: ${fileKey}: ${line}`);
      if (!chapter) throw new PolicyError(`章の前に条があります: ${fileKey}: ${line}`);
      current = { articleNo: Number(m[1]), heading: m[2].trim(), chapter, lines: [] };
    } else if (line.startsWith("## ")) {
      flush();
      chapter = line.slice(3).trim();
    } else if (line.startsWith("# ")) {
      flush(); // 規程名の見出し。title は frontmatter から取る
    } else if (current) {
      current.lines.push(line);
    } else if (line.trim()) {
      throw new PolicyError(`条に属さない本文があります: ${fileKey}: ${line}`);
    }
  }
  flush();
  return chunks;
}

/**
 * dir/*.md のうち frontmatter に title と allowed_roles を持つものを読み、条ごとに分割する。
 * 形式の誤りがあれば PolicyError を投げる
 */
export async function loadPolicies(dir = POLICY_DIR): Promise<{ policies: Policy[]; chunks: Chunk[] }> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  const docs: { fileKey: string; fm: Frontmatter; content: string }[] = [];
  const invalid: string[] = [];
  for (const f of files) {
    const parsed = parseFrontmatter(await readFile(path.join(dir, f), "utf8"));
    // title と allowed_roles を持たないファイル（README.md など）は取り込み対象外
    if (!parsed || (!("title" in parsed.data) && !("allowed_roles" in parsed.data))) continue;
    const r = FrontmatterSchema.safeParse(parsed.data);
    if (!r.success) {
      invalid.push(`  - ${f}: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(" / ")}`);
      continue;
    }
    docs.push({ fileKey: path.basename(f, ".md"), fm: r.data, content: parsed.content });
  }
  if (invalid.length > 0) throw new PolicyError(`frontmatter の検証に失敗しました:\n${invalid.join("\n")}`);

  const policies = docs.map((d) => ({
    fileKey: d.fileKey,
    title: d.fm.title,
    chunks: splitArticles(d.content, d.fileKey, d.fm),
  }));
  const chunks = policies.flatMap((p) => p.chunks);

  // source_key は評価の正解に使うので、重複は許さない
  const seen = new Set<string>();
  for (const c of chunks) {
    if (seen.has(c.sourceKey)) throw new PolicyError(`source_key が重複しています: ${c.sourceKey}`);
    seen.add(c.sourceKey);
  }
  if (chunks.length === 0) throw new PolicyError(`${dir} に取り込める条がありません`);
  return { policies, chunks };
}
