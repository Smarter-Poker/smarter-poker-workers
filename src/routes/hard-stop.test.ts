import { describe, expect, it } from 'vitest';
import { matchesHardStopTime } from './hard-stop.js';

describe('matchesHardStopTime', () => {
  it('matches HH:MM strings directly', () => {
    expect(matchesHardStopTime('02:00', '02:00')).toBe(true);
    expect(matchesHardStopTime('02:01', '02:00')).toBe(false);
  });

  it('normalizes HH:MM:SS values returned by Postgres TIME or seed scripts', () => {
    expect(matchesHardStopTime('02:00', '02:00:00')).toBe(true);
    expect(matchesHardStopTime('23:45', ' 23:45:00 ')).toBe(true);
    expect(matchesHardStopTime('02:01', '02:00:00')).toBe(false);
  });

  it('rejects null, undefined, or malformed values', () => {
    expect(matchesHardStopTime('02:00', null)).toBe(false);
    expect(matchesHardStopTime('02:00', undefined)).toBe(false);
    expect(matchesHardStopTime('02:00', '')).toBe(false);
    expect(matchesHardStopTime('02:00', '2:0')).toBe(false);
  });
});
