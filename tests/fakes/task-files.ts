import assert from "node:assert/strict";
import { ToolPreview, type TaskTool } from "../../src/agents/task-tools.js";
import type { ComputeRequest } from "../../src/compute/index.js";
import { TaskFiles } from "../../src/tasks/native-files.js";
import type { MediaInput } from "../../src/tasks/file-tools.js";

export class FileCalls {
  constructor(readonly tools: readonly TaskTool[], private readonly signal: AbortSignal) {}
  async call(name: string, args: unknown) {
    const tool = this.tools.find(t => t.name === name);
    assert.ok(tool, name + " unavailable");
    return tool.call(args, this.signal);
  }
  async render(args: unknown, name = "render_files") {
    const preview = await this.call(name, args);
    assert.ok(preview instanceof ToolPreview);
    const { files } = preview.value as { files: { file_id: string; filename: string; result: string }[] };
    return { files, ids: files.map(f => f.file_id), images: preview.images };
  }
  async compute(args: unknown, name = "compute") {
    return await this.call(name, args) as { result_id: string; summary: string; tables: unknown[] };
  }
  async register(file_ids: string[]) { return this.call("register_files", { file_ids }); }
}

export function fileFixture(inputs: ComputeRequest["files"] = [], media: MediaInput[] = []) {
  const work = new TaskFiles();
  work.inputs.push(...inputs);
  work.media.push(...media);
  const tools = work.tools({ create: true, tabular: inputs.length > 0, media: media.length > 0 });
  return { work, calls: new FileCalls(tools, new AbortController().signal) };
}
