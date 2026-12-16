import { readFileSync } from "node:fs";
import { parseWorkBuddyEvidenceSnapshot } from "../src/adapters/workbuddy/evidence.js";

const file = new URL("../docs/platform-evolution/evidence/topic-5-b0-capabilities-2026-09-29.json", import.meta.url);
const snapshot = parseWorkBuddyEvidenceSnapshot(JSON.parse(readFileSync(file, "utf8")) as unknown);
if (snapshot.profiles.some(({ providerVersion, features }) => providerVersion !== null
  || Object.values(features).some(({ state }) => state !== "unknown"))) {
  throw new Error("B0 public-only evidence must remain unknown; add a new versioned evidence snapshot after B1/B3");
}
const counts = snapshot.profiles.map(({ profile, features }) => {
  const states = Object.values(features).reduce<Record<string, number>>((acc, evidence) => {
    acc[evidence.state] = (acc[evidence.state] ?? 0) + 1;
    return acc;
  }, {});
  return `${profile}: ${states.supported ?? 0} supported, ${states.unsupported ?? 0} unsupported, ${states.unknown ?? 0} unknown`;
});
process.stdout.write(`WorkBuddy offline evidence index valid (${snapshot.observedAt}); ${counts.join("; ")}. This is not a provider Go decision.\n`);
