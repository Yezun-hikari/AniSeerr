#!/usr/bin/env node
/**
 * AniSeerr end-to-end test against a REAL Seerr instance (docs/PLAN.md §10, E2E row).
 *
 * Topology (all on 127.0.0.1):
 *   fake Xtream panel  (host process, random port)      <- AniSeerr downloads movie + series from here
 *   fake AniWorld-DL   (host process, random port)      <- anime series (API stub + simulated worker
 *                                                          writing files into e2e/.tmp/<run>/aniworld-downloads)
 *   AniSeerr           (host process, dist/main.js)      <- Seerr talks to /sonarr and /radarr
 *   Jellyfin           (docker, bridge, published port)  <- only needed for Seerr's initial setup/login
 *   Seerr              (docker, --network host)          <- driven via its REST API /api/v1
 *
 * Scenario: set up Jellyfin + Seerr, add AniSeerr as Sonarr and Radarr (incl. the "test" endpoints),
 * request one movie and one season, observe download progress in Seerr (download-sync job), wait for
 * AniSeerr to import, run Seerr's radarr-scan/sonarr-scan jobs, assert AVAILABLE, then delete via
 * Seerr ("remove from *arr", DELETE /api/v1/media/:id/file) and assert AniSeerr removed everything it
 * owns. AniWorld files are never touched (PLAN §15): they stay in the fake downloader's download
 * directory on import and still exist (unchanged) after the Seerr delete; Xtream files are gone.
 *
 * Usage: npm run build && npm run test:e2e
 * Env knobs: E2E_KEEP=1 (keep containers + temp dir), E2E_SEERR_IMAGE, E2E_JELLYFIN_IMAGE,
 *            E2E_SEERR_PORT, E2E_ANISEERR_PORT, E2E_JELLYFIN_PORT.
 * Secrets: none in files. Passwords/API keys are generated per run. TMDB credentials are injected by the
 * sandbox egress proxy (AniSeerr gets a placeholder bearer token, see README of the report).
 */
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'e2e', '.tmp', new Date().toISOString().replace(/[:.]/g, '-'));
const KEEP = process.env.E2E_KEEP === '1';

const SEERR_IMAGE = process.env.E2E_SEERR_IMAGE ?? 'seerr/seerr:latest';
const JELLYFIN_IMAGE = process.env.E2E_JELLYFIN_IMAGE ?? 'jellyfin/jellyfin:latest';
const SEERR_PORT = Number(process.env.E2E_SEERR_PORT ?? 15055);
const ANISEERR_PORT = Number(process.env.E2E_ANISEERR_PORT ?? 15010);
const JELLYFIN_PORT = Number(process.env.E2E_JELLYFIN_PORT ?? 18096);
const SEERR_CT = 'aniseerr-e2e-seerr';
const JELLYFIN_CT = 'aniseerr-e2e-jellyfin';

const CA_BUNDLE = '/root/.ccr/ca-bundle.crt';
const PROXY = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? '';
const NO_PROXY = 'localhost,127.0.0.1';

// Test media: popular, stable TMDB entries.
//   Movie: Spirited Away (TMDB 129).
//   Series: Chernobyl (TMDB 87108, TVDB 360893), season 1 = 5 episodes (mini-series, small download).
const MOVIE = { tmdbId: 129, name: 'Spirited Away', year: 2001 };
const SERIES = { tmdbId: 87108, name: 'Chernobyl', year: 2019, season: 1, episodes: 5 };
//   Anime series via the AniWorld-Downloader path (not in the Xtream catalogue):
//   Cyberpunk: Edgerunners (TMDB 105248, TVDB 384541, IMDb tt12590266), season 1 = 10 episodes.
const ANIME = { tmdbId: 105248, name: 'Cyberpunk: Edgerunners', year: 2022, season: 1, episodes: 10, imdbId: 'tt12590266', slug: 'cyberpunk-edgerunners' };
const ANIWORLD_API_KEY = crypto.randomBytes(16).toString('hex');

const ARR_API_KEY = crypto.randomBytes(16).toString('hex');
const ADMIN_PASSWORD = crypto.randomBytes(12).toString('base64url');
const JF_USER = 'e2eadmin';
const JF_PASSWORD = crypto.randomBytes(12).toString('base64url');

const SEERR = `http://127.0.0.1:${SEERR_PORT}`;
const ANI = `http://127.0.0.1:${ANISEERR_PORT}`;
const JF = `http://127.0.0.1:${JELLYFIN_PORT}`;

// ----------------------------------------------------------------------------------- utilities

