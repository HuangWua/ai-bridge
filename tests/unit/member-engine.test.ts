import assert from "node:assert/strict";
import test from "node:test";
import { requireMemberCapabilities } from "../../src/agents/member-engine.js";
import { AgentOperationError } from "../../src/agents/types.js";
import { FakeAgent } from "../fakes/agent.js";

const classified = (kind: AgentOperationError["kind"]) => (error: unknown) => error instanceof AgentOperationError && error.kind === kind;

test("私聊无需模型结构化输出或写入能力", () => {
  const agent = new FakeAgent({ memberToolIsolation: "supported", structuredOutput: "unsupported", writeSandbox: "unsupported" });
  assert.doesNotThrow(() => requireMemberCapabilities(agent));
});

test("成员必需能力未知、禁用或缺失时拦截，按任务额外检查模型、图片和技能", async () => {
  const base = ["memberToolIsolation", "readOnlySandbox", "networkPolicy", "singleAgentEnforcement",
    "conversation", "turn", "turnInspection", "subscriptionRelease", "interruption"];
  for (const feature of [...base, "images", "skills", "modelSelection"]) {
    for (const state of ["unknown", "unsupported", "missing"] as const) {
      const agent = new FakeAgent({ memberToolIsolation: "supported" }, "offline");
      const snapshot = agent.capabilities();
      if (state === "missing") delete snapshot.features[feature];
      else snapshot.features[feature] = state;
      agent.capabilities = () => snapshot;
      if (base.includes(feature)) {
        assert.throws(() => requireMemberCapabilities(agent), classified("capability-unavailable"));
      } else {
        assert.doesNotThrow(() => requireMemberCapabilities(agent));
        assert.throws(() => requireMemberCapabilities(agent, [feature]), classified("capability-unavailable"));
      }
      assert.equal(agent.started, false);
      assert.equal(agent.turnOptions.length, 0);
    }
  }
});
