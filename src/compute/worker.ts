import type { ComputeJob, ComputeRequest, ComputeResult, WorkerResult } from "./index.js";
import { ComputeError, maxOutput, resultOf } from "./result.js";

async function run({ program, files }: ComputeRequest): Promise<ComputeResult> {
  const { getQuickJS } = await import("quickjs-emscripten");
  const input = files.length ? (await import("./input.js")).computeInput(files) : "[]";
  const runtime = (await getQuickJS()).newRuntime();
  try {
    runtime.setMemoryLimit(96 * 1024 * 1024);
    runtime.setMaxStackSize(512 * 1024);
    const deadline = performance.now() + 3000;
    runtime.setInterruptHandler(() => performance.now() >= deadline);
    const context = runtime.newContext();
    try {
      // The guest gets a string copied into its own heap. No module loader,
      // host callbacks, file handles or Node references are installed.
      context.newString(input).consume(value => context.setProp(context.global, "inputJSON", value));
      const source = '"use strict"; JSON.stringify((function(files){\n' + program
        + '\n})(JSON.parse(inputJSON)), (k,v) => {'
        + 'if (typeof v === "undefined" || typeof v === "function" || typeof v === "symbol"'
        + ' || (typeof v === "number" && !Number.isFinite(v))) throw Error(); return v; })';
      const result = context.evalCode(source, "compute.js", { type: "global" });
      if (result.error) {
        result.error.dispose();
        if (performance.now() >= deadline) throw new ComputeError("隔离计算超时");
        throw new ComputeError("计算程序执行失败，请检查语法、数据类型和资源限制");
      }
      return result.value.consume(value => {
        if (context.typeof(value) !== "string") throw new ComputeError("计算程序须返回结果对象");
        const length = context.getProp(value, "length").consume(n => context.getNumber(n));
        if (!(length <= maxOutput)) throw new ComputeError("计算输出超过 4 MiB");
        return resultOf(context.getString(value));
      });
    } finally { context.dispose(); }
  } finally { runtime.dispose(); }
}

async function handle(request: ComputeJob): Promise<WorkerResult> {
  if ("program" in request) return run(request);
  if ("pdf" in request) return { tables: [], summary: "PDF 已回读", pdf: await (await import("./pdf.js")).renderPdf(request.pdf) };
  const reader = await import("./input.js");
  if ("render" in request) {
    const workbook = await (await import("./workbook.js")).renderComputedWorkbook(request.render);
    return { ...reader.checkWorkbook(workbook, request.render), workbook };
  }
  if ("verify" in request) return reader.checkWorkbook(request.files[0].data, request.verify);
  if ("select" in request) return reader.selectedTables(request.files, request.select);
  return { summary: reader.tableSample(request.files[0], request.preview), tables: [] };
}

process.once("message", async (request: ComputeJob) => {
  // Large tables can span several IPC writes. Keep the channel open until
  // the parent receives the response and reaps this one-shot worker.
  try {
    const result = await handle(request);
    process.send!({ result });
  }
  catch (error) {
    process.send!({ error: error instanceof ComputeError ? error.message : "计算附件解析或结果校验失败" });
  }
});
