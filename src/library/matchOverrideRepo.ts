/** Manual source assignments per movie/series (docs/PLAN.md §6.3 "Manuelle Korrektur"). */
import { type Db, nowIso, parseJson } from '../core/db.ts';
import type { MatchOverride, SeriesSourceRef } from '../domain/contracts.ts';
import type { SourceName, SourceRef } from '../domain/types.ts';

type Row = Record<string, unknown>;
export type MediaKind = 'movie' | 'series';

export interface MatchOverrideRow extends MatchOverride {
  id: number;
  mediaKind: MediaKind;
  mediaId: number;
  createdAt: string;
}

function map(r: Row): MatchOverrideRow {
  return {
    id: Number(r.id),
    mediaKind: String(r.media_kind) as MediaKind,
    mediaId: Number(r.media_id),
    source: String(r.source) as SourceName,
    ref: parseJson<SourceRef | SeriesSourceRef>(r.ref, null as unknown as SourceRef),
    seasonMap: parseJson<Record<string, number> | null>(r.season_map, null),
    episodeOffset: Number(r.episode_offset ?? 0),
    createdAt: String(r.created_at),
  };
}

export class MatchOverrideRepo {
  constructor(private readonly db: Db) {}

  /** All overrides of one item (one per source). */
  list(mediaKind: MediaKind, mediaId: number): MatchOverrideRow[] {
    return (
      this.db.prepare('SELECT * FROM match_overrides WHERE media_kind = ? AND media_id = ? ORDER BY id').all(mediaKind, mediaId) as Row[]
    ).map(map);
  }

  get(mediaKind: MediaKind, mediaId: number, source: SourceName): MatchOverrideRow | null {
    const r = this.db
      .prepare('SELECT * FROM match_overrides WHERE media_kind = ? AND media_id = ? AND source = ?')
      .get(mediaKind, mediaId, source) as Row | undefined;
    return r ? map(r) : null;
  }

  set(mediaKind: MediaKind, mediaId: number, o: MatchOverride): MatchOverrideRow {
    this.db
      .prepare(
        `INSERT INTO match_overrides (media_kind, media_id, source, ref, season_map, episode_offset, created_at) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(media_kind, media_id, source) DO UPDATE SET ref = excluded.ref, season_map = excluded.season_map,
           episode_offset = excluded.episode_offset, created_at = excluded.created_at`,
      )
      .run(mediaKind, mediaId, o.source, JSON.stringify(o.ref), o.seasonMap ? JSON.stringify(o.seasonMap) : null, o.episodeOffset, nowIso());
    return this.get(mediaKind, mediaId, o.source)!;
  }

  delete(mediaKind: MediaKind, mediaId: number, source?: SourceName): void {
    if (source) {
      this.db.prepare('DELETE FROM match_overrides WHERE media_kind = ? AND media_id = ? AND source = ?').run(mediaKind, mediaId, source);
    } else {
      this.db.prepare('DELETE FROM match_overrides WHERE media_kind = ? AND media_id = ?').run(mediaKind, mediaId);
    }
  }
}
