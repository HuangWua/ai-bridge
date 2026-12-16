#!/usr/bin/env node
import os from "node:os";
import { disableControlApp } from "./control-app-deployment.mjs";

if (process.platform !== "darwin") throw new Error("控制台卸载仅支持 macOS");
const disabled = await disableControlApp(os.homedir());
process.stdout.write(disabled ? `控制台已停用，原应用保留为 ${disabled}\n` : "控制台未安装。\n");
