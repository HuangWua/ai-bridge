import path from "node:path";
import { lstat } from "node:fs/promises";
import { assertExistingPathInside, assertLexicalPathInside, canonicalDirectory } from "../security/paths.js";
import type { ArtifactRecord } from "../storage/database.js";

export async function artifactDeliveryPath(stateDir: string, taskId: string, artifact: ArtifactRecord): Promise<string> {
  if (artifact.taskId !== taskId) throw new Error("Artifact is not bound to this task");
  const root = await canonicalDirectory(path.join(stateDir, "tasks"));
  const output = assertLexicalPathInside(root, path.join(root, taskId, "output"));
  const resolved = await assertExistingPathInside(root, artifact.safePath);
  assertLexicalPathInside(output, resolved);
  if (!(await lstat(resolved)).isFile()) throw new Error("Artifact is not a regular file");
  return resolved;
}
