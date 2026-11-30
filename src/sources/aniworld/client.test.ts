import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearSecrets, registerSecret } from '../../core/logger.ts';
import { FakeAniworld } from '../../../test/fixtures/aniworld/fakeServer.ts';
import { AniworldApiError, AniworldClient } from './client.ts';

describe('AniworldClient', () => {
  let fake: FakeAniworld;
  let client: AniworldClient;
  const KEY = 'awd_secretkey1234567890';

  beforeEach(async () => {
    fake = new FakeAniworld();
    fake.apiKey = KEY;
    await fake.start();
    client = new AniworldClient({ baseUrl: fake.url + '/', apiKey: KEY });
  });
  afterEach(async () => {
    await fake.stop();
    clearSecrets();
  });

  it('sends X-API-Key and parses /api/ping', async () => {
    const p = await client.ping();
    expect(p).toMatchObject({ ok: true, version: '5.7.0', method: 'api_key', scope: 'write' });
    expect(fake.requests[0]!.headers['x-api-key']).toBe(KEY);
  });

  it('keeps the {"error"} message and masks the key', async () => {
    registerSecret('wrong-key-abcdef');
    const bad = new AniworldClient({ baseUrl: fake.url, apiKey: 'wrong-key-abcdef' });
    const err = (await bad.ping().catch((e: unknown) => e)) as AniworldApiError;
    expect(err).toBeInstanceOf(AniworldApiError);
    expect(err.status).toBe(401);
    expect(err.apiMessage).toBe('Invalid or expired API key');
    expect(err.message).toContain('Invalid or expired API key');
    expect(err.message).not.toContain('wrong-key-abcdef');
  });

  it('reports HTML 404s without dumping the page', async () => {
    const err = (await client.remove(0).catch((e: unknown) => e)) as AniworldApiError;
    expect(err.status).toBe(400); // fake: Item not found
    expect(err.apiMessage).toBe('Item not found');
    // unknown route → Flask HTML
    const c2 = new AniworldClient({ baseUrl: fake.url + '/nope', apiKey: KEY });
    const e2 = (await c2.ping().catch((e: unknown) => e)) as AniworldApiError;
    expect(e2.status).toBe(404);
    expect(e2.message).not.toContain('<h1>');
  });

  it('search / series / seasons / episodes', async () => {
    const url = 'https://aniworld.to/anime/stream/frieren';
    fake.search.set('aniworld|frieren', [{ title: 'Frieren', url }]);
    fake.series.set(url, { title: 'Frieren', release_year: '2023' });
    fake.seasons.set(url, [{ url: `${url}/staffel-1`, season_number: 1, episode_count: 28, are_movies: false }]);
    fake.episodes.set(`${url}/staffel-1`, [{ url: `${url}/staffel-1/episode-1`, episode_number: 1, available_languages: ['German Sub'] }]);
    expect(await client.search('Frieren', 'aniworld')).toEqual([{ title: 'Frieren', url, poster_url: '/api/proxy-image?url=x' }]);
    expect(fake.requests.at(-1)!.body).toEqual({ keyword: 'Frieren', site: 'aniworld' });
    expect(fake.requests.at(-1)!.headers['content-type']).toBe('application/json');
    expect((await client.series(url)).release_year).toBe('2023');
    expect((await client.seasons(url))[0]).toMatchObject({ season_number: 1, are_movies: false });
    const eps = await client.episodes(`${url}/staffel-1`, url);
    expect(eps[0]!.available_languages).toEqual(['German Sub']);
    expect(fake.requests.at(-1)!.query).toEqual({ url: `${url}/staffel-1`, series_url: url });
    const err = (await client.series('https://x.invalid/a').catch((e: unknown) => e)) as AniworldApiError;
    expect(err.status).toBe(500);
    expect(err.apiMessage).toContain('Unsupported URL');
  });

  it('download → queue_id and body shape', async () => {
    const id = await client.download({
      episodes: ['https://aniworld.to/a/staffel-1/episode-1'],
      language: 'German Dub',
      provider: 'VOE',
      title: 'A',
      series_url: 'https://aniworld.to/a',
      custom_path_id: null,
    });
    expect(id).toBe(1);
    expect(fake.requests.at(-1)!.body).toEqual({
      episodes: ['https://aniworld.to/a/staffel-1/episode-1'],
      language: 'German Dub',
      provider: 'VOE',
      title: 'A',
      series_url: 'https://aniworld.to/a',
      custom_path_id: null,
    });
  });

  it('queue: unpaged decodes JSON strings, paged omits episodes', async () => {
    fake.addQueueRow({
      episodes: ['u1', 'u2'],
      status: 'completed',
      current_episode: 2,
      errors: JSON.stringify([{ url: 'u2', error: 'boom' }]),
    });
    fake.ffmpeg = { percent: 42.3, time: '00:10:12.34', speed: '3.1x', bandwidth: '4.2 MB/s', active: true };
    const q = await client.queue();
    expect(q.items[0]!.episodes).toEqual(['u1', 'u2']);
    expect(q.items[0]!.errors).toEqual([{ url: 'u2', error: 'boom' }]);
    expect(q.ffmpegProgress?.percent).toBe(42.3);
    const page = await client.queuePage({ status: 'completed', limit: 10 });
    expect(page.items[0]!.episodes).toBeNull();
    expect(page.total).toBe(1);
    expect(page.counts.completed).toBe(1);
    expect(fake.requests.at(-1)!.query).toMatchObject({ status: 'completed', limit: '10' });
  });

  it('retry / cancel / delete / custom-paths', async () => {
    const row = fake.addQueueRow({ episodes: ['u1'], status: 'failed' });
    await client.retry(row.id);
    expect(row.status).toBe('queued');
    await client.cancel(row.id);
    expect(row.status).toBe('cancelled');
    await client.remove(row.id);
    expect(fake.queue).toHaveLength(0);
    const e = (await client.retry(99).catch((x: unknown) => x)) as AniworldApiError;
    expect(e.apiMessage).toBe('Item not found or not retryable');
    fake.customPaths = [{ id: 2, name: 'Anime', path: '/media/anime', default_sites: 'aniworld', created_at: 'x' }];
    expect(await client.customPaths()).toMatchObject([{ id: 2, path: '/media/anime' }]);
  });

  it('times out', async () => {
    const hang = http.createServer(() => {
      /* never answers */
    });
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    const c = new AniworldClient({ baseUrl: `http://127.0.0.1:${(hang.address() as AddressInfo).port}`, timeoutMs: 150 });
    const e = (await c.ping().catch((x: unknown) => x)) as AniworldApiError;
    expect(e.status).toBe(0);
    expect(e.message).toContain('Zeitüberschreitung');
    hang.closeAllConnections();
    await new Promise<void>((r) => hang.close(() => r()));
  });
});
