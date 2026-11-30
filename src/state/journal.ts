import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";

export interface JournalEntry<T = unknown> {
  seq: number;
  ts: number;
  type: string;
  data: T;
  prev: string; // hash of the previous entry ("GENESIS" for the first)
  hash: string;
}

export function entryHash(e: Omit<JournalEntry, "hash">): string {
  return createHash("sha256").update(JSON.stringify([e.seq, e.ts, e.type, e.data, e.prev])).digest("hex");
}

/**
 * Append-only JSONL log. Each line carries the hash of the line before it, so editing or
 * deleting any past entry breaks the chain and `verify()` reports where.
 */
export class Journal {
  private lastHash = "GENESIS";
  private seq = 0;
  private cache: JournalEntry[] = [];

  /** Set when a damaged journal was moved aside at startup (archive mode). */
  recovered?: { archivedTo: string; line?: number; reason?: string; lastGoodHash?: string };

  /**
   * onCorrupt "throw" (mainnet): refuse to start so a human looks. "archive" (paper/testnet): move the damaged
   * file aside, start a new chain, and record where the old one went and its last good hash.
   */
  constructor(readonly path: string, onCorrupt: "throw" | "archive" = "throw") {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const res = Journal.verifyFile(path);
      if (!res.ok && onCorrupt === "archive") {
        const archivedTo = `${path}.broken-${Date.now()}`;
        renameSync(path, archivedTo);
        this.recovered = { archivedTo, line: res.line, reason: res.reason, lastGoodHash: res.entries.at(-1)?.hash };
        return;
      }
      if (!res.ok) throw new Error(`journal ${path} failed verification at line ${res.line}: ${res.reason}. Move it aside to start fresh.`);
      this.cache = res.entries;
      const last = this.cache[this.cache.length - 1];
      if (last) {
        this.lastHash = last.hash;
        this.seq = last.seq;
      }
    }
  }

  append<T>(type: string, data: T, ts = Date.now()): JournalEntry<T> {
    const base = { seq: this.seq + 1, ts, type, data, prev: this.lastHash };
    const entry: JournalEntry<T> = { ...base, hash: entryHash(base) };
    appendFileSync(this.path, JSON.stringify(entry) + "\n");
    this.seq = entry.seq;
    this.lastHash = entry.hash;
    this.cache.push(entry);
    return entry;
  }

  entries(type?: string): JournalEntry[] {
    return type ? this.cache.filter((e) => e.type === type) : this.cache.slice();
  }

  get head(): string {
    return this.lastHash;
  }

  get length(): number {
    return this.cache.length;
  }

  static verifyFile(path: string): { ok: boolean; line?: number; reason?: string; entries: JournalEntry[] } {
    const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.trim());
    const entries: JournalEntry[] = [];
    let prev = "GENESIS";
    for (let i = 0; i < lines.length; i++) {
      let e: JournalEntry;
      try {
        e = JSON.parse(lines[i]);
      } catch {
        return { ok: false, line: i + 1, reason: "not valid JSON", entries };
      }
      if (e.prev !== prev) return { ok: false, line: i + 1, reason: "prev hash does not match the line before", entries };
      if (entryHash(e) !== e.hash) return { ok: false, line: i + 1, reason: "content was changed after writing", entries };
      if (e.seq !== i + 1) return { ok: false, line: i + 1, reason: "sequence gap", entries };
      prev = e.hash;
      entries.push(e);
    }
    return { ok: true, entries };
  }
}
