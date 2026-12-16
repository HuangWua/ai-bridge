// Archived project workflow fixture. The runtime accepts only reviewed
// task outputs and the plain Markdown answer.
import type { TaskRecord } from "../../../src/domain/types.js";
import path from "node:path";
import type { ComputeResult } from "../../../src/compute/index.js";
import type { ArtifactRecord } from "../../../src/storage/database.js";
import { ArtifactService as OutputStore } from "../../../src/tasks/artifacts.js";
import { renderFiles, reviewFiles } from "../../../src/tasks/member-files.js";
import { draftSchema, MAX_DRAFT_BYTES } from "./workflow.js";

export class ArtifactService extends OutputStore {
  async writeDraft(taskId: string, filename: string, content: string): Promise<ArtifactRecord> {
    draftSchema.parse({ filename, content });
    if (Buffer.byteLength(content, "utf8") > MAX_DRAFT_BYTES) throw new Error("Draft exceeds byte limit");
    return this.writeFile(taskId, filename, content, ({ ".sql": "text/plain", ".md": "text/markdown", ".txt": "text/plain", ".json": "application/json", ".csv": "text/csv" })[path.extname(filename)] ?? "text/plain");
  }

  async writeMemberDrafts(taskId: string, drafts: { filename: string; content: string }[], signal: AbortSignal, tables?: ComputeResult["tables"]) {
    const revision = this.database.getTask(taskId)?.inputRevision;
    const rendered = await renderFiles(drafts, tables ?? [], signal);
    await reviewFiles(rendered, signal);
    return this.writeReviewed(taskId, rendered, signal, revision);
  }

  async writeProjectResult(task: TaskRecord, result: string, extra: string[] = [], signal?: AbortSignal): Promise<ArtifactRecord> {
    if (task.projectAlias.startsWith("assistant-")) return this.writeFile(task.id, "result.md", result, "text/markdown", signal, task.inputRevision);
    const content = [
      `# ${task.id} 执行结果`,
      "",
      ...(task.projectAlias.startsWith("assistant-") ? [] : [`- 项目：${task.projectAlias}`]),
      `- 模式：${task.mode}`,
      `- 状态：${task.status}`,
      `- 创建时间：${task.createdAt}`,
      `- 完成时间：${task.finishedAt ?? new Date().toISOString()}`,
      ...extra.map((line) => `- ${line}`),
      "",
      "## 结果",
      "",
      result,
      "",
    ].join("\n");
    return this.writeFile(task.id, "result.md", content, "text/markdown", signal, task.inputRevision);
  }

  async registerFile(taskId: string, filePath: string, mimeType: string): Promise<ArtifactRecord> {
    const record = await this.inspectFile(taskId, filePath, mimeType);
    this.database.createArtifact(record);
    return record;
  }
}
