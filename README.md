# Manga Downloader

電子書籍サイトからマンガをダウンロード・管理するセルフホスト型アプリケーション。

## 対応サイト

| プラグイン | サイト | 認証 | 備考 |
|-----------|--------|------|------|
| booklive | BookLive | メール/パスワード | binbエンジン |
| dmmbooks | DMMブックス | メール/パスワード・ブラウザ・Cookie | 6桁のワンタイムパスワードに対応 |
| cmoa | コミックシーモア | メール/パスワード | binbエンジン |
| piccoma | ピッコマ | メール/パスワード | タイル復号 |
| kindle | Amazon Kindle | ブラウザログイン / Cookie | Canvas キャプチャ |
| momonga | momon:GA | 不要 | |
| nhentai | nhentai | 不要 | |

### DMMブックスの追加認証

設定画面でメールアドレスとパスワードを使ってログインすると、DMMから追加認証を求められた場合に入力画面が開きます。
6桁のワンタイムパスワードを入力して「DMMにログイン」を押してください。
アプリの入力待ち時間は10分です。コードが無効になった場合はログインからやり直してください。

### Kindleの作品追加

設定画面でKindleアカウントにログインした後、画面下部に商品・シリーズページのURL
（`https://www.amazon.co.jp/dp/ASIN`）を入力してください。
マンガのビューアURL（`https://read.amazon.co.jp/manga/ASIN`、
`https://read.amazon.co.jp/kindle-library/manga-wr/ASIN`）にも対応しています。
本棚のトップページやAmazonの短縮URLは作品を特定できないため、そのままでは追加できません。

作品・巻情報は商品／シリーズページから取得します。旧Kindleライブラリが新しい「本棚」に
移行していても追加できます。旧ライブラリの情報が取得できない場合、小説などを除外する
事前判定は利用できません。ダウンロード対応は引き続きマンガのビューアに限られます。
CAPTCHAや再ログインが必要な場合は、表示された案内に従ってから再試行してください。

## 技術スタック

- **バックエンド**: TypeScript + Fastify + Drizzle ORM + SQLite
- **フロントエンド**: React Native (Expo) — Web / iOS / Android 対応
- **ブラウザ自動化**: Puppeteer (ダウンロード・ビューワー操作)
- **画像処理**: Sharp (ストリップ結合・リサイズ)

## 主な機能

- **ライブラリ管理** — URLを貼るだけでタイトル追加、メタデータ自動取得
- **巻の可用性チェック** — 購入済み・無料キャンペーン・待てば無料を自動判定
- **ダウンロードキュー** — 異なるプロバイダのダウンロードを並行して実行し、進捗を表示します。同じプロバイダや同じ保存先のジョブは1件ずつ処理します。
- **セッション自動復旧** — credentials認証のプラグインは期限切れ時に自動再ログイン
- **パステンプレート** — `{title}/{volume:3}` のようなDSLで出力パスをカスタマイズ
- **タグルール** — ジャンルの表示/非表示/マッピングを設定
- **ZIP出力** — ページ順を保持したZIPアーカイブで保存

## セットアップ

### Docker (推奨)

```bash
# 全体起動（backend + frontend）
./scripts/start.sh

# バックエンドのみ
docker compose up -d backend

# フロントエンドのみ
docker compose up -d frontend

# 停止
./scripts/stop.sh
```

`./scripts/start.sh` は起動に成功すると Web UI の URL を表示します。公開ポートは Docker Compose から取得するため、`.env` の `FRONTEND_PORT` を変更した場合も変更後のポートが表示されます。

| デフォルトの URL | 用途 |
|-----|------|
| `http://localhost:3000` | バックエンド API |
| `http://localhost:8080` | フロントエンド Web UI |

ポートは `.env` で変更可能です（`.env.example` 参照）。

#### ダウンロードの並列数

「設定」→「ダウンロード設定」→「異なるプロバイダで並列ダウンロード」で切り替え、保存します。
初期値はオンで、KindleとBookLiveのようにプロバイダが異なれば各1件を同時に処理します。
オフにしても実行中のダウンロードは中断せず、すべて完了した後は全体で1件ずつ処理します。

設定APIで `download.concurrency` に正の整数を指定すると、全プロバイダを合わせた同時実行数も制限できます。
初期値の `0` は全体の上限なし、`1` は全体で1件ずつです。上限が `1` の場合は画面でオフと表示し、オンにして保存すると `0` に戻ります。

#### データ永続化

`./backend/data/` がコンテナの `/app/data` にバインドマウントされます。ローカル開発時と同じディレクトリを共有します。

```
backend/data/
  db/          # SQLite データベース
  cookies/     # セッション cookie
  downloads/   # ダウンロード済みファイル
```

