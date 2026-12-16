import type { TaskTool } from "./task-tools.js";
import { AgentOperationError, requireAgentFeatures, type AgentAdapter, type AgentCapabilities, type AgentSkill } from "./types.js";

export interface VerifiedScope {
  tools: number;
  skills: number;
  toolKeys: string[];
  skillKeys: string[];
  unavailable?: string[];
}

export interface MemberRun {
  sessionId?: string;
  /** Set only by the explicit attachment command. Never inferred from the question. */
  attachmentsOnly?: boolean;
  skills: AgentSkill[];
  tools: readonly TaskTool[];
  signal: AbortSignal;
  current(): boolean;
  charge?(bytes: number): boolean;
  verified?(evidence: VerifiedScope): void;
}

export interface MemberEngine {
  warmup(refresh?: boolean): Promise<void>;
  watchSources?(changed: (refresh?: boolean) => void): () => void;
  listSkills(): Promise<AgentSkill[]>;
  createAgent(run: MemberRun): Promise<AgentAdapter>;
}

const required = [
  "memberToolIsolation", "readOnlySandbox", "networkPolicy", "singleAgentEnforcement",
  "conversation", "turn", "turnInspection", "subscriptionRelease", "interruption",
];

export function requireMemberCapabilities(agent: AgentAdapter, extra: readonly string[] = []): AgentCapabilities {
  return requireAgentFeatures(agent, [...required, ...extra]);
}

/** Only discovery and startup use this mapping. A submitted turn needs its own outcome. */
export async function prepareMemberEngine<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (cause) {
    if (cause instanceof AgentOperationError) throw cause;
    throw new AgentOperationError("temporary-unavailable", "共享助手引擎准备失败", { cause });
  }
}
