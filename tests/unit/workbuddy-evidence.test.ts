import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  parseWorkBuddyEvidenceSnapshot,
  type WorkBuddyEvidenceSnapshot,
} from "../../src/adapters/workbuddy/evidence.js";

const file = new URL("../../docs/platform-evolution/evidence/topic-5-b0-capabilities-2026-09-29.json", import.meta.url);
const source = JSON.parse(readFileSync(file, "utf8")) as unknown;

function snapshot(): WorkBuddyEvidenceSnapshot {
  return structuredClone(parseWorkBuddyEvidenceSnapshot(source));
}

test("B0 evidence lists both profiles and the complete Gateway feature set without claiming support", () => {
  const parsed = snapshot();
  assert.deepEqual(parsed.profiles.map((profile) => profile.profile), ["local-assistant", "cloud-acp"]);
  for (const profile of parsed.profiles) {
    assert.equal(profile.providerVersion, null);
    assert.equal(Object.keys(profile.features).length, 16);
    assert.ok(Object.values(profile.features).every((evidence) => evidence.state === "unknown"));
  }
});

test("evidence index rejects missing or cross-profile feature evidence", () => {
  const missing = snapshot();
  delete missing.profiles[0]!.features.conversation;
  assert.throws(() => parseWorkBuddyEvidenceSnapshot(missing), /exact Gateway feature set/);

  const mismatch = snapshot();
  mismatch.sources[0]!.appliesTo = "local-assistant";
  assert.throws(() => parseWorkBuddyEvidenceSnapshot(mismatch), /does not match its profile/);
});

test("supported evidence requires a provider version and both positive and negative probe references", () => {
  const noProof = snapshot();
  noProof.profiles[0]!.features.conversation = {
    state: "supported", sourceIds: ["S-CN"], questionIds: ["L04"],
    vendorContractRef: "vendor-v1", positiveProbeRef: "probe-positive", negativeProbeRef: "probe-negative",
  };
  assert.throws(() => parseWorkBuddyEvidenceSnapshot(noProof), /without a provider version/);

  const noNegativeProbe = snapshot();
  noNegativeProbe.profiles[0]!.providerVersion = "v1";
  noNegativeProbe.profiles[0]!.features.conversation = {
    state: "supported", sourceIds: ["S-CN"], questionIds: ["L04"],
    vendorContractRef: "vendor-v1", positiveProbeRef: "probe-positive",
  } as WorkBuddyEvidenceSnapshot["profiles"][number]["features"][string];
  assert.throws(() => parseWorkBuddyEvidenceSnapshot(noNegativeProbe), /invalid shape/);
});

test("evidence index accepts only official public document URLs and unique profiles", () => {
  const sourceUrl = snapshot();
  sourceUrl.sources[0]!.url = "https://example.invalid/docs/openapi";
  assert.throws(() => parseWorkBuddyEvidenceSnapshot(sourceUrl), /not a public official document/);

  const duplicate = snapshot();
  duplicate.profiles[1]!.profile = "local-assistant";
  assert.throws(() => parseWorkBuddyEvidenceSnapshot(duplicate), /profiles are duplicated/);
});