#### BookLiveの画像結合を調べる

通常は無効です。Dockerでは以下のコマンドで起動し、Web UIから対象の巻をダウンロードします。

```bash
BOOKLIVE_DEBUG_STRIPS=1 docker compose up -d --build
```

ローカル開発では `backend` で `BOOKLIVE_DEBUG_STRIPS=1 pnpm dev` を実行します。

`backend/data/booklive-debug/job_<ジョブID>_<識別子>/page_001/` などに、結合前の画像と
`layout.json` が残ります。各画像の `top` と `left` はページ左上からの距離、
`width` と `height` は表示サイズです（すべてCSSピクセル）。
`sourceWidth` と `sourceHeight` は元画像のピクセル数です。取得できなかった画像は `file: null` になります。

有効な間はBookLiveの全巻が対象です。ダウンロード完了後に
`BOOKLIVE_DEBUG_STRIPS=0 docker compose up -d backend` で無効にできます。
記録したデータは通常のZIPには含まれず、自動削除されません。

#### Kindleの上下の黒帯を除去する

「設定」→「ダウンロード設定」で切り替えられます（初期値はオン）。変更を保存すると次のダウンロードから反映されます。
オンの場合、全ページを一時的にPNGで保存し、全ページの上下端に共通する完全な黒の行数を調べます。
上下それぞれから巻全体で同じ行数を除去します。共通幅が2行未満、または最も短いページの高さの10%を超える場合は除去しません。
元の高さの差は維持し、余白の追加や拡大縮小は行いません。

#### Kindleの上下の黒帯を調べる

通常は無効です。Dockerでは `KINDLE_DEBUG_PAGES=1 docker compose up -d --build backend`、
ローカルでは `backend` で `KINDLE_DEBUG_PAGES=1 pnpm dev` を実行し、対象の巻を再ダウンロードします。

`backend/data/kindle-debug/job_<ジョブID>_<識別子>/page_001/` などの `layout.json` に
表示位置・サイズ（CSSピクセル）と、黒帯除去・JPEG変換前後の画像サイズ・上下端から連続する透明行と黒い行の数を記録します。
各行の99%以上が透明（αが8以下）または黒（αが247以上かつRGB各値が16以下）ならその行を数えます。
先頭5ページと、JPEGで初めて黒い行を検出したページには `canvas.png` と `output.jpg` も保存します。

有効な間はKindleの全巻が対象です。記録はZIPに含まれず、自動削除されません。
調査後は `KINDLE_DEBUG_PAGES=0 docker compose up -d backend` で無効にできます。

#### フロントエンドからバックエンドへの接続

フロントエンドの設定画面でサーバーURLを指定します。

- 同一マシンで起動: `http://localhost:3000`
- 別マシンのバックエンド: `http://<host>:<port>`

#### マルチアーキテクチャ

`linux/amd64` と `linux/arm64` に対応しています。ローカルではネイティブアーキで自動ビルドされます。

### ローカル開発

#### 必要なもの

- Node.js 20+
- pnpm

#### バックエンド

```bash
cd backend
pnpm install
pnpm dev
```

APIサーバーが `http://localhost:3000` で起動します。

#### フロントエンド

```bash
cd frontend
pnpm install
pnpm web      # ブラウザで開く場合
pnpm start    # Expo Dev Server
```

## プロジェクト構成

```
backend/
  src/
    api/          # REST APIルート
    db/           # スキーマ定義・マイグレーション
    plugins/      # サイト別プラグイン
      binb/       # BookLive/cmoa共有エンジン
      booklive/
      cmoa/
      piccoma/
      kindle/
      momonga/
      nhentai/
    queue/        # ジョブキュー・ワーカー
    storage/      # ファイル管理・パステンプレート
    tags/         # タグルールシステム
  data/           # SQLite DB・Cookie・ダウンロードファイル

frontend/
  app/            # Expo Router (ファイルベースルーティング)
    (tabs)/       # ライブラリ・タグ・ジョブ・設定
    library/      # タイトル詳細
  src/
    api/          # バックエンドAPIクライアント
    components/   # 共通UIコンポーネント
    theme.ts      # デザイントークン
```

## Discord 連携（オプション）

BOTをサーバーに招待し、設定画面で Bot Token と Channel ID を入力すると以下の機能が使えます：

- チャンネルにURLを貼るだけでライブラリに追加
- スラッシュコマンドでキュー操作
- ダウンロード完了・失敗の通知

**[BOTを招待する](https://discord.com/oauth2/authorize?client_id=1485246396209696909&permissions=76864&integration_type=0&scope=bot+applications.commands)**

## ライセンス

個人利用を目的としたプロジェクトです。
