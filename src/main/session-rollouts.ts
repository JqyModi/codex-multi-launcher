import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";

const maxHeader = 1024 * 1024;
const directories = ["sessions", "archived_sessions"];

export interface SessionSyncReport {
  copied: number;
  preserved: number;
  skipped: { missing: number; invalid: number; outsideScope: number };
  failures: Array<{ id: string; reason: string }>;
}

export interface SessionReference {
  id: string;
  rolloutPath: string;
  cwd: string;
}

// Read only the header when discovering unindexed sessions. During copying,
// stream the rest verbatim so very large histories never have to fit in RAM.
async function* readRollout(file: string) {
  const input = createReadStream(file);
  try {
    if (file.endsWith(".zst")) {
      const decoder = zlib.createZstdDecompress();
      input.on("error", error => decoder.destroy(error));
      yield* input.pipe(decoder);
    } else {
      yield* input;
    }
  } finally {
    input.destroy();
  }
}

async function* splitHeader(file: string): AsyncGenerator<Buffer> {
  let header: Buffer | undefined = Buffer.alloc(0);
  for await (const chunk of readRollout(file)) {
    if (!header) {
      yield chunk;
      continue;
    }
    const end = chunk.indexOf(10);
    const fragment = end === -1 ? chunk : chunk.subarray(0, end);
    if (header.length + fragment.length > maxHeader) throw new Error("Session header exceeds 1 MiB");
    header = Buffer.concat([header, fragment]);
    if (end !== -1) {
      yield header;
      header = undefined;
      yield chunk.subarray(end);
    }
  }
  if (header) yield header;
}

function parseMetadata(header: Buffer) {
  const event = JSON.parse(header.toString("utf8"));
  // Subagents share the parent session_id but have distinct thread IDs.
  const id = event?.payload?.id ?? event?.payload?.session_id;
  if (event?.type !== "session_meta" || typeof id !== "string" || !id) return null;
  return { id, cwd: event.payload.cwd, event };
}

async function copyRollout(file: string, dest: string, id: string, provider: string) {
  const temp = `${dest}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(dest), { recursive: true });
  async function* withProvider() {
    let first = true;
    for await (const chunk of splitHeader(file)) {
      if (!first) {
        yield chunk;
        continue;
      }
      first = false;
      const meta = parseMetadata(chunk);
      if (!meta || meta.id !== id) throw new Error("Session ID mismatch");
      meta.event.payload.model_provider = provider;
      yield Buffer.from(JSON.stringify(meta.event));
    }
  }
  try {
    await pipeline(withProvider(), createWriteStream(temp, { mode: 0o600, flags: "wx" }));
    // Never replace a destination session that may have been continued locally.
    await fs.copyFile(temp, dest, fs.constants.COPYFILE_EXCL);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function* files(root: string): AsyncGenerator<string> {
  const stat = await fs.lstat(root).catch(() => null);
  if (!stat?.isDirectory()) return;
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) yield* files(file);
    else if (entry.isFile() && /\.jsonl(?:\.zst)?$/.test(file)) yield file;
  }
}

function failureReason(error: unknown): string {
  if (error instanceof SyntaxError) return "Invalid session header";
  if (error instanceof Error && "code" in error) return String(error.code);
  if (error instanceof Error && /^(Session |Conflicting |Invalid destination)/.test(error.message)) return error.message;
  return "Rollout import failed";
}

async function regular(file: string) {
  const stat = await fs.lstat(file).catch(() => null);
  return Boolean(stat?.isFile() && stat.size);
}

export async function importRollouts(
  source: string, target: string, provider: string, references: SessionReference[],
  existing: Map<string, string>, selected: (id: string, cwd: string) => boolean, report: SessionSyncReport
): Promise<Map<string, string>> {
  const imported = new Map<string, string>();
  const indexed = new Set(references.map(ref => ref.id));
  const available = new Set<string>();
  for (const directory of directories) {
    for await (const file of files(path.join(source, directory))) available.add(file);
  }
  async function accept(id: string, file: string) {
    const dest = path.join(target, path.relative(source, file)).replace(/\.zst$/, "");
    const prior = existing.get(id) ?? dest;
    const relative = path.relative(target, prior);
    if (!directories.includes(relative.split(path.sep)[0])) throw new Error("Invalid destination session path");
    for (const candidate of [prior, prior + ".zst"]) {
      if (!(await regular(candidate))) continue;
      for await (const header of splitHeader(candidate)) {
        if (parseMetadata(header)?.id !== id) throw new Error("Conflicting destination session");
        break;
      }
      imported.set(id, prior);
      report.preserved++;
      return;
    }
    await copyRollout(file, dest, id, provider);
    imported.set(id, dest);
    report.copied++;
  }
  for (const { id, cwd, rolloutPath } of references) {
    // The database frequently keeps the logical .jsonl path after compression.
    const file = available.has(rolloutPath) ? rolloutPath : rolloutPath + ".zst";
    available.delete(rolloutPath);
    const compressed = available.delete(rolloutPath + ".zst");
    if (!selected(id, cwd)) { report.skipped.outsideScope++; continue; }
    if (file !== rolloutPath && !compressed) { report.skipped.missing++; continue; }
    try {
      await accept(id, file);
    } catch (error) {
      report.failures.push({ id, reason: failureReason(error) });
    }
  }
  // Older profiles may only have rollouts, with no corresponding state row.
  for (const file of available) {
    let id = "unindexed";
    try {
      for await (const header of splitHeader(file)) {
        const meta = parseMetadata(header);
        if (!meta || typeof meta.cwd !== "string") { report.skipped.invalid++; break; }
        id = meta.id;
        if (imported.has(id)) {
          // A continued thread may have several files with the same ID. Its
          // history_base points at an earlier rollout outside the current row.
          const dest = path.join(target, path.relative(source, file)).replace(/\.zst$/, "");
          if (!(await regular(dest)) && !(await regular(dest + ".zst"))) {
            await copyRollout(file, dest, id, provider);
          }
          break;
        }
        if (indexed.has(id)) break;
        if (!selected(id, meta.cwd)) { report.skipped.outsideScope++; break; }
        await accept(id, file);
        break;
      }
    } catch (error) {
      report.failures.push({ id, reason: failureReason(error) });
    }
  }
  return imported;
}
