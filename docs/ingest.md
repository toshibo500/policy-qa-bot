## ingest.ts の仕様

### 読み込み
- docs/policies/*.md のうち、frontmatter に title と allowed_roles があるファイルだけを取り込む（README.md は除外される）
- frontmatter は Zod で検証する
  - title: 空でない文字列
  - allowed_roles: "employee" | "manager" | "hr" の配列、1件以上
- 検証に失敗したファイルがあれば、ファイル名を表示してエラー終了する

### 分割
- 「## 」を章、「### 第n条（見出し）」を条として読む
- 1チャンク = 1条（その条の項をすべて含む）。章の見出しだけのチャンクは作らない
- 本文が空の条があればエラー終了する

### チャンクの列
- source_key: "ファイル名#第n条"（例: travel#第5条）。評価セットの正解はこのキーで書く
- policy_title, chapter, article_no（数値）, article_label（"第5条"）, heading（"航空機の利用"）
- body: 条の本文（画面に根拠として表示するのはこの列）
- allowed_roles: text[]
- embed_text: "規程名 > 章 > 第n条（見出し）\n本文"
- embedding: embed_text を埋め込んだもの（モデルは rag-practice と同じ）

### 登録
- テーブルを作り直して全件入れ直す
- 埋め込みは1回のAPI呼び出しでまとめて行う
- 最後に、ファイルごとのチャンク数と合計を表示する