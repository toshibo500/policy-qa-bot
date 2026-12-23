# アーキテクチャ

社内規程Q&Aボットの構成をまとめる。要件は [requirements.md](requirements.md)、取り込みの仕様は [ingest.md](ingest.md) を参照。

## 1. 全体像

```mermaid
flowchart LR
  subgraph host["ホスト（リポジトリ）"]
    policies["docs/policies/*.md<br/>規程（frontmatter 付き）"]
    evalset["eval/questions.json<br/>評価セット"]
  end

  subgraph app["app コンテナ（node:24）"]
    scripts["src/*.ts<br/>ingest / ask / eval / check-eval"]
  end

  subgraph db["db コンテナ（pgvector:pg17）"]
    chunks[("chunks テーブル<br/>1行 = 1条")]
  end

  openai["OpenAI API<br/>埋め込み・回答・言い換え"]

  policies --> scripts
  evalset --> scripts
  scripts <--> chunks
  scripts <--> openai
```

- app コンテナはリポジトリを `/app` にマウントしているので、規程や評価セットはホストで編集すればそのまま読まれる
- DB はホストから `localhost:5434` でも接続できる（コンテナ内からは `db:5432`）

## 2. ファイル構成

```
src/
├── ingest.ts       取り込み  ：規程を条に分割 → 埋め込み → chunks に全件入れ直す
├── ask.ts          質問      ：1問をロール付きで検索し、回答と根拠を表示する
├── eval.ts         評価      ：評価セット全問で Recall@K と正答率を測る
├── check-eval.ts   評価の点検：評価セットの形式と、規程との食い違いを調べる（API・DB を使わない）
└── lib/
    ├── chunk.ts    規程の読み込み・frontmatter の検証・条への分割。ROLES の定義
    ├── db.ts       DB 接続（pool）と chunks のテーブル定義
    ├── openai.ts   OpenAI クライアントとモデル名・temperature の設定
    └── rag.ts      検索・言い換え・回答（RAG の中核）
```

上の4つ（`src/*.ts`）が npm script やコマンドで直接実行する**入口**、`lib/` はそこから呼ばれる**部品**。

## 3. ファイル間の依存関係

矢印は「import している」を表す。

```mermaid
flowchart TB
  subgraph entry["入口（直接実行する）"]
    ingest["ingest.ts"]
    ask["ask.ts"]
    evalts["eval.ts"]
    check["check-eval.ts"]
  end

  subgraph lib["lib（部品）"]
    rag["rag.ts<br/>search / searchWithRewrite / answer"]
    chunk["chunk.ts<br/>loadPolicies / ROLES"]
    dbts["db.ts<br/>pool / SCHEMA_SQL"]
    oai["openai.ts<br/>openai / モデル設定"]
  end

  ingest --> chunk
  ingest --> dbts
  ingest --> oai

  ask --> rag
  ask --> chunk
  ask --> dbts

  evalts --> rag
  evalts --> dbts
  evalts -. "型 Role だけ" .-> chunk

  check --> chunk

  rag --> dbts
  rag --> oai
  rag -. "型 Role だけ" .-> chunk
```

読み方のポイント：

| 入口 | 使う部品 | 外部に触るもの |
|---|---|---|
| ingest.ts | chunk（読み込み・分割）、db（テーブル作成・登録）、openai（埋め込み） | ファイル、DB（書き込み）、OpenAI |
| ask.ts | rag（検索・回答）、chunk（ROLES で --role を検証）、db（終了時に pool を閉じる） | DB（読み取り）、OpenAI |
| eval.ts | rag（検索・回答）、db（正解キーの存在確認） | 評価セット、DB（読み取り）、OpenAI |
| check-eval.ts | chunk（ingest と同じ分割を手元で再現） | 評価セット、ファイルのみ |

- **chunk.ts は DB も OpenAI も使わない。** そのため check-eval.ts は API キーや DB がなくても動く
- **rag.ts は「すでに取り込み済みの DB」を前提にする。** chunk.ts の分割処理は呼ばない（型 `Role` だけ借りる）
- **ingest.ts は rag.ts を使わない。** 取り込みは「分割して埋め込んで入れるだけ」で、検索・回答とは独立している
- `eval.ts` と `check-eval.ts` は名前が似ているが別物。check-eval は**評価セットそのものの点検**（ファイル同士の照合）、eval は**ボットの性能測定**（実際に検索・回答する）

## 4. 処理の流れ

### 4.1 取り込み（npm run ingest）

```mermaid
sequenceDiagram
  participant I as ingest.ts
  participant C as lib/chunk.ts
  participant O as OpenAI
  participant D as DB（chunks）

  I->>C: loadPolicies()
  C->>C: docs/policies/*.md を読む<br/>frontmatter なし（README.md）は除外
  C->>C: frontmatter を Zod で検証
  C->>C: 「## 章」「### 第n条（見出し）」で分割<br/>1条 = 1チャンク、embed_text を作る
  C-->>I: policies, chunks（形式の誤りは PolicyError）
  I->>O: 全チャンクの embed_text を1回で埋め込み
  O-->>I: ベクトル
  I->>D: BEGIN → DROP/CREATE TABLE → 全件 INSERT → COMMIT
  I->>I: ファイルごとの件数と合計を表示
```

### 4.2 質問への回答（npm run ask）

