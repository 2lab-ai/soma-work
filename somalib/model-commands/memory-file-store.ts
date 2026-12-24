/**
 * Standalone MemoryStore implementation using file I/O.
 * No dependency on app-level modules (Logger, env-paths, etc.).
 * Used by the model-command MCP server, which is told its data directory.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { MemoryStore } from './catalog';
import { l1FilePath, migrateLegacyL1 } from './hierarchical-memory-store';
import { withMemoryLock } from './memory-lock';
import { isSafeUserIdSegment } from './memory-page-id';

const ENTRY_DELIMITER = '\n§\n';
const DEFAULT_MEMORY_CHAR_LIMIT = 2200;
const DEFAULT_USER_CHAR_LIMIT = 1375;

function charCount(entries: string[]): number {
  if (entries.length === 0) return 0;
  return entries.join(ENTRY_DELIMITER).length;
}

export class MemoryFileStore implements MemoryStore {
  constructor(private readonly dataDir: string) {}

  private filePath(user: string, target: string): string {
    if (!isSafeUserIdSegment(user)) throw new Error(`Invalid userId: ${user}`);
    const l1 = target === 'memory' ? 'memory' : 'user';
    // Keep L1 location in lockstep with the in-process store: files live under
    // `memory/`, with one-way migration that removes the legacy root-level path.
    migrateLegacyL1(this.dataDir, user, l1);
    return l1FilePath(this.dataDir, user, l1);
  }

  private charLimit(target: string): number {
    return target === 'memory' ? DEFAULT_MEMORY_CHAR_LIMIT : DEFAULT_USER_CHAR_LIMIT;
  }

  private readEntries(user: string, target: string): string[] {
    const fp = this.filePath(user, target);
    try {
      if (!fs.existsSync(fp)) return [];
      const raw = fs.readFileSync(fp, 'utf-8');
      if (!raw.trim()) return [];
      return raw
        .split(ENTRY_DELIMITER)
        .map((e) => e.trim())
        .filter((e) => e.length > 0);
    } catch {
      return [];
    }
  }

  // Temp write + rename, so a reader in another process never sees a torn file.
  private writeEntries(user: string, target: string, entries: string[]): void {
    const fp = this.filePath(user, target);
    const dir = path.dirname(fp);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${fp}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
    try {
      fs.writeFileSync(tmp, entries.join(ENTRY_DELIMITER), 'utf-8');
      fs.renameSync(tmp, fp);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  // Every write holds the user's memory lock — the same one the host process
  // and the dashboard take (SSOT 2026-10-23 T3).
  private locked<T>(user: string, fn: () => T): T {
    if (!isSafeUserIdSegment(user)) throw new Error(`Invalid userId: ${user}`);
    return withMemoryLock(this.dataDir, user, fn);
  }

  addMemory(user: string, target: string, content: string): { ok: boolean; message: string } {
    return this.locked(user, () => {
      const trimmed = content.trim();
      if (!trimmed) return { ok: false, message: 'Empty content' };

      const entries = this.readEntries(user, target);
      if (entries.some((e) => e === trimmed)) return { ok: false, message: 'Duplicate entry already exists' };

      const next = [...entries, trimmed];
      const limit = this.charLimit(target);
      if (charCount(next) > limit) {
        return {
          ok: false,
          message: `Would exceed char limit (${charCount(entries)}/${limit} used). Remove old entries first.`,
        };
      }

      this.writeEntries(user, target, next);
      return { ok: true, message: 'Entry added' };
    });
  }

  replaceMemory(user: string, target: string, oldText: string, content: string): { ok: boolean; message: string } {
    return this.locked(user, () => {
      const trimmed = content.trim();
      if (!trimmed) return { ok: false, message: 'Replacement content is empty' };

      const entries = this.readEntries(user, target);
      const matches = entries.filter((e) => e.includes(oldText));
      if (matches.length === 0) return { ok: false, message: `No entry matching "${oldText}" found` };
      if (matches.length > 1 && new Set(matches).size > 1) {
        return { ok: false, message: `Multiple entries match "${oldText}". Be more specific.` };
      }

      const idx = entries.findIndex((e) => e.includes(oldText));
      const updated = [...entries];
      updated[idx] = trimmed;

      const limit = this.charLimit(target);
      if (charCount(updated) > limit) return { ok: false, message: `Replacement would exceed char limit (${limit})` };

      this.writeEntries(user, target, updated);
      return { ok: true, message: 'Entry replaced' };
    });
  }

  removeMemory(user: string, target: string, oldText: string): { ok: boolean; message: string } {
    return this.locked(user, () => {
      const entries = this.readEntries(user, target);
      const matches = entries.filter((e) => e.includes(oldText));
      if (matches.length === 0) return { ok: false, message: `No entry matching "${oldText}" found` };
      if (matches.length > 1 && new Set(matches).size > 1) {
        return { ok: false, message: `Multiple entries match "${oldText}". Be more specific.` };
      }

      const idx = entries.findIndex((e) => e.includes(oldText));
      const updated = [...entries];
      updated.splice(idx, 1);

      this.writeEntries(user, target, updated);
      return { ok: true, message: 'Entry removed' };
    });
  }

  loadMemory(
    user: string,
    target: string,
  ): { entries: string[]; charLimit: number; totalChars: number; percentUsed: number } {
    const entries = this.readEntries(user, target);
    const limit = this.charLimit(target);
    const total = charCount(entries);
    return {
      entries,
      charLimit: limit,
      totalChars: total,
      percentUsed: limit > 0 ? Math.round((total / limit) * 100) : 0,
    };
  }
}
