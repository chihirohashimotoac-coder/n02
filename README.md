# n02 Checkout Arena

本アプリは、橋本千尋の企画・仕様設計・監修のもと、
AI支援を活用して開発された独立したダーツ練習アプリです。

本プロジェクトは、n01およびその原作者とは提携・関係のない
独立したプロジェクトです。

本リポジトリには、n01のソースコードおよび画像・CSS・JavaScript等の
制作物は含まれていません。

---

## ゲームモード

| モード | 内容 |
| --- | --- |
| 通常01 | 501 / 701 / 901 / 1101。ダブルアウト、Bust、Leg管理、COM対戦、ハンディキャップ、3DA等の統計 |
| チェックアウト練習 | ランダムな残り点数を2人で攻略。01エンジンを共有。勝利条件の既定は「なし（Legを継続）」 |
| ペンタスロン | 5種目の総合競技。JDA / n01・i-Pentathlon の2ルールセット、1人／2人プレイ対応 |
| PRACTICE | 練習メニューのハブ。COUNT-UP（8ラウンド・1人／2人・アワード判定）をプレイ可能。CRICKET COUNT-UP / EAGLE'S EYE は COMING SOON |

### 試合履歴

最後まで終えたゲームが端末内へ自動で記録されます（通常01・チェックアウト練習・ペンタスロン・
ペンタスロン個別練習・COUNT-UP・TOWER）。トップ画面の「履歴一覧」から新しい順の一覧を開けます。
カードを開くと、結果画面（閲覧専用・共有は可）と、Leg・種目ごとのラウンド表を表示します。
ラウンド表はゲーム中のスコアシートと同じく、スコア・残りの間にダーツ本数（3・6・9…）を並べます
（PC・タブレットでは表を横に並べます）。途中で終了したゲーム・勝敗の決まらないチェックアウト練習（Legを継続）は
記録しません。記録は個別・一括で削除でき（確認あり）、アプリ側の件数上限・自動削除はありません。
大会・リーグ機能（`tournament-poc/`）とは独立しています。

ペンタスロンで採用した各種目のルールと、その出典・未確定事項は
[`docs/pentathlon-rules.md`](docs/pentathlon-rules.md) に記載しています。

## 開発

```bash
npm install
npm run dev        # 開発サーバー
npm run verify     # lint + typecheck + unit test + build
npm run test       # Vitest（ドメインロジックの単体テスト）
npm run test:n01   # 01統計をn01(Web)の参照コードと照合（参照ファイルを取得してから実行）
npm run test:e2e   # Playwright（既存モードの回帰 + ペンタスロン通し）
npm run build      # 本番ビルド → リポジトリ直下へ配置
```

### 構成

```
src/
  domain/            ゲームロジック（UIから独立）
    darts.ts           1投単位のダーツ表現・チェックアウト判定
    x01Core.ts         01の共通処理（Bust / チェックアウト / 使用ダーツ数）
    x01Engine.ts       通常01・チェックアウト練習の対戦エンジン
    x01Stats.ts        通常01・チェックアウト練習のプレイ中統計（n01 Web版と同じ定義・読み取り専用）
    pentathlon/
      types.ts         Pentathlon共通型・DisciplineEngineインターフェース
      session.ts       Session Controller（種目進行・先攻計算・Undo）
      presets.ts       JDA / n01 のプリセット定義
      engines/         種目ごとの独立したGame Engine
    practice/
      countUp.ts       COUNT-UP（8ラウンド集計・PPR・アワード判定）。既存01とは完全に独立
  components/        画面
    matchHistory.ts    試合履歴の記録形式・一覧の要約・ラウンド表の組み立て・旧COUNT-UP履歴の移行
  components/history/ 試合履歴の一覧・詳細・ラウンド表・削除確認
  storage/           LocalStorage（既存キーと後方互換）・試合履歴（IndexedDB）
  share/             リザルト画像生成
web/                 Viteのエントリ（index.html・public）
```

ビルド成果物（`index.html` / `assets/` / `sw.js` / `manifest.webmanifest`）は
GitHub Pagesがリポジトリ直下を配信するため、`npm run build` で直下へ出力されます。
これらは生成物のため直接編集しないでください。

### LocalStorage

| キー | 用途 |
| --- | --- |
| `n02-current-v1` | 進行中の01／チェックアウト対戦 |
| `n02-history-v1` | Legごとの成績記録（引き続き書き込むが、画面には表示しない。旧「直近の成績」） |
| `n02-theme-v1` | テーマ設定 |
| `n02-pentathlon-v1` | 進行中のペンタスロン（既存キーとは独立） |
| `n02-practice-countup-history-v1` | COUNT-UPの完走履歴（最新10件・既存キーとは独立） |

### IndexedDB（試合履歴）

データベース `n02-match-history`。外部へは送信しません。

| ストア | 用途 |
| --- | --- |
| `summaries` | 一覧に出す要約（日時・モード・条件・選手名・結果）。終了日時の索引つき |
| `records` | 1試合の全記録（開いたときだけ読む） |
| `deleted` | 削除した試合のID。再記録・再移行で削除済みの試合を戻さないための印 |
| `meta` | 移行の済み印（`countup-migration-v1`） |

既存データの移行は、COUNT-UPの完走履歴（`n02-practice-countup-history-v1`）のうち
日時・人数・8ラウンドの得点がそろったものだけを、元のキーを変えずに一度だけ取り込みます。
`n02-history-v1` はLeg単位の集計でラウンドの記録を持たないため、移行しません。
