# Cadence

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Русский](README.ru.md)

Cadence 把 [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 变成对话驱动的工程工作流：输入 `/cadence [目标]`，一次对齐预期结果，之后由常驻 owner 验证并交付成果。
默认由单个 Engineer 在同一 Pi 会话内连续完成测试、实现、自审与修正；互不依赖的子任务也可并行执行。
可在终端使用，也可使用可选的 WebUI。

## 工作方式

```mermaid
flowchart TD
    A["/cadence 目标"] --> B["直接读取项目 / 只读研究"]
    B --> C["对齐未决选项（如有）"]
    C --> D["Engineer：实现、测试、自审与文档更新"]
    D --> E["Owner：验证测试与仓库门禁"]
    E -->|"有界热反馈"| D
    E -->|"验证通过、worker 关闭、候选未变"| I["交付已验证结果"]
```

```mermaid
flowchart LR
    T["Pi 终端"] <-->|"连接 / 断开"| O[("常驻 owner")]
    W["WebUI<br/>看板 · 分支 · 插话"] <-->|"连接 / 断开"| O
    O --> X["worktree 中的 worker"] --> Y["你的分支"]
    O -.-> K[".cadence/ 知识库"]
```

## 为什么选择 Cadence

|                            |                                                                                                      |
| -------------------------- | ---------------------------------------------------------------------------------------------------- |
| **工作不随窗口结束**       | 客户端只是连接和断开，owner 持续运行。                                                               |
| **交付前保持只读**         | 先直接调查和可选设计对齐，再绑定一份不可变的执行契约。                                               |
| **结果可信**               | owner 在实际候选上运行声明的测试和仓库门禁。                                                         |
| **自己做完**               | Engineer 自行修正失败；owner 验证最终结果并保留未完成现场。                                          |
| **天生更快**               | 互不依赖的任务在各自的 worktree 中并行。                                                             |
| **同一目录，任意多个任务** | 同一个检出目录里可同时开任意多个任务；每个任务各自合回出发分支，先私有备份再安全结转你的未提交改动。 |
| **知识持续积累**           | 按路由读取知识，文档更新随最终候选一同验证。                                                         |
| **看得见也能插话的 WebUI** | 任务看板、路线修订、分支、思考块；回复进行中可插队或排队发消息。                                     |
| **一份历史**               | 浏览器对话就是项目的 Pi 会话，两边都能继续。                                                         |

> Cadence 是受信任的助手，**不是沙箱**：它的代理在获批的 checkout 或 worktree 中使用宿主工具。
> 请只在你能审阅和恢复的代码上使用。

## 安装

需要 Node `>=22.19.0`，以及已登录模型提供商的 Pi；Cadence 复用 Pi 的登录。

```sh
npm install -g @abelxiaoxing/cadence
pi install "$(npm root -g)/@abelxiaoxing/cadence"
cadence server install   # 可选的 WebUI 与开机服务
```

`cadence server install` 会打印私有链接（`http://127.0.0.1:17423/?token=…`）。
令牌可访问你的工作区，请妥善保管链接。

## 使用

### 浏览器

1. 打开普通地址（例如 `http://127.0.0.1:17423`）并输入访问口令。
   同一浏览器、同一地址、令牌未变且 Cookie 有效时，最长一年内无需重新输入，重启服务后也继续有效。
   原有私有链接仍可使用（`cadence token-link --reveal` 可再次打印）。
2. 在欢迎页选择工作文件夹。
   桌面端可在输入框切换文件夹，移动端可在标题菜单切换。
3. 发送 `/cadence [目标]`，回答澄清设计问题，并在实时工作流卡片与 **Subagents** 面板中跟进。
   图片可粘贴或拖入（[详情](docs/conversation-mode.md#images-in-the-webui)）。

### 终端

在受信任项目的 Pi 对话里输入一次 `/cadence <目标>`；目标完成后模式仍保持开启。
`exit cadence` 或 `退出 Cadence` 退出模式，不会取消已接受的工作。
`/cadence-history [run-id]` 为只读。
没有任务数或 worker 数上限需要设置：互不依赖的工作并行执行，shell 检查按本机当下的承载能力排队。
详情：[对话模式](docs/conversation-mode.md)、[历史](docs/history.md)。

```sh
cadence project open /absolute/project   # 每个项目独立的 owner、端口与历史
```

## 管理服务

```sh
cadence server status
cadence server restart     # 升级或修改 .env / models.json 之后
cadence server upgrade     # 下载、安装、重启；新版本无法启动则回退
cadence server stop
cadence server uninstall   # 在 npm uninstall -g 之前
cadence status --verbose   # 只读查看详细状态和最近的恢复记录
```

崩溃或断电后，下次启动会自动恢复。
只有需要你授权时，Cadence 才会在当前操作中询问。
见[服务管理](docs/service-management.md)与[远程访问](docs/remote-access.md)。

## 开发

Pi 也可加载本地检出或打包的 tarball：把它的绝对或相对路径加入 Pi 的 `packages`，或试用 `pi -e ./cadence`。
Cadence 需要 Pi 1.11.0 或兼容的 1.x 宿主；开发固定版本和测试过的运行时不是通用兼容性承诺。

```sh
bun install
bun run build
bun run verify
```

按领域划分的说明见 [.cadence/project.md](.cadence/project.md) 与 [AGENTS.md](AGENTS.md)。
`verify` 是唯一的快速门禁，`build` 与 `verify` 均需要官方 Node 构建和私有临时目录（[验证](.cadence/knowledge/verification-and-builds.md)）。

## 许可证

MIT。
随附的改编、字体和第三方组件保留各自的许可证：[复用与分发](docs/reuse-and-distribution.md)、[第三方声明](THIRD_PARTY_NOTICES.md)。