```mermaid
sequenceDiagram
  participant A as ask.ts
  participant R as lib/rag.ts
  participant O as OpenAI
  participant D as DB（chunks）

  A->>A: --role を Zod（ROLES）で検証。不正なら終了
  opt --rewrite のとき
    A->>R: searchWithRewrite(question, role, k)
    R->>D: そのロールが見られる条の見出し一覧（--rewrite-headings のときだけ）
    R->>O: 質問を規程の言葉に言い換え
  end
  A->>R: search(question, role, k)
  R->>O: 質問を埋め込み
  R->>D: WHERE role = ANY(allowed_roles)<br/>ORDER BY 類似度 LIMIT k
  D-->>R: 上位 k 件（SearchHit）
  A->>R: answer(question, hits)
  R->>O: 抜粋（source_id 付き）＋質問。<br/>source_ids は渡した id の enum に限定
  O-->>R: { answerable, answer, source_ids }
  R->>R: Zod で検証。失敗なら<br/>「回答できませんでした。人事窓口へ…」
  R-->>A: 回答
  A->>A: source_ids の条を、DB の本文で根拠として表示
```

### 4.3 評価（check-eval → eval）

```mermaid
flowchart LR
  q["eval/questions.json"]
  p["docs/policies/*.md"]
  ce["check-eval.ts<br/>形式・正解キー・expected_contains・<br/>role から見えるか・禁止語を点検"]
  ev["eval.ts<br/>全問を検索・回答して<br/>Recall@K・正答率・費用を集計"]
  d[("chunks")]
  r["eval/results/*.json"]

  q --> ce
  p -- "chunk.ts で分割" --> ce
  ce -- "問題なければ" --> ev
  q --> ev
  d -- "rag.ts で検索" --> ev
  ev --> r
```

評価セットを作ったら、まず check-eval.ts で点検し（API を使わないので費用がかからない）、通ってから eval.ts を回す。

## 5. ファイルをまたいで共有している約束

1か所で定義し、複数のファイルが同じものを使っている。変えるときは影響範囲に注意する。

| 約束 | 定義している場所 | 使っている場所 |
|---|---|---|
| ロールの一覧 `ROLES`（employee / manager / hr） | lib/chunk.ts | frontmatter の検証（chunk.ts）、`--role` の検証（ask.ts）、評価セットの検証（check-eval.ts） |
| source_key の形式 `ファイル名#第n条` | lib/chunk.ts（splitArticles） | DB の一意キー、回答の `source_ids`、評価セットの `expected_keys`・`forbidden_keys` |
| chunks テーブルの列 | lib/db.ts（SCHEMA_SQL） | 登録（ingest.ts）、検索・見出し一覧（rag.ts） |
| 埋め込みモデル・次元数 | lib/openai.ts（EMBEDDING_MODEL）、lib/db.ts（EMBEDDING_DIM） | 取り込みと検索で**同じモデル**を使う必要がある |
| 条への分割方法 | lib/chunk.ts | ingest.ts（DB に入れる）と check-eval.ts（手元で照合）で同じ結果になる |

source_key の形式や分割方法を変えたら、`npm run ingest` をやり直し、評価セットの `expected_keys`・`forbidden_keys` も直す。

### チャンク（Chunk）と DB の列の対応

| Chunk（TypeScript） | chunks の列 | 例 |
|---|---|---|
| sourceKey | source_key | `travel#第5条` |
| policyTitle | policy_title | 出張旅費規程 |
| chapter | chapter | 第2章 交通費 |
| articleNo | article_no | 5 |
| articleLabel | article_label | 第5条 |
| heading | heading | 航空機の利用 |
| body | body | 条の本文（画面の根拠に表示する） |
| allowedRoles | allowed_roles | `{employee,manager,hr}` |
| embedText | embed_text | `出張旅費規程 > 第2章 交通費 > 第5条（航空機の利用）\n本文` |
| — | embedding | embed_text のベクトル（1536次元） |

## 6. ガードレールの置き場所

| 守りたいこと | どこで守っているか |
|---|---|
| 権限外の規程を LLM に渡さない | rag.ts `search` の `WHERE $3 = ANY(allowed_roles)`。言い換えに渡す見出し一覧（`headingList`）も同じ条件で絞る |
| 入力の検証 | すべて Zod。frontmatter（chunk.ts）、`--role`（ask.ts）、評価セット（check-eval.ts） |
| 渡していない条を根拠にさせない | 構造化出力の JSON Schema で `source_ids` を渡した id の enum に限定し、受け取った後も Zod で検証（rag.ts `answer`） |
| 検証に失敗しても落とさない | rag.ts `answer` で検証失敗を受け、「回答できませんでした。人事窓口へお問い合わせください」を返す |
| 根拠の本文を LLM に書かせない | 根拠は `source_ids` から DB の `body` を引いて表示する（ask.ts） |
| 規程の形式の誤りを取り込まない | chunk.ts が PolicyError を投げ、ingest.ts はエラー終了する（DB は変更しない） |

## 7. 未実装

- 画面：Hono（app コンテナ、ポート3000）＋HTML1枚。rag.ts の `searchWithRewrite` と `answer` を呼ぶ想定。API・DB の例外もルート側で受けて人事窓口を案内する
- 評価セット `eval/questions.json`（各問に `role` を持たせる）