const results = [];
const evidence = [];
let stepNo = 0;
const t0 = Date.now();
const ts = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
const log = (...a) => console.log(ts(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function step(name, fn) {
  stepNo++;
  const label = `[${String(stepNo).padStart(2, '0')}] ${name}`;
  log(`▶ ${label}`);
  const start = Date.now();
  try {
    const out = await fn();
    results.push({ step: label, ok: true, ms: Date.now() - start });
    log(`✔ ${label} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
    return out;
  } catch (err) {
    results.push({ step: label, ok: false, ms: Date.now() - start, error: String(err?.stack ?? err) });
    log(`✘ ${label}: ${err?.message ?? err}`);
    throw err;
  }
}

function assert(cond, msg, extra) {
  if (!cond) {
    const e = new Error(`Assertion failed: ${msg}${extra !== undefined ? `\n  got: ${JSON.stringify(extra)?.slice(0, 2000)}` : ''}`);
    throw e;
  }
}

/** relative path → size of every file below `dir` (missing dir → empty). */
function snapshotDir(dir) {
  const out = {};
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out[path.relative(dir, full)] = fs.statSync(full).size;
    }
  };
  walk(dir);
  return out;
}

const isInsideDir = (dir, p) => {
  const rel = path.relative(path.resolve(dir), path.resolve(p));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function record(title, data) {
  evidence.push({ title, at: ts(), data });
  fs.appendFileSync(path.join(TMP, 'evidence.jsonl'), JSON.stringify({ title, at: ts(), data }) + '\n');
}

async function http(method, url, { body, headers = {}, expect, cookie } = {}) {
  const h = { accept: 'application/json', ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (cookie) h.cookie = cookie;
  let res;
  try {
    res = await fetch(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  } catch (err) {
    throw new Error(`${method} ${url} → network error: ${err.cause?.code ?? err.message}`, { cause: err });
  }
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  const safeUrl = url.replace(/apikey=[^&]+/, 'apikey=***');
  if (expect !== undefined) {
    const ok = Array.isArray(expect) ? expect.includes(res.status) : res.status === expect;
    if (!ok) throw new Error(`${method} ${safeUrl} → HTTP ${res.status}, expected ${expect}: ${text.slice(0, 1500)}`);
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function waitFor(desc, fn, { timeoutMs = 120_000, intervalMs = 2000 } = {}) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    try {
      last = await fn();
      if (last && last.done) return last.value;
    } catch (err) {
      last = { error: err.message };
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timeout after ${timeoutMs / 1000}s waiting for: ${desc}\n  last: ${JSON.stringify(last)?.slice(0, 1500)}`);
}

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function dockerRm(name) {
  try {
    docker('rm', '-f', '-v', name);
  } catch {
    /* not running */
  }
}

const children = [];
function startChild(name, cmd, args, env) {
  const out = fs.openSync(path.join(TMP, `${name}.log`), 'a');
  const child = spawn(cmd, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', out] });
  children.push({ name, child });
  const lines = [];
  const waiters = [];
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    fs.appendFileSync(path.join(TMP, `${name}.log`), line + '\n');
    lines.push(line);
    for (const w of waiters.splice(0)) w(line);
  });
  child.on('exit', (code, sig) => log(`(${name} exited: code=${code} signal=${sig})`));
  return {
    child,
    firstLine: () => (lines.length ? Promise.resolve(lines[0]) : new Promise((r) => waiters.push(r))),
  };
}

async function cleanup() {
  log('Cleanup …');
  for (const { name, child } of children) {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise((r) => child.once('exit', r)), sleep(5000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    log(`  stopped ${name}`);
  }
  for (const ct of [SEERR_CT, JELLYFIN_CT]) {
    try {
      fs.writeFileSync(path.join(TMP, `${ct}.log`), execFileSync('docker', ['logs', ct], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 }));
    } catch {
      /* ignore */
    }
    if (!KEEP) dockerRm(ct);
  }
  if (!KEEP) {
    // Seerr/Jellyfin write as their own uids; remove container-owned data via docker as root if needed.
    try {
      fs.rmSync(path.join(TMP, 'seerr-config'), { recursive: true, force: true });
      fs.rmSync(path.join(TMP, 'jellyfin'), { recursive: true, force: true });
      fs.rmSync(path.join(TMP, 'media'), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  log(`Logs and evidence kept in ${path.relative(ROOT, TMP)}`);
}

// ------------------------------------------------------------------------------- Seerr helpers

let seerrApiKey = '';
const seerr = (method, p, opts = {}) =>
  http(method, `${SEERR}/api/v1${p}`, { ...opts, headers: { ...(opts.headers ?? {}), ...(seerrApiKey ? { 'X-Api-Key': seerrApiKey } : {}) } });
const ani = (method, p, opts = {}) => http(method, `${ANI}${p}${p.includes('?') ? '&' : '?'}apikey=${ARR_API_KEY}`, opts);

async function runSeerrJob(id) {
  const r = await seerr('POST', `/settings/jobs/${id}/run`, { expect: 200 });
  // Wait until the job is no longer running.
  await waitFor(`Seerr job ${id} finished`, async () => {
    const jobs = (await seerr('GET', '/settings/jobs', { expect: 200 })).json;
    const j = jobs.find((x) => x.id === id);
    return { done: j && !j.running, value: j, running: j?.running };
  }, { timeoutMs: 120_000, intervalMs: 1000 });
  return r.json;
}

// ----------------------------------------------------------------------------------- scenario

async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  log(`Temp dir: ${path.relative(ROOT, TMP)}`);
  const mediaDir = path.join(TMP, 'media');
  const dirs = { movies: path.join(mediaDir, 'movies'), tv: path.join(mediaDir, 'tv'), anime: path.join(mediaDir, 'anime') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });

  await step('Preconditions: docker daemon, images, AniSeerr build', async () => {
    docker('info', '--format', '{{.ServerVersion}}');
    for (const img of [SEERR_IMAGE, JELLYFIN_IMAGE]) {
      try {
        docker('image', 'inspect', img);
      } catch {
        log(`  pulling ${img} …`);
        execFileSync('docker', ['pull', img], { stdio: 'inherit' });
      }
    }
    assert(fs.existsSync(path.join(ROOT, 'dist', 'main.js')), 'dist/main.js missing – run `npm run build` first');
    dockerRm(SEERR_CT);
    dockerRm(JELLYFIN_CT);
    const seerrVersion = docker('image', 'inspect', SEERR_IMAGE, '--format', '{{index .Config.Labels "org.opencontainers.image.version"}} {{index .Config.Labels "org.opencontainers.image.revision"}}');
    record('images', { seerr: `${SEERR_IMAGE} ${seerrVersion}`, jellyfin: `${JELLYFIN_IMAGE} ${docker('image', 'inspect', JELLYFIN_IMAGE, '--format', '{{index .Config.Labels "org.opencontainers.image.version"}}')}` });
  });

  // Fake Xtream ------------------------------------------------------------------------------
  const xtream = await step('Start fake Xtream panel (movie + series episodes tagged with TMDB ids)', async () => {
    const catalog = {
      movie: { streamId: 9129, tmdbId: MOVIE.tmdbId, name: MOVIE.name, year: MOVIE.year, sizeMb: 6, chunkDelayMs: 600 },
      series: { seriesId: 87, tmdbId: SERIES.tmdbId, name: SERIES.name, year: SERIES.year, season: SERIES.season, episodes: SERIES.episodes, sizeMb: 2, chunkDelayMs: 300 },
    };
    const catFile = path.join(TMP, 'xtream-catalog.json');
    fs.writeFileSync(catFile, JSON.stringify(catalog, null, 1));
    const p = startChild('fake-xtream', process.execPath, ['--experimental-transform-types', '--no-warnings', 'e2e/fake-xtream.ts', catFile], { ...process.env });
    const line = await Promise.race([p.firstLine(), sleep(20_000).then(() => null)]);
    assert(line, 'fake Xtream did not report its URL');
    return JSON.parse(line);
  });

  const aniworldDir = path.join(TMP, 'aniworld-downloads');
  const aniworld = await step('Start fake AniWorld-Downloader (API + simulated download worker)', async () => {
    fs.mkdirSync(aniworldDir, { recursive: true });
    const conf = {
      apiKey: ANIWORLD_API_KEY,
      downloadDir: aniworldDir,
      match: 'edgerunners',
      title: ANIME.name,
      year: String(ANIME.year),
      imdbId: ANIME.imdbId,
      slug: ANIME.slug,
      seasons: [{ number: 1, episodes: ANIME.episodes }, { number: 2, episodes: 10 }],
      episodeSizeKb: 512,
      episodeMs: 2500,
    };
    const confFile = path.join(TMP, 'aniworld-config.json');
    fs.writeFileSync(confFile, JSON.stringify(conf, null, 1));
    const p = startChild('fake-aniworld', process.execPath, ['--experimental-transform-types', '--no-warnings', 'e2e/fake-aniworld.ts', confFile], { ...process.env });
    const line = await Promise.race([p.firstLine(), sleep(20_000).then(() => null)]);
    assert(line, 'fake AniWorld did not report its URL');
    return JSON.parse(line);
  });

  // AniSeerr ---------------------------------------------------------------------------------
  await step('Start AniSeerr (host process, dist/main.js)', async () => {
    const env = {
      ...process.env,
      PORT: String(ANISEERR_PORT),
      DATA_DIR: path.join(TMP, 'aniseerr-data'),
      ARR_API_KEY,
      ADMIN_PASSWORD,
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      // Sandbox: the egress proxy injects the real TMDB credential; AniSeerr only needs to send a bearer.
      TMDB_API_KEY: process.env.E2E_TMDB_API_KEY ?? 'eyJproxy-injected',
      MOVIES_PATH: dirs.movies,
      TV_PATH: dirs.tv,
      ANIME_PATH: dirs.anime,
      XTREAM_URL: xtream.url,
      XTREAM_USERNAME: xtream.username,
      XTREAM_PASSWORD: xtream.password,
      ANIWORLD_URL: aniworld.url,
      ANIWORLD_API_KEY,
      ANIWORLD_DOWNLOAD_PATH: aniworldDir,
      NODE_USE_ENV_PROXY: '1',
      NODE_EXTRA_CA_CERTS: fs.existsSync(CA_BUNDLE) ? CA_BUNDLE : '',
      NO_PROXY,
      no_proxy: NO_PROXY,
    };
    fs.mkdirSync(env.DATA_DIR, { recursive: true });
    startChild('aniseerr', process.execPath, ['--no-warnings=ExperimentalWarning', 'dist/main.js'], env);
    const st = await waitFor('AniSeerr /sonarr/api/v3/system/status', async () => {
      const r = await ani('GET', '/sonarr/api/v3/system/status');
      return { done: r.status === 200, value: r.json, status: r.status };
    }, { timeoutMs: 30_000, intervalMs: 500 });
    record('AniSeerr sonarr system/status', st);
    const unauth = await http('GET', `${ANI}/radarr/api/v3/system/status`);
    assert(unauth.status === 401, 'AniSeerr must reject calls without API key', unauth.status);
  });

  // Jellyfin ---------------------------------------------------------------------------------
  await step('Start Jellyfin and complete its startup wizard via REST', async () => {
    const jfDir = path.join(TMP, 'jellyfin');
    fs.mkdirSync(path.join(jfDir, 'config'), { recursive: true });
    fs.mkdirSync(path.join(jfDir, 'cache'), { recursive: true });
    docker('run', '-d', '--name', JELLYFIN_CT, '-p', `127.0.0.1:${JELLYFIN_PORT}:8096`,
      '-v', `${jfDir}/config:/config`, '-v', `${jfDir}/cache:/cache`, '-v', `${mediaDir}:/media:ro`, JELLYFIN_IMAGE);
    const info = await waitFor('Jellyfin /System/Info/Public', async () => {
      const r = await http('GET', `${JF}/System/Info/Public`);
      return { done: r.status === 200 && r.json?.StartupWizardCompleted === false, value: r.json, status: r.status };
    }, { timeoutMs: 180_000, intervalMs: 2000 });
    record('Jellyfin /System/Info/Public', { Version: info.Version, ProductName: info.ProductName });
    // The first startup call can race Jellyfin's own initialisation, so retry.
    await waitFor('Jellyfin /Startup/Configuration', async () => {
      const r = await http('POST', `${JF}/Startup/Configuration`, { body: { UICulture: 'en-US', MetadataCountryCode: 'US', PreferredMetadataLanguage: 'en' } });
      return { done: r.status === 204, status: r.status, text: r.text };
    }, { timeoutMs: 60_000 });
    await http('GET', `${JF}/Startup/User`, { expect: 200 });
    await http('POST', `${JF}/Startup/User`, { body: { Name: JF_USER, Password: JF_PASSWORD }, expect: 204 });
    await http('POST', `${JF}/Startup/RemoteAccess`, { body: { EnableRemoteAccess: true, EnableAutomaticPortMapping: false }, expect: 204 });
    await http('POST', `${JF}/Startup/Complete`, { expect: 204 });
    const after = await http('GET', `${JF}/System/Info/Public`, { expect: 200 });
    assert(after.json.StartupWizardCompleted === true, 'Jellyfin wizard not completed', after.json);
  });

  // Seerr ------------------------------------------------------------------------------------
  await step('Start Seerr (docker, host network, egress proxy + CA)', async () => {
    const cfg = path.join(TMP, 'seerr-config');
    fs.mkdirSync(cfg, { recursive: true });
    fs.chmodSync(cfg, 0o777); // container runs as uid 1000
    const args = ['run', '-d', '--name', SEERR_CT, '--network', 'host',
      '-e', `PORT=${SEERR_PORT}`, '-e', 'LOG_LEVEL=debug', '-e', 'TZ=UTC',
      '-e', `NO_PROXY=${NO_PROXY}`, '-e', `no_proxy=${NO_PROXY}`,
      '-v', `${cfg}:/app/config`];
    if (PROXY) args.push('-e', `HTTPS_PROXY=${PROXY}`, '-e', `https_proxy=${PROXY}`);
    if (fs.existsSync(CA_BUNDLE)) args.push('-e', 'NODE_EXTRA_CA_CERTS=/ca.crt', '-v', `${CA_BUNDLE}:/ca.crt:ro`);
    args.push(SEERR_IMAGE);
    docker(...args);
    const st = await waitFor('Seerr /api/v1/status', async () => {
      const r = await http('GET', `${SEERR}/api/v1/status`);
      return { done: r.status === 200, value: r.json, status: r.status };
    }, { timeoutMs: 180_000, intervalMs: 2000 });
    record('Seerr /api/v1/status', st);
    const pub = await http('GET', `${SEERR}/api/v1/settings/public`, { expect: 200 });
    assert(pub.json.initialized === false, 'fresh Seerr must be uninitialized', pub.json);
  });

  await step('Seerr setup: Jellyfin admin login, API key, initialize', async () => {
    // routes/auth.ts:255 – with mediaServerType NOT_CONFIGURED the first Jellyfin login creates admin user #1.
    const login = await http('POST', `${SEERR}/api/v1/auth/jellyfin`, {
      body: { username: JF_USER, password: JF_PASSWORD, hostname: '127.0.0.1', port: JELLYFIN_PORT, urlBase: '', useSsl: false, email: 'admin@e2e.invalid', serverType: 2 },
      expect: 200,
    });
    assert(login.json.id === 1, 'first Jellyfin login must create admin user 1', login.json);
    const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    assert(cookie.includes('connect.sid'), 'Seerr session cookie missing');
    const main = await http('GET', `${SEERR}/api/v1/settings/main`, { cookie, expect: 200 });
    seerrApiKey = main.json.apiKey;
    assert(seerrApiKey, 'Seerr main settings must contain apiKey');
    const init = await seerr('POST', '/settings/initialize', { expect: 200 });
    assert(init.json.initialized === true, 'Seerr initialize', init.json);
    const me = await seerr('GET', '/auth/me', { expect: 200 });
    record('Seerr /auth/me (via X-Api-Key)', { id: me.json.id, permissions: me.json.permissions, userType: me.json.userType });
  });

  const dvr = {};
  for (const kind of ['sonarr', 'radarr']) {
    await step(`Seerr: test + add AniSeerr as ${kind === 'sonarr' ? 'Sonarr' : 'Radarr'} (URL base /${kind})`, async () => {
      const conn = { hostname: '127.0.0.1', port: ANISEERR_PORT, apiKey: ARR_API_KEY, useSsl: false, baseUrl: `/${kind}` };
      // Negative test first: wrong API key must make Seerr's test fail (routes/settings/sonarr.ts:39-73).
      const bad = await seerr('POST', `/settings/${kind}/test`, { body: { ...conn, apiKey: 'wrong' } });
      assert(bad.status === 500, `Seerr ${kind} test with wrong key must fail`, bad.status);
      const test = await seerr('POST', `/settings/${kind}/test`, { body: conn, expect: 200 });
      record(`Seerr POST /settings/${kind}/test`, test.json);
      assert(test.json.profiles?.length > 0, 'test must return quality profiles', test.json);
      assert(test.json.rootFolders?.length > 0, 'test must return root folders', test.json);
      assert(test.json.urlBase === `/${kind}`, `test must return urlBase /${kind}`, test.json.urlBase);
      const profile = test.json.profiles[0];
      const pick = (want) => test.json.rootFolders.find((f) => f.path === want) ?? test.json.rootFolders[0];
      const body = {
        name: `AniSeerr ${kind}`,
        ...conn,
        activeProfileId: profile.id,
        activeProfileName: profile.name,
        activeDirectory: pick(kind === 'sonarr' ? dirs.tv : dirs.movies).path,
        tags: [],
        is4k: false,
        isDefault: true,
        externalUrl: '',
        syncEnabled: true,
        preventSearch: false,
        tagRequests: true,
        overrideRule: [],
      };
      if (kind === 'radarr') body.minimumAvailability = 'released';
      else
        Object.assign(body, {
          seriesType: 'standard',
          animeSeriesType: 'anime',
          activeAnimeProfileId: profile.id,
          activeAnimeProfileName: profile.name,
          activeAnimeDirectory: pick(dirs.anime).path,
          animeTags: [],
          enableSeasonFolders: true,
          monitorNewItems: 'none',
        });
      const add = await seerr('POST', `/settings/${kind}`, { body, expect: 201 });
      dvr[kind] = add.json;
      const list = await seerr('GET', `/settings/${kind}`, { expect: 200 });
      assert(list.json.length === 1 && list.json[0].baseUrl === `/${kind}`, `Seerr ${kind} list`, list.json);
    });
  }

  // Requests ---------------------------------------------------------------------------------
  const movieReq = await step(`Request movie "${MOVIE.name}" (TMDB ${MOVIE.tmdbId}) in Seerr`, async () => {
    const r = await seerr('POST', '/request', { body: { mediaType: 'movie', mediaId: MOVIE.tmdbId }, expect: 201 });
    record('Seerr POST /request (movie)', { id: r.json.id, status: r.json.status, media: { id: r.json.media?.id, status: r.json.media?.status } });
    assert(r.json.status === 2, 'admin request must be APPROVED (2)', r.json.status);
    const m = await waitFor('AniSeerr has the movie (Radarr GET /movie?tmdbId=)', async () => {
      const x = await ani('GET', `/radarr/api/v3/movie?tmdbId=${MOVIE.tmdbId}`, { expect: 200 });
      return { done: x.json.length === 1, value: x.json[0], got: x.json };
    }, { timeoutMs: 60_000 });
    record('AniSeerr radarr movie after request', { id: m.id, title: m.title, tmdbId: m.tmdbId, monitored: m.monitored, hasFile: m.hasFile, path: m.path, tags: m.tags });
    assert(m.monitored === true, 'movie must be monitored', m);
    return r.json;
  });

  const SHOWS = [
    { key: 'tv', cfg: SERIES, source: 'Xtream', expectType: 'standard' },
    { key: 'anime', cfg: ANIME, source: 'AniWorld', expectType: 'anime' },
  ];
  const showState = {};
  for (const show of SHOWS) {
    const S = show.cfg;
    showState[show.key] = await step(`Request "${S.name}" season ${S.season} (TMDB ${S.tmdbId}) in Seerr [${show.source} path]`, async () => {
      const r = await seerr('POST', '/request', { body: { mediaType: 'tv', mediaId: S.tmdbId, seasons: [S.season] }, expect: 201 });
      record(`Seerr POST /request (${show.key})`, { id: r.json.id, status: r.json.status, seasons: r.json.seasons?.map((s) => ({ n: s.seasonNumber, status: s.status })) });
      assert(r.json.status === 2, 'admin request must be APPROVED (2)', r.json.status);
      const s = await waitFor('AniSeerr has the series (Sonarr GET /series)', async () => {
        const x = await ani('GET', '/sonarr/api/v3/series', { expect: 200 });
        const hit = x.json.find((y) => y.tmdbId === S.tmdbId && y.seasons?.some((ss) => ss.seasonNumber === S.season && ss.monitored));
        return { done: !!hit, value: hit, got: x.json.map((y) => ({ id: y.id, title: y.title, tvdbId: y.tvdbId })) };
      }, { timeoutMs: 60_000 });
      record(`AniSeerr sonarr series after request (${show.key})`, { id: s.id, title: s.title, tvdbId: s.tvdbId, tmdbId: s.tmdbId, seriesType: s.seriesType, path: s.path, rootFolderPath: s.rootFolderPath, tags: s.tags, seasons: s.seasons?.map((x) => ({ n: x.seasonNumber, monitored: x.monitored, stats: x.statistics })) });
      assert(s.seriesType === show.expectType, `seriesType must be ${show.expectType} (Seerr sends anime for TMDB keyword 210024)`, s.seriesType);
      const other = s.seasons.filter((x) => x.seasonNumber !== S.season && x.monitored);
      assert(other.length === 0, 'only the requested season may be monitored', other);
      return { req: r.json, series: s };
    });
  }

  // Download progress ------------------------------------------------------------------------
  await step('Seerr download sync shows AniSeerr progress (movie, Xtream episodes, AniWorld episodes)', async () => {
    const seen = { movie: null, tv: null, anime: null };
    await waitFor('downloadStatus in Seerr for movie and both series', async () => {
      await runSeerrJob('download-sync');
      if (!seen.movie) {
        const mv = (await seerr('GET', `/movie/${MOVIE.tmdbId}`, { expect: 200 })).json;
        const ds = mv.mediaInfo?.downloadStatus ?? [];
        if (ds.length) seen.movie = ds;
      }
      for (const show of SHOWS) {
        if (seen[show.key]) continue;
        const tv = (await seerr('GET', `/tv/${show.cfg.tmdbId}`, { expect: 200 })).json;
        const ds = tv.mediaInfo?.downloadStatus ?? [];
        // For AniWorld wait until the downloader actually runs (progress > 0) to see a real bar.
        if (ds.length && (show.key !== 'anime' || ds.some((x) => x.sizeLeft < x.size))) seen[show.key] = ds;
      }
      return { done: !!(seen.movie && seen.tv && seen.anime), seen: Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, !!v])) };
    }, { timeoutMs: 180_000, intervalMs: 3000 });
    record('Seerr movie mediaInfo.downloadStatus', seen.movie);
    for (const show of SHOWS) record(`Seerr ${show.key} mediaInfo.downloadStatus (first 3)`, seen[show.key].slice(0, 3).map((x) => ({ ...x, episode: x.episode && { seasonNumber: x.episode.seasonNumber, episodeNumber: x.episode.episodeNumber, title: x.episode.title } })));
    const d = seen.movie[0];
    assert(d.size > 0 && typeof d.sizeLeft === 'number', 'movie download item must have size/sizeLeft', d);
    assert(d.title, 'download item must have a title', d);
    log(`  Seerr shows movie download: status=${d.status} progress=${Math.round(((d.size - d.sizeLeft) / d.size) * 100)}% timeLeft=${d.timeLeft}`);
    for (const show of SHOWS) {
      const e = seen[show.key].find((x) => x.episode);
      assert(e && e.episode.seasonNumber === show.cfg.season, `${show.key} download item must carry episode.seasonNumber`, seen[show.key]);
      const running = seen[show.key].find((x) => x.sizeLeft < x.size) ?? e;
      log(`  Seerr shows ${show.key} download: ${seen[show.key].length} item(s), e.g. "${running.title}" status=${running.status} progress=${Math.round(((running.size - running.sizeLeft) / running.size) * 100)}%`);
    }
  });

  // Wait for AniSeerr to import ----------------------------------------------------------------
  const lib = await step('AniSeerr finishes downloads and imports files', async () => {
    const movie = await waitFor('movie hasFile', async () => {
      const x = (await ani('GET', `/radarr/api/v3/movie?tmdbId=${MOVIE.tmdbId}`, { expect: 200 })).json[0];
      return { done: x?.hasFile === true, value: x, hasFile: x?.hasFile };
    }, { timeoutMs: 300_000, intervalMs: 3000 });
    record('AniSeerr radarr movie after import', { hasFile: movie.hasFile, sizeOnDisk: movie.sizeOnDisk, movieFile: movie.movieFile && { relativePath: movie.movieFile.relativePath, path: movie.movieFile.path, size: movie.movieFile.size } });
    assert(movie.movieFile?.path && fs.existsSync(movie.movieFile.path), 'movie file must exist on disk', movie.movieFile);
    const shows = {};
    for (const show of SHOWS) {
      const S = show.cfg;
      const series = await waitFor(`${show.key}: season fully imported`, async () => {
        const x = (await ani('GET', `/sonarr/api/v3/series/${showState[show.key].series.id}`, { expect: 200 })).json;
        const st = x.seasons.find((y) => y.seasonNumber === S.season)?.statistics ?? {};
        return { done: st.episodeFileCount > 0 && st.episodeFileCount === st.totalEpisodeCount, value: x, stats: st };
      }, { timeoutMs: 300_000, intervalMs: 3000 });
      record(`AniSeerr sonarr season stats after import (${show.key})`, series.seasons.map((x) => ({ n: x.seasonNumber, monitored: x.monitored, stats: x.statistics })));
      const eps = (await ani('GET', `/sonarr/api/v3/episodefile?seriesId=${series.id}`, { expect: 200 })).json;
      assert(eps.length === S.episodes, `${show.key}: expected ${S.episodes} episode files`, eps.length);
      for (const f of eps) assert(fs.existsSync(f.path), 'episode file must exist on disk', f.path);
      record(`AniSeerr episode files (${show.key})`, eps.map((f) => ({ path: path.relative(TMP, f.path), relativePath: f.relativePath, size: f.size })));
      if (show.source === 'AniWorld') {
        // Registered in place: the paths are the downloader's own files, nothing moved into the root folder.
        for (const f of eps) assert(isInsideDir(aniworldDir, f.path), 'AniWorld episode file must stay in the downloader directory', f.path);
        for (const f of eps) assert(f.size === fs.statSync(f.path).size, 'AniWorld episode file size must match the file on disk', f);
        const seriesFolder = series.path;
        const own = snapshotDir(seriesFolder);
        assert(Object.keys(own).every((p) => !/\.(mkv|mp4)$/i.test(p)), 'no AniWorld video may be copied/moved into the AniSeerr series folder', own);
      } else {
        for (const f of eps) assert(!isInsideDir(aniworldDir, f.path), 'Xtream episode files live in the AniSeerr root folder', f.path);
      }
      shows[show.key] = { series, episodeFiles: eps.map((f) => f.path) };
    }
    const aniworldFiles = snapshotDir(aniworldDir);
    record('AniWorld downloader directory after import', aniworldFiles);
    assert(Object.keys(aniworldFiles).length >= shows.anime.episodeFiles.length, 'downloader files must all still be there', aniworldFiles);
    return { movie, shows, aniworldFiles };
  });

  // Seerr scans ------------------------------------------------------------------------------
  await step('Seerr radarr-scan → movie AVAILABLE', async () => {
    await runSeerrJob('radarr-scan');
    const mv = await waitFor('movie AVAILABLE in Seerr', async () => {
      const x = (await seerr('GET', `/movie/${MOVIE.tmdbId}`, { expect: 200 })).json;
      return { done: x.mediaInfo?.status === 5, value: x, status: x.mediaInfo?.status };
    }, { timeoutMs: 60_000 });
    record(`Seerr GET /movie/${MOVIE.tmdbId} mediaInfo after radarr-scan`, { id: mv.mediaInfo.id, status: mv.mediaInfo.status, serviceId: mv.mediaInfo.serviceId, externalServiceId: mv.mediaInfo.externalServiceId, externalServiceSlug: mv.mediaInfo.externalServiceSlug, requests: mv.mediaInfo.requests?.map((r) => ({ id: r.id, status: r.status })) });
    assert(mv.mediaInfo.externalServiceId === lib.movie.id, 'Seerr externalServiceId must equal AniSeerr movie id', mv.mediaInfo);
    const mreq = (await seerr('GET', `/request/${movieReq.id}`, { expect: 200 })).json;
    assert(mreq.status === 5, 'movie request must be COMPLETED (5) after availability', mreq.status);
  });

  await step('Seerr sonarr-scan → requested seasons AVAILABLE', async () => {
    await runSeerrJob('sonarr-scan');
    for (const show of SHOWS) {
      const S = show.cfg;
      const tv = await waitFor(`${show.key}: season AVAILABLE in Seerr`, async () => {
        const x = (await seerr('GET', `/tv/${S.tmdbId}`, { expect: 200 })).json;
        const s = x.mediaInfo?.seasons?.find((y) => y.seasonNumber === S.season);
        return { done: s?.status === 5, value: x, seasonStatus: s?.status, mediaStatus: x.mediaInfo?.status };
      }, { timeoutMs: 60_000 });
      const tmdbSeasons = tv.seasons?.filter((s) => s.seasonNumber > 0).map((s) => ({ n: s.seasonNumber, episodeCount: s.episodeCount, airDate: s.airDate }));
      record(`Seerr GET /tv/${S.tmdbId} mediaInfo after sonarr-scan (${show.key})`, {
        id: tv.mediaInfo.id,
        status: tv.mediaInfo.status,
        externalServiceId: tv.mediaInfo.externalServiceId,
        seasons: tv.mediaInfo.seasons.map((s) => ({ n: s.seasonNumber, status: s.status })),
        requests: tv.mediaInfo.requests?.map((r) => ({ id: r.id, status: r.status })),
        tmdbSeasons,
      });
      assert(tv.mediaInfo.externalServiceId === lib.shows[show.key].series.id, 'Seerr externalServiceId must equal AniSeerr series id', tv.mediaInfo);
      // Single-season show → whole show AVAILABLE; otherwise PARTIALLY_AVAILABLE (rollUpShowStatus).
      const want = tmdbSeasons.length === 1 ? 5 : 4;
      assert(tv.mediaInfo.status === want, `${show.key}: show status must be ${want}`, tv.mediaInfo.status);
      const req = (await seerr('GET', `/request/${showState[show.key].req.id}`, { expect: 200 })).json;
      record(`Seerr request after scan (${show.key})`, { id: req.id, status: req.status });
      assert(req.status === 5, `${show.key}: request must be COMPLETED (5) after availability`, req.status);
    }
  });

  // Delete -----------------------------------------------------------------------------------
  await step('Seerr "remove from Radarr" (DELETE /media/:id/file) → AniSeerr deletes movie + file', async () => {
    const mv = (await seerr('GET', `/movie/${MOVIE.tmdbId}`, { expect: 200 })).json;
    await seerr('DELETE', `/media/${mv.mediaInfo.id}/file`, { expect: 204 });
    const after = (await ani('GET', `/radarr/api/v3/movie?tmdbId=${MOVIE.tmdbId}`, { expect: 200 })).json;
    assert(after.length === 0, 'AniSeerr must no longer list the movie', after);
    assert(!fs.existsSync(lib.movie.movieFile.path), 'movie file must be deleted (deleteFiles=true)', lib.movie.movieFile.path);
    const folder = path.dirname(lib.movie.movieFile.path);
    record('movie folder after delete', { folder: path.relative(TMP, folder), exists: fs.existsSync(folder), entries: fs.existsSync(folder) ? fs.readdirSync(folder) : null });
    const mv2 = (await seerr('GET', `/movie/${MOVIE.tmdbId}`, { expect: 200 })).json;
    record('Seerr movie after delete', { status: mv2.mediaInfo?.status, serviceId: mv2.mediaInfo?.serviceId ?? null });
    assert(mv2.mediaInfo?.status === 7, 'Seerr marks media DELETED (7)', mv2.mediaInfo?.status);
  });

  for (const show of SHOWS) {
    const what = show.source === 'AniWorld' ? 'series (AniWorld files stay)' : 'series + files';
    await step(`Seerr "remove from Sonarr" for ${show.cfg.name} → AniSeerr deletes ${what}`, async () => {
      const S = show.cfg;
      const tv = (await seerr('GET', `/tv/${S.tmdbId}`, { expect: 200 })).json;
      await seerr('DELETE', `/media/${tv.mediaInfo.id}/file`, { expect: 204 });
      const after = (await ani('GET', '/sonarr/api/v3/series', { expect: 200 })).json;
      assert(!after.some((s) => s.tmdbId === S.tmdbId), 'AniSeerr must no longer list the series', after.map((s) => s.title));
      if (show.source === 'AniWorld') {
        // AniSeerr never deletes the downloader's files – only its own library rows.
        for (const f of lib.shows[show.key].episodeFiles) assert(fs.existsSync(f), 'AniWorld episode file must survive the Seerr delete', f);
        const now = snapshotDir(aniworldDir);
        assert(JSON.stringify(now) === JSON.stringify(lib.aniworldFiles), 'AniWorld downloader directory must be unchanged after delete', { before: lib.aniworldFiles, now });
      } else {
        for (const f of lib.shows[show.key].episodeFiles) assert(!fs.existsSync(f), 'episode file must be deleted', f);
      }
      const seriesPath = lib.shows[show.key].series.path;
      record(`series folder after delete (${show.key})`, { folder: path.relative(TMP, seriesPath), exists: fs.existsSync(seriesPath) });
      const tv2 = (await seerr('GET', `/tv/${S.tmdbId}`, { expect: 200 })).json;
      record(`Seerr ${show.key} after delete`, { status: tv2.mediaInfo?.status, seasons: tv2.mediaInfo?.seasons?.map((s) => ({ n: s.seasonNumber, status: s.status })) });
      assert(tv2.mediaInfo?.status === 7, 'Seerr marks media DELETED (7)', tv2.mediaInfo?.status);
    });
  }

  await step('Re-scan after delete: nothing resurrected, AniSeerr queues empty', async () => {
    await runSeerrJob('radarr-scan');
    await runSeerrJob('sonarr-scan');
    await runSeerrJob('download-sync');
    const q1 = (await ani('GET', '/radarr/api/v3/queue', { expect: 200 })).json;
    const q2 = (await ani('GET', '/sonarr/api/v3/queue', { expect: 200 })).json;
    assert((q1.records ?? []).length === 0 && (q2.records ?? []).length === 0, 'AniSeerr queues must be empty after delete', { q1, q2 });
    const all = [
      (await seerr('GET', `/movie/${MOVIE.tmdbId}`, { expect: 200 })).json,
      ...(await Promise.all(SHOWS.map(async (s) => (await seerr('GET', `/tv/${s.cfg.tmdbId}`, { expect: 200 })).json))),
    ];
    const statuses = all.map((x) => ({ id: x.id, status: x.mediaInfo?.status }));
    record('Seerr statuses after re-scan', statuses);
    assert(statuses.every((s) => s.status === 7), 'all media stay DELETED after re-scan', statuses);
  });

  await step('Re-request the deleted movie: AniSeerr re-adds and downloads it again (no stale state)', async () => {
    const r = await seerr('POST', '/request', { body: { mediaType: 'movie', mediaId: MOVIE.tmdbId }, expect: 201 });
    assert(r.json.status === 2, 'request must be APPROVED (2)', r.json.status);
    const m = await waitFor('AniSeerr has the movie again', async () => {
      const x = (await ani('GET', `/radarr/api/v3/movie?tmdbId=${MOVIE.tmdbId}`, { expect: 200 })).json;
      return { done: x.length === 1 && x[0].monitored, value: x[0], got: x };
    }, { timeoutMs: 60_000 });
    const done = await waitFor('re-added movie hasFile', async () => {
      const x = (await ani('GET', `/radarr/api/v3/movie/${m.id}`, { expect: 200 })).json;
      return { done: x.hasFile === true, value: x, hasFile: x.hasFile };
    }, { timeoutMs: 240_000, intervalMs: 3000 });
    await runSeerrJob('radarr-scan');
    const mv = (await seerr('GET', `/movie/${MOVIE.tmdbId}`, { expect: 200 })).json;
    record('re-request: AniSeerr movie + Seerr status', { aniseerrId: done.id, hasFile: done.hasFile, seerrStatus: mv.mediaInfo?.status, externalServiceId: mv.mediaInfo?.externalServiceId });
    assert(mv.mediaInfo?.status === 5, 'Seerr must show the re-requested movie AVAILABLE again', mv.mediaInfo?.status);
    assert(mv.mediaInfo?.externalServiceId === done.id, 'externalServiceId must point at the new AniSeerr id', mv.mediaInfo);
  });
}

let failed = false;
try {
  await main();
} catch (err) {
  failed = true;
  console.error('\nE2E FAILED:', err?.stack ?? err);
} finally {
  await cleanup().catch((e) => console.error('cleanup failed', e));
  console.log('\nSummary:');
  for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.step}  (${(r.ms / 1000).toFixed(1)}s)`);
  fs.writeFileSync(path.join(TMP, 'results.json'), JSON.stringify({ results, evidence }, null, 2));
}
process.exit(failed ? 1 : 0);
