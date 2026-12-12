import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { requireCronSecret, secretMatches } from './auth.js';

const app = new Hono();
app.use('/cron/*', requireCronSecret);
app.get('/cron/x', (c) => c.json({ ok: true }));

const call = (authorization?: string) =>
  app.request('/cron/x', { headers: authorization ? { Authorization: authorization } : {} });

describe('requireCronSecret', () => {
  const saved = process.env.CRON_SECRET;
  afterEach(() => {
    if (saved === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = saved;
  });

  it('admits the exact bearer secret and refuses anything else', async () => {
    process.env.CRON_SECRET = 'correct-horse-battery';
    expect((await call('Bearer correct-horse-battery')).status).toBe(200);
    for (const bad of [undefined, 'Bearer', 'Bearer ', 'bearer correct-horse-battery', 'Bearer correct-horse-batter',
      'Bearer correct-horse-battery2', 'Bearer correct-horse-battery extra', 'Basic correct-horse-battery']) {
      expect((await call(bad)).status, String(bad)).toBe(401);
    }
  });

  it('fails closed when the secret is unset or malformed', async () => {
    delete process.env.CRON_SECRET;
    expect((await call('Bearer ')).status).toBe(500);
    process.env.CRON_SECRET = 'poisoned-cron-secret\\n';
    expect((await call('Bearer poisoned-cron-secret\\n')).status).toBe(500);
  });

  it('compares in constant time, never with !==', () => {
    expect(secretMatches('abc', 'abc')).toBe(true);
    expect(secretMatches('abc', 'abd')).toBe(false);
    expect(secretMatches('', 'abc')).toBe(false);
    const source = readFileSync('src/middleware/auth.ts', 'utf8');
    expect(source).toMatch(/timingSafeEqual/);
    expect(source).not.toMatch(/token !== expected/);
  });
});
