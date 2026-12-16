# AI Bridge

在企业微信里私聊 Codex，连续追问、查阅团队资料、处理表格并收取生成的文件。**只需维护者在一台 Mac 上安装，团队成员用企业微信就能提问。**

**[下载 AI Bridge 4.2.6 安装包（macOS · DMG · 86.6 MiB）](https://github.com/HuangWua/ai-bridge/releases/download/v4.2.6/AI-Bridge-4.2.6-macOS-arm64.dmg)** · [版本说明](https://github.com/HuangWua/ai-bridge/releases/tag/v4.2.6) · [SHA-256 校验文件](https://github.com/HuangWua/ai-bridge/releases/download/v4.2.6/SHA256SUMS.txt)

适用于 **Apple 芯片 Mac、macOS 14 及以上版本**，仅供首次安装。已内置机器人服务、控制台和 Node.js，无需编译。已有安装请看[升级与回退](docs/operations.md)。

[首次安装](#install) · [私聊用法](#chat) · [共享范围](#sharing) · [常见问题](#faq) · [从源码安装](#source)

<a id="install"></a>
## 首次安装

请预留至少 3 GB 空间，用当前 Mac 用户登录 Codex，确认能正常对话。在企微后台创建支持长连接的智能机器人，先仅对自己可见。请勿让多台设备同时连接同一个机器人。

> [!NOTE]
> 安装器采用本地签名，未经 Apple Developer ID 签名和公证。macOS 可能阻止打开。请核对下载来源和校验值，参阅 [Apple 的说明](https://support.apple.com/zh-cn/102445)，不要关闭系统安全防护。

1. **打开安装包。** 双击下载的 DMG，再双击「安装 AI Bridge」。点击「开始准备」，安装器会从 GitHub 下载并验证官方 Codex CLI。
2. **连接企微。** 在本机输入 Bot ID 和 Bot Secret，点击「安装并连接」。完成后点击「打开 AI Bridge」，即可推出磁盘映像。请勿将凭据发到聊天或 Issue。
3. **开启私聊。** 新装默认关闭私聊。在「运行概览」确认服务就绪后，前往「系统设置 → 企微与服务」开启「接收私聊消息」。
4. **应用设置。** 进入「系统设置 → 变更与回滚」，点击「生成变更清单」和「确认应用」，核对后选择「应用并执行健康检查」。

在企微私聊机器人，发送「记住这次测试的代号是蓝鲸」，收到回复后再问「刚才的代号是什么？」。能答出「蓝鲸」就说明收发和上下文续接都已跑通。

## 可以用它做什么

| 场景 | 在企微里试着这样说 |
| --- | --- |
| 整理资料 | 发一份会议纪要，再问「按负责人整理待办事项，没写截止日期的单独列出来。」 |
| 连续追问 | 接着说「把上面的待办改成一段可以发到项目群的通知。」 |
| 处理表格 | 发两份 Excel，再问「按订单号合并去重，按月汇总金额，生成带柱状图的 Excel 发给我。」 |
| 查阅团队资料 | 维护者共享手册后，问「按报销手册列出出差前要准备的材料，标明出处。」 |

机器人会在原私聊里逐步显示进展和回复。你可以中途补充条件，生成的文件也会发回这里。维护者选择可共享的技能（Skills）、只读工具（MCP）和目录，Codex 根据问题决定何时使用它们。

<a id="chat"></a>
## 在企微里使用

请维护者把你加入机器人的可见范围，然后在企业微信里找到机器人，**打开单聊**。直接发问题即可，默认沿用你当前的会话。其他成员有自己的会话和文件。

| 想做什么 | 发送内容 |
| --- | --- |
| 查看进度或停止处理 | `/status` 或 `/cancel` |
| 开始新话题 | `/new` |
| 找回之前的会话 | `/sessions`，再回复列表中的序号 |
| 选择之前上传的文件 | `/attachments`，再回复文件序号 |
| 查看生成的文件 | `/artifacts` |
| 查看帮助 | `/help` |

**只想处理附件时**，先上传或选择文件，再发送下面这条消息。本次对话及后续补充会在独立上下文中处理，不提供联网搜索、内部查询、共享技能或本机目录。

```text
/attachments only 按月份汇总订单金额，列出重复的订单号，生成 Excel 发给我。
```

<a id="sharing"></a>
## 按需开放团队能力

先用默认设置跑通私聊，再按团队需要调整「共享范围」。修改后同样要到「变更与回滚」应用。确认可共享的数据范围后，再到企微后台扩大可见成员范围。

> [!IMPORTANT]
> 会话和附件按成员隔离，但所有可见成员都能使用维护者共享的能力。只读工具可以查询上游账号有权读取的数据。共享目录包含子目录、隐藏文件和配置文件，建议单独准备团队资料目录。开启联网搜索后，检索词可能发往外部服务。

| 默认设置 | 初始值 |
| --- | --- |
| 附件与文件生成 | 开启。每次最多 5 个附件，单个 20 MiB，合计 50 MiB |
| 文件保留期 | 上传附件 7 天，生成文件 14 天 |
| 技能、业务工具、只读目录、联网搜索 | 均未开放 |
| 多人对话 | 同时处理 3 人，最多排队 5 次。同一成员按顺序处理，可在「Codex 与模型」把同时处理人数设为 1–8 人 |

<a id="faq"></a>
## 常见问题

**关掉控制台后还能用吗？** 可以。后台服务由当前用户的登录启动项管理。请保持该用户已登录、Mac 清醒且网络可用。

**能看到机器人，发消息却没有回复？** 先检查「运行概览」和「系统设置 → 上线检查」，确认已应用私聊开关、当前成员在可见范围内，且没有另一台设备连接同一机器人。

**聊天正常，为什么高级文件处理不可用？** 高级表格、图片和 PDF 处理依赖本机 Codex 文件工具环境中的 Python、Pandas、XlsxWriter、Pillow 和 pypdfium2。Office 预览另需配套 LibreOffice。从源码安装时，可以在源码目录运行 `zsh install.command --check` 查看缺失提示。

**怎样升级或卸载？** 单独更新 Codex CLI 可在「Codex 与模型」操作。升级 AI Bridge、回退或卸载请看[安装与维护手册](docs/operations.md)。不要把另一台机器的 App、状态目录或凭据复制过来。

<a id="source"></a>
## 从源码安装（可选）

使用 DMG 安装后无需再执行以下步骤。

<details>
<summary>展开查看 v4.2.6 源码下载、构建与安装步骤</summary>

**1. 准备构建环境和机器人**

| 需要准备 | 如何确认 |
| --- | --- |
| Apple 芯片 Mac | 在终端运行 `uname -m`，应显示 `arm64`。安装时不要使用 `sudo`。 |
| Xcode 命令行工具 | `xcrun --find swiftc` 应返回路径。缺少时运行 `xcode-select --install`。 |
| Node.js 和 npm | `node -v` 至少为 `v22.13.0`，`node -p process.arch` 应为 `arm64`，`npm -v` 能显示版本号。保持 Node 安装路径稳定，登录启动项会使用它。 |
| Codex | 在同一 macOS 用户下登录 Codex，先确认可以正常对话。安装时需要访问 npm 和 GitHub Releases。 |
| 企业微信智能机器人 | 创建支持长连接的机器人，准备好 Bot ID 和 Bot Secret。先只让自己可见，避免多台设备同时连接同一个机器人。 |

**2. 下载源码并检查构建**

[下载 v4.2.6 ZIP](https://github.com/HuangWua/ai-bridge/archive/refs/tags/v4.2.6.zip) 并解压。在终端输入 `cd`，按一下空格键，将解压后的文件夹拖入终端并按回车。

也可以用 Git 获取同一版本。两种方式任选一种。

```sh
git clone --depth 1 --branch v4.2.6 https://github.com/HuangWua/ai-bridge.git ai-bridge
cd ai-bridge
```

在源码目录运行检查。此时无需输入机器人凭据。

```sh
zsh install.command --check
```

看到「服务和控制台构建通过」即可继续。这一步会安装项目依赖、编译并验证本地签名，不会连接机器人或安装登录启动项。

**3. 安装服务和控制台**

在同一目录运行以下命令。

```sh
zsh install.command
```

按提示输入 `INSTALL`。脚本会准备并验证独立的 Codex CLI。随后依次输入 Bot ID 和 Bot Secret，每次按回车。输入时屏幕不会显示字符。请只在本机提示中输入凭据，不要把它们写进源码、聊天或 Issue。

安装完成后打开控制台。

```sh
open "$HOME/Applications/AI Bridge.app"
```

服务就绪后，按[首次安装](#install)的第 3、4 步开启私聊并应用设置。

</details>

---

[配置示例](config.example.json) · [安装脚本](install.command) · [机器人服务](src/) · [macOS 控制台](control-app/) · [反馈问题](https://github.com/HuangWua/ai-bridge/issues)
