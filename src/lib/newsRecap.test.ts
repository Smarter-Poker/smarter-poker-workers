import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
  answers: [] as string[],
  prompts: [] as string[],
  efforts: [] as unknown[],
  headers: [] as Array<Record<string, string>>,
  status: 200,
  html: '',
}));
vi.mock('./grok.js', () => ({
  getOptionalGrokApiKey: () => 'k',
  getGrokClient: () => ({ chat: { completions: { create: async (body: { messages: Array<{ content: string }>; reasoning_effort?: string }) => {
    state.efforts.push(body.reasoning_effort);
    state.prompts.push(body.messages[1]!.content);
    return { choices: [{ message: { content: state.answers.shift() ?? '{}' } }] };
  } } } }),
}));
vi.mock('./newsImageMirror.js', () => ({
  guardedFetch: async (_url: string, headers: Record<string, string>) => {
    state.headers.push(headers);
    return new Response(state.html, { status: state.status });
  },
}));
vi.mock('./supabase.js', () => ({
  getSupabase: () => ({ from: () => {
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'is', 'gte', 'not', 'order']) q[m] = () => q;
    q.limit = async () => ({ data: state.rows, error: null });
    q.update = (patch: Record<string, unknown>) => ({ eq: async () => (state.updates.push(patch), { error: null }) });
    return q;
  } }),
}));

import { checkRecap, RECAP_SKIPPED_TAG, writeNewsRecaps } from './newsRecap.js';

const TITLE = 'Ana Ruiz Wins Harbor Classic For $120,500';
const SOURCE = [
  'Ana Ruiz outlasted a field of 412 entries on Sunday night to claim the Harbor Classic trophy and the top prize of $120,500 in Tampa.',
  'The 31-year-old from Madrid started the final table as the shortest stack but doubled early through Ben Cole when her pocket kings held.',
  'Cole, who entered the day as chip leader, finished second and collected $84,000 after his last chips went in with ace-jack against tens.',
  'Priya Shah took third place for $61,250, the largest live cash of her career so far, and she said she plans to play the spring stops.',
  'Organizers said the event beat its $500,000 guarantee by a wide margin and that the next edition will return to the same room in March.',
  'Ruiz told reporters she had nearly skipped the trip because of a delayed flight and only registered minutes before late entry closed on Friday.',
  'The final hand came shortly before midnight when a ten on the river ended any doubt and her friends rushed the stage to celebrate with her.',
].join('\n');
const GOOD = [
  'Madrid player Ana Ruiz is the new Harbor Classic champion. She came through 412 entries in Tampa and banked $120,500 for the win, sealing it late on Sunday.',
  'Her path was not smooth. Ruiz arrived at the final table with fewer chips than anyone else, then found a crucial early double when pocket kings stood up against Ben Cole. From there she kept climbing while bigger stacks slipped.',
  'Cole had led when play began. He left with $84,000 as runner-up, beaten in the last pot when ace-jack could not catch tens. Priya Shah placed third, and the $61,250 she earned is her best live result to date.',
  'The tournament cleared its $500,000 guarantee comfortably. It is due back in the same room in March. For Ruiz the trophy almost never happened, since a flight delay left her registering just before entries shut on Friday, with the decision to travel in doubt until the end.',
].join('\n');
const FINE = JSON.stringify({ unsupported: [] });
const answer = (text: string) => JSON.stringify({ paragraphs: text.split('\n') });

describe('what may be published as a recap', () => {
  it('accepts an original recap of the stated facts', () => expect(checkRecap(GOOD, TITLE, SOURCE)).toBeNull());
  it.each([
    ['a changed prize', GOOD.replace('$84,000', '$94,000'), /number not in source/],
    ['an invented count', GOOD.replace('a crucial early double', 'three crucial early doubles'), /number word not in source: three/],
    ['an invented person', GOOD.replace('against Ben Cole', 'against Dana Cole'), /name not in source: Dana/],
    ['money without its sign and commas', GOOD.replace('$84,000', '84000'), /as written: 84000/],
    ['money written out', GOOD.replace('412 entries in Tampa', '412 dollars in Tampa'), /money written out/],
    ['sentences without commas', GOOD.replace(/, /g, ' '), /missing commas: found 0 commas followed by a space, need at least 1/],
    ['an invented person opening a sentence', GOOD.replace('Cole had led', 'Dana Cole had led'), /name not in source: Dana/],
    ['copied sentences', GOOD.replace('It is due back in the same room in March.', 'The next edition will return to the same room in March.').replace('The tournament cleared', 'Organizers said the event beat its $500,000 guarantee by a wide margin. The tournament cleared'), /copied wording/],
    ['a quotation', `${GOOD} "It feels great," Ruiz said.`, /format/],
    ['a link', `${GOOD} See https://example.com`, /format/],
    ['a stub', 'Ana Ruiz won.', /length/],
  ])('refuses %s', (_name, recap, reason) => expect(checkRecap(recap, TITLE, SOURCE)).toMatch(reason));
  it('accepts an ordinary preposition opening a sentence before a known name', () => {
    expect(checkRecap(GOOD.replace('Cole had led', 'Despite Ben Cole leading'), TITLE, SOURCE)).toBeNull();
  });
  it('accepts magnitude suffixes ($84K), card ranks (A-K), and ordinals matching source digits/runner-up', () => {
    const srcWithExtras = `${SOURCE}\nSide event guarantee was $84K after 4th place busted with A-K across 10 tables.`;
    const recapWithExtras = `${GOOD} The side pot reached $84K as fourth place fell with A-K across ten tables.`;
    expect(checkRecap(recapWithExtras, TITLE, srcWithExtras)).toBeNull();
  });
});

