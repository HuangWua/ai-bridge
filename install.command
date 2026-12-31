#!/bin/zsh -f
# First install for a single macOS user. Never replace a running installation.
emulate -LR zsh
set -euo pipefail
umask 077
cd "${0:A:h}"
fail_install() { print -u2 -r -- "$1"; exit 1; }
[[ $# == 0 || ( $# == 1 && "$1" == --check ) ]] || fail_install "用法为 zsh install.command [--check]"
[[ $EUID != 0 ]] || fail_install "请用自己的 macOS 账号运行，无需 sudo。"
[[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || fail_install "需要 Apple 芯片 Mac 和原生 arm64 终端。"
command -v node >/dev/null && command -v npm >/dev/null || fail_install "请先安装 arm64 版 Node.js 和 npm。"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(process.arch==="arm64" && (a>22 || a===22 && b>=13) ? 0 : 1)' || fail_install "需要 arm64 版 Node.js 22.13 或更高版本。"
xcrun --find swiftc >/dev/null || fail_install "请运行 xcode-select --install，装好后再试。"

state="$HOME/Library/Application Support/wecom-codex-bridge"
config="$state/config.json"
credentials="$state/credentials.json"
if [[ ${1:-} != --check ]]; then
  for item in "$HOME/Applications/AI Bridge.app" "$HOME/Library/LaunchAgents/com.openai.wecom-codex-bridge.plist" "$state/runtime/current" "$state/bridge.sqlite"; do
    [[ ! -e $item && ! -L $item ]] || fail_install "本机有现有安装或数据。已停止，请按 docs/operations.md 的升级步骤操作。"
  done
  [[ -t 0 ]] || fail_install "请在 Mac 终端交互安装。只检查构建可加 --check。"
  print '将准备独立的 Codex CLI，安装控制台和登录启动项，连接你自己的企微机器人。'
  print '请先登录本机 Codex，确认该机器人未被其他服务占用。私聊接收默认关闭。'
  read -r 'confirm?确认安装请输入 INSTALL，其他输入退出 > '
  [[ $confirm == INSTALL ]] || exit 0
fi

npm ci --no-audit --no-fund
npm run build
cmp src/compute/file-tools.py dist/compute/file-tools.py
node --input-type=module - <<'JS'
import { inspectFileEnvironment } from "./dist/compute/file-environment.js";
const report = await inspectFileEnvironment().catch(() => null);
if (!report) console.log("文件环境暂未核实。可继续安装，稍后在系统设置的上线检查中重试。");
else {
  console.log("可用　" + report.available.join("、"));
  if (report.limited.length) console.log("受限　" + report.limited.join("、") + "\n缺少或未通过检查　" + report.missing.join("、"));
  console.log(report.advice);
}
JS
if [[ ${1:-} == --check ]]; then
  node scripts/build-control-app.mjs --config "$PWD/.build/install-check/config.json"
  npm run desktop:verify
  print '服务和控制台构建通过。未安装、连接机器人或修改运行配置。'
  exit 0
fi

node --input-type=module - "$state" <<'JS'
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { loadConfig } from "./dist/config/load.js";
const dir = process.argv[2];
fs.mkdirSync(dir, {recursive:true, mode:0o700});
const stat=fs.lstatSync(dir);
if (!stat.isDirectory() || stat.uid!==process.getuid() || (stat.mode & 0o077)) throw Error("状态目录需要由本人持有，权限 0700");
const file=path.join(dir,"config.json");
if (!fs.existsSync(file)) {
  const config=JSON.parse(fs.readFileSync("config.example.json","utf8"));
  config.installationId=randomUUID();
  fs.writeFileSync(file, JSON.stringify(config,null,2)+"\n", {flag:"wx",mode:0o600});
}
const cfg=await loadConfig(file);
if (cfg.stateDir!==dir || cfg.wecom.credentialsFile!==path.join(dir,"credentials.json") || cfg.members.enabled || cfg.revision!==1)
  throw Error("已有自定义配置，请按升级步骤处理。");
JS
if [[ ! -e "$state/codex-runtimes/updates/active.json" ]]; then
  npm run runtime:cli:prepare -- --config "$config"
fi
node dist/cli.js doctor --offline --config "$config"
if [[ ! -e $credentials ]]; then
  read -rs 'bridge_id?输入 Bot ID（不回显）> '
  print
  read -rs 'bridge_secret?输入 Bot Secret（不回显）> '
  print
  builtin printf '%s\n%s\n' "$bridge_id" "$bridge_secret" | node -e '
    const fs=require("node:fs");
    const [botId,botSecret]=fs.readFileSync(0,"utf8").split("\n").map(x=>x.trim());
    if (!botId || !botSecret || /REPLACE_|<[^>]+>|\$\{/.test(botId+botSecret)) throw Error("请输入有效凭据");
    fs.writeFileSync(process.argv[1],JSON.stringify({botId,botSecret})+"\n",{mode:0o600,flag:"wx"});
  ' "$credentials"
  unset bridge_id bridge_secret
else
  print '沿用个人状态目录里的已有凭据文件。'
fi
node scripts/install-personal-service.mjs "$config"
node dist/cli.js status --config "$config"
print '打开 ~/Applications/AI Bridge.app，在「运行概览」点「开启私聊」，核对企微可见范围后确认，再去企微试发一条消息。'
