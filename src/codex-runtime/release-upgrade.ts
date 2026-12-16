import path from "node:path";
import { canonicalDigest } from "../config/canonical.js";
import { loadConfigDocument } from "../config/load.js";
import type { BridgeConfig } from "../config/schema.js";
import { processIdentity } from "../runtime/admin-operation.js";
import { readLock } from "../runtime/single-instance.js";
import { readCliSelection } from "./cli-selection.js";
import { bridgeBuildDigest } from "./fingerprint.js";
import { readPrivateText, writePrivateText } from "./files.js";

// Bridge installation does not install a CLI or issue permission to one.
// A separately reviewed settings replacement can accompany this deployment.
export function assertReplacementIdentity(current: BridgeConfig, next: BridgeConfig) {
  if (current.installationId !== next.installationId || current.stateDir !== next.stateDir
    || current.revision + 1 !== next.revision
    || canonicalDigest(current.codex.environmentPassthrough) !== canonicalDigest(next.codex.environmentPassthrough)
    || (["botIdEnv", "botSecretEnv", "credentialsFile", "enabled"] as const).some(k => current.wecom[k] !== next.wecom[k]))
    throw new Error("新版配置的安装、修订或机器人身份不匹配");
}

export async function planReleaseUpgrade(config: BridgeConfig, configPath: string, reviewedPath?: string) {
  const source = await loadConfigDocument(configPath, { validatePaths: false });
  const boot = await readLock(config.stateDir);
  if (boot && (!boot.readyAt || !boot.processIdentity || boot.processIdentity !== await processIdentity(boot.pid)
    || path.resolve(boot.configPath) !== path.resolve(configPath)
    || (boot.configDigest !== canonicalDigest(source.config) && boot.configDigest !== canonicalDigest(JSON.parse(source.sourceText)))))
    throw new Error("运行服务与在用配置不匹配");
  if (reviewedPath) {
    if (path.resolve(reviewedPath) === path.resolve(configPath)) throw new Error("请独立核对新版配置");
    assertReplacementIdentity(source.config, config);
  }
  const reviewed = reviewedPath ? await loadConfigDocument(reviewedPath, { validatePaths: false }) : source;
  if (canonicalDigest(reviewed.config) !== canonicalDigest(config)) throw new Error("配置与预览不一致");
  const cli = await readCliSelection(config);
  const plan = {
    sourceDigest: canonicalDigest(source.sourceText), bootId: boot?.token ?? null, bridgeDigest: await bridgeBuildDigest(),
    configDigest: canonicalDigest(config), cli,
    replacement: reviewedPath ? { path: path.resolve(reviewedPath), revision: source.config.revision } : null,
  };
  return { ...plan, previewDigest: canonicalDigest(plan) };
}
type Plan = Awaited<ReturnType<typeof planReleaseUpgrade>>;

function priorSource(config: BridgeConfig, plan: Plan) {
  return path.join(config.stateDir, "config-backups", "prior-release-" + plan.previewDigest + ".json");
}
export async function assertReleaseConfig(configPath: string, config: BridgeConfig, plan: Plan) {
  if (canonicalDigest(await readPrivateText(configPath)) !== plan.sourceDigest || canonicalDigest(config) !== plan.configDigest
    || canonicalDigest(await readCliSelection(config)) !== canonicalDigest(plan.cli))
    throw new Error("预览后配置或运行 CLI 已变化");
  if (plan.replacement) {
    const current = await loadConfigDocument(plan.replacement.path, { validatePaths: false });
    if (canonicalDigest(current.config) !== plan.configDigest) throw new Error("独立配置已变化");
  }
}
export async function switchRelease(configPath: string, config: BridgeConfig, plan: Plan) {
  if (!plan.replacement) return;
  const original = await readPrivateText(configPath);
  if (canonicalDigest(original) !== plan.sourceDigest) throw new Error("原配置已改变");
  await writePrivateText(priorSource(config, plan), original);
  await assertReleaseConfig(configPath, config, plan);
  await writePrivateText(configPath, JSON.stringify(config, null, 2) + "\n");
  if (canonicalDigest((await loadConfigDocument(configPath)).config) !== plan.configDigest)
    throw new Error("安装配置回读不一致");
}
export async function restoreRelease(configPath: string, config: BridgeConfig, plan: Plan) {
  if (!plan.replacement) return;
  const current = await readPrivateText(configPath);
  if (canonicalDigest(current) === plan.sourceDigest) return;
  const original = await readPrivateText(priorSource(config, plan));
  if (current !== JSON.stringify(config, null, 2) + "\n" || canonicalDigest(original) !== plan.sourceDigest
    || await readPrivateText(configPath) !== current) throw new Error("配置或备份已经改变，未覆盖");
  await writePrivateText(configPath, original);
  if (await readPrivateText(configPath) !== original) throw new Error("恢复后配置回读失败");
}
