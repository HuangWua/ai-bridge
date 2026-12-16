// Only this installer's own unfinished preparation can be resumed. Never read
// credential contents, or turn a missing file during submission into a new setup.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

class SetupFailure extends Error {}
function stop(reason) { throw new SetupFailure(reason); }
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

export function setupFailure(error, phase) {
  if (error instanceof SetupFailure) return error.message;
  if (["ENOSPC", "EDQUOT"].includes(error?.code)) return "SPACE";
  if (phase === "STATE" && ["EACCES", "EPERM", "EROFS"].includes(error?.code)) return "ACCESS";
  return phase;
}

export async function checkInstallation({ home, state, agent, current, existingControlApp }) {
  if (process.getuid() === 0) stop("ACCOUNT");
  let app;
  try { app = await existingControlApp(home); }
  catch (error) {
    if (error.code) throw error;
    stop("APP_CONFLICT");
  }
  if (app) stop("EXISTING");
  if (stat(path.join(state, ".runtime/bridge.lock"))) stop("RUNNING");
  if (stat(agent) || stat(current)) stop("SERVICE_EXISTS");
  if (stat(path.join(state, "bridge.sqlite"))) stop("DATABASE");
}

function privateEntry(file, directory, reason) {
  const info = stat(file);
  if (!info || !(directory ? info.isDirectory() : info.isFile()) ||
      info.uid !== process.getuid() || (info.mode & 0o077)) stop(reason);
}

// Compare only metadata. A second form must not replace credentials submitted
// by another installer while the first form was open.
export function credentialIdentity(state, expected) {
  const file = path.join(state, "credentials.json");
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (info) privateEntry(file, false, "CREDENTIAL_FILE");
  const identity = info ? [info.dev, info.ino, info.ctimeNs].join(":") : null;
  if (expected !== undefined && expected !== identity) stop("CREDENTIAL_FILE");
  return identity;
}

export function initialConfiguration(state, template, expectedId) {
  const config = path.join(state, "config.json");
  // Keep the original marker so an interrupted 4.2.6 download can resume.
  const marker = path.join(state, ".first-install-426");
  const preparing = expectedId === undefined;
  if (preparing && !stat(state)) fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  privateEntry(state, true, "STATE");
  if (preparing && !stat(marker) && fs.readdirSync(state).length === 0) {
    fs.writeFileSync(marker, randomUUID(), { flag: "wx", mode: 0o600 });
  }
  privateEntry(marker, false, preparing ? "STATE" : "CHANGED");
  const id = fs.readFileSync(marker, "utf8");
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(id)
      || (!preparing && id !== expectedId)) stop("CHANGED");
  const initial = { ...template, installationId: id };
  if (preparing && !stat(config)) {
    fs.writeFileSync(config, JSON.stringify(initial, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  }
  privateEntry(config, false, "CHANGED");
  const contents = fs.readFileSync(config, "utf8");
  let saved;
  try { saved = JSON.parse(contents); } catch { stop("CHANGED"); }
  if (!isDeepStrictEqual(saved, initial)) stop("CHANGED");
  credentialIdentity(state);
  try { fs.accessSync(state, fs.constants.W_OK | fs.constants.X_OK); }
  catch { stop("WRITE"); }
  return id;
}
