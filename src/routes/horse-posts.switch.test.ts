/**
 * Recertification D2, F2, bounded concurrency, short-TTL switch caching, and
 * deadline style-sync guards at /cron/horse-posts.
 *
 *   - the kill switch is cached for SWITCH_CACHE_TTL_MS (10s) across lanes and
 *     re-read fresh once the TTL expires, so turning the engine off stops a
 *     run in flight without 80 serial DB round trips;
 *   - bounded concurrency (CONCURRENCY = 3) isolates per-horse errors while
 *     halting further admissions behind an unknown outcome or exception;
 *   - each publish is told the scheduler slot it fills;
 *   - skips are counted by reason, never as failures;
 *   - syncStyleSheets is skipped when halted, unknown, deadlineHit, or < 15s
 *     remain before DEADLINE_MS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const m = vi.hoisted(() => ({
  fleetIds: ['a', 'b', 'c', 'd'] as string[],
  switches: [] as string[],
  engineSwitch: vi.fn(),
  publishForHorse: vi.fn(),
  prepareSharedHorseVideoSupply: vi.fn(),
  syncStyleSheets: vi.fn(),
}));

const nextSwitch = async () => {
  const s = m.switches.shift();
  if (!s) throw new Error('unexpected switch read');
  return s;
};

vi.mock('../lib/content-engine/Fleet.js', () => ({
  loadFleet: vi.fn(async () =>
    m.fleetIds.map((k, i) => ({ id: i + 1, name: `Horse ${k}`, profile_id: `pid-${k}`, timezone: 'UTC' })),
  ),
  engineSwitch: m.engineSwitch,
  engineEnabled: vi.fn(async (opts?: { fresh?: boolean }) => (await m.engineSwitch(opts)) === 'on'),
}));
vi.mock('../lib/content-engine/FleetScheduler.js', () => ({
  isDueForPost: () => ({ due: true, dueHour: 14, age: 0 }),
  DUE_WINDOW_HOURS: 3,
}));
vi.mock('../lib/content-engine/HorsePublisher.js', () => ({
  publishForHorse: m.publishForHorse,
  prepareSharedHorseVideoSupply: m.prepareSharedHorseVideoSupply,
  takeSupplyStats: () => ({}),
  fleetSlotId: (profileId: string) => `slot-of-${profileId}`,
}));
vi.mock('../lib/content-engine/VoiceWriter.js', () => ({ syncStyleSheets: m.syncStyleSheets }));

import {
  CONCURRENCY,
  DEADLINE_MS,
  STYLE_SYNC_MIN_REMAINING_MS,
  SWITCH_CACHE_TTL_MS,
  horsePosts,
} from './horse-posts.js';

async function run() {
  const app = new Hono();
  app.get('/cron/horse-posts', horsePosts);
  const res = await app.request('/cron/horse-posts');
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  m.fleetIds = ['a', 'b', 'c', 'd'];
  m.switches = [];
  m.engineSwitch.mockReset();
  m.engineSwitch.mockImplementation(nextSwitch);
  m.publishForHorse.mockReset();
  m.prepareSharedHorseVideoSupply.mockReset();
  m.prepareSharedHorseVideoSupply.mockResolvedValue({
    status: 'ok',
    supply: { poker: [], sports: [] },
    availableTypes: [],
    counts: {},
  });
  m.publishForHorse.mockImplementation(async (h: { name: string; profile_id: string }) => ({
    success: true,
    horse: h.name,
    profile_id: h.profile_id,
    type: 'poker_news',
  }));
  m.syncStyleSheets.mockReset();
  m.syncStyleSheets.mockResolvedValue({ checked: 4, updated: 0 });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('turning the engine off stops a run in flight', () => {
  it('does not read shared supply when the master switch is off at entry', async () => {
    m.switches = ['off'];
    const r = await run();
    expect(r.body).toMatchObject({ success: true, skipped: 'engine_disabled' });
    expect(m.prepareSharedHorseVideoSupply).not.toHaveBeenCalled();
    expect(m.publishForHorse).not.toHaveBeenCalled();
  });

  it('caches the switch within SWITCH_CACHE_TTL_MS and stops once a fresh refresh flips off mid-run', async () => {
    m.fleetIds = ['a', 'b', 'c', 'd', 'e', 'f'];
    m.switches = ['on', 'off'];
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn();
      return 0;
    }) as unknown as typeof setTimeout);
    let completed = 0;
    m.publishForHorse.mockImplementation(async (h: { name: string; profile_id: string }) => {
      completed += 1;
      // After the initial wave completes, advance clock past the 10s switch TTL.
      if (completed === CONCURRENCY) now += SWITCH_CACHE_TTL_MS + 1;
      return { success: true, created: completed !== 1, horse: h.name, profile_id: h.profile_id, type: 'poker_video' };
    });

    const r = await run();
    expect(r.status).toBe(200);
    expect(m.publishForHorse).toHaveBeenCalledTimes(CONCURRENCY);
    expect(r.body).toMatchObject({
      success: true,
      stopped: 'engine_disabled',
      attempted: CONCURRENCY,
      posted: CONCURRENCY,
      not_attempted: 6 - CONCURRENCY,
    });
    // Entry check (fresh!) + 1 deduplicated fresh refresh across lanes (not 6 serial reads).
    expect(m.engineSwitch).toHaveBeenCalledTimes(2);
    expect(m.engineSwitch.mock.calls[0]![0]).toEqual({ fresh: true });
    expect(m.engineSwitch.mock.calls[1]![0]).toEqual({ fresh: true });
    // An engine that is off writes nothing more, not even style sheets.
    expect(m.syncStyleSheets).not.toHaveBeenCalled();
  });

  it('an unreadable switch mid-run also stops it, and says which', async () => {
    m.fleetIds = ['a', 'b', 'c', 'd', 'e', 'f'];
    m.switches = ['on', 'unreadable'];
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn();
      return 0;
    }) as unknown as typeof setTimeout);
    let completed = 0;
    m.publishForHorse.mockImplementation(async (h: { name: string; profile_id: string }) => {
      completed += 1;
      if (completed === CONCURRENCY) now += SWITCH_CACHE_TTL_MS + 1;
      return { success: true, horse: h.name, profile_id: h.profile_id, type: 'poker_news' };
    });

    const r = await run();
    expect(m.publishForHorse).toHaveBeenCalledTimes(CONCURRENCY);
    expect(r.body).toMatchObject({
      stopped: 'engine_unreadable',
      attempted: CONCURRENCY,
      not_attempted: 6 - CONCURRENCY,
    });
    expect(m.syncStyleSheets).not.toHaveBeenCalled();
  });

  it('serves every eligible horse with bounded CONCURRENCY=3, reuses switch within TTL, and syncs style sheets', async () => {
    m.fleetIds = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    m.switches = ['on'];
    let inFlight = 0;
    let peakInFlight = 0;
    m.publishForHorse.mockImplementation(async (h: { name: string; profile_id: string }) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight -= 1;
      return { success: true, horse: h.name, profile_id: h.profile_id, type: 'poker_news' };
    });

    const r = await run();
    expect(CONCURRENCY).toBe(3);
    expect(peakInFlight).toBe(3);
    expect(m.publishForHorse).toHaveBeenCalledTimes(7);
    // Entry check only (fresh!) — all 7 horses finished inside the 10s switch TTL.
    expect(m.engineSwitch).toHaveBeenCalledTimes(1);
    expect(m.engineSwitch.mock.calls[0]![0]).toEqual({ fresh: true });
    expect(r.body).toMatchObject({
      stopped: null,
      attempted: 7,
      posted: 7,
      not_attempted: 0,
      publication_budget: { limit: 80, created: 7, hit: false },
      cap_hit: false,
    });
    expect(m.syncStyleSheets).toHaveBeenCalledTimes(1);
    expect(m.syncStyleSheets.mock.calls[0]![2]).toEqual({
      deadlineAt: expect.any(Number),
    });
  });
});

describe('deadline handling and style-sheet sync gating', () => {
  it('stops claiming horses when DEADLINE_MS is reached and skips syncStyleSheets', async () => {
    m.fleetIds = ['a', 'b', 'c', 'd', 'e', 'f'];
    m.switches = ['on'];
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn();
      return 0;
    }) as unknown as typeof setTimeout);
    let calls = 0;
    m.publishForHorse.mockImplementation(async (h: { name: string; profile_id: string }) => {
      calls += 1;
      if (calls === CONCURRENCY) now += DEADLINE_MS + 1;
      return { success: true, horse: h.name, profile_id: h.profile_id, type: 'poker_news' };
    });

    const r = await run();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      success: true,
      deadline_hit: true,
      attempted: CONCURRENCY,
      not_attempted: 6 - CONCURRENCY,
      styles_synced: 0,
    });
    expect(m.syncStyleSheets).not.toHaveBeenCalled();
  });

  it('skips syncStyleSheets when fewer than 15s remain before DEADLINE_MS even without deadlineHit', async () => {
    m.fleetIds = ['a', 'b'];
    m.switches = ['on', 'on'];
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    m.publishForHorse.mockImplementation(async (h: { name: string; profile_id: string }) => {
      // Finish with only 10s (< STYLE_SYNC_MIN_REMAINING_MS = 15s) left before deadline.
      now = 1_700_000_000_000 + DEADLINE_MS - (STYLE_SYNC_MIN_REMAINING_MS - 5_000);
      return { success: true, horse: h.name, profile_id: h.profile_id, type: 'poker_news' };
    });

    const r = await run();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      success: true,
      stopped: null,
      deadline_hit: false,
      attempted: 2,
      posted: 2,
      styles_synced: 0,
    });
    expect(m.syncStyleSheets).not.toHaveBeenCalled();
  });
});

describe('each publish names its slot, and skips are counted by reason', () => {
  it('durably retains the exact grounded operation and admits no further wave after lost acknowledgment', async () => {
    m.fleetIds = ['a', 'b', 'c', 'd', 'e', 'f'];
    m.switches = ['on'];
    const groundedPublicationAttempt = {
      authorId: 'pid-a', reviewId: '123', content: 'I folded on the river.',
      phraseNorm: 'i folded on the river', semanticKey: 'grounded:hand:22222222-2222-4222-8222-222222222222',
      frameKey: 'frame:voice:big_fold:1', publicationKey: 'fleet:pid-a:slot-of-pid-a',
      brief: { kind: 'hand', domain: 'poker' },
    };
    m.publishForHorse.mockResolvedValueOnce({
      success: false, horse: 'Horse a', profile_id: 'pid-a',
      publicationKey: groundedPublicationAttempt.publicationKey, outcome: 'unknown', error: 'lost ACK',
      groundedPublicationAttempt: {
        ...groundedPublicationAttempt,
        rawActions: ['private opponent data'],
        brief: { ...groundedPublicationAttempt.brief, rawActions: ['private opponent data'] },
      },
      internalMetadata: { secret: 'must-not-be-copied' },
    });
    const r = await run();
    expect(r.status).toBe(503);
    expect(m.publishForHorse.mock.calls.length).toBeLessThanOrEqual(CONCURRENCY);
    expect(Number(r.body.not_attempted)).toBeGreaterThanOrEqual(6 - CONCURRENCY);
    expect(r.body).toMatchObject({
      halted_on_unknown: true,
      unknown: 1,
      publication_failures: [{
        horse: 'Horse a',
        profile_id: 'pid-a',
        publicationKey: groundedPublicationAttempt.publicationKey,
        outcome: 'unknown',
        error: 'lost ACK',
        groundedPublicationAttempt,
      }],
    });
    const failures = r.body.publication_failures as Array<Record<string, unknown>>;
    expect(failures[0]!.groundedPublicationAttempt).toEqual(groundedPublicationAttempt);
    expect(failures[0]).not.toHaveProperty('internalMetadata');
    expect(m.syncStyleSheets).not.toHaveBeenCalled();
  });

  it.each([undefined, 'unknown'])('persists a bounded failed publication receipt with outcome %s', async (outcome) => {
    m.fleetIds = ['a'];
    m.switches = ['on'];
    const publicationAttempt = {
      authorId: 'pid-a', publicationKey: 'fleet:pid-a:slot-of-pid-a',
      videoUrl: 'https://www.youtube.com/watch?v=AAAAAAAAAAA',
      caption: 'Called the river with second pair and it held', topic: 'poker',
      assetKey: 'yt:AAAAAAAAAAA', phraseNorm: 'called the river with second pair and it held',
      semanticKey: 'sem:river-call-second-pair',
    };
    m.publishForHorse.mockResolvedValueOnce({
      success: false, horse: 'Horse a', profile_id: 'pid-a',
      publicationKey: publicationAttempt.publicationKey, publicationAttempt,
      code: outcome ? 'PGRST002' : '57014', outcome, error: 'publication failed',
      internalMetadata: { secret: 'must-not-be-copied' },
    });
    const r = await run();
    expect(r.status).toBe(outcome ? 503 : 200);
    expect(r.body.publication_failures).toEqual([{
      horse: 'Horse a', profile_id: 'pid-a',
      publicationKey: publicationAttempt.publicationKey, publicationAttempt,
      code: outcome ? 'PGRST002' : '57014',
      ...(outcome ? { outcome } : {}), error: 'publication failed',
    }]);
    expect(r.body.halted_on_unknown).toBe(Boolean(outcome));
    expect(m.publishForHorse).toHaveBeenCalledTimes(1);
  });

  it('prepares one shared video proof snapshot and passes it to every horse', async () => {
    m.switches = ['on'];
    const supply = { poker: [{ video_id: 'AAAAAAAAAAA' }], sports: [] };
    m.prepareSharedHorseVideoSupply.mockResolvedValue({
      status: 'ok', supply, availableTypes: ['poker'], counts: { poker: { scanned: 1, verified: 1, captionable: 1 } },
    });
    const r = await run();
    expect(r.status).toBe(200);
    expect(m.prepareSharedHorseVideoSupply).toHaveBeenCalledTimes(1);
    expect(m.prepareSharedHorseVideoSupply).toHaveBeenCalledWith(['poker', 'sports']);
    for (const [, opts] of m.publishForHorse.mock.calls) {
      expect(opts).toMatchObject({ sharedVideoSupply: supply });
    }
    expect(r.body).toMatchObject({ video_supply_preflight: 'ok' });
  });

  it('halts before any horse after a shared-proof outage rather than hiding it or fanning out', async () => {
    m.switches = ['on'];
    m.prepareSharedHorseVideoSupply.mockResolvedValue({ status: 'unknown', error: 'shared registry unavailable' });
    const r = await run();
    expect(r.status).toBe(503);
    expect(m.publishForHorse).not.toHaveBeenCalled();
    expect(r.body).toMatchObject({
      success: false, video_supply_preflight: 'unknown', unknown: 1,
      halted_on_unknown: true, not_attempted: 4, publication_budget: { limit: 80, created: 0, hit: false },
    });
  });

  it('passes the scheduler slot and counts guard, duplicate and recent skips apart from failures', async () => {
    m.switches = ['on'];
    const answers = [
      { success: false, skipped: 'duplicate_slot', publicationKey: 'fleet:pid-b:slot' },
      { success: false, skipped: 'posted_recently' },
      { success: true, type: 'poker_news' },
      { success: false, skipped: 'guard_unreadable' },
    ];
    m.publishForHorse.mockImplementation(async (h: { name: string; profile_id: string }) => ({
      horse: h.name,
      profile_id: h.profile_id,
      ...answers.shift()!,
    }));
    const r = await run();
    for (const [h, opts] of m.publishForHorse.mock.calls as Array<[{ profile_id: string }, { slot?: string }]>) {
      expect(opts.slot).toBe(`slot-of-${h.profile_id}`);
    }
    expect(r.body).toMatchObject({
      attempted: 4,
      posted: 1,
      failed: 0,
      skipped_recent: 1,
      skipped_guard_unreadable: 1,
      duplicate_slot: 1,
      skipped_by_reason: { guard_unreadable: 1, duplicate_slot: 1, posted_recently: 1 },
    });
  });

  it('reports definitive all-candidate exhaustion as safe silence, not failure', async () => {
    m.switches = ['on'];
    m.publishForHorse.mockImplementation(async (h: { name: string; profile_id: string }) => ({
      success: false,
      horse: h.name,
      profile_id: h.profile_id,
      skipped: 'content_exhausted',
      error: 'all bounded approved candidates exhausted',
    }));
    const r = await run();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      success: true,
      attempted: 4,
      posted: 0,
      failed: 0,
      content_exhausted: 4,
      skipped_by_reason: { content_exhausted: 4 },
      errors: {},
    });
  });

  it('keeps real failures visible beside exhausted horses', async () => {
    m.switches = ['on'];
    const answers = [
      { success: false, skipped: 'content_exhausted', error: 'bounded candidates exhausted' },
      { success: false, error: 'feed transport failed' },
      { success: true, type: 'poker_news' },
      { success: false, skipped: 'content_exhausted', error: 'bounded candidates exhausted' },
    ];
    m.publishForHorse.mockImplementation(async (h: { name: string; profile_id: string }) => ({
      horse: h.name,
      profile_id: h.profile_id,
      ...answers.shift()!,
    }));
    const r = await run();
    expect(r.body).toMatchObject({
      posted: 1,
      failed: 1,
      content_exhausted: 2,
      errors: { 'feed transport failed': 1 },
    });
  });

  it('continues past early exhaustion without charging replay as a fresh creation', async () => {
    m.switches = ['on'];
    m.publishForHorse.mockResolvedValueOnce({ success: false, skipped: 'content_exhausted' })
      .mockResolvedValueOnce({ success: true, created: false, type: 'poker_video' });
    const r = await run();
    expect(m.publishForHorse).toHaveBeenCalledTimes(4);
    expect(r.body).toMatchObject({ attempted: 4, posted: 3, publication_budget: { limit: 80, created: 2, hit: false }, not_attempted: 0 });
  });

  it('admits no further wave behind an unknown publication acknowledgement', async () => {
    m.fleetIds = ['a', 'b', 'c', 'd', 'e', 'f'];
    m.switches = ['on'];
    m.publishForHorse.mockResolvedValueOnce({ success: false, outcome: 'unknown', error: 'acknowledgement lost' });
    const r = await run();
    expect(r.status).toBe(503);
    expect(m.publishForHorse.mock.calls.length).toBeLessThanOrEqual(CONCURRENCY);
    expect(Number(r.body.not_attempted)).toBeGreaterThanOrEqual(6 - CONCURRENCY);
    expect(r.body).toMatchObject({
      success: false, unknown: 1, halted_on_unknown: true,
    });
  });

  it('treats an unexpected publisher exception as unknown and admits no further wave', async () => {
    m.fleetIds = ['a', 'b', 'c', 'd', 'e', 'f'];
    m.switches = ['on'];
    m.publishForHorse.mockRejectedValueOnce(new Error('publisher transport interrupted'));
    const r = await run();
    expect(r.status).toBe(503);
    expect(m.publishForHorse.mock.calls.length).toBeLessThanOrEqual(CONCURRENCY);
    expect(Number(r.body.not_attempted)).toBeGreaterThanOrEqual(6 - CONCURRENCY);
    expect(r.body).toMatchObject({
      success: false, unknown: 1, halted_on_unknown: true,
      errors: { 'publisher transport interrupted': 1 },
    });
  });
});
