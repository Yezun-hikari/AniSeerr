/** Root folders (= Jellyfin libraries). */
import fs from 'node:fs';
import type { Db } from '../core/db.ts';
import type { MediaCategory, RootFolderRow } from '../domain/types.ts';

type Row = Record<string, unknown>;
const map = (r: Row): RootFolderRow => ({ id: Number(r.id), path: String(r.path), kind: String(r.kind) as MediaCategory });

export interface DiskInfo {
  accessible: boolean;
  freeSpace: number | null;
  totalSpace: number | null;
}

/** Strips trailing separators (keeps "/"). */
export function cleanRootPath(p: string): string {
  const t = p.trim();
  return t.replace(/[\\/]+$/, '') || (t.startsWith('/') ? '/' : t);
}

export class RootFolderRepo {
  constructor(private readonly db: Db) {}

  list(kinds?: readonly MediaCategory[]): RootFolderRow[] {
    const rows = (this.db.prepare('SELECT * FROM root_folders ORDER BY id').all() as Row[]).map(map);
    return kinds ? rows.filter((r) => kinds.includes(r.kind)) : rows;
  }

  get(id: number): RootFolderRow | null {
    const r = this.db.prepare('SELECT * FROM root_folders WHERE id = ?').get(id) as Row | undefined;
    return r ? map(r) : null;
  }

  /** Match ignoring trailing slashes. */
  getByPath(p: string): RootFolderRow | null {
    const clean = cleanRootPath(p);
    return this.list().find((r) => cleanRootPath(r.path) === clean) ?? null;
  }

  add(p: string, kind: MediaCategory): RootFolderRow {
    const existing = this.getByPath(p);
    if (existing) return existing;
    const res = this.db.prepare('INSERT INTO root_folders (path, kind) VALUES (?, ?)').run(cleanRootPath(p), kind);
    return { id: Number(res.lastInsertRowid), path: cleanRootPath(p), kind };
  }

  update(id: number, p: string, kind: MediaCategory): RootFolderRow | null {
    if (!this.get(id)) return null;
    this.db.prepare('UPDATE root_folders SET path = ?, kind = ? WHERE id = ?').run(cleanRootPath(p), kind, id);
    return this.get(id);
  }

  remove(id: number): void {
    this.db.prepare('DELETE FROM root_folders WHERE id = ?').run(id);
  }

  /** Inserts the defaults only when no root folder exists yet (first start). */
  seedDefaults(defaults: { path: string; kind: MediaCategory }[]): void {
    const n = (this.db.prepare('SELECT COUNT(*) AS n FROM root_folders').get() as { n: number }).n;
    if (Number(n) > 0) return;
    for (const d of defaults) this.add(d.path, d.kind);
  }

  /** The root folder that contains `p` (longest match), if any. */
  containing(p: string): RootFolderRow | null {
    let best: RootFolderRow | null = null;
    for (const r of this.list()) {
      const root = cleanRootPath(r.path);
      const prefix = root === '/' ? '/' : `${root}/`;
      if (p === root || p.startsWith(prefix)) {
        if (!best || root.length > cleanRootPath(best.path).length) best = r;
      }
    }
    return best;
  }

  async diskInfo(p: string): Promise<DiskInfo> {
    try {
      await fs.promises.access(p, fs.constants.R_OK | fs.constants.W_OK);
    } catch {
      return { accessible: false, freeSpace: null, totalSpace: null };
    }
    try {
      const s = await fs.promises.statfs(p);
      return { accessible: true, freeSpace: Number(s.bavail) * Number(s.bsize), totalSpace: Number(s.blocks) * Number(s.bsize) };
    } catch {
      return { accessible: true, freeSpace: null, totalSpace: null };
    }
  }
}
