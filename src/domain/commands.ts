// Explicit client actions never grant additional access.
export const attachmentCommand = /^\/attachments\s+only\s+(?=\S)/iu;

export type BridgeCommand =
  | { type: "submit"; prompt: string }
  | { type: "help" | "skills" | "new-session" | "session" | "sessions" | "invalid" }
  | { type: "resume"; sessionId: string }
  | { type: "status" | "cancel"; taskId?: string }
  | { type: "input"; action: "status" | "send" | "cancel" }
  | { type: "use-skill"; name: string }
  | { type: "attachments"; page?: number }
  | { type: "use-attachment"; attachmentId: string }
  | { type: "artifacts"; taskId: string };

export function parseCommand(input: string): BridgeCommand {
  const text = input.trim();
  const invalid = { type: "invalid" } as const;
  if (!text) return invalid;
  if (!text.startsWith("/")) return { type: "submit", prompt: text };
  const token = text.split(/\s/u, 1)[0]!;
  // Preserve line breaks and spaces in explicit prompts, including code.
  const value = text.slice(token.length).trim();
  switch (token.toLowerCase()) {
    case "/run": return value ? { type: "submit", prompt: value } : invalid;
    case "/help": return { type: "help" };
    case "/new": return value ? invalid : { type: "new-session" };
    case "/session": return value ? invalid : { type: "session" };
    case "/sessions": return value ? invalid : { type: "sessions" };
    case "/resume": return value ? { type: "resume", sessionId: value.toUpperCase() } : invalid;
    case "/status":
    case "/cancel": {
      const type = token.toLowerCase() === "/cancel" ? "cancel" : "status";
      return value ? { type, taskId: value.toUpperCase() } : { type };
    }
    case "/input": {
      const action = value.toLowerCase() || "status";
      return action === "send" || action === "cancel" || action === "status" ? { type: "input", action } : invalid;
    }
    case "/skills": return value ? invalid : { type: "skills" };
    case "/use-skill": return value ? { type: "use-skill", name: value } : invalid;
    case "/attachments": {
      if (!value) return { type: "attachments" };
      if (attachmentCommand.test(text)) return { type: "submit", prompt: text };
      const page = /^list(?:\s+([1-9]\d{0,5}))?$/iu.exec(value);
      if (page) return { type: "attachments", page: Number(page[1] ?? 1) };
      const pick = /^use\s+(F-[A-Z0-9-]+)$/iu.exec(value);
      return pick ? { type: "use-attachment", attachmentId: pick[1]!.toUpperCase() } : invalid;
    }
    case "/artifacts": return value && !/\s/u.test(value) ? { type: "artifacts", taskId: value.toUpperCase() } : invalid;
    default: return invalid;
  }
}
