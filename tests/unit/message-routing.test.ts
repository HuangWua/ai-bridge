import assert from "node:assert/strict";
import test from "node:test";
import type { MessageCapabilityRecord } from "../legacy/presentation/capabilities.js";
import {
  isVerifiedCombinedCapability,
  resolveTaskMessageSnapshot,
} from "../legacy/presentation/message-routing.js";
import { testConfig } from "../legacy/config.js";

const observedAt = "2026-09-12T00:00:00.000Z";
const now = new Date("2026-09-12T01:00:00.000Z").getTime();

function capability(
  status: MessageCapabilityRecord["status"] = "VERIFIED",
  expiresAt = "2026-10-12T00:00:00.000Z",
): MessageCapabilityRecord {
  return {
    capability: "combined-stream-card",
    status,
    source: "native-visual-probe",
    observedAt,
    expiresAt,
    updatedAt: observedAt,
  };
}

function designer(proactiveSend: boolean, taskCards = true) {
  const config = testConfig(process.cwd(), process.cwd());
  config.messageDesign.mode = "designer-v1";
  config.wecom.proactiveSend = proactiveSend;
  config.wecom.taskCards = taskCards;
  return config;
}

test("classic mode freezes the validated classic route regardless of new capability evidence", () => {
  const config = testConfig(process.cwd(), process.cwd());
  config.wecom.proactiveSend = true;
  const snapshot = resolveTaskMessageSnapshot(config, capability(), now);
  assert.equal(snapshot.mode, "classic");
  assert.equal(snapshot.templateVersion, "classic-v3");
  assert.equal(snapshot.route, "classic");
  assert.deepEqual(snapshot.profile?.result, config.messageDesign.result);
  assert.deepEqual(snapshot.profile?.stream, config.messageDesign.stream);
});

test("designer routing follows the capability and authorization gates", () => {
  assert.equal(resolveTaskMessageSnapshot(designer(false, false), capability(), now).route, "stream-only");
  assert.equal(resolveTaskMessageSnapshot(designer(false), capability(), now).route, "combined-stream-card");
  assert.equal(resolveTaskMessageSnapshot(designer(true), capability("UNSUPPORTED"), now).route, "stream-plus-card");
  assert.equal(resolveTaskMessageSnapshot(designer(true), capability("VERIFIED", "2026-09-01T00:00:00.000Z"), now).route, "stream-plus-card");
  assert.equal(resolveTaskMessageSnapshot(designer(false), null, now).route, "stream-only");
});

test("combined capability requires a live verified visual record", () => {
  assert.equal(isVerifiedCombinedCapability(capability(), now), true);
  assert.equal(isVerifiedCombinedCapability(capability("UNSUPPORTED"), now), false);
  assert.equal(isVerifiedCombinedCapability(capability("VERIFIED", "2026-09-12T01:00:00.000Z"), now), false);
  assert.equal(isVerifiedCombinedCapability(null, now), false);
});

test("designer task snapshots are detached from later configuration edits", () => {
  const config = designer(true);
  const snapshot = resolveTaskMessageSnapshot(config, null, now);
  config.messageDesign.stream.maxActivityItems = 1;
  config.messageDesign.cards.showProject = false;
  config.messageDesign.mode = "classic";
  assert.equal(snapshot.mode, "designer-v1");
  assert.equal(snapshot.route, "stream-plus-card");
  assert.equal(snapshot.profile?.stream.maxActivityItems, 5);
  assert.equal(snapshot.profile?.cards.showProject, true);
});
