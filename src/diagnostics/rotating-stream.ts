import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  statSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";

function dateKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function ensurePrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Diagnostic log path is not a regular directory: ${directory}`);
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error(`Diagnostic log directory is not owned by the current user: ${directory}`);
  }
  if ((info.mode & 0o077) !== 0) chmodSync(directory, 0o700);
}

export interface RotatingJsonlStreamOptions {
  directory: string;
  prefix: string;
  maxFileBytes: number;
}

/** A small synchronous destination optimized for low-volume local diagnostic events. */
export class RotatingJsonlStream extends Writable {
  private fileDescriptor: number | null = null;
  private currentDate = "";
  private currentSequence = 0;
  private currentBytes = 0;

  constructor(private readonly options: RotatingJsonlStreamOptions) {
    super({ decodeStrings: true });
    if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/u.test(options.prefix)) throw new Error("Invalid diagnostic log prefix");
    if (!Number.isSafeInteger(options.maxFileBytes) || options.maxFileBytes < 64 * 1024) {
      throw new Error("Diagnostic log maxFileBytes must be at least 64 KiB");
    }
    ensurePrivateDirectory(path.resolve(options.directory));
  }

  override _write(chunk: string | Buffer, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    try {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      this.ensureOpen(buffer.length);
      if (this.fileDescriptor === null) throw new Error("Diagnostic log file is not open");
      writeSync(this.fileDescriptor, buffer);
      this.currentBytes += buffer.length;
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    try {
      this.closeCurrent();
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    try {
      this.closeCurrent();
      callback(error);
    } catch (closeError) {
      callback(closeError instanceof Error ? closeError : new Error(String(closeError)));
    }
  }

  private ensureOpen(nextBytes: number): void {
    const today = dateKey();
    if (this.fileDescriptor === null || this.currentDate !== today) {
      this.openForDate(today);
      return;
    }
    if (this.currentBytes > 0 && this.currentBytes + nextBytes > this.options.maxFileBytes) {
      this.openSequence(today, this.currentSequence + 1);
    }
  }

  private openForDate(day: string): void {
    const expression = new RegExp(`^${escapeRegExp(this.options.prefix)}\\.${escapeRegExp(day)}\\.(\\d{3})\\.jsonl$`, "u");
    let sequence = 1;
    for (const entry of readdirSync(this.options.directory, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const match = expression.exec(entry.name);
      if (match?.[1]) sequence = Math.max(sequence, Number(match[1]));
    }
    const candidate = path.join(this.options.directory, this.fileName(day, sequence));
    const size = statSync(candidate, { throwIfNoEntry: false })?.size ?? 0;
    this.openSequence(day, size >= this.options.maxFileBytes ? sequence + 1 : sequence);
  }

  private openSequence(day: string, sequence: number): void {
    this.closeCurrent();
    const filePath = path.join(this.options.directory, this.fileName(day, sequence));
    const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW;
    const descriptor = openSync(filePath, flags, 0o600);
    const info = fstatSync(descriptor);
    if (!info.isFile()) {
      closeSync(descriptor);
      throw new Error(`Diagnostic log destination is not a regular file: ${filePath}`);
    }
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
      closeSync(descriptor);
      throw new Error(`Diagnostic log file is not owned by the current user: ${filePath}`);
    }
    if ((info.mode & 0o077) !== 0) chmodSync(filePath, 0o600);
    this.fileDescriptor = descriptor;
    this.currentDate = day;
    this.currentSequence = sequence;
    this.currentBytes = info.size;
  }

  private fileName(day: string, sequence: number): string {
    return `${this.options.prefix}.${day}.${String(sequence).padStart(3, "0")}.jsonl`;
  }

  private closeCurrent(): void {
    if (this.fileDescriptor !== null) closeSync(this.fileDescriptor);
    this.fileDescriptor = null;
    this.currentBytes = 0;
  }
}
