import { describe, expect, it } from 'vitest';
import { matchesAnyTitle, normalizeTitle, scoreCandidate, similarity, yearFromTitle, yearMatches } from './titles.ts';

describe('normalizeTitle', () => {
  it('folds case, accents, punctuation and articles', () => {
    expect(normalizeTitle('Frieren: Beyond Journey’s End')).toBe('frieren beyond journey s end');
    expect(normalizeTitle('Die Straße – Teil II')).toBe('strasse teil 2');
    expect(normalizeTitle('Pokémon')).toBe('pokemon');
  });
  it('drops trailing year and provider prefixes', () => {
    expect(normalizeTitle('DE | Dune: Part Two (2024)')).toBe('dune part two');
    expect(normalizeTitle('[EN] Dune - 2021')).toBe('dune');
    expect(normalizeTitle('MULTI - Dune')).toBe('dune');
  });
  it('keeps titles that merely look like prefixes', () => {
    expect(normalizeTitle('Re:ZERO -Starting Life in Another World-')).toBe('re zero starting life in another world');
    expect(normalizeTitle('Go! Go! Loser Ranger!')).toBe('go go loser ranger');
    expect(normalizeTitle('It - Chapter Two')).toBe('it chapter two');
  });
});

describe('years', () => {
  it('extracts years', () => {
    expect(yearFromTitle('Dune (2021)')).toBe(2021);
    expect(yearFromTitle('Dune - 2021')).toBe(2021);
    expect(yearFromTitle('Blade Runner 2049')).toBe(2049);
    expect(yearFromTitle('Dune')).toBeNull();
  });
  it('yearMatches requires both years', () => {
    expect(yearMatches(2021, 2021)).toBe(true);
    expect(yearMatches(2021, 2022)).toBe(false);
    expect(yearMatches(2021, 2022, 1)).toBe(true);
    expect(yearMatches(2021, null)).toBe(false);
  });
});

describe('matching', () => {
  it('matchesAnyTitle is exact after normalization', () => {
    expect(matchesAnyTitle('DE | Spirited Away (2001)', ['Chihiros Reise ins Zauberland', 'Spirited Away'])).toBe(true);
    expect(matchesAnyTitle('Spirited Away 2', ['Spirited Away'])).toBe(false);
  });
  it('similarity and score rank closer titles higher', () => {
    expect(similarity('Attack on Titan', 'Attack on Titan')).toBe(1);
    expect(similarity('Attack on Titan', 'Attack on Titan Junior High')).toBeGreaterThan(similarity('Attack on Titan', 'Naruto'));
    expect(scoreCandidate('Dune', 2021, ['Dune'], 2021)).toBeGreaterThan(scoreCandidate('Dune', 1984, ['Dune'], 2021));
  });
});
