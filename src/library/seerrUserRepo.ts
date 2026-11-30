/** Seerr users learned from "Tag Requests" tags (docs/PLAN.md §6.4). */
import { type Db, nowIso, parseJson } from '../core/db.ts';
import { parseSeerrUserTag } from '../domain/contracts.ts';
import type { LanguagePrefs } from '../domain/types.ts';
import type { TagRepo } from './tagRepo.ts';

type Row = Record<string, unknown>;

export interface SeerrUserRow {
  seerrUserId: number;
  displayName: string;
  /** null = use the global list */
  animeLangs: LanguagePrefs | null;
  seriesLangs: LanguagePrefs | null;
  movieLangs: LanguagePrefs | null;
  seenAt: string;
}

const langs = (v: unknown): LanguagePrefs | null => (v === null || v === undefined ? null : parseJson<LanguagePrefs | null>(v, null));

function map(r: Row): SeerrUserRow {
  return {
    seerrUserId: Number(r.seerr_user_id),
    displayName: String(r.display_name ?? ''),
    animeLangs: langs(r.anime_langs),
    seriesLangs: langs(r.series_langs),
    movieLangs: langs(r.movie_langs),
    seenAt: String(r.seen_at),
  };
}

export class SeerrUserRepo {
  constructor(
    private readonly db: Db,
    private readonly tags: TagRepo,
  ) {}

  list(): SeerrUserRow[] {
    return (this.db.prepare('SELECT * FROM seerr_users ORDER BY seerr_user_id').all() as Row[]).map(map);
  }

  get(id: number): SeerrUserRow | null {
    const r = this.db.prepare('SELECT * FROM seerr_users WHERE seerr_user_id = ?').get(id) as Row | undefined;
    return r ? map(r) : null;
  }

  /** Creates the user or refreshes name + seen_at (language exceptions are kept). */
  upsert(id: number, displayName: string): SeerrUserRow {
    this.db
      .prepare(
        `INSERT INTO seerr_users (seerr_user_id, display_name, seen_at) VALUES (?,?,?)
         ON CONFLICT(seerr_user_id) DO UPDATE SET display_name = CASE WHEN excluded.display_name <> '' THEN excluded.display_name ELSE display_name END,
           seen_at = excluded.seen_at`,
      )
      .run(id, displayName, nowIso());
    return this.get(id)!;
  }

  setLanguages(id: number, l: { animeLangs?: LanguagePrefs | null; seriesLangs?: LanguagePrefs | null; movieLangs?: LanguagePrefs | null }): void {
    const cur = this.get(id);
    if (!cur) return;
    const next = { ...cur, ...l };
    const enc = (v: LanguagePrefs | null) => (v === null ? null : JSON.stringify(v));
    this.db
      .prepare('UPDATE seerr_users SET anime_langs = ?, series_langs = ?, movie_langs = ? WHERE seerr_user_id = ?')
      .run(enc(next.animeLangs), enc(next.seriesLangs), enc(next.movieLangs), id);
  }

  delete(id: number): void {
    this.db.prepare('DELETE FROM seerr_users WHERE seerr_user_id = ?').run(id);
  }

  /**
   * Registers every Seerr user found in the given tag ids and returns the user of the LAST matching tag
   * (Seerr appends the requesting user's tag at the end: `[...series.tags, ...options.tags]`, seerr.md §3.1/§3.2),
   * or null when none matches.
   */
  registerFromTags(tagIds: readonly number[]): number | null {
    let last: number | null = null;
    for (const tag of this.tags.byIds([...tagIds])) {
      const parsed = parseSeerrUserTag(tag.label);
      if (!parsed) continue;
      this.upsert(parsed.userId, parsed.name);
      last = parsed.userId;
    }
    return last;
  }

  /** Like registerFromTags but without writing (e.g. to pick the user for a search command). */
  userFromTags(tagIds: readonly number[]): number | null {
    let last: number | null = null;
    for (const tag of this.tags.byIds([...tagIds])) {
      const parsed = parseSeerrUserTag(tag.label);
      if (parsed) last = parsed.userId;
    }
    return last;
  }
}
