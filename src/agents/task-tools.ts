import { z } from "zod";

// Local capabilities have a strict input schema, no path or transport arguments
// from the model, and no direct access to any chat or delivery adapter.
export interface TaskTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  call(args: unknown, signal: AbortSignal): Promise<unknown>;
}

export function taskTool<T extends z.ZodType>(name: string, description: string, schema: T,
  execute: (args: z.output<T>, signal: AbortSignal) => unknown, readOnly = true): TaskTool {
  const { $schema, ...inputSchema } = z.toJSONSchema(schema, { io: "input", unrepresentable: "throw", target: "draft-7" });
  return { name, description, inputSchema, readOnly,
    async call(args, signal) {
      signal.throwIfAborted();
      const result = await execute(schema.parse(args), signal);
      signal.throwIfAborted();
      return result;
    },
  };
}

export class ToolInputError extends Error {}

export class ToolPreview {
  constructor(readonly value: unknown, readonly images: readonly string[]) {}
}
