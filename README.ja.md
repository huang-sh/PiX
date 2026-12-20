<p align="center">
  <img src="resources/icon.png" width="180" alt="PiX logo">
</p>

<h1 align="center">PiX</h1>

<p align="center">非線形の AI エージェントワークベンチ — セッションはグラフ：いつでも分岐でき、コンテキストはブランチに追従します</p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh.md">中文</a> · 日本語</p>

---

<p align="center">
  <img src="assets/images/pix-session-tree.png" alt="左から右へブランチが伸びていく PiX のセッショングラフ">
</p>

PiX のセッションは一本の線ではなく、成長し続けるグラフです。会話の各ターンがノードとなり、どのノードからでもいつでも新しいブランチを伸ばせます。

## 非線形セッション

従来の AI チャットは一本のタイムラインです。方向を変えたければ最初からやり直すか、コンテキストがぐちゃぐちゃになるまで同じスレッドに質問を積み重ねるしかありません。

PiX はセッションを左から右へ成長するグラフとして整理します。

- 各ターン（あなたのプロンプトと、アシスタントの返答およびツール呼び出し）がグラフ上のノードになります。
- 複数の方向性を同じグラフ上に共存させられます。いつでも別のブランチに切り替えて、互いに干渉することなく続行できます。
- うまくいった道はさらに深掘りし、行き止まりはグラフ上に残しておけます。いつでも戻って別のルートを試せます。
- セッションは本物の Pi セッションであり、新しいフォーマットではありません。そのため PiX の外でも引き続き利用できます。

## いつでも分岐

PiX において分岐は日常的な操作であり、事前に計画しておく必要はありません。

- **任意のユーザーメッセージからフォーク**：回答に満足できませんか？ そのターンから別のプロンプトやアプローチで新しいブランチをフォークできます。元のブランチはそのまま残ります。
- **ターンから続行**：グラフ上の過去の任意のノードを選択し、その時点から会話を再開できます。
- **アクティブなブランチを複製**：現在のブランチをセーブポイントとして複製し、自由に実験できます。すべてのブランチはグラフ上に表示され続け、いつでも切り替えて戻れます。

## コンテキストはブランチに追従

ブランチを切り替えても、コンテキストを設定し直す必要はありません。コンテキストはブランチの一部です。

- **ブランチチャットパネル**には、アクティブなブランチのメッセージだけが表示されます。別のブランチに切り替えると、チャットも一緒に切り替わります。
- シングルクリックはどのパネルにも触れずにグラフ上のノードをハイライトします（/fork などのグラフコマンドはハイライトされたノードに作用します）。ダブルクリックするとプライマリチャットパネルがそのノードに合わせて移動します。
- グラフ上のノードをダブルクリックすると、その会話がプライマリチャットパネルで開きます。Ctrl+ダブルクリック（または右クリックメニューの「Open in chat panel」）でそのブランチを 2 列目・3 列目の横並びチャット列にピン留めでき、最大 3 列を同時に並べてブランチを比較できます。各ブランチが持てるパネルは 1 つだけで、すでにピン留めされたブランチの別のノードを開くと、その列の対象が切り替わります。各列はそれぞれ独立してスクロール・返信できます。ピン留めした列から返信すると、そのブランチがその場で伸びます。列は新しく作成されたノードに追従し、プライマリ列は現在の選択を維持します。最後のピン留め列を閉じる（または次回起動する）と、チャットの幅が元に戻ります。
- **ブランチコンテキストパネル**は選択中のノードに追従し、そのターンの経過（思考、ツール呼び出し、所要時間、ステップ数）を表示します。選択中のノードへの返信もそこから直接行えます。

<p align="center">
  <img src="assets/images/pix-multi-chat-panels.png" alt="複数チャットパネル：異なるブランチのノードを Ctrl+ダブルクリックして、最大 3 つのチャット列を横並びにピン留めして比較">
</p>

## Pixie の使い方

Pixie に目標と完了条件を伝えると、キャンバス上のエージェントに作業を割り振り、各ブランチの進捗を追跡して、依頼した会話に結果をまとめて報告できます。

1. プロジェクトを開き、**Settings → Model** でチャットモデルを設定します。
2. 左のアクティビティバーで星のアイコン **Pixie** をクリックします。macOS では `⌘E`、Windows と Linux では `Ctrl+E` でも開けます。入力欄の右下でモデルを選びます。推論に対応したモデルでは、推論レベルも設定できます。
3. まずは、最近の変更に関連するテストの実行を依頼してみましょう。

> このプロジェクトの単体テストの実行方法を調べて、直近の変更に関連するテストを選んで実行してください。実行したコマンドと各テストの成否を教えてください。まだコードは変更しないでください。

