<p align="center">
  <img src="resources/icon.png" width="180" alt="PiX logo">
</p>

<h1 align="center">PiX</h1>

<p align="center">非线性的 AI Agent 工作台 —— 会话是一张图，随时分叉，上下文跟随分支</p>

<p align="center"><a href="README.md">English</a> · 中文 · <a href="README.ja.md">日本語</a></p>

---

<p align="center">
  <img src="assets/images/pix-session-tree.png" alt="PiX 会话图：从左到右生长的分支结构">
</p>

PiX 的会话不是一条线，而是一张会生长的图：每一轮对话都是图上的一个节点，任何一个节点都可以随时长出新分支。

## 非线性会话

传统的 AI 对话是一条单线时间轴：想换一个方向，要么推倒重来，要么在原对话里继续追问、让上下文越来越混乱。

PiX 把会话组织成一张从左到右生长的图：

- 每一轮对话（你的提问 + 助手的回复与工具调用）是图上的一个节点。
- 多个探索方向可以并存于同一张图上，随时切换分支继续推进，互不干扰。
- 哪条路径走通了就继续深入，走不通的分支留在图上，随时可以回来换条路再试。
- 会话就是真实的 Pi 会话，不发明新格式，离开 PiX 也能继续使用。

## 随时创建分支

分支是 PiX 的日常动作，而不是需要预先规划的操作：

- **从任意一条用户消息分叉**（Fork）：对某一轮的答案不满意，直接从那里分出一条新分支换个问法或换个方案，原分支完好无损。
- **从此轮继续**：在图上点选任意历史节点，从那一刻接着聊。
- **克隆当前分支**：想做存档点时，克隆一份当前分支再放手尝试。每一个分支都在图中留存显示，随时切换。

## 上下文跟随分支

切分支的时候，你不需要"重新配置上下文"——上下文本来就是分支的一部分：

- **分支聊天面板**只显示当前活跃分支上的消息。切到另一个分支，聊天记录立刻跟着切换。
- 单击节点只在图上高亮选中，不改变任何面板内容（图上的命令，如 /fork，作用于高亮的节点）；双击节点，主聊天面板对齐到那个节点。
- 双击图上的节点，在主面板打开该节点的对话；Ctrl+双击（或右键菜单"在聊天面板中打开"）则把该分支固定到并排的第二、三个聊天列，最多同时显示 3 列，方便对比不同分支。同一条分支只保留一个面板，后打开的节点会替换该分支已有的面板。每列都能独立滚动、独立回复。在固定列里发送回复，该列会跟随新节点继续显示这条分支的对话，主面板不受影响；关闭全部固定列（或下次启动）后，聊天区宽度自动还原。
- **分支上下文面板**跟随选中的节点，展示该轮的工作过程：思考过程、工具调用、耗时与步骤数，也可以直接在这里对选中节点发起回复。

<p align="center">
  <img src="assets/images/pix-multi-chat-panels.png" alt="多 chat panel：Ctrl+双击不同分支的节点，并排固定最多 3 个聊天列对比对话">
</p>

## 用 Pixie 完成任务

把目标和验收条件告诉 Pixie（精灵），它可以把工作分给画布上的智能体，跟踪各分支的进度，再把结果汇总到原对话。

1. 打开项目，在「设置 → 模型」中配置对话模型。
2. 点击左侧活动栏的 **Pixie** 星光图标，也可以用快捷键 `⌘E`（macOS）或 `Ctrl+E`（Windows / Linux）。在输入框右下方选择模型。如果模型支持推理，还可以设置思考级别。
3. 试着让 Pixie 检查最近的改动。

> 找出这个项目的单元测试入口，挑选并运行与最近改动相关的测试。列出实际执行的命令、通过和失败的用例。先不要改代码。

<p align="center">
  <img src="assets/images/pixie-workbench.zh.png" alt="Pixie 汇总 CSV 导出测试结果，3 项通过、1 项失败。右侧画布展示引号转义和空值处理两个分支。">
  <br>
  <em>示例项目，图中的测试结果为模拟数据。</em>
</p>

**查看进度。** 点击 Pixie 聊天区右上角的「节点」，选择任务即可在旁边预览对应的画布。点击「在画布模式中打开」可以查看完整的会话图。如果有测试失败，可以回到原对话继续追问。

> 复现第一个失败用例，做最小修复。再让另一个智能体独立验证，列出改动的文件和通过的测试。

**接着上次的工作。** 点击左上角 PiX 标志旁的按钮，展开会话列表，选择历史对话或点击「新对话」。

**整理项目记忆。** 在本地项目中，单独发送 `整理一下项目记忆`，可让 Pixie 从历史对话中提取项目决策。发送 `继续整理项目记忆` 可处理下一批。整理时，当前模型会收到筛选后的历史片段。

