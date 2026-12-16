import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import type { BridgeConfig } from "../config/schema.js";
import type { TaskRecord } from "../domain/types.js";
import { assertLexicalPathInside } from "../security/paths.js";
import type { ArtifactRecord, BridgeDatabase } from "../storage/database.js";
import { opaqueId, sha256 } from "../utils/ids.js";
import { checkFilenames, type MemberFile } from "./member-files.js";

export class ArtifactService {
  constructor(private readonly config: BridgeConfig, protected readonly database: BridgeDatabase) {}

  outputDirectory(taskId: string): string {
    if (!/^[A-Za-z0-9_-]+$/u.test(taskId)) throw new Error("Invalid task artifact identity");
    const root = path.join(this.config.stateDir, "tasks");
    const revision = this.database.getTask(taskId)?.inputRevision ?? 0;
    return assertLexicalPathInside(root, path.join(root, taskId, "output", ...(revision ? ["reply-" + revision] : [])));
  }

  private async checkedDirectory(taskId: string, create: boolean): Promise<string> {
    const expected = this.outputDirectory(taskId);
    const root = await realpath(this.config.stateDir);
    let current = root;
    for (const name of path.relative(this.config.stateDir, expected).split(path.sep)) {
      current = path.join(current, name);
      if (create) await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Artifact directory must not contain symlinks");
    }
    if (await realpath(expected) !== current) throw new Error("Artifact directory changed during validation");
    return current;
  }

  async writeReviewed(taskId: string, files: MemberFile[], signal: AbortSignal, revision?: number) {
    checkFilenames(files);
    return this.writeFiles(taskId, files, signal, revision);
  }

  protected async writeFile(taskId: string, filename: string, content: string | Buffer, mimeType: string,
    signal?: AbortSignal, revision?: number): Promise<ArtifactRecord> {
    return (await this.writeFiles(taskId, [{ filename, data: content, mime: mimeType }], signal, revision))[0]!;
  }

  private async writeFiles(taskId: string, files: { filename: string; data: string | Buffer; mime: string }[], signal?: AbortSignal,
    revision = this.database.getTask(taskId)?.inputRevision) {
    if (!files.length) return [];
    signal?.throwIfAborted();
    if (this.database.getTask(taskId)?.inputRevision !== revision) throw new Error("Output superseded");
    const outputDir = await this.checkedDirectory(taskId, true);
    const created: string[] = [];
    const records: ArtifactRecord[] = [];
    try {
      for (const { filename, data, mime } of files) {
        signal?.throwIfAborted();
        const filePath = assertLexicalPathInside(outputDir, path.join(outputDir, filename));
        const handle = await open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        created.push(filePath);
        try { await handle.writeFile(data); await handle.sync(); }
        finally { await handle.close(); }
        const record = await this.inspectFile(taskId, filePath, mime);
        if (record.sha256 !== sha256(data)) throw new Error("Artifact differs from reviewed content");
        records.push(record);
      }
      signal?.throwIfAborted();
      // Register the entire answer together. Never hold a SQLite lock across file I/O.
      this.database.transaction(() => {
        if (this.database.getTask(taskId)?.inputRevision !== revision) throw new Error("Output superseded");
        for (const record of records) this.database.createArtifact(record, true);
      });
      return records;
    } catch (error) {
      await Promise.allSettled(created.map(file => unlink(file)));
      throw error;
    }
  }

  async writeResult(task: TaskRecord, result: string, signal?: AbortSignal): Promise<ArtifactRecord> {
    return this.writeFile(task.id, "result.md", result, "text/markdown", signal, task.inputRevision);
  }

  protected async inspectFile(taskId: string, filePath: string, mimeType: string): Promise<ArtifactRecord> {
    const outputDir = await this.checkedDirectory(taskId, false);
    // Artifacts are flat files; reject a symlink in any intermediate directory.
    const resolved = assertLexicalPathInside(outputDir, path.join(await realpath(path.dirname(filePath)), path.basename(filePath)));
    if (path.dirname(resolved) !== outputDir || ![outputDir, path.resolve(this.outputDirectory(taskId))].includes(path.dirname(path.resolve(filePath)))) throw new Error("Artifact path is not canonical");
    const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW);
    let content: Buffer;
    let sizeBytes: number;
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size > 64 * 1024 * 1024) throw new Error("Artifact is not a bounded regular file");
      content = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < content.length) {
        const { bytesRead } = await handle.read(content, offset, content.length - offset, offset);
        if (!bytesRead) throw new Error("Artifact changed while being read");
        offset += bytesRead;
      }
      const after = await handle.stat();
      const linked = await lstat(resolved);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
        || linked.isSymbolicLink() || linked.ino !== before.ino || linked.dev !== before.dev
        || await this.checkedDirectory(taskId, false) !== outputDir) throw new Error("Artifact changed while being read");
      sizeBytes = before.size;
    } finally { await handle.close(); }
    const record: ArtifactRecord = {
      id: opaqueId(),
      taskId,
      safePath: resolved,
      sha256: sha256(content),
      sizeBytes,
      mimeType,
      deliveryStatus: "NOT_STARTED",
      createdAt: new Date().toISOString(),
    };
    return record;
  }
}
