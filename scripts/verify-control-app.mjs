#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { controlApp, previewApp, verifyBuild, verifySignature } from "./control-app-bundle.mjs";

if (process.platform !== "darwin") throw new Error("原生控制台验证仅支持 macOS");
const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== "--demo")) throw new Error("仅支持可选的 --demo");
const demo = args[0] === "--demo";
const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const application = path.join(projectRoot, ".build", "control-app", demo ? previewApp : controlApp);
await verifyBuild(projectRoot, application, demo);
await verifySignature(application);
process.stdout.write(`原生控制台构建验证通过：${application}\n`);
