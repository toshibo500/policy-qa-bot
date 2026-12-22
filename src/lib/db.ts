import pg from "pg";

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

/** text-embedding-3-small の次元数 */
export const EMBEDDING_DIM = 1536;

/**
 * chunks テーブル（1行 = 1条。列の意味は docs/ingest.md）
 * - source_key: 「ファイル名#第n条」。入れ直しても変わらない識別子で、評価の正解と回答の source_ids に使う
 * - body: 条の本文。画面に根拠として表示するのはこの列
 * - allowed_roles: この条を検索の対象にしてよいロール
 * - embedding: embed_text（「規程名 > 章 > 第n条（見出し）\n本文」）を埋め込んだベクトル
 */
export const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS vector;
DROP TABLE IF EXISTS chunks;
CREATE TABLE chunks (
  id            serial  PRIMARY KEY,
  source_key    text    NOT NULL UNIQUE,
  policy_title  text    NOT NULL,
  chapter       text    NOT NULL,
  article_no    integer NOT NULL,
  article_label text    NOT NULL,
  heading       text    NOT NULL,
  body          text    NOT NULL,
  allowed_roles text[]  NOT NULL,
  embed_text    text    NOT NULL,
  embedding     vector(${EMBEDDING_DIM}) NOT NULL
);
`;
