import path from "node:path";
import type { TaskRecord } from "../domain/types.js";
import type { Choice } from "../storage/conversation.js";
import type { ArtifactRecord } from "../storage/database.js";
import { redactText } from "../security/redaction.js";

export const helpConversation = "直接发问题，或把附件和处理要求一起发来。处理中可以补充条件，缺少信息时我会直接问。想先聊别的，可以说“另外问一句”。\n\n"
  + "查看进度 /status · 停止 /cancel · 立即提交 /run 或 /input send\n"
  + "会话 /session · /new · /sessions · /resume\n"
  + "附件 /attachments · 仅用附件 /attachments only 加问题 · 领取 /artifacts · 指定补发如“补发 Excel”\n"
  + "技能 /skills · /use-skill";

// Only explicit controls belong to the transport. A sentence starting with
// “另外” or “重发” can be an ordinary question or a supplement.
export const explicitlyContinue = /^(?:继续|T-[A-Z0-9-]+\s)/iu;
export const separateTopic = /^(?:\/run\s|另外问一句[，,：:\s])/iu;
export const directSecret = /(?:密码|验证码|密钥|令牌|口令|token|cookie|authorization|password|secret)\s*(?:[:=：]\s*\S|[是为](?!\s*(?:否|什么|啥|何意|何物))\s*[^\s？?])|Bearer\s+\S+|-----BEGIN .*PRIVATE KEY-----/iu;
export const sensitiveQuestion = /(?:提供|告诉我|给我|发给我|回复|输入|发送|填写|provide|send|enter)\s*(?:(?:你的?|登录|当前|收到的|the|your)\s*)*(?:密码|验证码|登录凭据|密钥|令牌|口令|access[_ -]?token|cookie|password|secret|private[_ -]?key)(?=$|[，。？?：:！!\s])/iu;
export const resultRequest = /^(?:查看结果|领取正文)[。！!]?$/u;
export const fileRequest = /^(?:没收到[，, ]*)?(?:补发|重发)\s*(全部(?:文件)?|excel|word|[^\n/\\]+\.[a-z0-9]+)[。！!]?$/iu;
export const resendConsent = /^没收到[，, ]*(?:补发|重发)/u;

export function taskTitle(task: TaskRecord) {
  const title = redactText(task.prompt).replace(/[\r\n`*_#[\]]+/gu, " ").trim();
  return [...title].slice(0, 36).join("") + (title.length > 36 ? "…" : "");
}
export const taskChoice = (task: TaskRecord): Choice => ({ id: task.id, revision: task.inputRevision ?? 0, label: taskTitle(task) });
export function choicesText(title: string, entries: Choice[]) {
  return [title, ...entries.map((entry, i) => (i + 1) + ". " + entry.label)].join("\n");
}

export function resolveCandidates(tasks: TaskRecord[], hint: string, quoted: string[], question: (task: TaskRecord) => string | undefined) {
  const specified = hint.match(/(?:^|\s)(T-[A-Z0-9-]+)(?:\s|$)/iu)?.[1]?.toUpperCase();
  if (specified) return tasks.filter(t => t.id === specified);
  const exact = tasks.filter(t => quoted.some(text => text === question(t) || text === t.prompt));
  return exact.length ? exact : tasks;
}

export function fileMatches(file: ArtifactRecord, requested: string) {
  const name = path.basename(file.safePath).toLowerCase();
  if (/^excel$/iu.test(requested)) return name.endsWith(".xlsx");
  if (/^word$/iu.test(requested)) return name.endsWith(".docx");
  return !requested || name === requested.toLowerCase();
}
