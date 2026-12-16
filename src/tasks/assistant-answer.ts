import { TaskPreflightError } from "./workflow.js";

export function checkedText(value: string): string {
  const text = value.trim();
  if (!text) throw new TaskPreflightError("EMPTY_ANSWER", "未取得有效的完整回答。");
  return text;
}
