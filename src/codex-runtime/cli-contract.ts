import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { createUpdateRunner } from "./isolation.js";
import type { CliBuild } from "./cli-release.js";

type Schema = {
  $ref?: string; required?: string[]; properties?: Record<string, Schema>;
  enum?: string[]; oneOf?: Schema[]; definitions?: Record<string, Schema>;
};

// Starting a model turn would send data and consume quota. Check only the
// wire fields that the offline session probe cannot exercise. Extra fields,
// descriptions and unrelated methods can change independently of Bridge.
export function checkTurnContract(requests: Schema, events: Schema) {
  function check(doc: Schema, method: string, fields: string[], always = fields) {
    const variant = doc.oneOf?.find(x => x.properties?.method?.enum?.includes(method));
    const params = variant?.properties?.params;
    const shape = params?.$ref ? doc.definitions?.[params.$ref.split("/").at(-1)!] : params;
    if (!shape?.properties || fields.some(field => !Object.hasOwn(shape.properties!, field))
      || (doc === requests && shape.required?.some(field => !always.includes(field)))) throw new Error("CLI_PROTOCOL");
  }
  const start = ["input", "threadId", "cwd", "approvalPolicy", "approvalsReviewer", "model", "effort", "turnTrigger"];
  check(requests, "turn/start", [...start, "sandboxPolicy", "serviceTierForTurn"], start);
  check(requests, "turn/steer", ["threadId", "input", "expectedTurnId", "clientUserMessageId"]);
  check(requests, "turn/interrupt", ["threadId", "turnId"]);
  check(events, "turn/completed", ["threadId", "turn"]);
  check(events, "item/agentMessage/delta", ["threadId", "turnId", "delta"]);
}

export async function verifyCliProtocol(root: string, build: CliBuild, signal: AbortSignal) {
  const runner = await createUpdateRunner(root, build);
  try {
    const out = path.join(runner.workspace, "contract");
    await runner.run(["app-server", "generate-json-schema", "--out", out], { signal });
    async function schema(file: string): Promise<Schema> {
      const full = path.join(out, file + ".json");
      const stat = await lstat(full);
      if (!stat.isFile() || stat.size > 8 * 1024 ** 2) throw new Error("CLI_PROTOCOL");
      return JSON.parse(await readFile(full, "utf8"));
    }
    checkTurnContract(await schema("ClientRequest"), await schema("ServerNotification"));
    await runner.probe(signal);
  } finally { await runner.close(); }
}
