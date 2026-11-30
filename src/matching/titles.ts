/**
 * Title normalization and candidate scoring, shared by all sources.
 * Rule set (docs/PLAN.md §6.3, §14 #1): automatic matches only for an exact normalized
 * title match AND a matching year (±1 for series sites, exact-or-±1 configurable by caller).
 */

/** Known language/region codes used as provider prefixes ("DE | ", "[EN] ", "MULTI - "). A fixed list so "Re:Zero" stays intact. */
const PREFIX_CODES = 'de|ger|deu|en|eng|us|uk|fr|es|tr|nl|pl|pt|ru|ar|jp|jpn|kr|multi|vost|vf|4k|hd|fhd|uhd';
const PROVIDER_PREFIX = new RegExp(`^\\s*(?:\\[(?:${PREFIX_CODES})\\]|(?:${PREFIX_CODES})\\s*[|:-])\\s*`, 'i');

const ROMAN: Record<string, string> = { ii: '2', iii: '3', iv: '4', v: '5', vi: '6' };

export function normalizeTitle(input: string): string {
  let s = input.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  s = s.replace(/ß/g, 'ss').replace(/&/g, ' and ').replace(/[–—×]/g, ' ');
  // Strip a trailing "(2023)" or " - 2023" year and common provider prefixes like "DE | " / "[DE] ".
  s = s.replace(PROVIDER_PREFIX, '');
  s = s.replace(/\s*[([]\s*(?:19|20)\d{2}\s*[)\]]\s*$/, '').replace(/\s+-\s+(?:19|20)\d{2}\s*$/, '');
  s = s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  s = s
    .split(' ')
    .map((w) => ROMAN[w] ?? w)
    .filter((w) => w !== 'the' && w !== 'der' && w !== 'die' && w !== 'das' && w !== 'a')
    .join(' ');
  return s;
}

/** Extracts a 4-digit year from a provider title like "Film (2021)" or "Film - 2021". */
export function yearFromTitle(input: string): number | null {
  const m = /(?:^|[\s([-])((?:19|20)\d{2})(?:[)\]]|\s*$)/.exec(input);
  return m ? Number(m[1]) : null;
}

export function titlesEqual(a: string, b: string): boolean {
  const na = normalizeTitle(a);
  return na.length > 0 && na === normalizeTitle(b);
}

/** True if candidate equals any of the wanted titles after normalization. */
export function matchesAnyTitle(candidate: string, wanted: readonly string[]): boolean {
  const n = normalizeTitle(candidate);
  if (!n) return false;
  return wanted.some((w) => normalizeTitle(w) === n);
}

export function yearMatches(wanted: number | null, found: number | null, tolerance = 0): boolean {
  if (!wanted || !found) return false;
  return Math.abs(wanted - found) <= tolerance;
}

/** Dice coefficient on character bigrams, 0..1. Only for ranking candidates, never for auto-accept. */
export function similarity(a: string, b: string): number {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const grams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const gx = grams(x);
  const gy = grams(y);
  let overlap = 0;
  for (const [g, c] of gx) overlap += Math.min(c, gy.get(g) ?? 0);
  const total = Math.max(1, x.length - 1 + (y.length - 1));
  return (2 * overlap) / total;
}

/** Best similarity of candidate vs. any wanted title, with a small bonus for a matching year. */
export function scoreCandidate(
  candidateTitle: string,
  candidateYear: number | null,
  wantedTitles: readonly string[],
  wantedYear: number | null,
): number {
  const best = Math.max(0, ...wantedTitles.map((t) => similarity(candidateTitle, t)));
  const yearBonus = candidateYear && wantedYear ? (candidateYear === wantedYear ? 0.1 : Math.abs(candidateYear - wantedYear) === 1 ? 0.05 : -0.2) : 0;
  return Math.max(0, Math.min(1, best * 0.9 + yearBonus));
}
