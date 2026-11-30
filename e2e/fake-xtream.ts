/**
 * E2E launcher for the fake Xtream panel (reuses test/fixtures/xtream/fake-server.ts).
 *
 * Replaces the fixture catalogue with exactly the items the E2E scenario requests, tagged with
 * their real TMDB ids, and serves small dummy "video" files (MP4 `ftyp` header + random bytes,
 * `video/mp4`) slowly enough that Seerr's download sync can observe progress.
 *
 * Usage: node --experimental-transform-types e2e/fake-xtream.ts <catalog.json>
 * Prints one JSON line `{"url": "...", "username": "...", "password": "..."}` on stdout once listening.
 * Runs until SIGTERM/SIGINT.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { PASS, USER, startFakeXtream } from '../test/fixtures/xtream/fake-server.ts';

interface CatalogFile {
  movie: { streamId: number; tmdbId: number; name: string; year: number; sizeMb: number; chunkDelayMs: number };
  series: {
    seriesId: number;
    tmdbId: number;
    name: string;
    year: number;
    season: number;
    episodes: number;
    sizeMb: number;
    chunkDelayMs: number;
  };
}

const cfg = JSON.parse(fs.readFileSync(process.argv[2]!, 'utf8')) as CatalogFile;

function dummyVideo(mb: number): Buffer {
  // ISO-BMFF `ftyp` box so the payload looks like an MP4 file, then random bytes.
  const ftyp = Buffer.from('000000206674797069736f6d0000020069736f6d69736f32617663316d703431', 'hex');
  return Buffer.concat([ftyp, crypto.randomBytes(Math.round(mb * 1024 * 1024) - ftyp.length)]);
}

const fx = await startFakeXtream();
fx.api.clear();
fx.api.set('auth', {
  user_info: {
    username: USER,
    password: PASS,
    message: '',
    auth: 1,
    status: 'Active',
    exp_date: '1893456000',
    is_trial: '0',
    active_cons: '0',
    created_at: '1519083710',
    max_connections: '2',
    allowed_output_formats: ['m3u8', 'ts'],
  },
  server_info: { url: '127.0.0.1', port: '80', server_protocol: 'http', timezone: 'Europe/Berlin' },
});
fx.api.set('get_vod_categories', [{ category_id: '10', category_name: 'DE | Filme', parent_id: 0 }]);
fx.api.set('get_series_categories', [{ category_id: '20', category_name: 'DE | Serien', parent_id: 0 }]);
fx.api.set('get_vod_streams', [
  {
    num: 1,
    name: `${cfg.movie.name} (${cfg.movie.year})`,
    stream_type: 'movie',
    stream_id: cfg.movie.streamId,
    category_id: '10',
    container_extension: 'mp4',
    tmdb: String(cfg.movie.tmdbId),
  },
]);
fx.api.set(`get_vod_info:${cfg.movie.streamId}`, {
  info: { tmdb_id: String(cfg.movie.tmdbId), name: cfg.movie.name, releasedate: `${cfg.movie.year}-01-01` },
  movie_data: { stream_id: cfg.movie.streamId, name: cfg.movie.name, container_extension: 'mp4' },
});
fx.api.set('get_series', [
  {
    num: 1,
    name: cfg.series.name,
    series_id: cfg.series.seriesId,
    releaseDate: `${cfg.series.year}-01-01`,
    category_id: '20',
    tmdb: String(cfg.series.tmdbId),
  },
]);
const episodes = [];
for (let e = 1; e <= cfg.series.episodes; e++) {
  const id = cfg.series.seriesId * 100 + e;
  episodes.push({
    id: String(id),
    episode_num: e,
    title: `Episode ${e}`,
    container_extension: 'mp4',
    season: cfg.series.season,
  });
  fx.files.set(`series:${id}`, {
    data: dummyVideo(cfg.series.sizeMb),
    contentType: 'video/mp4',
    chunkSize: 64 * 1024,
    chunkDelayMs: cfg.series.chunkDelayMs,
  });
}
fx.api.set(`get_series_info:${cfg.series.seriesId}`, {
  seasons: [{ season_number: cfg.series.season, name: `Season ${cfg.series.season}` }],
  info: { name: cfg.series.name, releaseDate: `${cfg.series.year}-01-01`, tmdb: String(cfg.series.tmdbId), category_id: '20' },
  episodes: { [String(cfg.series.season)]: episodes },
});
fx.files.set(`movie:${cfg.movie.streamId}`, {
  data: dummyVideo(cfg.movie.sizeMb),
  contentType: 'video/mp4',
  chunkSize: 64 * 1024,
  chunkDelayMs: cfg.movie.chunkDelayMs,
});

process.stdout.write(JSON.stringify({ url: fx.url, username: USER, password: PASS }) + '\n');

const stop = () => {
  process.stderr.write(`fake-xtream: api calls: ${fx.apiCalls.join(', ')}\n`);
  process.stderr.write(`fake-xtream: stream requests: ${fx.streamRequests.map((r) => r.path.replace(/\/(movie|series)\/[^/]+\/[^/]+\//, '/$1/***/***/')).join(', ')}\n`);
  void fx.close().then(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
