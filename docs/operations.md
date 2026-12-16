# AI Bridge 安装与维护

## 查看当前服务

在安装源码目录运行以下命令。正式安装后也可在 App 的「运行概览」和「系统设置」检查状态。

```sh
current="$HOME/Library/Application Support/wecom-codex-bridge/config.json"
node dist/cli.js status --config "$current"
node dist/cli.js doctor --offline --config "$current"
```

离线检查核对配置、运行包和数据库能力，不能确认机器人凭据、实际模型对话或企微收件。请单独在自己获准使用的私聊验收。

| 位置 | 用途 |
| --- | --- |
| `~/Applications/AI Bridge.app` | 本机控制台 |
| `~/Library/LaunchAgents/com.openai.wecom-codex-bridge.plist` | 用户登录启动项 |
| `~/Library/Application Support/wecom-codex-bridge/` | 私有状态目录，权限 0700 |
| `config.json`、`credentials.json` | 位于状态目录，各为 0600。后者只包含 `botId` 和 `botSecret` |
| `bridge.sqlite`、`runtime/current/`、`deployment-backups/` | 会话数据库、在用服务、部署记录 |

<a id="upgrade"></a>
## 升级

只换 Codex CLI 时，在「Codex 与模型」检查更新或回退。自 4.2.8 起，如果切换时只有共享工具和技能正在后台检查，控制台会自动等待最多约一分钟，无需反复点击。等待期间仍可接收新消息。若有对话或文件正在处理，请等处理完成再试。更新成功后可在同一页核对当前版本和可回退版本。

服务版本升级时请先处理控制台草稿、确认没有在途对话和交付，保留原配置、CLI 选择、应用、运行快照及 SQLite 一致性备份。

4.2.10 改进的是日常配置应用和回滚。安装升级仍会检查未确认的交付。如果升级预览提示仍有任务、批次或交付待核对，请保留现场，记录版本和阻断项并联系维护者。请勿删除回执、数据库或锁文件。

使用新版的干净源码目录。以下流程适用于继续使用当前 V10 配置的安装。请核对版本和共享范围。跨授权结构升级需要另行核对。

```sh
current="$HOME/Library/Application Support/wecom-codex-bridge/config.json"
zsh install.command --check
node dist/cli.js doctor --offline --config "$current"
node scripts/codex-runtime-install-plan.mjs --release --config "$current"
```

确认每一步成功后，复制本次预览的 `previewDigest` 替换下一条命令的占位符。期间服务、配置或构建变化时需要重新预览。

```sh
node scripts/install-personal-service.mjs "$current" --release-upgrade="替换为本次预览摘要"
node dist/cli.js status --config "$current"
```

升级后核对 App 与服务版本一致、原配置修订和共享范围不变。App 草稿只在当前窗口内有效。控制台重新打开前应先应用或记录需要保留的草稿。

### 空闲时仍无法应用配置

在 4.2.10 的「系统设置 → 变更与回滚」中，前台页面每 10 秒刷新一次，也可手动同步。任务和最终文字发送均已结束、输入修订一致且没有待处理成品时，未确认的历史文字回执会保留，日常配置变更可继续。系统不会因此补发消息。真实在途任务、文件交付和状态读取失败仍会阻止应用，请根据页面提示核对。

确认应用时若只有后台共享能力检查在运行，系统会等待最多约一分钟。期间仍可接收消息。如有新工作进入或服务实例变化，本次应用会停止。请再次同步并核对变更。

<a id="retention"></a>
## 保留与回退

运行包按 npm 锁文件复制生产依赖和编译产物，必须包含 Python 文件处理器。升级预览、控制台和安装器核对同一套运行文件。开发目录仍需完整依赖来构建和测试。

- 服务和 App 联合部署完成后，按部署清单保留一套配对的旧服务、控制台和启动项。相同构建重复安装时保留原有回退组合。最近 10 条部署清单只记录安装结果，恢复前应核对实际文件和摘要。
- 配置历史仅保留上一次成功修改前的配置。若升级同时替换配置，整套恢复另用该次部署清单指定的原配置。CLI 保留在用包和上一包，成功更新并回读后才清理被替代的旧包。
- 手工建立 SQLite 一致性恢复点时，先验证新副本，再移走旧副本，保留一份。安装器不自动删除手工资料。回退程序时保留现库，不能用旧副本覆盖升级后产生的消息或回执。
- 升级中断或备份不匹配时先保留现场，确认恢复路径后再整理。不要按目录时间批量删除。

<a id="first-install"></a>
## 首次安装中断

### 已装服务，找不到 App

4.2.6 和 4.2.8 的 DMG 在服务安装后可能因注册工具路径错误而撤回控制台和桌面入口。此时旧版重试会显示「已有安装」或 `RUNNING`。锁文件只表示有运行记录，不能据此判断当前进程是否仍在运行。

