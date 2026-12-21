import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { episodeTargetPath, extensionOf, isInside, movieTargetPath, moveFile, sanitizeFileName } from './files.ts';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aniseerr-files-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('naming', () => {
  it('sanitizes', () => {
    expect(sanitizeFileName('Re:Zero / Starting Life?')).toBe('Re -Zero Starting Life');
    expect(sanitizeFileName('...')).toBe('Unknown');
  });
  it('builds episode and movie paths', () => {
    expect(
      episodeTargetPath({ seriesPath: '/media/anime/Frieren (2023) [tvdbid-1]', seriesTitle: 'Frieren', seasonNumber: 1, episodeNumber: 3, seasonFolder: true, ext: 'mkv' }),
    ).toBe(path.normalize('/media/anime/Frieren (2023) [tvdbid-1]/Season 01/Frieren S01E03.mkv'));
    expect(episodeTargetPath({ seriesPath: '/s', seriesTitle: 'X', seasonNumber: 0, episodeNumber: 12, seasonFolder: false, ext: 'mp4' })).toBe(path.normalize('/s/X S00E12.mp4'));
    expect(movieTargetPath({ moviePath: '/m/Dune (2021) [tmdbid-438631]', title: 'Dune', year: 2021, ext: 'mkv' })).toBe(path.normalize('/m/Dune (2021) [tmdbid-438631]/Dune (2021).mkv'));
  });
  it('extension and containment', () => {
    expect(extensionOf('/a/b.MKV')).toBe('mkv');
    expect(extensionOf('/a/b.part')).toBe('part');
    expect(extensionOf('/a/b')).toBe('mkv');
    expect(isInside('/media/tv', '/media/tv/x/y.mkv')).toBe(true);
    expect(isInside('/media/tv', '/media/tv')).toBe(false);
    expect(isInside('/media/tv', '/media/tv/../movies/x')).toBe(false);
  });
});

describe('moveFile', () => {
  it('moves into new directories and replaces existing targets', async () => {
    const src = path.join(dir, 'in.mkv');
    await fs.writeFile(src, 'abc');
    const dest = path.join(dir, 'out', 'Season 01', 'x.mkv');
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, 'old');
    expect(await moveFile(src, dest)).toBe(3);
    expect(await fs.readFile(dest, 'utf8')).toBe('abc');
    await expect(fs.stat(src)).rejects.toThrow();
  });
});
