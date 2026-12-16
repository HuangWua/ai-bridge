import { z } from "zod";
import type { AgentSkill } from "../../../src/agents/types.js";
import type { ProjectRecord, SessionRecord } from "../../../src/domain/types.js";

export class TaskPreflightError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** Resolve only explicit invocation of a discovered or configured identity. Never infer permissions. */
export function resolveTaskSkill(prompt: string, session: SessionRecord, project: ProjectRecord, skills: AgentSkill[]): AgentSkill | null {
  const names = new Set([...skills.map((skill) => skill.name), ...project.skills.map((skill) => skill.name)]);
  const explicit = [...prompt.matchAll(/(?:^|[\s（(]|使用\s*|调用\s*)[/$]([a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)?)(?=$|[\s，。,:：;；）)])/gu)]
    .map((match) => names.has(match[1]!) ? match[1]! : match[1]!.split(":")[0]!)
    .filter((name) => names.has(name));
  const requested = [...new Set(explicit)];
  if (requested.length > 1) throw new TaskPreflightError("SKILL_AMBIGUOUS", "本条请求指定了多个 Skill，请一次选择一个主流程。");
  const name = requested[0] ?? session.selectedSkill;
  if (!name) return null;
  const matches = skills.filter((skill) => skill.name === name
    && (requested.length > 0 && name !== session.selectedSkill || skill.pluginId === session.selectedSkillPluginId));
  if (matches.length !== 1) throw new TaskPreflightError("SKILL_UNAVAILABLE", `Skill「${name}」不可用或重名。请用 /skills 查看，再用 /use-skill 选择准确身份。`);
  const skill = matches[0]!;
  const enabled = skill.pluginId === null
    ? project.skills.find((item) => item.name === name && item.pluginId === null)?.enabled ?? skill.enabled
    : project.plugins[skill.pluginId]?.enabled ?? skill.enabled;
  if (!enabled) throw new TaskPreflightError("SKILL_DISABLED", `Skill「${name}」未获当前项目启用；请在控制台核对该 Skill 的项目设置。`);
  return skill;
}

export const MAX_DRAFT_BYTES = 512 * 1024;
export const MAX_DRAFT_TOTAL_BYTES = 1024 * 1024;
export const draftName = z.string().min(1).max(100).regex(/^[\p{L}\p{N}][\p{L}\p{N}._ -]*\.[a-z]+$/u)
  .refine((name) => !["result.md", "changes.patch"].includes(name.toLowerCase()) && !name.includes("..")
    && Buffer.byteLength(name) <= 255, "Reserved or overlong draft filename");
export const draftSchema = z.object({
  filename: draftName.regex(/\.(?:md|txt|sql|json|csv)$/u),
  content: z.string().max(MAX_DRAFT_BYTES),
}).strict();
export const memberDraftSchema = draftSchema.extend({
  filename: draftName.regex(/\.(?:md|txt|sql|json|csv|xlsx|docx|pdf|pptx)$/u),
  content: draftSchema.shape.content.refine(text => !!text.trim() && Buffer.byteLength(text) <= MAX_DRAFT_BYTES),
});
const summaryText = z.string().max(32_000);
export const workflowResultSchema = z.object({
  status: z.enum(["completed", "blocked", "needs_confirmation"]),
  summary: summaryText.min(1),
  nextAction: z.string().max(4_000),
  artifacts: z.array(draftSchema).max(8),
}).strict().superRefine((value, ctx) => {
  const names = value.artifacts.map((file) => file.filename.normalize("NFC").toLowerCase());
  if (new Set(names).size !== names.length) ctx.addIssue({ code: "custom", message: "Duplicate draft filenames" });
  const sizes = value.artifacts.map((file) => Buffer.byteLength(file.content, "utf8"));
  if (sizes.some((size) => size > MAX_DRAFT_BYTES) || sizes.reduce((a, b) => a + b, 0) > MAX_DRAFT_TOTAL_BYTES) {
    ctx.addIssue({ code: "custom", message: "Draft output exceeds byte limit" });
  }
  if (value.status !== "completed" && !value.nextAction.trim()) ctx.addIssue({ code: "custom", message: "Blocked outcomes require a next action" });
});

export const memberWorkflowResultSchema = workflowResultSchema.safeExtend({
  // A question in nextAction is sufficient. The base schema checks it.
  summary: summaryText,
  artifacts: z.array(memberDraftSchema).max(8),
}).refine(result => result.status === "needs_confirmation" || result.summary.trim().length > 0, "Missing answer summary")
  .refine(result => result.status === "completed" || !result.artifacts.length, "Only completed answers may deliver files");

// Kept provider-neutral; the Codex adapter maps this to its generated outputSchema field.
export const WORKFLOW_OUTPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["status", "summary", "nextAction", "artifacts"],
  properties: {
    status: { type: "string", enum: ["completed", "blocked", "needs_confirmation"] },
    summary: { type: "string" }, nextAction: { type: "string" },
    artifacts: { type: "array", items: { type: "object", additionalProperties: false, required: ["filename", "content"],
      properties: { filename: { type: "string" }, content: { type: "string" } } } },
  },
};

export const WORKFLOW_INSTRUCTIONS = `Return the final workflow result in the requested JSON schema.
status is completed only when the requested deliverable is actually ready; use blocked for unavailable capabilities and needs_confirmation when a business action still needs user approval. Report evidence and limits in summary; give one concrete nextAction when incomplete. This is your reported outcome, not independent verification by Bridge.
To prepare local drafts while keeping the project read-only, return text in artifacts [{filename,content}]. Bridge will save and deliver them after validating the final result. Do not use shell/file tools to write Bridge artifacts. Supported files: .sql .md .txt .json .csv; at most 8 files, 512 KiB each, 1 MiB total in UTF-8. Names only, no paths; result.md is reserved. Draft creation never authorizes executing SQL, submitting/approving a work order, publishing or sending external messages. Follow the task's actual authorization for those actions.
Never include credentials, tokens, cookies or private keys in the reply or draft files. Do not disguise unavailable tools as a successful business operation.`;

export function parseWorkflowResult(text: string): z.infer<typeof workflowResultSchema> {
  try { return workflowResultSchema.parse(JSON.parse(text)); }
  catch { throw new TaskPreflightError("WORKFLOW_RESULT_INVALID", "流程回复格式未通过校验，未保存草稿；请查看原任务结果后再决定是否继续，Bridge 不会自动重做业务操作。"); }
}

export function workflowPhase(status: z.infer<typeof workflowResultSchema>["status"]): string {
  return status === "blocked" ? "流程受阻" : status === "needs_confirmation" ? "流程等待确认" : "流程回复已完成，请核对结果";
}

// The tail of a long clarification can be clipped by the chat byte budget.
export function clarificationText(result: { nextAction: string; summary: string }): string {
  return [...new Set([result.nextAction.trim(), result.summary.trim()].filter(Boolean))].join("\n");
}