1. 在访达按 `⌘⇧G`，输入 `~/Applications`。如果已经有 AI Bridge，可直接从这里打开。安装包检测到已有控制台时也可点击「在访达中显示」。
2. 找不到 App 时，退出旧安装器，打开 4.2.10 DMG 并点击「开始准备」。看到「已安装服务，缺少控制台」后核对服务版本，点击「仅补装控制台」。补装无需输入机器人凭据，也不会启动、停止或升级原服务。
3. 补装完成后点击「打开 AI Bridge」，在「运行概览」检查服务和企微连接。如果显示服务状态待核对，请先检查原服务。新装默认关闭私聊。

安装器仅在本机已提交的部署、配置、启动项和运行包都能匹配时，恢复对应的 4.2.6、4.2.8、4.2.9 或 4.2.10 控制台。安装器版本和恢复的控制台版本可以不同。补装不会更改原服务版本。若已提交服务但没有就绪记录，请保留现场，核对部署结果。切勿删除状态目录、数据库或锁文件。

从未安装服务且上次在下载 CLI 时中断的用户，可以沿用匹配的首次安装标记和配置继续准备。

### 其他提示

| 安装器提示的错误码 | 处理方法 |
| --- | --- |
| `DOWNLOAD`、`LOGIN` | 检查 GitHub 连接和当前 Mac 用户的 Codex 登录状态，再点「重试」。 |
| `INPUT`、`WRITE`、`SPACE`、`ACCESS` | 分别检查输入是否完整、状态目录是否可写、磁盘空间和当前用户的目录访问权限。恢复后重试。 |
| `STATE`、`CHANGED`、`CREDENTIAL_FILE` | 安装标记、配置或文件权限无法确认。退出其他安装窗口，核对状态目录的归属和权限，保留原文件。 |
| `ACCOUNT`、`APP_CONFLICT`、`EXISTING` | 用自己的 Mac 账号操作。检查个人应用程序目录中是否已有同名项目或控制台，已有安装按升级流程处理。 |
| `RUNNING`、`SERVICE_EXISTS`、`DATABASE` | 发现部分服务记录或会话数据，但没有足够信息安全补装。保留现有文件，按下方步骤核对服务和部署记录。 |
| `MISMATCH` | 现有版本、配置、启动项或运行文件与可用的控制台和部署记录不一致。不要覆盖原安装。 |
| `RECOVERY` | 检查是否还有其他管理操作，确认上次安装记录完整，按下方故障恢复步骤处理。 |
| `FILES`、`SERVICE`、`CONTROL` | 核对安装包校验值和磁盘空间。服务启动或控制台安装中断时，按下方故障恢复步骤处理。 |

向维护者反馈时只需提供安装器版本、出错步骤和错误码。请勿发送机器人凭据、配置文件或状态目录。

## 故障恢复

- 首次安装在下载 CLI 前后中断时，核对 GitHub 连接和磁盘空间。尚无应用、启动项、在用运行包或数据库时，若安装标记和原始配置仍匹配，可在原目录重试。提交前请核对机器人身份，提交后会保存本次输入的凭据。
- 已存在安装时不要重复运行首次安装。检查服务状态、企微连接和部署记录。若启动项使用的 Node 路径已失效，应先恢复 Node，再按升级流程更新路径。
- 若安装只完成服务切换，优先使用上方补装功能。手工恢复时先查状态目录下本次 `deployment-backups/<部署编号>/manifest.json`，核对 `service-ready`、运行版本、配置修订与本次构建均匹配后，才可用原构建和同一部署编号补装控制台。
- 遇到未确认的提交、启动或交付，保留现场并核对新写入和回执。不要覆盖现库、手动重放任务或重新发送回执不明的文件。
- 高级文件工具从 `~/.cache/codex-runtimes/codex-primary-runtime/dependencies/` 加载。缺少依赖时先在本机 Codex 中核对文件处理环境。普通系统 Python 不会自动代替这套运行时。

## 卸载

确认没有正在处理的消息，关闭控制台，执行 `npm run personal:uninstall`。它停用当前用户的启动项与 App，保留本机状态、凭据及交付数据。不要将这些目录一并分享。

## 源码验证

在干净源码目录执行 `npm ci` 和 `npm run release:check`。使用 Git 克隆时还可以执行 `npm run message:check`。两项检查均不要求启动第二个正式机器人。跳过的可选本机依赖测试应单独核对。

### 构建 macOS 安装包

在以上验证通过的干净 Apple 芯片 Mac 构建目录，准备已核验的官方 Node.js 22.24.0 Darwin arm64 解压目录和旧版安装包目录。后一个目录需包含 [4.2.6](https://github.com/HuangWua/ai-bridge/releases/tag/v4.2.6)、[4.2.8](https://github.com/HuangWua/ai-bridge/releases/tag/v4.2.8) 和 [4.2.9](https://github.com/HuangWua/ai-bridge/releases/tag/v4.2.9) 的原始 DMG。构建脚本核对文件摘要和签名，只提取对应控制台和配对资料。

```sh
node scripts/distribution/build.mjs "$PWD" "$NODE_ARM64_DIR" "$EMPTY_OUTPUT_DIR" "$PREVIOUS_DMG_DIR"
```