describe('writing recaps', () => {
  beforeEach(() => {
    state.rows = [{ id: 'a', title: TITLE, source_url: 'https://p.example/a', tags: ['news'] }];
    state.updates = [];
    state.answers = [];
    state.prompts = [];
    state.efforts = [];
    state.headers = [];
    state.status = 200;
    state.html = `<article>${SOURCE.split('\n').map((p) => `<p>${p}</p>`).join('')}</article>`;
  });

  it('saves a passing recap as the story body under our name', async () => {
    state.answers = [answer(GOOD), FINE];
    expect(await writeNewsRecaps()).toMatchObject({ tried: 1, written: 1, skipped: [], errors: [] });
    expect(state.updates).toEqual([{ content: GOOD, author_name: 'Smarter.Poker', read_time: 1 }]);
  });

  it('gives the writer one more try, then leaves the story to the reader for good', async () => {
    const bad = answer(GOOD.replace('$84,000', '$94,000'));
    state.answers = [bad, answer(GOOD), FINE];
    expect((await writeNewsRecaps()).written).toBe(1);
    expect(state.prompts[1]).toContain('number not in source');
    state.updates = [];
    state.answers = [bad, bad];
    expect((await writeNewsRecaps()).written).toBe(0);
    expect(state.updates).toEqual([{ tags: ['news', RECAP_SKIPPED_TAG] }]);
    state.rows[0]!.tags = ['news', RECAP_SKIPPED_TAG];
    expect((await writeNewsRecaps()).tried).toBe(0);
  });

  it('publishes nothing the fact check rejects or cannot read', async () => {
    const wrong = JSON.stringify({ unsupported: ['Shah finished second, not third'] });
    state.answers = [answer(GOOD), wrong, answer(GOOD), 'not json'];
    expect(await writeNewsRecaps()).toMatchObject({ written: 0 });
    expect(state.prompts[2]).toContain('Shah finished second, not third');
    expect(state.updates).toEqual([{ tags: ['news', RECAP_SKIPPED_TAG] }]);
  });

  it('writes nothing about accusations, courts or deaths', async () => {
    state.rows[0]!.title = 'Player Accused Of Cheating At Harbor Classic';
    expect((await writeNewsRecaps()).skipped[0]).toMatch(/needs a person/);
    expect(state.prompts).toHaveLength(0);
    expect(state.updates).toEqual([{ tags: ['news', RECAP_SKIPPED_TAG] }]);
  });

  it('never lets the model think past its time limit and fetches with a browser user-agent', async () => {
    state.answers = [answer(GOOD), FINE];
    await writeNewsRecaps();
    expect(state.efforts).toEqual(['low', 'low']);
    expect(state.headers[0]?.['User-Agent']).toMatch(/Mozilla\/5\.0.*Safari/);
  });

  it('respects a publisher that refuses, and retries a passing fault', async () => {
    state.status = 403;
    expect((await writeNewsRecaps()).skipped[0]).toMatch(/403/);
    expect(state.prompts).toHaveLength(0);
    state.updates = [];
    state.status = 503;
    expect((await writeNewsRecaps()).errors[0]).toMatch(/503/);
    expect(state.updates).toEqual([]);
  });

  it('stops cleanly without marking recap-skipped when the job deadline is already close', async () => {
    const now = Date.now();
    const res = await writeNewsRecaps(now, now + 5_000);
    expect(res.written).toBe(0);
    expect(state.updates).toEqual([]);
  });
});
