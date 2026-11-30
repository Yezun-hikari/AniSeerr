/**
 * Target naming (Jellyfin-friendly, docs/PLAN.md §6.5) and safe file moves.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

/** Removes characters that are invalid on common filesystems (incl. SMB/NTFS shares). */
export function sanitizeFileName(name: string): string {
  const cleaned = name
    // eslint-disable-next-line no-control-regex -- control chars are exactly what must be removed
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  return cleaned || 'Unbenannt';
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

export function extensionOf(file: string, fallback = 'mkv'): string {
  const ext = path.extname(file).replace(/^\./, '').toLowerCase();
  return /^[a-z0-9]{2,5}$/.test(ext) ? ext : fallback;
}

/** `<seriesPath>/Season 01/<Title> S01E02.<ext>` (Season 00 = "Specials" is still "Season 00" for Jellyfin). */
export function episodeTargetPath(opts: {
  seriesPath: string;
  seriesTitle: string;
  seasonNumber: number;
  episodeNumber: number;
  seasonFolder: boolean;
  ext: string;
}): string {
  const file = `${sanitizeFileName(opts.seriesTitle)} S${pad(opts.seasonNumber)}E${pad(opts.episodeNumber)}.${opts.ext}`;
  return opts.seasonFolder
    ? path.join(opts.seriesPath, `Season ${pad(opts.seasonNumber)}`, file)
    : path.join(opts.seriesPath, file);
}

/** `<moviePath>/<Title> (<Year>).<ext>` */
export function movieTargetPath(opts: { moviePath: string; title: string; year: number; ext: string }): string {
  const base = opts.year ? `${sanitizeFileName(opts.title)} (${opts.year})` : sanitizeFileName(opts.title);
  return path.join(opts.moviePath, `${base}.${opts.ext}`);
}

/** True if `child` is inside `parent` (after resolving), never equal. */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Moves `src` to `dest`: rename on the same filesystem, otherwise copy → verify size → unlink.
 * Creates parent directories. Replaces an existing `dest` (an upgrade/re-download).
 * Returns the final size in bytes.
 */
export async function moveFile(src: string, dest: string): Promise<number> {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const { size } = await fs.stat(src);
  let crossDevice = false;
  try {
    await fs.rename(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw new Error(`Verschieben fehlgeschlagen: ${(err as Error).message}`, { cause: err });
    crossDevice = true;
  }
  if (crossDevice) {
    const tmp = `${dest}.aniseerr-copy`;
    await fs.copyFile(src, tmp);
    const copied = await fs.stat(tmp);
    if (copied.size !== size) {
      await fs.rm(tmp, { force: true });
      throw new Error(`Kopie unvollständig (${copied.size} von ${size} Bytes)`);
    }
    await fs.rename(tmp, dest);
    await fs.rm(src, { force: true });
  }
  return size;
}
