// Executed only by shared-directories.ts. No config, account or shell.
// File names stay in this process. A blocked network mount cannot consume
// the bridge's filesystem worker pool.
import { accessSync, constants, lstatSync, opendirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

try {
  const root = readFileSync(0, "utf8");
  if (!path.isAbsolute(root) || root !== path.resolve(root)) process.exit(10);
  const info = lstatSync(root);
  if (!info.isDirectory() || realpathSync.native(root) !== root) process.exit(10);
  accessSync(root, constants.R_OK | constants.X_OK);
  const directory = opendirSync(root, { bufferSize: 1 });
  try { directory.readSync(); } finally { directory.closeSync(); }
  const after = lstatSync(root);
  if (info.dev !== after.dev || info.ino !== after.ino || !after.isDirectory()
      || realpathSync.native(root) !== root) process.exit(10);
  process.stdout.write([info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(","));
} catch (error) {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EACCES" || code === "EPERM") process.exitCode = 11;
  else if (code === "ENOTDIR" || code === "ELOOP") process.exitCode = 10;
  else if (code === "ETIMEDOUT") process.exitCode = 12;
  else process.exitCode = 13;
}
