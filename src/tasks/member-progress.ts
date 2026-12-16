import type { AgentEvent } from "../agents/types.js";
import type { TaskRecord } from "../domain/types.js";

/** Only application-verified events can produce a progress statement. */
export class MemberProgress {
  private fact = "";
  constructor(private readonly send: (message: string, fact?: string) => void,
    private readonly publish?: (snapshot: string) => void) {}

  private show(label: string, complete = false) {
    if (complete) this.fact = label;
    this.send(this.fact && !complete ? this.fact + "\n\n" + label : label, this.fact);
  }

  update(task: TaskRecord, detail?: string) {
    if (detail) this.show(detail);
    else if (task.phase === "正在解析附件") this.show("正在读取附件。");
  }

  attachments(_task: TaskRecord, count: number) { this.show("已读取 " + count + " 份附件。", true); }
  body(snapshot: string) { this.publish?.(snapshot); }

  event(task: TaskRecord, event: Extract<AgentEvent, { type: "planUpdated" | "itemStarted" | "itemCompleted" }>) {
    if (event.type === "planUpdated") return;
    const { item } = event;
    if (item.type === "webSearch" && event.type === "itemStarted") this.show("正在查找公开来源。");
    if (item.type === "commandExecution" && event.type === "itemStarted") this.show("正在查阅共享资料。");
    if (item.type !== "mcpToolCall") return;
    const local = item.server === "bridge_task";
    const stage = event.type === "itemStarted" ? "started" : item.status === "completed" && !item.error
      && !(item.result && typeof item.result === "object" && "isError" in item.result && item.result.isError)
      ? "succeeded" : "failed";
    if (local && ["compute", "aggregate_tables"].includes(item.tool)) return this.computation(task, stage);
    if (local && item.tool.startsWith("render_")) return this.fileCheck(task, stage);
    if (local && item.tool === "register_files") return;
    if (stage === "started") this.show(local && item.tool === "read_skill" ? "正在阅读相关技能说明。" : "正在核对共享资料。");
  }

  computation(_task: TaskRecord, stage: "started" | "succeeded" | "failed") {
    this.show({ started: "正在计算。", succeeded: "已完成计算。", failed: "计算没有完成，正在检查原因。" }[stage], stage === "succeeded");
  }
  fileCheck(_task: TaskRecord, stage: "started" | "succeeded" | "failed") {
    this.show({ started: "正在核对文件内容。", succeeded: "已回读生成的文件。", failed: "文件检查未通过，正在核对原因。" }[stage], stage === "succeeded");
  }
  writing(_task: TaskRecord) { this.show("正在整理交付文件。"); }
}
