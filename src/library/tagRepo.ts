/** Tags shared by the fake Sonarr and Radarr (one AniSeerr, one tag table). */
import type { Db } from '../core/db.ts';
import type { TagRow } from '../domain/types.ts';

type Row = Record<string, unknown>;
const map = (r: Row): TagRow => ({ id: Number(r.id), label: String(r.label) });

export class TagRepo {
  constructor(private readonly db: Db) {}

  list(): TagRow[] {
    return (this.db.prepare('SELECT * FROM tags ORDER BY id').all() as Row[]).map(map);
  }

  get(id: number): TagRow | null {
    const r = this.db.prepare('SELECT * FROM tags WHERE id = ?').get(id) as Row | undefined;
    return r ? map(r) : null;
  }

  /** Case-insensitive lookup. */
  getByLabel(label: string): TagRow | null {
    const r = this.db.prepare('SELECT * FROM tags WHERE lower(label) = lower(?)').get(label.trim()) as Row | undefined;
    return r ? map(r) : null;
  }

  /** Sonarr TagService.Add: an existing label (any case) returns the existing tag; new labels are stored lowercase. */
  create(label: string): TagRow {
    const existing = this.getByLabel(label);
    if (existing) return existing;
    const res = this.db.prepare('INSERT INTO tags (label) VALUES (?)').run(label.trim().toLowerCase());
    return { id: Number(res.lastInsertRowid), label: label.trim().toLowerCase() };
  }

  update(id: number, label: string): TagRow | null {
    if (!this.get(id)) return null;
    this.db.prepare('UPDATE tags SET label = ? WHERE id = ?').run(label.trim().toLowerCase(), id);
    return this.get(id);
  }

  delete(id: number): void {
    this.db.prepare('DELETE FROM tags WHERE id = ?').run(id);
  }

  byIds(ids: number[]): TagRow[] {
    return ids.map((id) => this.get(id)).filter((t): t is TagRow => t !== null);
  }
}
