import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { FakeDb } from '../lib/content-engine/testing/fakeSupabase.js';

const mockState = vi.hoisted(() => ({
  client: null as unknown,
  engineEnabled: vi.fn(async () => true),
  online: vi.fn(() => true),
}));

vi.mock('../lib/supabase.js', () => ({ getSupabase: () => mockState.client }));
vi.mock('../lib/content-engine/Fleet.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/content-engine/Fleet.js')>()),
  engineEnabled: mockState.engineEnabled,
}));
vi.mock('../lib/content-engine/FleetScheduler.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/content-engine/FleetScheduler.js')>()),
  isOnlineNow: mockState.online,
}));
vi.mock('../lib/content-engine/HorseScheduler.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/content-engine/HorseScheduler.js')>()),
  getHorseActivityRate: () => 1,
}));
vi.mock('../lib/content-engine/HumanVoiceEngine.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/content-engine/HumanVoiceEngine.js')>()),
  generateDMReply: () => 'good game at the tables',
  seedHorseMemory: () => undefined,
}));

import { withDeadline, horsesSocialAll } from './horses-social-all.js';
import {
  abortableSleep,
  acceptFriendRequests,
  commentOnPosts,
  likePosts,
  reactToComments,
  replyToComments,
} from '../lib/content-engine/HorseSocialEngine.js';
import { processDirectMessages } from '../lib/content-engine/HorseMessengerEngine.js';
import { THREAD_READ_LIMIT, writeComment, writeReply } from '../lib/content-engine/VoiceWriter.js';

let db: FakeDb;

function seedHorses(count: number) {
  const authors = [];
  const profiles = [];
  for (let i = 1; i <= count; i++) {
    const id = `h-${String(i).padStart(4, '0')}`;
    authors.push({
      id: `ca-${i}`,
      name: `Horse ${i}`,
      alias: `horse${i}`,
      profile_id: id,
      avatar_url: `https://img.example/${i}.png`,
      timezone: 'UTC',
      is_active: true,
      personality: {},
    });
    profiles.push({
      id,
      username: `horse${i}`,
      full_name: `Horse ${i}`,
      is_horse: true,
      avatar_url: `https://img.example/${i}.png`,
    });
  }
  db.seed('content_authors', authors);
  db.seed('profiles', profiles);
}