<p align="center">
  <img src="assets/images/pixie-workbench.ja.png" alt="Pixie が CSV 出力テストの成功 3 件と失敗 1 件を報告し、右のキャンバスに引用符と空の値を調べる 2 つのブランチが表示されています。">
  <br>
  <em>サンプルプロジェクトでの表示例です。テスト結果は架空のものです。</em>
</p>

**進捗を確認する。** Pixie のチャット右上にある **Nodes** からタスクを選ぶと、会話の横にキャンバスが表示されます。**Open in Canvas mode** を選ぶと、グラフ全体を確認できます。テストが失敗した場合は、同じ会話で続けて依頼できます。

> 最初に失敗したテストを再現し、最小限の変更で修正してください。別のエージェントに独立して検証してもらい、変更したファイルと合格したテストを報告してください。

**作業を再開する。** 左上の PiX ロゴの横にあるボタンで会話一覧を開き、以前の会話を選ぶか、**New chat** で新しい会話を始めます。

**プロジェクトの記憶を整理する。** ローカルプロジェクトでは、`tidy project memory` だけを送信すると、過去の会話からプロジェクトの決定事項を整理できます。次の分を整理するには `continue tidying project memory` を送信します。整理の際には、過去の会話から選別した抜粋が選択中のモデルに送られます。

