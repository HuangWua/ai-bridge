import { randomBytes } from "node:crypto";
import { z } from "zod";
import { taskTool, ToolInputError, ToolPreview, type TaskTool } from "../agents/task-tools.js";
import { COMPUTE_INSTRUCTIONS, computeFiles, type ComputeRequest, type ComputeResult } from "../compute/index.js";
import { ComputeError } from "../compute/result.js";
import { aggregateFiles, fileRequest, processMedia, type MediaInput } from "./file-tools.js";
import { checkFilenames, renderFiles, reviewFiles, type MemberFile } from "./member-files.js";
import { MAX_DRAFT_TOTAL_BYTES, memberDraftSchema, TaskPreflightError } from "./workflow.js";

const id = () => randomBytes(8).toString("hex");
const reference = z.string().regex(/^[a-f0-9]{16}$/u);
const [aggregate, render, image, pdf] = fileRequest.options;
const renderSchema = render.omit({ tool: true }).extend({
  result_id: reference.optional(),
  documents: z.array(memberDraftSchema).max(8).default([]),
});

// One instance per input revision. File bytes never go into the conversation.
// A new calculation or failed replacement invalidates old delivery choices.
export class TaskFiles {
  readonly inputs: ComputeRequest["files"] = [];
  readonly media: MediaInput[] = [];
  private tables: ComputeResult["tables"] = [];
  private resultId: string | undefined;
  private candidates = new Map<string, MemberFile>();
  private selected: string[] = [];
  private attempted = false;
  get renderingStarted() { return this.attempted; }

  private async calculate(operation: () => Promise<ComputeResult>) {
    const result = await operation();
    this.tables = result.tables;
    this.resultId = id();
    return { result_id: this.resultId, summary: result.summary,
      tables: this.tables.map(t => ({ name: t.name, rows: t.rows.length - 1, headers: t.rows[0] })) };
  }

  private async stage(operation: () => Promise<MemberFile[]>, signal: AbortSignal) {
    this.selected = [];
    this.attempted = true;
    const files = await operation();
    if (!files.length) throw new ToolInputError("请指定需要生成的文件。");
    const review = await reviewFiles(files, signal, true);
    const next = new Map([...this.candidates].filter(([, old]) => files.every(f => f.filename !== old.filename)));
    checkFilenames([...next.values(), ...files]);
    if ([...next.values(), ...files].reduce((bytes, f) => bytes + Buffer.byteLength(f.data), 0) > 64 * 1024 * 1024)
      throw new ToolInputError("候选文件合计超过 64 MiB。");
    const checks = review.checks.map((check, index) => {
      const file_id = id();
      next.set(file_id, files[index]!);
      return { ...check, file_id };
    });
    this.candidates = next;
    return new ToolPreview({ files: checks, delivery: "回读已完成。用 register_files 登记最终文件，尚未发送。" }, review.images);
  }

  tools(options: { create: boolean; tabular: boolean; media: boolean }): TaskTool[] {
    const tools: TaskTool[] = [];
    tools.push(taskTool("compute", COMPUTE_INSTRUCTIONS, z.strictObject({ program: z.string().trim().min(1).max(65536) }),
      ({ program }, signal) => this.calculate(() => computeFiles({ program, files: this.inputs, signal }))));
    if (options.tabular) tools.push(taskTool("aggregate_tables",
      "按 sources 顺序合并同表头数据，file 和 sheet 均从 0 起。uniqueBy 去重保留首行，groupBy 分组，sum 十进制求和。返回结果编号、统计与表头。",
      aggregate.omit({ tool: true }), (args, signal) => this.calculate(() =>
        aggregateFiles({ tool: "aggregate", ...args }, this.inputs, signal))));
    if (options.create) {
      tools.push(taskTool("render_files",
        "生成并回读文件。用 result_id 引用本次计算表，workbook 为 Excel 文件名。chart 为可编辑图表，decimals 设置数值列小数位。documents 写新稿，Word、PDF 用分行正文，PPT 以 # 标题分页，独立 xlsx 用含表头的二维数组 JSON 字符串。用 register_files 登记成品。",
        renderSchema, ({ documents, result_id, ...spec }, signal) => this.stage(async () => {
          if ((result_id || spec.workbook || spec.chart) && (!result_id || result_id !== this.resultId))
            throw new ToolInputError("请使用本次最新计算返回的 result_id。");
          if (documents.reduce((size, d) => size + Buffer.byteLength(d.content), 0) > MAX_DRAFT_TOTAL_BYTES)
            throw new ToolInputError("稿件总量超过 1 MiB。");
          return renderFiles(documents, result_id ? this.tables : [], signal, { tool: "render", ...spec });
        }, signal), false));
      if (options.media) tools.push(
        taskTool("render_image", "按媒体序号从 0 开始，PDF 页码从 1 开始，生成 PNG 可裁切旋转。动图仅首帧。",
          image.omit({ tool: true }), (args, signal) => this.stage(async () =>
            [await processMedia({ ...args, tool: "image" }, this.media, signal)], signal), false),
        taskTool("render_pdf", "按指定媒体顺序组成图片式 PDF，不保留文字层。媒体序号从 0 开始，页码从 1 开始。",
          pdf.omit({ tool: true }), (args, signal) => this.stage(async () =>
            [await processMedia({ ...args, tool: "pdf" }, this.media, signal)], signal), false));
      tools.push(taskTool("register_files", "核对后一次登记所有要发给用户的 file_id。替换此前的选择，最终答复后才由企微发送。",
        z.strictObject({ file_ids: z.array(reference).min(1).max(8) }), ({ file_ids }) => {
          this.selected = [];
          if (new Set(file_ids).size !== file_ids.length || file_ids.some(key => !this.candidates.has(key)))
            throw new ToolInputError("只能登记本次已核对的文件，不能重复。");
          this.selected = file_ids;
          return { registered: this.reviewed().map(f => f.filename), sent: false };
        }, false));
    }
    return tools.map(tool => ({ ...tool, call: async (input, signal) => {
      if (tool.name === "compute" || tool.name === "aggregate_tables") {
        this.tables = [];
        this.resultId = undefined;
        this.candidates.clear();
        this.selected = [];
      }
      try { return await tool.call(input, signal); }
      catch (e) {
        this.selected = [];
        if (tool.name.startsWith("render_")) this.candidates.clear();
        if (e instanceof ComputeError || e instanceof TaskPreflightError) throw new ToolInputError(e.message);
        throw e;
      }
    } }));
  }

  reviewed() { return this.selected.map(key => this.candidates.get(key)!); }
  get unregistered() { return this.attempted && !this.selected.length; }
}
