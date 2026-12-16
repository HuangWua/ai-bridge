// The pre-private-chat dispatcher is exercised only by historical tests.
import { isBareApprovalDecision, parseCommand, type BridgeCommand } from "../domain/commands.js";
import type { TaskMode } from "../../../src/domain/types.js";

type BridgeCommandOfType<T extends BridgeCommand["type"]> = Extract<BridgeCommand, { type: T }>;

export type InputBatchExecution = "default" | "run" | "edit";

export type ExplicitApprovalCommand = BridgeCommandOfType<"approve" | "deny" | "answer">;
export type DirectControlCommand = BridgeCommandOfType<"cancel" | "input">;
export type DirectQueryCommand = BridgeCommandOfType<
  | "help"
  | "projects"
  | "session"
  | "sessions"
  | "status"
  | "tasks"
  | "skills"
  | "tools"
  | "models"
  | "input"
  | "attachments"
  | "artifacts"
  | "worktrees"
>;
export type ContextMutationCommand = BridgeCommandOfType<
  | "retry"
  | "project"
  | "new-session"
  | "resume"
  | "archive"
  | "model"
  | "effort"
  | "use-skill"
  | "use-attachment"
  | "clear-attachments"
  | "cleanup-worktrees"
>;

export interface InboundIntentContext {
  readonly hasAttachments: boolean;
  readonly hasPendingApproval: boolean;
}

export type InboundIntentClass =
  | {
      readonly kind: "BATCH_INPUT";
      readonly execution: InputBatchExecution;
      readonly promptPart: string | null;
    }
  | {
      readonly kind: "DIRECT_APPROVAL";
      readonly source: "EXPLICIT";
      readonly command: ExplicitApprovalCommand;
    }
  | {
      readonly kind: "DIRECT_APPROVAL";
      readonly source: "BARE_DECISION";
      readonly command: null;
    }
  | { readonly kind: "DIRECT_CONTROL"; readonly command: DirectControlCommand }
  | { readonly kind: "DIRECT_QUERY"; readonly command: DirectQueryCommand }
  | { readonly kind: "CONTEXT_MUTATION"; readonly command: ContextMutationCommand }
  | { readonly kind: "INVALID_COMMAND"; readonly publicError: string };

export function resolveInputBatchMode(current: TaskMode, execution: InputBatchExecution): TaskMode {
  if (execution === "edit") return "edit";
  if (execution === "run") return "analyze";
  return current;
}

function explicitPromptPart(input: string): string {
  const trimmed = input.trim();
  const token = /^\/(?:run|edit)(?=\s|$)/iu.exec(trimmed)?.[0];
  return token ? trimmed.slice(token.length).trim() : trimmed;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled bridge command: ${JSON.stringify(value)}`);
}

export function classifyInboundIntent(input: string, context: InboundIntentContext): InboundIntentClass {
  const text = input.trim();
  if (!text && context.hasAttachments) {
    return { kind: "BATCH_INPUT", execution: "default", promptPart: null };
  }

  const command = parseCommand(input);
  if (command.type === "submit" && context.hasPendingApproval && isBareApprovalDecision(input)) {
    return { kind: "DIRECT_APPROVAL", source: "BARE_DECISION", command: null };
  }

  switch (command.type) {
    case "submit": {
      const execution = text.startsWith("/") ? (command.mode === "edit" ? "edit" : "run") : "default";
      return { kind: "BATCH_INPUT", execution, promptPart: execution === "default" ? text : explicitPromptPart(input) };
    }
    case "approve":
    case "deny":
    case "answer":
      return { kind: "DIRECT_APPROVAL", source: "EXPLICIT", command };
    case "cancel":
      return { kind: "DIRECT_CONTROL", command };
    case "input":
      return command.action === "status"
        ? { kind: "DIRECT_QUERY", command }
        : { kind: "DIRECT_CONTROL", command };
    case "invalid":
      return { kind: "INVALID_COMMAND", publicError: command.message };
    case "help":
    case "projects":
    case "session":
    case "sessions":
    case "status":
    case "tasks":
    case "skills":
    case "tools":
    case "models":
    case "attachments":
    case "artifacts":
    case "worktrees":
      return { kind: "DIRECT_QUERY", command };
    case "project":
    case "retry":
    case "new-session":
    case "resume":
    case "archive":
    case "model":
    case "effort":
    case "use-skill":
    case "use-attachment":
    case "clear-attachments":
    case "cleanup-worktrees":
      return { kind: "CONTEXT_MUTATION", command };
  }
  return assertNever(command);
}
