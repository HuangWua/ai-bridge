// Old owner-only tests run against a fake role, never the live Codex adapter.
import { FakeCodex } from "../helpers.js";
import { CodexResponseFailure } from "../../src/adapters/codex/types.js";
import { AgentResponseFailure } from "../../src/agents/types.js";
import type { AgentRequest, AgentRequestResponse, AgentTurnOptions } from "../../src/agents/types.js";

export class HistoricalCodex extends FakeCodex {
  readonly historicalOptions: (AgentTurnOptions & { outputSchema?: unknown })[] = [];

  override capabilities() {
    const base = super.capabilities();
    return { ...base, features: { ...base.features, approvals: "supported" as const,
      structuredOutput: "supported" as const, writeSandbox: "supported" as const } };
  }

  override beginTurn(options: AgentTurnOptions) {
    this.historicalOptions.push(options);
    return super.beginTurn(options);
  }

  override async respondToRequest(request: AgentRequest, response: AgentRequestResponse) {
    if (response.decision !== "approve") return super.respondToRequest(request, response);
    const id = request.id.slice(request.id.indexOf(":") + 1);
    const result = request.confirmation ? { action: "accept", content: {}, _meta: null } : { decision: "accept" };
    try { await this.respond(request.id.startsWith("number:") ? Number(id) : id, result); }
    catch (error) {
      if (error instanceof CodexResponseFailure) throw new AgentResponseFailure(error.message, error.kind);
      throw error;
    }
  }
}
