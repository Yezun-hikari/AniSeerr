import { describe, expect, it } from 'vitest';
import { openDatabase } from './db.ts';
import { SettingsStore } from './settings.ts';

describe('SettingsStore', () => {
  it('applies defaults and generates an arr api key', () => {
    const s = new SettingsStore(openDatabase(':memory:'), {});
    const v = s.get();
    expect(v.arrApiKey).toMatch(/^[0-9a-f]{32}$/);
    expect(v.langAnime[0]).toBe('German Dub');
    expect(v.sitesAnime).toEqual(['aniworld']);
  });

  it('persists updates and validates', () => {
    const db = openDatabase(':memory:');
    const s = new SettingsStore(db, {});
    s.update({ xtreamMaxParallel: 2, langMovies: ['English Dub', 'German Dub'] });
    expect(new SettingsStore(db, {}).get().xtreamMaxParallel).toBe(2);
    expect(() => s.update({ xtreamMaxParallel: 99 })).toThrow();
  });

  it('env wins, is locked and never stored', () => {
    const db = openDatabase(':memory:');
    const s = new SettingsStore(db, { XTREAM_PASSWORD: 'envpass', TMDB_API_KEY: 'tmdbkey' });
    expect(s.get().xtreamPassword).toBe('envpass');
    expect(s.isLocked('xtreamPassword')).toBe(true);
    expect(() => s.update({ xtreamPassword: 'x' })).toThrow(/environment/);
    const stored = db.prepare("SELECT value FROM settings WHERE key = 'xtreamPassword'").get();
    expect(stored).toBeUndefined();
    const pub = s.publicView();
    expect(pub.secrets.xtreamPassword).toBe(true);
    expect(JSON.stringify(pub)).not.toContain('envpass');
    expect(pub.locked).toContain('tmdbApiKey');
  });
});
