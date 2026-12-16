import assert from "node:assert/strict";
import test from "node:test";
import type { ProjectRecord, SessionRecord } from "../../src/domain/types.js";
import { taskPolicyDigest } from "../legacy/config/policy.js";
import { testConfig } from "../legacy/config.js";

function fixture() {
  const config = testConfig(process.cwd(), "/tmp/wecom-codex-policy-test");
  const project: ProjectRecord = {
    alias: "test",
    displayName: "Test project",
    root: process.cwd(),
    enabled: true,
    allowWrite: true,
    requireWorktreeForWrite: true,
    networkAccess: false,
    skills: [],
    mcpServers: {},
    plugins: {},
  };
  const timestamp = new Date(0).toISOString();
  const session: SessionRecord = {
    id: "S-policy",
    sessionKey: "session-key",
    installationId: config.installationId,
    botId: "bot",
    senderId: "user-1",
    channelKey: "user-1",
    projectAlias: project.alias,
    sessionAlias: "default",
    codexThreadId: null,
    selectedSkill: null,
    selectedSkillPluginId: null,
    selectedModel: null,
    selectedReasoningEffort: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  return { config, project, session };
}

test("thread policy digest ignores delivery-only revisions and tracks execution policy", () => {
  const { config, project, session } = fixture();
  const original = taskPolicyDigest(config, project, session, "analyze");
  assert.match(original, /^runtime-v3:[a-f0-9]{64}$/u);

  config.revision += 1;
  config.wecom.proactiveSend = !config.wecom.proactiveSend;
  config.wecom.fileAckTimeoutMs += 1000;
  assert.equal(taskPolicyDigest(config, project, session, "analyze"), original);

  project.skills = [
    { name: "second", pluginId: null, enabled: true },
    { name: "first", pluginId: "fixture", enabled: true },
  ];
  const orderedSkills = taskPolicyDigest(config, project, session, "analyze");
  project.skills.reverse();
  assert.equal(taskPolicyDigest(config, project, session, "analyze"), orderedSkills);

  config.codex.networkAccess = true;
  project.networkAccess = true;
  assert.notEqual(taskPolicyDigest(config, project, session, "analyze"), original);
  assert.notEqual(taskPolicyDigest(config, project, session, "edit"), original);
});
