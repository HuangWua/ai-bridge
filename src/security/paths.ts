import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

export function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export async function canonicalDirectory(directory: string): Promise<string> {
  const resolved = await realpath(directory);
  const stat = await lstat(resolved);
  if (!stat.isDirectory()) throw new Error(`${directory} is not a directory`);
  return resolved;
}

export async function assertExistingPathInside(root: string, candidate: string): Promise<string> {
  const [canonicalRoot, canonicalCandidate] = await Promise.all([realpath(root), realpath(candidate)]);
  if (!isPathInside(canonicalRoot, canonicalCandidate)) throw new Error("Path escapes its allowed root");
  return canonicalCandidate;
}

export function assertLexicalPathInside(root: string, candidate: string): string {
  const canonicalRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  if (!isPathInside(canonicalRoot, resolved)) throw new Error("Path escapes its allowed root");
  return resolved;
}

export function safeFilename(originalName: string, fallback = "attachment.bin"): string {
  const base = path.basename(originalName || fallback).normalize("NFKC");
  const cleaned = base.replace(/[\u0000-\u001f\u007f/\\:]/g, "_").replace(/^\.+/, "").slice(0, 160);
  return cleaned || fallback;
}
