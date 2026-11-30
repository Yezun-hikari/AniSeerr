/**
 * Path and naming helpers for library items (docs/PLAN.md §6.5).
 *   series: `<root>/<Title> (<Year>) [tvdbid-<id>]`
 *   movie:  `<root>/<Title> (<Year>) [tmdbid-<id>]`
 */
import fs from 'node:fs';
import path from 'node:path';

/** Removes characters that are invalid on common filesystems (Windows/SMB shares included). */
export function sanitizeFileName(input: string): string {
  let s = input
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/:/g, ' -')
    .replace(/[<>"/\\|?*]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // No trailing dots/spaces (Windows), no leading dots (hidden files).
  s = s.replace(/[. ]+$/, '').replace(/^\.+/, '').trim();
  return s || 'Unknown';
}

function titleWithYear(title: string, year: number): string {
  const t = sanitizeFileName(title);
  return year > 0 ? `${t} (${year})` : t;
}

export function seriesFolderName(title: string, year: number, tvdbId: number): string {
  return `${titleWithYear(title, year)} [tvdbid-${tvdbId}]`;
}

export function movieFolderName(title: string, year: number, tmdbId: number): string {
  return `${titleWithYear(title, year)} [tmdbid-${tmdbId}]`;
}

/** Joins without normalising away a POSIX root; strips trailing separators from the root. */
export function joinRoot(root: string, folder: string): string {
  const r = root.replace(/[\\/]+$/, '') || '/';
  return r === '/' ? `/${folder}` : `${r}/${folder}`;
}

export function buildSeriesPath(root: string, title: string, year: number, tvdbId: number): string {
  return joinRoot(root, seriesFolderName(title, year, tvdbId));
}

export function buildMoviePath(root: string, title: string, year: number, tmdbId: number): string {
  return joinRoot(root, movieFolderName(title, year, tmdbId));
}

/** Resolves symlinks of the longest existing prefix so `..`/symlink escapes are caught. */
function realish(p: string): string {
  const abs = path.resolve(p);
  let probe = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(probe);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return abs;
      rest.push(path.basename(probe));
      probe = parent;
    }
  }
}

/** True if `child` is strictly inside `parent` (not equal), after resolving symlinks. */
export function isStrictlyInside(parent: string, child: string): boolean {
  const p = realish(parent);
  const c = realish(child);
  const rel = path.relative(p, c);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Lowercase slug like Sonarr's titleSlug ("frieren-beyond-journeys-end"). */
export function slugify(title: string): string {
  const s = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'series';
}

/** Sonarr/Radarr sortTitle: lowercase, leading article dropped, punctuation removed. */
export function sortTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/^(the|a|an)\s+/, '')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** cleanTitle: lowercase letters/digits only. */
export function cleanTitle(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}
