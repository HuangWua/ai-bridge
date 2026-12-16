import { assistantScope } from "../../src/domain/assistant.js";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { MemberEngine } from "../../src/agents/member-engine.js";
import { AttachmentService } from "../../src/attachments/service.js";
import { SessionService } from "../../src/domain/sessions.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { ArtifactService } from "../../src/tasks/artifacts.js";
import { MemberSupport } from "../../src/tasks/member-support.js";
import { FakeChannelAdapter } from "./channel.js";
import { captureLogger, testConfig } from "../helpers.js";

export async function memberEngineFixture(t: TestContext, engine: MemberEngine) {
  const root = await mkdtemp(path.join(os.tmpdir(), "member-turn-fixture-"));
  const project = path.join(root, "project");
  await mkdir(project);
  const config = testConfig(project, path.join(root, "state"));
  Object.assign(config.members, { enabled: true, model: "fixture", reasoningEffort: "low" });
  config.members.sharing.publicSearch = true;
  const db = new BridgeDatabase(path.join(config.stateDir, "fixture.sqlite"));
  db.initialize();
  const channel = new FakeChannelAdapter();
  const { logger, records } = captureLogger();
  const attachments = new AttachmentService(config, db, undefined, logger, channel);
  const serviceFor = (selected: MemberEngine) => new MemberSupport(config, db, new SessionService(config, db), channel,
    new ArtifactService(config, db), logger, {
      projectAlias: assistantScope(config), ...config.members,
      ...selected,
    });
  let service = serviceFor(engine);
  let serial = 0;
  const send = (text: string, sender = "member", stream = false) => service.handle({
    kind: "message", providerMessageId: String(++serial), eventRef: String(serial),
    occurredAt: new Date().toISOString(), timeSource: "provider",
    identity: { channelKind: "wecom", installationId: config.installationId, channelAccountId: "bot",
      senderIdentityId: sender, conversation: { kind: "direct", id: sender } },
    parts: [{ kind: "text", text, source: "typed", ordinal: 0 }],
    reply: { handle: "reply-" + serial, expiresAt: new Date(Date.now() + 60_000).toISOString(), actions: stream ? ["text", "file", "stream"] : ["text", "file"] },
  }, attachments);
  t.after(async () => {
    await service.stop();
    await channel.stop();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  await channel.start();
  service.start("bot");
  return { db, config, records, channel, send, async restartWith(selected: MemberEngine) {
    await service.stop();
    service = serviceFor(selected);
    service.start("bot");
  } };
}