beforeEach(() => {
  db = new FakeDb();
  mockState.client = db.client;
  mockState.engineEnabled.mockReset();
  mockState.engineEnabled.mockResolvedValue(true);
  mockState.online.mockReset();
  mockState.online.mockReturnValue(true);
  vi.spyOn(console, 'debug').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('horses-social-all withDeadline() AbortController & timer cleanup', () => {
  it('passes a live AbortSignal, returns value on fast completion, and clears its timer', async () => {
    vi.useFakeTimers();
    let seenSignal: AbortSignal | null = null;
    const out = await withDeadline(
      async (signal) => {
        seenSignal = signal;
        expect(signal.aborted).toBe(false);
        return { liked: 5 };
      },
      Date.now() + 30_000,
      'likes',
    );
    expect(out).toEqual({ liked: 5 });
    expect(seenSignal).not.toBeNull();
    expect(seenSignal!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts the step AbortSignal when the deadline fires, clears timers, and absorbs late rejections', async () => {
    vi.useFakeTimers();
    let seenSignal: AbortSignal | null = null;
    let backgroundContinued = false;

    const promise = withDeadline(
      async (signal) => {
        seenSignal = signal;
        const slept = await abortableSleep(60_000, signal);
        if (slept) backgroundContinued = true;
        // Simulate a step that rejects after observing abort.
        throw new Error('aborted step rejected');
      },
      Date.now() + 5_000,
      'comments',
    );

    // Timeout fires at remaining - 1000 = 4_000ms.
    await vi.advanceTimersByTimeAsync(4_000);
    const out = await promise;

    expect(out).toBeNull();
    expect(seenSignal!.aborted).toBe(true);
    expect(backgroundContinued).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips invoking the step when <= 2000ms remain before deadline', async () => {
    const fn = vi.fn(async () => ({ liked: 1 }));
    const out = await withDeadline(fn, Date.now() + 1_500, 'reactions');
    expect(out).toBeNull();
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('abortableSleep() cancellation and timer hygiene', () => {
  it('wakes immediately with false on AbortSignal abort and leaves zero active timers', async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    const pending = abortableSleep(10_000, ctrl.signal);
    expect(vi.getTimerCount()).toBe(1);

    ctrl.abort(new Error('deadline'));
    await expect(pending).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns false immediately when signal is already aborted without scheduling a timer', async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(abortableSleep(10_000, ctrl.signal)).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves true normally and cleans up its timer', async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    const pending = abortableSleep(250, ctrl.signal);
    await vi.advanceTimersByTimeAsync(250);
    await expect(pending).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('social engines honor AbortSignal and exit immediately without background writes', () => {
  it('likePosts stops immediately on AbortSignal during pacing sleep', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    seedHorses(5);
    db.seed('social_posts', [
      { id: 'p1', author_id: 'u-1', content: 'hand 1', created_at: new Date().toISOString() },
      { id: 'p2', author_id: 'u-2', content: 'hand 2', created_at: new Date().toISOString() },
    ]);
    const ctrl = new AbortController();
    const running = likePosts(40, true, undefined, ctrl.signal);
    // Let first horse finish liking and enter abortableSleep.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    ctrl.abort(new Error('deadline'));
    const res = await running;

    expect(res.skip_reasons).toMatchObject({ deadline: 1 });
    expect(res.liked).toBeLessThan(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('commentOnPosts, replyToComments, reactToComments, and processDirectMessages exit immediately when aborted', async () => {
    seedHorses(2);
    const nowIso = new Date().toISOString();
    db.seed('social_posts', [{ id: 'p1', author_id: 'u-1', content: 'River bluff spot', created_at: nowIso }]);
    db.seed('social_comments', [
      { id: 'c1', post_id: 'p1', parent_id: null, author_id: 'h-0001', content: 'good sizing', created_at: nowIso },
      { id: 'c2', post_id: 'p1', parent_id: 'c1', author_id: 'u-1', content: 'would you fold the river?', created_at: nowIso },
    ]);
    db.seed('social_conversations', [{ id: 'conv-1', user1_id: 'u-1', user2_id: 'h-0001' }]);
    db.seed('social_messages', [{ id: 'm1', conversation_id: 'conv-1', sender_id: 'u-1', content: 'hey', created_at: nowIso, read_at: null }]);

    const ctrl = new AbortController();
    ctrl.abort(new Error('deadline'));

    const cRes = await commentOnPosts(20, true, undefined, ctrl.signal);
    const rRes = await replyToComments(12, undefined, ctrl.signal);
    const reactRes = await reactToComments(20, undefined, ctrl.signal);
    const dmRes = await processDirectMessages({ repliesEnabled: true, signal: ctrl.signal });

    expect(cRes).toMatchObject({ commented: 0, skip_reasons: { deadline: 1 } });
    expect(rRes).toMatchObject({ replied: 0, skip_reasons: { deadline: 1 } });
    expect(reactRes).toMatchObject({ reacted: 0, skip_reasons: { deadline: 1 } });
    expect(dmRes).toMatchObject({ replied: 0, skip_reasons: { deadline: 1 } });
    expect(db.rows('social_comments')).toHaveLength(2);
    expect(db.rows('social_interactions')).toHaveLength(0);
    expect(db.rows('social_messages')).toHaveLength(1);
  });

  it('horsesSocialAll completes cleanly end-to-end when engine is enabled', async () => {
    seedHorses(1);
    const app = new Hono();
    app.get('/cron/horses-social-all', horsesSocialAll);
    const res = await app.request('/cron/horses-social-all');
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ success: true, skipped: [] });
    expect(body.step_ms).toHaveProperty('likes');
    expect(body.step_ms).toHaveProperty('comments');
    expect(body.step_ms).toHaveProperty('replies');
    expect(body.step_ms).toHaveProperty('reactions');
    expect(body.step_ms).toHaveProperty('DMs');
  });

  it('processDirectMessages exits mid-thinkDelay when AbortSignal fires without sending a DM', async () => {
    vi.useFakeTimers();
    seedHorses(1);
    const nowIso = new Date().toISOString();
    db.seed('social_conversations', [{ id: 'conv-1', user1_id: 'u-person', user2_id: 'h-0001' }]);
    db.seed('social_messages', [
      { id: 'm-1', conversation_id: 'conv-1', sender_id: 'u-person', content: 'gg last night', created_at: nowIso, read_at: null },
    ]);

    const ctrl = new AbortController();
    const pending = processDirectMessages({ repliesEnabled: true, signal: ctrl.signal });
    // Flush microtasks until processDirectMessages enters abortableSleep(thinkDelay, signal).
    for (let i = 0; i < 60 && vi.getTimerCount() === 0; i++) await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);

    ctrl.abort(new Error('deadline'));
    const res = await pending;

    expect(res).toMatchObject({ replied: 0, skip_reasons: { deadline: 1 } });
    expect(db.rows('social_messages').filter((m) => m.sender_id === 'h-0001')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('VoiceWriter.sentencesSaidOn() bounded single-query scan', () => {
  it('issues a single bounded descending .limit(500) query instead of paginating up to 5,000 rows', async () => {
    expect(THREAD_READ_LIMIT).toBe(500);
    const queries: Array<{ method: string; args: unknown[] }> = [];
    let socialCommentsReads = 0;

    mockState.client = {
      from(table: string) {
        const q: Record<string, unknown> = {};
        const self = (method: string) => (...args: unknown[]) => {
          queries.push({ method: `${table}.${method}`, args });
          return q;
        };
        q.select = self('select');
        q.eq = self('eq');
        q.gte = self('gte');
        q.order = self('order');
        q.limit = self('limit');
        q.maybeSingle = self('maybeSingle');
        q.range = () => {
          throw new Error('sentencesSaidOn must not use multi-page OFFSET .range() pagination');
        };
        q.then = (resolve: (v: unknown) => void) => {
          if (table === 'post_briefs') {
            return resolve({
              data: {
                post_id: 'p-big',
                kind: 'video',
                domain: 'poker',
                title: 'Where Do MTT Players Have the Biggest Edge?',
                concepts: ['tournament'],
                people: [],
                teams: [],
                amounts: [],
                tone: 'analytical',
                confidence: 0.6,
              },
              error: null,
            });
          }
          if (table === 'social_comments') {
            socialCommentsReads += 1;
            // Return a full 500-row page to prove it does NOT loop for a second page.
            const rows = Array.from({ length: THREAD_READ_LIMIT }, (_, i) => ({
              content: `Unique prior comment number ${i} about tournament depth.`,
            }));
            return resolve({ data: rows, error: null });
          }
          return resolve({ data: [], error: null });
        };
        return q;
      },
    };

    const written = await writeComment(
      { profile_id: '11111111-1111-4111-8111-111111111111' },
      {
        postId: 'p-big',
        contentType: 'video',
        content: 'Tournament poker rewards surviving more than winning pots.',
        metadata: { clip_type: 'poker' },
      },
    );

    expect(socialCommentsReads).toBe(1);
    expect(queries).toContainEqual({
      method: 'social_comments.order',
      args: ['created_at', { ascending: false }],
    });
    expect(queries).toContainEqual({
      method: 'social_comments.limit',
      args: [500],
    });
    expect(written.skipReason).not.toBe('post_thread_unreadable');
  });

  it('skips DB reads immediately in writeComment when passed an aborted AbortSignal', async () => {
    const fromSpy = vi.fn();
    mockState.client = { from: fromSpy };
    const ctrl = new AbortController();
    ctrl.abort();

    const written = await writeComment(
      { profile_id: '11111111-1111-4111-8111-111111111111' },
      { postId: 'p-abort', contentType: 'text', content: 'River bluff spot' },
      ctrl.signal,
    );

    expect(written.text).toBe('');
    expect(written.skipReason).toBe('deadline');
    expect(fromSpy).not.toHaveBeenCalled();
  });

  it('skips DB reads immediately in writeReply when passed an aborted AbortSignal', async () => {
    const fromSpy = vi.fn();
    mockState.client = { from: fromSpy };
    const ctrl = new AbortController();
    ctrl.abort();

    const written = await writeReply(
      { profile_id: '11111111-1111-4111-8111-111111111111' },
      { postId: 'p-abort', contentType: 'text', content: 'River bluff spot' },
      'why fold there?',
      'question',
      ctrl.signal,
    );

    expect(written.text).toBe('');
    expect(written.skipReason).toBe('deadline');
    expect(fromSpy).not.toHaveBeenCalled();
  });

  it('fails closed in sentencesSaidOn when social_comments returns null data without an explicit error', async () => {
    mockState.client = {
      from(table: string) {
        const q: Record<string, unknown> = {};
        const self = () => () => q;
        q.select = self();
        q.eq = self();
        q.gte = self();
        q.order = self();
        q.limit = self();
        q.maybeSingle = self();
        q.abortSignal = self();
        q.then = (resolve: (v: unknown) => void) => {
          if (table === 'post_briefs') return resolve({ data: null, error: null });
          if (table === 'social_comments') return resolve({ data: null, error: null });
          return resolve({ data: [], error: null });
        };
        return q;
      },
    };

    const written = await writeComment(
      { profile_id: '11111111-1111-4111-8111-111111111111' },
      {
        postId: 'p-null-thread',
        contentType: 'text',
        content: 'Tournament poker rewards surviving more than winning pots.',
      },
    );

    expect(written.text).toBe('');
    expect(written.skipReason).toBe('post_thread_unreadable');
  });

  it('passes an AbortSignal timeout to sendSocialPush fetch and stops acceptFriendRequests between chunks on abort', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    seedHorses(1);
    db.seed('social_posts', [
      { id: 'p-push', author_id: 'u-real-person', content: 'Nice hand', created_at: new Date().toISOString() },
    ]);

    const pushSignals: Array<AbortSignal | undefined> = [];
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      pushSignals.push(init?.signal ?? undefined);
      return new Response('{}');
    });
    vi.stubGlobal('fetch', fetchMock);

    const likeCtrl = new AbortController();
    const likeRes = await likePosts(1, true, undefined, likeCtrl.signal);
    expect(likeRes.liked).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(pushSignals[0]).toBeInstanceOf(AbortSignal);
    expect(pushSignals[0]!.aborted).toBe(false);

    // acceptFriendRequests with >100 horses stops cleanly between chunks when aborted
    db = new FakeDb();
    mockState.client = db.client;
    seedHorses(250);
    const friendCtrl = new AbortController();
    let friendshipChunkReads = 0;
    const origFrom = db.client.from;
    mockState.client = {
      ...db.client,
      from: (table: string) => {
        if (table === 'friendships') {
          friendshipChunkReads += 1;
          if (friendshipChunkReads === 1) friendCtrl.abort(new Error('deadline'));
        }
        return origFrom(table);
      },
    };
    const acceptRes = await acceptFriendRequests(15, friendCtrl.signal);
    expect(friendshipChunkReads).toBe(1);
    expect(acceptRes).toMatchObject({ accepted: 0, skip_reasons: { deadline: 1 } });
  });
});
