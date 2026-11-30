import { afterEach, describe, expect, it } from 'vitest';
import { clearSecrets, createLogger, mask, registerSecret, setLogSink } from './logger.ts';

afterEach(() => clearSecrets());

describe('mask', () => {
  it('masks Xtream credentials in query and path', () => {
    expect(mask('GET http://x.tv:8080/player_api.php?username=bob&password=s3cr3t&action=get_vod_streams'))
      .toBe('GET http://x.tv:8080/player_api.php?username=***&password=***&action=get_vod_streams');
    expect(mask('http://x.tv/movie/bob/s3cr3t/123.mkv')).toBe('http://x.tv/movie/***/***/123.mkv');
    expect(mask('http://x.tv/series/bob/s3cr3t/99.mp4')).toBe('http://x.tv/series/***/***/99.mp4');
  });

  it('masks api keys and auth headers', () => {
    expect(mask('/api/v3/series?apikey=abcdef&term=x')).toBe('/api/v3/series?apikey=***&term=x');
    expect(mask('{"X-API-Key":"awd_123456"}')).toBe('{"X-API-Key":"***"}');
    expect(mask('Authorization: Bearer abc.def')).toBe('Authorization: ***');
  });

  it('masks registered literal secrets, also URL-encoded', () => {
    registerSecret('p@ss word');
    expect(mask('error at p@ss word and p%40ss%20word')).toBe('error at *** and ***');
  });

  it('logger output is masked', () => {
    const lines: string[] = [];
    const prev = setLogSink((l) => lines.push(l));
    try {
      registerSecret('topsecret');
      createLogger('t').error('failed', new Error('http://h/movie/u/topsecret/1.mkv'));
    } finally {
      setLogSink(prev);
    }
    expect(lines.join('\n')).not.toContain('topsecret');
  });
});
