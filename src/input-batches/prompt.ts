export interface InputBatchPromptPart {
  readonly ordinal: number;
  readonly text: string;
}

export type InputBatchPromptAssembly =
  | {
      readonly ok: true;
      readonly prompt: string | null;
      readonly charCount: number;
      readonly ordinals: readonly number[];
    }
  | {
      readonly ok: false;
      readonly reason: "INVALID_ORDINAL" | "DUPLICATE_ORDINAL" | "EMPTY_TEXT_PART" | "PROMPT_TOO_LARGE";
    };

export function inputBatchTextLength(value: string): number {
  // Keep the established maxPromptChars contract: JavaScript UTF-16 code units.
  return value.length;
}

export function assembleInputBatchPrompt(
  parts: readonly InputBatchPromptPart[],
  maxPromptChars: number,
): InputBatchPromptAssembly {
  if (!Number.isSafeInteger(maxPromptChars) || maxPromptChars < 1) {
    throw new RangeError("maxPromptChars must be a positive safe integer");
  }
  if (parts.length === 0) return { ok: true, prompt: null, charCount: 0, ordinals: [] };

  const sorted = [...parts].sort((left, right) => left.ordinal - right.ordinal);
  const seen = new Set<number>();
  const normalized: string[] = [];
  for (const part of sorted) {
    if (!Number.isSafeInteger(part.ordinal) || part.ordinal < 1) return { ok: false, reason: "INVALID_ORDINAL" };
    if (seen.has(part.ordinal)) return { ok: false, reason: "DUPLICATE_ORDINAL" };
    seen.add(part.ordinal);
    const text = part.text.trim();
    if (!text) return { ok: false, reason: "EMPTY_TEXT_PART" };
    normalized.push(text);
  }

  const prompt = normalized.join("\n\n");
  const charCount = inputBatchTextLength(prompt);
  if (charCount > maxPromptChars) return { ok: false, reason: "PROMPT_TOO_LARGE" };
  return { ok: true, prompt, charCount, ordinals: sorted.map((part) => part.ordinal) };
}
