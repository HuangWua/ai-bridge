import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type { PreparedArtifactFile } from "../channels/types.js";
import type { ArtifactRecord } from "../storage/database.js";
import { artifactDeliveryPath } from "./artifact-path.js";

export function preparedArtifactFile(stateDir: string, taskId: string, artifact: ArtifactRecord,
  filename = path.basename(artifact.safePath)): PreparedArtifactFile {
  const safeFilename = path.basename(filename);
  if (safeFilename !== filename || !safeFilename) throw new Error("Artifact filename is invalid");
  return {
    artifactId: artifact.id,
    safeFilename,
    sha256: artifact.sha256,
    sizeBytes: artifact.sizeBytes,
    async readValidated() {
      const verifiedPath = await artifactDeliveryPath(stateDir, taskId, artifact);
      const bytes = await readFile(verifiedPath);
      if (bytes.byteLength !== artifact.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) {
        throw new Error("Artifact content changed before delivery");
      }
      return bytes;
    },
  };
}
