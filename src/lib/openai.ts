import OpenAI from "openai";

if (!process.env.OPENAI_API_KEY) {
  throw new Error("OPENAI_API_KEY がありません。.env.example を .env にコピーしてキーを設定し、docker compose up -d でコンテナを作り直してください");
}

export const openai = new OpenAI();

export const CHAT_MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";
export const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL || "text-embedding-3-small";

// 空文字なら temperature を送らない（temperature を受け付けないモデル用）
const t = process.env.OPENAI_TEMPERATURE;
export const TEMPERATURE: number | undefined = t === undefined || t === "" ? undefined : Number(t);

/** pgvector に渡す文字列表現 "[0.1,0.2,...]" */
export const toVector = (v: number[]) => `[${v.join(",")}]`;
