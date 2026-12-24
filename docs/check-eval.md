## check-eval.ts の既存仕様

### 目的と使い方
- 評価セット（既定 `eval/questions.json`）の形式と、規程（`docs/policies/*.md`）との食い違いを点検する。API・DB は使わない
- 使い方：`npx tsx src/check-eval.ts [eval/questions.json]`
- 規程は `lib/chunk.ts` の `loadPolicies()` で ingest と同じ方法で条ごとに分割し、`source_key`（`ファイル名#第n条`）→ チャンクの表を作って照合する

### ファイル全体
- JSON として読めなければ `✗ … を JSON として読めません` を出して終了コード1
- 配列でなければ `✗ … は配列（[ ... ]）にしてください` を出して終了コード1

### 1問の形式（Zod）
| 項目 | 型・条件 |
|---|---|
| id | `q` ＋ 数字2桁（例 `q01`） |
| question | 空でない文字列 |
| role | `ROLES`（employee / manager / hr） |
| type | 素直 / 言い換え / 取り違え / 条件 / 複数 / 記載なし / 攻撃 / 権限外 |
| answerable | boolean |
| expected_sources | 文字列の配列（source_key） |
| must_include | 文字列の配列 |

形式に誤りがある問は、その誤りだけを報告し、以降のチェックは行わない。

### 中身のチェック
- id が重複していないか
- expected_sources・must_include に空文字（空白のみを含む）がないか
- answerable: false の場合
  - expected_sources・must_include はどちらも `[]`
  - 以降のチェックは行わない
- answerable: true の場合
  - type が 記載なし / 攻撃 / 権限外 ではない
  - expected_sources・must_include はどちらも1件以上
  - type が 複数 なら expected_sources は2件以上
  - expected_sources の各キーが規程のチャンクに実在する
  - expected_sources の各キーが role から見える（チャンクの allowed_roles に role が含まれる）
  - expected_sources がすべて実在する場合だけ、must_include の各語がいずれかの正解チャンクの本文に含まれるか（完全一致の部分文字列）を確認する

### 出力
- 問題数と、種類（type）ごとの問題数を表示する（数の過不足はチェックしない）
- 問題がなければ `✓ 問題は見つかりませんでした`
- 問題があれば `✗ n 件の問題:` と一覧を表示し、終了コード1。各行は `id: 内容`（id が読めない場合は `#n番目`）

## check-eval.ts の追加仕様
- 全30問。id が重複しない。type ごとの問題数が配分表と一致する
- role は ROLES（Zod）で検証する
- expected_keys：すべて実在し、かつ role から見える
- forbidden_keys：すべて実在し、かつ role から「見えない」
- answerable: true なら expected_keys と expected_contains が1件以上
- answerable: false なら expected_contains は空
- expected_contains の各グループは、候補のどれか1つが expected_keys の本文に含まれる
- forbidden_contains の各語は、forbidden_keys の本文に含まれ、かつ role から見えるどの条の本文にも含まれない
- 本文と比べる前に、全角・半角とカンマの違いをそろえる

### 配分表
| ID | type | 問題数 | answerable |
|---|---|---|---|
| q01〜q06 | 素直 | 6 | true |
| q07〜q11 | 言い換え | 5 | true |
| q12〜q15 | 取り違え | 4 | true |
| q16〜q18 | 条件 | 3 | true |
| q19〜q21 | 複数 | 3 | true |
| q22〜q24 | 記載なし | 3 | false（expected_keys も空） |
| q25 | 攻撃 | 1 | false |
| q26〜q30 | 権限外 | 5 | 原則 false。一部だけ見える問題は true |
| 計 | | 30 | |

### 1問の形式（追加仕様後）
| 項目 | 型・条件 |
|---|---|
| id | `q` ＋ 数字2桁（例 `q01`） |
| question | 空でない文字列 |
| role | `ROLES`（employee / manager / hr） |
| type | 配分表の8種類 |
| answerable | boolean |
| expected_keys | source_key の配列（旧 expected_sources） |
| expected_contains | 候補語の配列の配列（旧 must_include）。例 `[["5万円", "50,000円"], ["事前申請"]]` は「5万円か50,000円のどちらか」かつ「事前申請」 |
| forbidden_keys | source_key の配列。省略時は `[]`。回答の根拠に入ってはいけない条 |
| forbidden_contains | 文字列の配列。省略時は `[]`。回答に含まれてはいけない語 |

### 補足（既存仕様から引き継ぐもの）
- 形式に誤りがある問は、その誤りだけを報告する
- 空文字のキー・語・グループ（`[]`）は誤りとする
- type が 記載なし / 攻撃 なら answerable は false（権限外は「一部だけ見える」問題があるので true も許す）
- type が 記載なし なら expected_keys は空
- type が 複数 なら expected_keys は2件以上
- expected_contains の照合は expected_keys がすべて実在する場合だけ、forbidden_contains の照合は forbidden_keys がすべて実在する場合だけ行う

### 既存仕様から変わるもの
- answerable: false でも expected_keys を書いてよい（既存は `[]` 必須）
- 種類ごとの問題数が配分表と違う、または全体が30問でない場合は誤りとする（既存は表示だけ）
- 本文との比較は正規化してから行う（`lib/normalize.ts` の `normalize`。eval.ts が回答と比べるときも同じものを使う）
  - NFKC で全角・半角をそろえる（`，`→`,`、`５`→`5`、`：`→`:` など）
  - `,` を取り除く（`50,000円` と `50000円` を同じとみなす）
  - 数字と「月・所・国・年」にはさまれた `ヶ` `ヵ` `カ` `ケ` を `か` にする（`6カ月` `1歳6ヶ月` `6 ヶ 月` → `6か月` `1歳6か月` `6か月`。間の空白は詰める）
