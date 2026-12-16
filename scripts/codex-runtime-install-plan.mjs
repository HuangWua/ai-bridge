import os from "node:os";
import path from "node:path";
import {loadConfig} from "../dist/config/load.js";
import { planReleaseUpgrade } from "../dist/codex-runtime/release-upgrade.js";
const args=process.argv.slice(2);
const release = args[0] === "--release";
if (release) args.shift();
const replacement = args.find(a => a.startsWith("--reviewed-config="));
const reviewedPath = replacement?.slice("--reviewed-config=".length);
if (replacement && (!release || !reviewedPath || !path.isAbsolute(reviewedPath))) throw new Error("独立配置需同时指定 --release 和绝对路径");
if (replacement) args.splice(args.indexOf(replacement), 1);
if (args.length !== 0 && (args.length !== 2 || args[0] !== "--config" || !args[1]))
  throw new Error("只允许 [--release [--reviewed-config=<新版绝对路径>]] --config <在用路径>");
const configPath=path.resolve(args[1]??path.join(os.homedir(),"Library/Application Support/wecom-codex-bridge/config.json"));
const config=await loadConfig(reviewedPath ?? configPath,{validatePaths:false});
const plan = await planReleaseUpgrade(config, configPath, reviewedPath);
const cutover = plan.replacement ? await (await import("../dist/runtime/maintenance.js"))
  .readMaintenanceSnapshot(config.stateDir, { replacingConfig: true }) : undefined;
console.log(JSON.stringify({cli: {
  current: plan.cli.current.version, previous: plan.cli.previous?.version ?? null,
}, ...(plan.replacement ? { reviewed: { fromRevision: plan.replacement.revision, toRevision: config.revision,
  idle: cutover.idle, waitingReplies: cutover.counts.waitingReplies ?? 0, blockers: cutover.blockers,
  skills: Object.keys(config.members.sharing.skills).length, tools: Object.keys(config.members.sharing.tools).length,
  readOnlyRoots: config.members.sharing.readOnlyRoots.length, schemaVersion: config.schemaVersion } } : {}),previewDigest:plan.previewDigest,
  bridgeDigest:plan.bridgeDigest, productionStartPerformed:false}));
