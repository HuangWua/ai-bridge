import { z } from "zod";
import type { AgentSkill } from "../agents/types.js";
import type { SessionRecord } from "../domain/types.js";

export class TaskPreflightError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const explicitSkillRequest = /(?:^(?:\/run\s+)?(?:请\s*)?(?:使用|调用)\s*(\$)|(?:^|[\s（(]|使用\s*|调用\s*)[/$])/gu;
const skillBoundary = /^(?:$|[\s，。,：;；）)]|:(?![\p{L}\p{N}_.-]))/u;

/** Resolve only explicit invocation of a discovered or configured identity. Never infer permissions. */
export function namedSkills(prompt: string, skills: AgentSkill[]) {
  const names = skills.map(skill => skill.name).sort((a, b) => b.length - a.length);
  const explicit = new Set<string>();
  for (const match of prompt.matchAll(explicitSkillRequest)) {
    const rest = prompt.slice(match.index + match[0].length);
    // Try the complete native name first, including spaces and parentheses.
    const name = names.find(n => rest.startsWith(n) && skillBoundary.test(rest.slice(n.length)));
    if (name) explicit.add(name);
    else if (match[1]) {
      const unknown = /^[\p{L}_][\p{L}\p{M}\p{N}_.:()（）-]*/u.exec(rest)?.[0];
      if (unknown && skillBoundary.test(rest.slice(unknown.length))) explicit.add(unknown);
    }
  }
  return [...explicit];
}

export function resolveTaskSkills(prompt: string, session: SessionRecord, skills: AgentSkill[]): AgentSkill[] {
  const requested = namedSkills(prompt, skills);
  if (!requested.length && session.selectedSkill) requested.push(session.selectedSkill);
  return requested.map(name => {
    const matches = skills.filter(skill => skill.name === name
      && (name !== session.selectedSkill || skill.pluginId === session.selectedSkillPluginId));
    if (matches.length !== 1) throw new TaskPreflightError("SKILL_UNAVAILABLE", `Skill「${name}」不可用或重名。请用 /skills 查看，再用 /use-skill 选择准确身份。`);
    const skill = matches[0]!;
    if (!skill.enabled) throw new TaskPreflightError("SKILL_DISABLED", "当前技能未共享。");
    return skill;
  });
}

export const MAX_DRAFT_BYTES = 512 * 1024;
export const MAX_DRAFT_TOTAL_BYTES = 1024 * 1024;
export const draftName = z.string().min(1).max(100).regex(/^[\p{L}\p{N}][\p{L}\p{N}._ -]*\.[a-z]+$/u)
  .refine((name) => !["result.md", "changes.patch"].includes(name.toLowerCase()) && !name.includes("..")
    && Buffer.byteLength(name) <= 255, "Reserved or overlong draft filename");
export const memberDraftSchema = z.strictObject({
  filename: draftName.regex(/\.(?:md|txt|sql|json|csv|xlsx|docx|pdf|pptx)$/u),
  content: z.string().min(1).max(MAX_DRAFT_BYTES).refine(text => !!text.trim() && Buffer.byteLength(text) <= MAX_DRAFT_BYTES),
});