[项目记忆](docs/pixie.md#project-memory-and-follow-ups) · [用 SOUL.md 设置偏好](docs/pixie.md#pixie-soulmd) · [用 pstack 协调多个智能体](docs/pixie.md#pstack-branch-workflows)

## 内置扩展

PiX 使用 Pi 1.10.0，并加载其 MCP、Codemode 和工具搜索扩展。已有 Pi v3 JSONL 会话可继续使用。工具行会显示运行中的实时耗时和完成后保存的耗时。分支聊天会显示工具图片和嵌套调用记录。Pi 保存嵌套调用的名称、参数、状态和耗时，部分调用的输出会省略。

设置 → 模型按「对话 / 图像生成 / 分类器」展示可用模型，并提供数量统计和类别筛选。图像与分类器模型通过 Codemode 调用；只有对话模型会出现在会话选择器中，并支持默认模型、轮换和思考级别设置。保存 OpenRouter 登录信息后，会自动刷新该凭据可用的聊天模型。

在会话所在主机的 `~/.pix/agent/mcp.json` 或已信任项目的 `.pi/mcp.json` 中配置 MCP。直接编辑这些文件后，运行 `/reload`，再用 `/mcp` 查看状态、`/mcp login [服务器名]` 登录、`/mcp reconnect [服务器名]` 重连。PiX 支持扩展的选择、输入和确认弹窗；依赖自定义 TUI 组件的扩展仍需在 Pi 终端中使用。

连接采用默认 `codemode` 暴露方式的 MCP 服务器时，会自动启用 Codemode。手动启用时，在设置 → 工具与图片 → 默认工具的现有列表末尾追加 `, +codemode`，点击输入框外保存。这是项目设置，只需配置一次；新会话自动沿用，当前会话会在空闲时自动重载。在设置页这样修改时，无需手动 `/reload`。

「Codemode 工具调用方式」控制启用后的行为。`on`（与其他工具并用）保留直接工具调用，`only`（仅通过 Codemode 调用）让模型通过 Codemode 调用这些工具。服务器配置见 [Pi MCP 文档](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/mcp.md)。

**桌面操控**。PiX 的 macOS、Windows 和 Linux 桌面版内置 Cua Driver 0.73.7。本地画布会话及其分支默认启用 `cua-driver` MCP 服务，通过 Codemode 查看窗口、点击和输入。使用前请授予所需的系统权限。如何覆盖或禁用内置服务，见[桌面操控设置](docs/mcp.md#built-in-desktop-control)。

**文件与内容搜索**。内置的 `@ff-labs/pi-fff` 扩展替换了 `find` 和 `grep`。用 `fffind` 模糊搜索文件名、`ffgrep` 搜索内容、`fff-multi-grep` 搜索多个模式。扩展在后台建立索引，优先显示常用、最近使用、已修改和未跟踪的文件。通过 Pi 安装的同名 npm 包优先。

`pi-web-access` 不随安装包分发：在设置 → 扩展页可一键安装到用户配置，之后通过 `pi update` 独立更新。它为智能体提供网页搜索、URL 抓取、PDF 抽取与 GitHub 研究能力；网页搜索服务仍使用你自己的配置与凭据。

此外，PiX 还加载内部扩展：`file-changes` 在智能体编辑、写入文件前后拍快照，为"变更"面板提供数据；`git-branch` 为每轮用户输入记录当时所在的 Git 分支。

## CLI

桌面安装版会注册 `pix` 终端命令（macOS 在移入 Applications 后首次启动时注册）；桌面 CLI 使用应用自带运行时，无需另装 Node.js。注册、卸载及便携格式的区别见 [CLI 文档](docs/cli.md)。

GUI 与 CLI 共享同一个独立后台 Host 和现有 PiX 会话树，可在多个终端同时运行分支任务。退出 CLI、关闭 macOS 窗口或最小化到托盘后，已接受的 Agent 任务继续执行。“退出 PiX”会完整停止本机后台；有任务时先确认，默认取消。

交互模式复用 Pi 原生终端编辑器、Markdown 与工具卡片、模型选择器和可搜索的会话树。输入 `/` 补全命令、`/tree` 选择分支、`/sessions` 恢复会话。

安装后，在项目目录打开新的终端，直接运行：

```sh
pix
pix run "检查项目中的测试"
pix sessions
pix tree --session <会话ID或路径>
```

完整命令、并发语义和真实 Agent 测试见 [CLI 文档](docs/cli.md)。

## 下载

从 [GitHub Releases](https://github.com/huang-sh/PiX/releases) 下载对应平台的安装包：

- **Windows**：`PiX-Setup-x.y.z.exe`（安装版）或 `PiX-Portable-x.y.z.exe`（免安装便携版），x64。
- **macOS**：根据 Mac 的芯片选择安装包（点击 ** → 关于本机** 查看）：
  - **Apple 芯片**（M1、M2、M3、M4 等）：`PiX-x.y.z-arm64.dmg`。
  - **Intel 处理器**：`PiX-x.y.z-x64.dmg`。
  - 打开 DMG 后双击 PiX；无任务时直接安装，仅在任务仍在进行时提供取消、重新检查及确认终止后安装。
  - 另提供 zip 包，同样按芯片选择：Apple 芯片选 `arm64`，Intel 选 `x64`。
- **Linux**：`PiX-x.y.z-x86_64.AppImage`（免安装）、`PiX-x.y.z-amd64.deb`、`PiX-x.y.z-x86_64.rpm`，另提供 tar.gz，x64。

安装包未签名：Windows SmartScreen 提示时选择"仍要运行"；macOS 首次打开需在 系统设置 → 隐私与安全性 中允许。

## 交流群

扫码加入微信交流群，请备注 `pix`：

<p>
  <img src="assets/images/Weixin.png" width="220" alt="PiX 微信交流群二维码">
</p>

## 贡献者

感谢所有为 PiX 做出贡献的人：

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

欢迎参与：问题反馈和功能建议请开 [issue](https://github.com/huang-sh/PiX/issues)；修 bug 或加功能请提交 Pull Request。
