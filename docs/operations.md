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

## 升级

只换 Codex CLI 时，在「Codex 与模型」检查更新或回退。服务版本升级时请先处理控制台草稿、确认没有在途对话和交付，保留原配置、CLI 选择、应用、运行快照及 SQLite 一致性备份。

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

<a id="retention"></a>
## 保留与回退

运行包按 npm 锁文件复制生产依赖和编译产物，必须包含 Python 文件处理器。升级预览、控制台和安装器核对同一套运行文件。开发目录仍需完整依赖来构建和测试。

- 服务和 App 联合部署完成后，按部署清单保留一套配对的旧服务、控制台和启动项。相同构建重复安装时保留原有回退组合。最近 10 条部署清单只记录安装结果，恢复前应核对实际文件和摘要。
- 配置历史仅保留上一次成功修改前的配置。若升级同时替换配置，整套恢复另用该次部署清单指定的原配置。CLI 保留在用包和上一包，成功更新并回读后才清理被替代的旧包。
- 手工建立 SQLite 一致性恢复点时，先验证新副本，再移走旧副本，保留一份。安装器不自动删除手工资料。回退程序时保留现库，不能用旧副本覆盖升级后产生的消息或回执。
- 升级中断或备份不匹配时先保留现场，确认恢复路径后再整理。不要按目录时间批量删除。

## 故障恢复

- 首次安装在下载 CLI 前后中断时，核对 GitHub 连接和磁盘空间。尚无应用、启动项、在用运行包或数据库时，可在原目录重跑安装，已生成的配置和凭据文件会保留。
- 已存在安装时不要重复运行首次安装。检查服务状态、企微连接和部署记录。若启动项使用的 Node 路径已失效，应先恢复 Node，再按升级流程更新路径。
- 若安装只完成服务切换，先查状态目录下本次 `deployment-backups/<部署编号>/manifest.json`，核对 `service-ready`、运行版本、配置修订与本次构建均匹配后，才可用原构建和同一部署编号补装控制台。
- 遇到未确认的提交、启动或交付，保留现场并核对新写入和回执。不要覆盖现库、手动重放任务或重新发送回执不明的文件。
- 高级文件工具从 `~/.cache/codex-runtimes/codex-primary-runtime/dependencies/` 加载。缺少依赖时先在本机 Codex 中核对文件处理环境。普通系统 Python 不会自动代替这套运行时。

## 卸载

确认没有正在处理的消息，关闭控制台，执行 `npm run personal:uninstall`。它停用当前用户的启动项与 App，保留本机状态、凭据及交付数据。不要将这些目录一并分享。

## 源码验证

在干净源码目录执行 `npm ci` 和 `npm run release:check`。使用 Git 克隆时还可以执行 `npm run message:check`。两项检查均不要求启动第二个正式机器人。跳过的可选本机依赖测试应单独核对。
