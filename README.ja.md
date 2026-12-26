# Cadence

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Русский](README.ru.md)

Cadence は [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) を会話駆動のエンジニアリングワークフローにします。
`/cadence [目標]` を入力して方針を一度揃えれば、常駐 owner が検証して成果を届けます。
通常は 1 つの Engineer が同じ Pi セッションでテスト・実装・レビュー・修正を一貫して行い、独立したタスクは並列に実行できます。
ターミナルでも、任意の WebUI でも使えます。

## 仕組み

```mermaid
flowchart TD
    A["/cadence 目標"] --> B["プロジェクトを直接確認 / 読み取り専用リサーチ"]
    B --> C["未確定の選択肢を揃える（必要時）"]
    C --> D["Engineer：実装・テスト・レビュー・文書更新"]
    D --> E["Owner：テストとリポジトリゲートを検証"]
    E -->|"有界の継続フィードバック"| D
    E -->|"合格・worker 終了・候補不変"| I["検証済み結果を反映"]
```

```mermaid
flowchart LR
    T["Pi ターミナル"] <-->|"接続 / 切断"| O[("常駐 owner")]
    W["WebUI<br/>ボード · ブランチ · 割り込み"] <-->|"接続 / 切断"| O
    O --> X["worktree 内の worker"] --> Y["あなたのブランチ"]
    O -.-> K[".cadence/ 知識"]
```

## Cadence を使う理由

|                                    |                                                                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **ウィンドウを閉じても作業は続く** | クライアントは接続と切断だけ。owner は動き続けます。                                                                                     |
| **着手前は読み取り専用**           | 読み取り専用の調査と任意の設計選択を経て、不変の実行合意を確定します。                                                                   |
| **信頼できる結果**                 | 宣言されたテストとリポジトリゲートを実際の候補で実行します。                                                                             |
| **自力で完了**                     | Engineer が失敗を修正し、owner が最終結果を検証して未完了の作業を保存します。                                                            |
| **設計から高速**                   | 独立したタスクは各 worktree で並列に動きます。                                                                                           |
| **一つのフォルダで複数のタスク**   | 同じチェックアウトで複数タスクを同時に進められ、各タスクは開始ブランチへ自動統合し、未コミット変更も専用退避のうえで安全に引き継ぎます。 |
| **知識が積み上がる**               | 経路表から知識を読み、文書の変更も最終候補で検証します。                                                                                 |
| **見えて操作できる WebUI**         | タスクボード、経路の改訂、ブランチ、思考。返信中に割り込みや後送りも可能。                                                               |
| **一つの履歴**                     | ブラウザの会話はプロジェクトの Pi セッション。どちらでも続けられます。                                                                   |

> Cadence は信頼されたアシスタントであり、**サンドボックスではありません**。
> エージェントは承認された checkout / worktree でホストのツールを使います。
> 確認と復旧ができるコードで使ってください。

## インストール

Node `>=22.19.0` と、モデルプロバイダーにログイン済みの Pi が必要です。
Cadence は Pi のログインを再利用します。

```sh
npm install -g @abelxiaoxing/cadence
pi install "$(npm root -g)/@abelxiaoxing/cadence"
cadence server install   # 任意の WebUI と起動時サービス
```

`cadence server install` はプライベートリンク（`http://127.0.0.1:17423/?token=…`）を表示します。
トークンはワークスペースへのアクセスを許すため、リンクは公開しないでください。

## 使い方

### ブラウザ

1. 表示されたリンクを一度開きます（`cadence token-link --reveal` で再表示）。
2. ウェルカム画面で作業フォルダを選びます。
   デスクトップではメッセージ入力欄、モバイルではタイトルメニューからフォルダを切り替えられます。
3. `/cadence [目標]` を送り、必要なら設計の選択肢に答えて、ライブのワークフローカードと **Subagents** ドックで進捗を追います。
   画像は貼り付けやドロップで追加できます（[詳細](docs/conversation-mode.md#images-in-the-webui)）。

### ターミナル

信頼するプロジェクトの Pi 会話で `/cadence <目標>` を一度入力します。
目標が完了してもモードは維持されます。
`exit cadence` または `退出 Cadence` で終了しますが、承認済みの作業は取り消されません。
`/cadence-history [run-id]` は読み取り専用です。
タスク数や worker 数の上限設定はありません。
独立した作業は並行して進み、シェルのチェックはそのマシンが処理できる分だけ順番に実行されます。
詳細：[会話モード](docs/conversation-mode.md)、[履歴](docs/history.md)。

```sh
cadence project open /absolute/project   # プロジェクトごとに独立した owner・ポート・履歴
```

## サービス管理

```sh
cadence server status
cadence server restart     # アップグレードや .env / models.json の変更後
cadence server upgrade     # 取得・インストール・再起動。新版が起動しなければ戻す
cadence server stop
cadence server uninstall   # npm uninstall -g の前に
cadence status --verbose   # 詳細と最近の復旧履歴を表示（読み取り専用）
```

クラッシュや停電の後始末は不要です。
次回起動時に自動復旧します。
確認が必要な場合のみ、同じ操作の中でそのまま尋ねます。
[サービス管理](docs/service-management.md)、[リモートアクセス](docs/remote-access.md)を参照。

## 開発

Pi はローカル checkout やパック済み tarball も読み込めます。
絶対パスまたは相対パスを Pi の `packages` に追加するか、`pi -e ./cadence` を試してください。
Cadence は Pi 1.11.0 または互換の 1.x ホストを必要とします。
開発用のピンとテスト済みランタイムは、普遍的な互換性の約束ではありません。

```sh
bun install
bun run build
bun run verify
```

領域別のガイドは [.cadence/project.md](.cadence/project.md) と [AGENTS.md](AGENTS.md)。
`verify` が唯一の高速ゲートで、公式 Node ビルドと専用の一時ディレクトリが必要です（[検証](.cadence/knowledge/verification-and-builds.md)）。

## ライセンス

MIT。
同梱の改変、フォント、ベンダー部品は各ライセンスを保持します：[再利用と配布](docs/reuse-and-distribution.md)、[サードパーティ通知](THIRD_PARTY_NOTICES.md)。