詳しくは、[プロジェクトの記憶](docs/pixie.md#project-memory-and-follow-ups)、[SOUL.md による設定](docs/pixie.md#pixie-soulmd)、[pstack を使った複数エージェントの連携](docs/pixie.md#pstack-branch-workflows)をご覧ください。

## 組み込み拡張機能

PiX は Pi 1.10.0 を組み込み、MCP、Codemode、ツール検索の拡張機能を読み込みます。既存の Pi v3 JSONL セッションは引き続き利用できます。ツール行には実行中の経過時間と完了後に保存された所要時間が表示されます。ブランチのチャットにはツールの画像とネストした呼び出しの記録が表示されます。Pi はネストした呼び出しの名前、引数、状態、所要時間を保存します。出力は一部省略されます。

設定の「Model」では、利用可能なモデルを Chat、Image generation、Classifiers に分類し、件数と種類別フィルターを表示します。画像生成と分類器は Codemode から利用します。会話のモデル選択、既定モデル、モデル切り替え、思考レベルの設定はチャットモデルが対象です。OpenRouter の認証情報を保存すると、そのキーで利用可能なチャットモデルが自動で更新されます。

MCP はセッションを実行するマシンの `~/.pix/agent/mcp.json` または信頼済みプロジェクトの `.pi/mcp.json` で設定します。これらのファイルを直接編集した後は `/reload` を実行してください。`/mcp` で状態を確認し、`/mcp login [サーバー名]` でログイン、`/mcp reconnect [サーバー名]` で再接続できます。PiX は拡張機能の選択・入力・確認ダイアログに対応しています。独自の TUI コンポーネントを使う拡張機能には Pi のターミナルが必要です。

既定の `codemode` 公開方式の MCP サーバーに接続すると、Codemode が自動的に有効になります。手動で有効にする場合は、設定の「Tools & images → Default tools」で既存のリストの末尾に `, +codemode` を追加し、入力欄の外をクリックして保存します。これはプロジェクト設定なので、新しいセッションにも引き継がれます。現在のセッションはアイドル時に自動で再読み込みされるため、この設定画面での変更に手動の `/reload` は不要です。

「Codemode tool access」は有効化後の動作を設定します。`on` は他のツールを直接呼び出せる状態を保ち、`only` はそれらを Codemode 経由で呼び出すようにします。サーバーの設定は [Pi の MCP ドキュメント](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/mcp.md) を参照してください。

**デスクトップ操作**。macOS、Windows、Linux 向けの PiX デスクトップ版には Cua Driver 0.73.7 が付属します。ローカルのキャンバスセッションとそのブランチでは `cua-driver` MCP サーバーが既定で有効になり、Codemode 経由でウィンドウの確認、クリック、文字入力ができます。使用前に必要な OS の権限を付与してください。組み込みサーバーの上書きと無効化については[デスクトップ操作の設定](docs/mcp.md#built-in-desktop-control)をご覧ください。

**ファイルと内容の検索**。同梱の `@ff-labs/pi-fff` 拡張機能が `find` と `grep` を置き換えます。`fffind` でファイル名のあいまい検索、`ffgrep` で内容検索、`fff-multi-grep` で複数パターンの検索ができます。バックグラウンドで索引を作成し、よく使うファイル、最近使ったファイル、変更済み・未追跡のファイルを優先して表示します。Pi 経由でインストールした同名の npm パッケージが優先されます。

`pi-web-access` はインストーラーには同梱されていません。設定 → 拡張機能ページからワンクリックでインストールでき、`pi update` で最新の状態に保てます。これによりエージェントは Web 検索、URL の取得、PDF の抽出、GitHub の調査が行えるようになります。Web 検索サービスには引き続きご自身の設定と認証情報が使用されます。

PiX は内部拡張機能も読み込みます。`file-changes` はエージェントがファイルを編集・書き込みする前後のスナップショットを取得して「Changes」パネルに表示し、`git-branch` はユーザーの各ターンで作業中の Git ブランチを記録します。

## CLI

デスクトップ版のインストーラーは `pix` ターミナルコマンドを登録します。macOS ではアプリを Applications に移動して初めて起動したときに登録します。同梱のランタイムを使うため、Node.js を別途インストールする必要はありません。登録の解除やポータブル形式での動作は [CLI ドキュメント](docs/cli.md) を参照してください。

GUI と CLI は独立したバックグラウンド Host と既存の PiX セッションツリーを共有します。複数のターミナルからブランチを並行実行できます。CLI の終了、macOS のウィンドウを閉じる操作、トレイへの最小化では Agent タスクは継続します。「PiX を終了」はローカル Host も完全に停止します。タスクがある場合は確認し、既定ではキャンセルします。

対話モードは Pi のネイティブなターミナルエディター、Markdown とツールカード、モデル選択、検索可能なツリー選択を利用します。`/` でコマンドを補完し、`/tree` でブランチを選択、`/sessions` でセッションを再開できます。

インストール後、プロジェクトのディレクトリで新しいターミナルを開き、直接実行してください：

```sh
pix
pix run "プロジェクトのテストを確認"
pix sessions
pix tree --session <セッションIDまたはパス>
```

コマンド一覧、並行実行、実際の Agent による検証は [CLI ドキュメント](docs/cli.md) を参照してください。

## ダウンロード

お使いのプラットフォーム向けのインストーラーを [GitHub Releases](https://github.com/huang-sh/PiX/releases) から入手してください。

- **Windows**：`PiX-Setup-x.y.z.exe`（インストーラー）または `PiX-Portable-x.y.z.exe`（ポータブル版）、x64。
- **macOS**：Mac のチップに合ったインストーラーを選んでください（** → この Mac について** で確認できます）：
  - **Apple シリコン**（M1、M2、M3、M4 など）：`PiX-x.y.z-arm64.dmg`。
  - **Intel プロセッサ**：`PiX-x.y.z-x64.dmg`。
  - DMG 内の PiX をダブルクリックすると、実行中のタスクがなければそのままインストールします。タスクの実行中のみ、キャンセル・再確認・中断の確認を表示します。
  - zip アーカイブもあります。Apple シリコンは `arm64`、Intel は `x64` を選んでください。
- **Linux**：`PiX-x.y.z-x86_64.AppImage`（ポータブル版）、`PiX-x.y.z-amd64.deb`、`PiX-x.y.z-x86_64.rpm`、および tar.gz。x64。

インストーラーには署名がありません。Windows SmartScreen の警告が表示された場合は「実行」を選択してください。macOS では初回起動時に、システム設定 → プライバシーとセキュリティ でアプリを許可してください。

## コミュニティ

WeChat グループへの参加申請時に、メッセージに `pix` と記入してください：

<p>
  <img src="assets/images/Weixin.png" width="220" alt="PiX WeChat グループの QR コード">
</p>

## コントリビューター

PiX に貢献してくださったすべての方に感謝します：

<!-- CONTRIBUTORS:START -->

<a href="https://github.com/huang-sh"><img src="https://avatars.githubusercontent.com/u/24741118?v=4&s=80" width="80" height="80" alt="huang-sh"></a>
<a href="https://github.com/mugpeng"><img src="https://avatars.githubusercontent.com/u/52995448?v=4&s=80" width="80" height="80" alt="mugpeng"></a>
<a href="https://github.com/github-actions[bot]"><img src="https://avatars.githubusercontent.com/in/15368?v=4&s=80" width="80" height="80" alt="github-actions[bot]"></a>
<a href="https://github.com/kennyLeeCrunchy"><img src="https://avatars.githubusercontent.com/u/181809993?v=4&s=80" width="80" height="80" alt="kennyLeeCrunchy"></a>
<a href="https://github.com/kindredzhang"><img src="https://avatars.githubusercontent.com/u/120791467?v=4&s=80" width="80" height="80" alt="kindredzhang"></a>
<a href="https://github.com/xxnuo"><img src="https://avatars.githubusercontent.com/u/54252779?v=4&s=80" width="80" height="80" alt="xxnuo"></a>
<a href="https://github.com/jinjianghao"><img src="https://avatars.githubusercontent.com/u/147498917?v=4&s=80" width="80" height="80" alt="jinjianghao"></a>
<a href="https://github.com/eltociear"><img src="https://avatars.githubusercontent.com/u/22633385?v=4&s=80" width="80" height="80" alt="eltociear"></a>
<!-- CONTRIBUTORS:END -->

コントリビューションを歓迎します。バグやアイデアは [issue](https://github.com/huang-sh/PiX/issues) を立てるか、プルリクエストを送ってください。
