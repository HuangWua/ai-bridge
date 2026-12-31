import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { FileEnvironment } from "../../src/compute/file-environment.js";
import { parseControlRequest } from "../../src/control/protocol.js";

async function fixture(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-file-check-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const deps = path.join(home, ".cache/codex-runtimes/codex-primary-runtime/dependencies");
  const write = async (file: string, script: string) => {
    const target = path.join(deps, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "#!/bin/sh\nset -eu\n" + script + "\n", { mode: 0o700 });
  };
  return {
    python: (script: string) => write("python/bin/python3", 'test "$1 $2 $3" = "-I -B -c" && test "$HOME" = /var/empty || exit 2\n' + script),
    office: () => write("native/libreoffice-headless/libreoffice/LibreOfficeDev.app/Contents/MacOS/soffice",
      'test "$HOME" = "$TMPDIR" && test "$5" = --version && echo "LibreOfficeDev 25.8"'),
    async inspect(control = false): Promise<FileEnvironment> {
      const source = control
        ? 'import { BridgeControlService } from "./src/control/service.ts"; const result = await new BridgeControlService("unused").handle({command:"fileEnvironment"});'
        : 'import { inspectFileEnvironment } from "./src/compute/file-environment.ts"; const result = await inspectFileEnvironment();';
      const { stdout } = await promisify(execFile)(process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", source + "console.log(JSON.stringify(result));"],
        { env: { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin" }, timeout: 20_000 });
      assert.ok(!(await readdir(home)).some(name => name.startsWith("bridge-office-check-")));
      assert.ok(!stdout.includes(home));
      return JSON.parse(stdout) as FileEnvironment;
    },
  };
}

test("空白账号仍可使用基础功能，独立复查不要求配置、模型或企微", async t => {
  const env = await fixture(t);
  const report = await env.inspect(true);
  assert.deepEqual(report.available, ["基础问答", "基础 Excel 和文档生成"]);
  assert.deepEqual(report.missing, ["Codex Python", "LibreOffice"]);
  assert.equal(report.limited.length, 5);
  assert.match(report.advice, /重新检查文件环境/u);
  assert.throws(() => parseControlRequest({ command: "fileEnvironment", path: "/example" }));
  assert.throws(() => parseControlRequest({ command: "fileEnvironment", modules: ["example"] }));
});

test("按实际处理器组合核对可用项，补齐组件后复查不使用旧结果", async t => {
  const env = await fixture(t);
  await env.python('echo "BRIDGE_LIBS pandas pillow"');
  await env.office();
  const partial = await env.inspect();
  assert.deepEqual(partial.missing, ["XlsxWriter", "pypdfium2"]);
  assert.deepEqual(partial.limited, ["高级工作簿", "图片和 PDF 处理", "Office 文档预览"]);
  assert.ok(partial.available.includes("图表绘制"));
  await env.python('echo "BRIDGE_LIBS pandas xlsxwriter pillow pypdfium2"');
  const full = await env.inspect();
  assert.deepEqual(full.limited, []);
  assert.deepEqual(full.missing, []);
  assert.ok(full.available.includes("Office 文档预览"));
});

test("组件执行异常、意外输出均降级，不回传命令输出", async t => {
  const env = await fixture(t);
  for (const script of ['echo "BRIDGE_LIBS pandas pillow PRIVATE"; exit 0', 'echo PRIVATE >&2; exit 1']) {
    await env.python(script);
    const report = await env.inspect();
    assert.ok(report.missing.includes("Codex Python"));
    assert.ok(!JSON.stringify(report).includes("PRIVATE"));
  }
});

test("可选组件一直无响应时结束探测，保留基础功能与复查说明", async t => {
  const env = await fixture(t);
  await env.python("exec /bin/sleep 30");
  const result = await env.inspect();
  assert.deepEqual(result.missing, ["Codex Python", "LibreOffice"]);
  assert.ok(result.available.includes("基础 Excel 和文档生成"));
  assert.match(result.advice, /重新检查/u);
});
