/**
 * E2E launcher for the fake AniWorld-Downloader (reuses test/fixtures/aniworld/fakeServer.ts).
 *
 * The fixture is a passive API stub; this launcher adds a tiny "downloader": queued rows are
 * picked up one at a time, advance episode by episode (current_episode + ffmpeg_progress), and a
 * dummy video file is written for each episode into the download directory using the
 * downloader's default naming template
 *   `{title} ({year}) [imdbid-{imdb}]/Season {SS}/{title} S{SS}E{EEE}.mkv`
 * with the `aniworld_episode_url=<url>` comment tag ffmpeg would embed.
 *
 * Usage: node --experimental-transform-types e2e/fake-aniworld.ts <config.json>
 * Prints `{"url": "..."}` on stdout once listening. Runs until SIGTERM/SIGINT.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAniworld } from '../test/fixtures/aniworld/fakeServer.ts';

interface Config {
  apiKey: string;
  downloadDir: string;
  /** Keyword substring (lowercase) that makes /api/search return the series. */
  match: string;
  title: string;
  year: string;
  imdbId: string;
  slug: string;
  seasons: { number: number; episodes: number }[];
  episodeSizeKb: number;
  episodeMs: number;
}

const cfg = JSON.parse(fs.readFileSync(process.argv[2]!, 'utf8')) as Config;
const fake = new FakeAniworld();
fake.apiKey = cfg.apiKey;
fake.scope = 'write';

const seriesUrl = `https://aniworld.to/anime/stream/${cfg.slug}`;
const hit = [{ title: cfg.title, url: seriesUrl }];
// Answer any search on site "aniworld" whose keyword contains the match string (AniSeerr searches
// with several TMDB titles; we do not want to depend on the exact localized title).
fake.search = new (class extends Map<string, { title: string; url: string }[]> {
  override get(key: string) {
    const [site, kw] = key.split('|');
    return site === 'aniworld' && kw?.includes(cfg.match) ? hit : undefined;
  }
})();
fake.series.set(seriesUrl, { title: cfg.title, release_year: cfg.year });
fake.seasons.set(
  seriesUrl,
  cfg.seasons.map((s) => ({ url: `${seriesUrl}/staffel-${s.number}`, season_number: s.number, episode_count: s.episodes, are_movies: false })),
);
for (const s of cfg.seasons) {
  fake.episodes.set(
    `${seriesUrl}/staffel-${s.number}`,
    Array.from({ length: s.episodes }, (_, i) => ({
      url: `${seriesUrl}/staffel-${s.number}/episode-${i + 1}`,
      episode_number: i + 1,
      title_de: `Folge ${i + 1}`,
      available_languages: ['German Dub', 'German Sub', 'English Sub'],
    })),
  );
}

const url = await fake.start();
process.stdout.write(JSON.stringify({ url }) + '\n');

// ------------------------------------------------------------------ simulated downloader
const pad = (n: number, w: number) => String(n).padStart(w, '0');
function writeEpisode(epUrl: string): string {
  const m = /staffel-(\d+)\/episode-(\d+)$/.exec(epUrl)!;
  const season = Number(m[1]);
  const ep = Number(m[2]);
  const dir = path.join(cfg.downloadDir, `${cfg.title} (${cfg.year}) [imdbid-${cfg.imdbId}]`, `Season ${pad(season, 2)}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${cfg.title} S${pad(season, 2)}E${pad(ep, 3)}.mkv`);
  const ebml = Buffer.from('1a45dfa3', 'hex'); // Matroska magic
  const tag = Buffer.from(`comment=aniworld_episode_url=${epUrl}\n`, 'latin1');
  fs.writeFileSync(file, Buffer.concat([ebml, tag, crypto.randomBytes(cfg.episodeSizeKb * 1024)]));
  return file;
}

let busy = false;
const timer = setInterval(() => {
  if (busy) return;
  const row = fake.queue.find((r) => r.status === 'running') ?? fake.queue.find((r) => r.status === 'queued');
  if (!row) {
    fake.ffmpeg = { percent: 0, time: '', speed: '', bandwidth: '', active: false };
    return;
  }
  busy = true;
  try {
    if (row.status === 'queued') {
      row.status = 'running';
      row.started_at = new Date().toISOString().replace('T', ' ').slice(0, 19);
      row.current_episode = 1;
      fake.ffmpeg = { percent: 0, time: '00:00:00', speed: '1x', bandwidth: '', active: true };
      return;
    }
    if (row.cancel_requested) {
      row.status = 'cancelled';
      return;
    }
    const eps = JSON.parse(row.episodes) as string[];
    // Advance ffmpeg progress in steps; finish an episode at 100 %.
    const next = Math.min(100, fake.ffmpeg.percent + Math.ceil(100 / Math.max(1, cfg.episodeMs / 500)));
    fake.ffmpeg = { ...fake.ffmpeg, percent: next, active: true };
    if (next >= 100) {
      const epUrl = eps[row.current_episode - 1]!;
      row.current_url = epUrl;
      const f = writeEpisode(epUrl);
      process.stderr.write(`fake-aniworld: wrote ${path.relative(cfg.downloadDir, f)}\n`);
      if (row.current_episode >= eps.length) {
        row.status = 'completed';
        row.completed_at = new Date().toISOString().replace('T', ' ').slice(0, 19);
        fake.ffmpeg = { percent: 0, time: '', speed: '', bandwidth: '', active: false };
      } else {
        row.current_episode++;
        fake.ffmpeg = { ...fake.ffmpeg, percent: 0 };
      }
    }
  } finally {
    busy = false;
  }
}, 500);

const stop = () => {
  clearInterval(timer);
  const calls = fake.requests.map((r) => `${r.method} ${r.path}${r.body && typeof r.body === 'object' && 'keyword' in (r.body as object) ? `(${(r.body as { keyword: string }).keyword})` : ''}`);
  process.stderr.write(`fake-aniworld: requests: ${calls.join(', ')}\n`);
  process.stderr.write(`fake-aniworld: queue: ${JSON.stringify(fake.queue.map((r) => ({ id: r.id, status: r.status, title: r.title, language: r.language, provider: r.provider, n: r.total_episodes })))}\n`);
  void fake.stop().then(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
