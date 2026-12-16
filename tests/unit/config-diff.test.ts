import assert from "node:assert/strict";
import test from "node:test";
import { diffConfigs } from "../../src/config/diff.js";
import { testConfig } from "../helpers.js";

test("缩短上传附件或生成文件保留期会影响历史文件，延长则不标为高风险", () => {
  const before = testConfig("/tmp/project", "/tmp/state");
  const after = structuredClone(before);
  after.retention.attachmentDays = 1;
  after.retention.artifactDays = 5;
  assert.deepEqual(diffConfigs(before, after).map(c => [c.path, c.risk]), [
    ["/retention/artifactDays", "high"], ["/retention/attachmentDays", "high"],
  ]);
  assert.ok(diffConfigs(after, before).every(c => c.risk === "low"));
});

test("逐项列出更改、转义来源标识，避免回显凭据路径和完整授权摘要", () => {
  const base = testConfig("/tmp/project", "/tmp/state");
  const next = structuredClone(base);
  next.members.enabled = true;
  next.members.sharing.tools["plugin/tool"] = "b".repeat(64);
  next.members.sharing.skills["user/work"] = "a".repeat(64);
  next.members.sharing.publicSearch = true;
  next.wecom.credentialsFile = "/private/secret-file";
  const changes = diffConfigs(base, next);
  assert.deepEqual(changes.filter(c => c.risk === "high").map(c => c.path), [
    "/members/enabled", "/members/sharing/publicSearch", "/members/sharing/skills/user~1work", "/members/sharing/tools/plugin~1tool",
  ]);
  assert.doesNotMatch(JSON.stringify(changes), /secret-file|a{64}|b{64}/);
  assert.ok(diffConfigs(next, base).every(change => change.risk !== "high"));
});
