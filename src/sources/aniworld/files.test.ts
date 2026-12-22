import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  findDownloadedFile,
  imdbIdForFile,
  listVideoFiles,
  makeDownloadId,
  mapDownloaderPath,
  parseDownloadId,
  sameEpisodeUrl,
  siteNumbersFromUrl,
  titleFromName,
} from './files.ts';

function touch(file: string, content = 'x', mtime?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mtime) fs.utimesSync(file, mtime / 1000, mtime / 1000);
}

describe('download ids and urls', () => {
  it('round-trips ids with URLs containing colons', () => {
    const id = makeDownloadId(17, 'https://aniworld.to/anime/stream/x/staffel-1/episode-2');
    expect(id).toBe('aniworld:17:https://aniworld.to/anime/stream/x/staffel-1/episode-2');
    expect(parseDownloadId(id)).toEqual({ queueId: 17, episodeUrl: 'https://aniworld.to/anime/stream/x/staffel-1/episode-2' });
    expect(parseDownloadId('xtream:1')).toBeNull();
    expect(parseDownloadId('aniworld:abc:u')).toBeNull();
  });

  it('compares URLs loosely and reads site numbers', () => {
    expect(sameEpisodeUrl('https://www.aniworld.to/a/staffel-1/episode-1/', 'https://aniworld.to/a/staffel-1/episode-1')).toBe(true);
    expect(sameEpisodeUrl('https://s.to/serie/x/staffel-1/episode-1', 'https://serienstream.to/serie/x/staffel-1/episode-1')).toBe(true);
    expect(sameEpisodeUrl('https://aniworld.to/a/staffel-1/episode-1', 'https://aniworld.to/a/staffel-1/episode-10')).toBe(false);
    expect(siteNumbersFromUrl('https://aniworld.to/anime/stream/x/staffel-2/episode-5')).toEqual({ season: 2, episode: 5 });
    expect(siteNumbersFromUrl('https://aniworld.to/anime/stream/x/filme/film-1')).toEqual({ season: 0, episode: 1 });
    expect(siteNumbersFromUrl('https://megakino.to/films/123-x')).toEqual({ season: null, episode: null });
  });

  it('extracts the IMDb id from the folder', () => {
    expect(imdbIdForFile('/dl/Frieren (2023) [imdbid-tt22248376]/Season 01/Frieren S01E001.mkv')).toBe('tt22248376');
    expect(imdbIdForFile('/dl/Frieren (2023)/Season 01/Frieren S01E001.mkv')).toBeNull();
  });

  it('maps custom paths', () => {
    expect(mapDownloaderPath('/app/Downloads/Anime', '/app/Downloads', '/downloads/aniworld')).toBe(path.normalize('/downloads/aniworld/Anime'));
    expect(mapDownloaderPath('/media/anime', '/app/Downloads', '/downloads/aniworld')).toBe('/media/anime');
  });

  it('strips name decorations', () => {
    expect(titleFromName('Highschool DxD (2012-2018) [imdbid-tt1]')).toBe('Highschool DxD');
    expect(titleFromName('Frieren S01E003.mkv')).toBe('Frieren');
  });
});

describe('findDownloadedFile', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-files-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('finds episodes by title folder and SxxEyyy (3- and 2-digit), newest first', () => {
    const now = Date.now();
    touch(path.join(root, 'Frieren (2023) [imdbid-tt22248376]/Season 01/Frieren S01E003.mkv'), 'a', now - 10_000);
    touch(path.join(root, 'Frieren (2023)/Season 01/Frieren S01E03.mkv'), 'b', now);
    touch(path.join(root, 'Frieren (2023) [imdbid-tt22248376]/Season 02/Frieren S02E003.mkv'));
    touch(path.join(root, 'Other Show (2023)/Season 01/Other Show S01E003.mkv'));
    const files = listVideoFiles([root]);
    expect(findDownloadedFile(files, { title: 'Frieren', season: 1, episodes: [3] })).toBe(path.join(root, 'Frieren (2023)/Season 01/Frieren S01E03.mkv'));
    expect(findDownloadedFile(files, { title: 'Frieren', season: 2, episodes: [3] })).toContain('Season 02');
    expect(findDownloadedFile(files, { title: 'Frieren', season: 1, episodes: [4] })).toBeNull();
    expect(findDownloadedFile(files, { title: 'Nope', season: 1, episodes: [3] })).toBeNull();
  });

  it('handles language-separated roots, punctuation in titles and films in Season 00', () => {
    touch(path.join(root, 'german-sub/ReZERO - Starting Life (2016)/Season 00/ReZERO - Starting Life S00E001.mkv'));
    const files = listVideoFiles([root]);
    expect(findDownloadedFile(files, { title: 'Re:ZERO - Starting Life', season: 0, episodes: [1] })).toContain('S00E001');
  });

  it('ignores files in the folder of another language, even when newer', () => {
    const now = Date.now();
    touch(path.join(root, 'english-dub/Frieren (2023)/Season 01/Frieren S01E001.mkv'), 'a', now - 10_000);
    touch(path.join(root, 'german-dub/Frieren (2023)/Season 01/Frieren S01E001.mkv'), 'b', now);
    const files = listVideoFiles([root]);
    const q = { title: 'Frieren', season: 1, episodes: [1] };
    expect(findDownloadedFile(files, { ...q, language: 'English Dub' })).toContain('english-dub');
    expect(findDownloadedFile(files, { ...q, language: 'German Sub' })).toBeNull();
  });

  it('finds movie-site movies (no SxxEyy) with and without folder', () => {
    touch(path.join(root, 'Dune (2021)/Dune (2021).mkv'));
    touch(path.join(root, 'Arrival (2016).mp4'));
    const files = listVideoFiles([root]);
    expect(findDownloadedFile(files, { title: 'Dune', season: null, episodes: [] })).toBe(path.join(root, 'Dune (2021)/Dune (2021).mkv'));
    expect(findDownloadedFile(files, { title: 'Arrival', season: null, episodes: [] })).toBe(path.join(root, 'Arrival (2016).mp4'));
  });

  it('uses the embedded source URL tag to resolve number mismatches', () => {
    const url = 'https://aniworld.to/anime/stream/x/staffel-2/episode-1';
    // file numbered by title marker (absolute 13) – URL index is 1
    touch(path.join(root, 'X (2020)/Season 02/X S02E013.mkv'), `head comment=aniworld_episode_url=${url}\0tail`);
    // a file with matching number but tagged for another episode must not be picked
    touch(path.join(root, 'X (2020)/Season 02/X S02E001.mkv'), 'comment=aniworld_episode_url=https://aniworld.to/anime/stream/x/staffel-2/episode-9\0');
    const files = listVideoFiles([root]);
    expect(findDownloadedFile(files, { title: 'X', season: 2, episodes: [1], episodeUrl: url })).toContain('X S02E013.mkv');
  });

  it('respects the depth bound and missing roots', () => {
    touch(path.join(root, 'a/b/c/d/e/f/X S01E001.mkv'));
    expect(listVideoFiles([root, path.join(root, 'missing')], { maxDepth: 3 })).toHaveLength(0);
  });
});
