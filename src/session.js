/**
 * Locate and read session logs, including concatenated Zstandard frames.
 * A namespace import allows an explicit error on runtimes without Zstandard.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as zlib from 'node:zlib';

function sessionsRoot() {
  return path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'sessions');
}

/** Whether `node:zlib` provides Zstandard decompression. */
export function hasZstdSupport() {
  return typeof zlib.zstdDecompressSync === 'function';
}

function zstdUnavailable() {
  return new Error(
    `this Node runtime (${process.version}) has no zstd support in node:zlib, `
    + 'and DSH session logs are zstd-compressed. Node 22.15+, 23.8+ or 24+ is required.',
  );
}

/** Parse generation number from `session[.vN].jsonl[.zstd]`; -1 if unrelated. */
function generationOf(filename) {
  const m = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/.exec(filename);
  if (!m) return -1;
  return m[1] ? Number(m[1]) : 0;
}

/**
 * List all sessions, keeping the highest generation per session directory.
 * @returns {{id: string, file: string, gen: number, mtime: number, project: string}[]} newest first
 */
export function listSessions() {
  const found = [];
  const root = sessionsRoot();
  let projects;
  try {
    projects = fs.readdirSync(root);
  } catch {
    return found;
  }
  for (const project of projects) {
    const projectDir = path.join(root, project);
    let dirs;
    try {
      dirs = fs.readdirSync(projectDir);
    } catch {
      continue;
    }
    for (const dir of dirs) {
      const sessionDir = path.join(projectDir, dir);
      let files;
      try {
        files = fs.readdirSync(sessionDir);
      } catch {
        continue;
      }
      let best = null;
      for (const file of files) {
        const gen = generationOf(file);
        if (gen < 0) continue;
        const full = path.join(sessionDir, file);
        let stat;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (best === null || gen > best.gen || (gen === best.gen && stat.mtimeMs > best.mtime)) {
          best = { gen, file: full, mtime: stat.mtimeMs };
        }
      }
      if (best !== null) found.push({ id: dir, project, ...best });
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime);
}

/**
 * Locate the current-generation log file for a session id.
 * @param {string} sessionId
 * @returns {string|null}
 */
export function findSessionFile(sessionId) {
  if (typeof sessionId !== 'string' || !/^[\w-]+$/.test(sessionId)) return null;
  const all = listSessions();
  const hit = all.find((s) => s.id === sessionId) ?? all.find((s) => s.id.includes(sessionId));
  return hit ? hit.file : null;
}

/**
 * Find complete frame boundaries from the Zstandard layout, not payload magic.
 * Node 22 and early 24 may accept incomplete input without a decoder error.
 * https://github.com/facebook/zstd/blob/dev/doc/zstd_compression_format.md
 */
function zstdFrameEnd(buffer, start) {
  let cursor = start;
  const take = (bytes) => {
    const position = cursor;
    cursor += bytes;
    if (cursor > buffer.length) throw new Error('incomplete zstd frame');
    return position;
  };

  const magic = buffer.readUInt32LE(take(4));
  // Skippable frames carry metadata; still verify the declared payload is complete.
  if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
    const bytes = buffer.readUInt32LE(take(4));
    take(bytes);
    return cursor;
  }
  if (magic !== 0xfd2fb528) throw new Error('invalid zstd frame magic');

  const descriptor = buffer[take(1)];
  if (descriptor & 0x08) throw new Error('zstd frame header uses reserved bit');
  const singleSegment = Boolean(descriptor & 0x20);
  const contentSizeBytes = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >>> 6];
  const dictionaryBytes = [0, 1, 2, 4][descriptor & 3];
  take(Number(!singleSegment) + dictionaryBytes + contentSizeBytes);

  for (;;) {
    const header = buffer.readUIntLE(take(3), 3);
    const type = (header >>> 1) & 3;
    if (type === 3) throw new Error('zstd block uses reserved type');
    // RLE blocks carry a single payload byte; raw and compressed blocks carry their declared size.
    take(type === 1 ? 1 : header >>> 3);
    if (header & 1) break;
  }
  if (descriptor & 0x04) take(4);
  return cursor;
}

/**
 * Decompress concatenated Zstandard frames.
 * @param {Buffer} buf
 * @returns {Buffer}
 */
export function decompressZstdAll(buf) {
  // Check runtime support first so missing zstd is not misreported as log corruption.
  if (!hasZstdSupport()) throw zstdUnavailable();

  const parts = [];
  let start = 0;
  do {
    let decoded;
    let end;
    try {
      end = zstdFrameEnd(buf, start);
      // Pass one complete frame at a time; subarray avoids copying input.
      decoded = zlib.zstdDecompressSync(buf.subarray(start, end), { info: true });
    } catch (error) {
      throw new Error(
        `zstd frame decompression failed at byte ${start} (log may be corrupt or mid-write; retry)`,
        { cause: error },
      );
    }
    const consumed = decoded.engine.bytesWritten;
    if (consumed !== end - start) {
      throw new Error(`zstd decoder consumed ${consumed} of ${end - start} bytes at offset ${start}`);
    }
    parts.push(decoded.buffer);
    start = end;
  } while (start < buf.length);
  return Buffer.concat(parts);
}

/**
 * Read and parse a session log file.
 * @param {string} file
 * @returns {{header: object|null, events: object[], version: number}}
 */
export function readSessionLog(file) {
  const raw = fs.readFileSync(file);
  const text = file.endsWith('.zstd') ? decompressZstdAll(raw).toString('utf8') : raw.toString('utf8');
  const events = [];
  let header = null;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed && parsed.type === 'session' && header === null) {
      header = parsed;
      continue;
    }
    events.push(parsed);
  }
  return { header, events, version: header?.version ?? -1 };
}
