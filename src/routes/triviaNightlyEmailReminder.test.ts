import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  EMAIL_CLAIM_RPC,
  EMAIL_MARK_RPC,
  buildReminderEmail,
  runNightlyEmailReminders,
  safeName,
  startLabel,
} from './triviaNightlyEmailReminder.js';

const claim = {
  tournament_id: '11111111-1111-4111-8111-111111111111',
  user_id: '22222222-2222-4222-8222-222222222222',
  email: 'player@example.com',
  display_name: 'Player One',
  start_time: '2026-12-07T02:00:00Z',
};

function rpcWith(claims: unknown[]) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    calls.push({ fn, args });
    if (fn === EMAIL_CLAIM_RPC) return { data: { success: true, claims }, error: null };
    return { data: true, error: null };
  });
  return { rpc, calls };
}

describe('Nightly backup email reminder', () => {
  it('labels the start in Central time', () => {
    expect(startLabel('2026-12-07T02:00:00Z')).toBe('8:00 PM CT');
    expect(startLabel('2026-12-06T19:00:00Z')).toBe('1:00 PM CT');
    expect(startLabel(null)).toBe('8:00 PM CT');
  });

  it('builds a plain email that links straight to the event, with no em dash', () => {
    const mail = buildReminderEmail(claim);
    expect(mail.subject).toBe('Nightly Trivia Starts At 8:00 PM CT: Open It Now');
    expect(mail.text).toContain(`tournamentId=${claim.tournament_id}`);
    expect(mail.text).toContain('Hi Player One,');
    expect(`${mail.subject}${mail.text}`).not.toMatch(/[—–]/);
  });

  it('sends one email per claim and records each as sent', async () => {
    const { rpc, calls } = rpcWith([claim]);
    const send = vi.fn(async () => ({ id: 'resend_1' }));
    const result = await runNightlyEmailReminders({ rpc, send });
    expect(result).toEqual({ claimed: 1, sent: 1, failed: 0, released: 0, unmarked: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(calls[0]).toEqual({ fn: EMAIL_CLAIM_RPC, args: { p_lead_minutes: 6 } });
    expect(calls[1]).toEqual({
      fn: EMAIL_MARK_RPC,
      args: { p_tournament_id: claim.tournament_id, p_user_id: claim.user_id, p_status: 'sent', p_provider_id: 'resend_1', p_error: null },
    });
  });

  it('records a failed send and never retries it', async () => {
    const { rpc, calls } = rpcWith([claim]);
    const send = vi.fn(async () => { throw new Error('resend HTTP 422'); });
    const result = await runNightlyEmailReminders({ rpc, send });
    expect(result).toEqual({ claimed: 1, sent: 0, failed: 1, released: 0, unmarked: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(calls[1].args).toMatchObject({ p_status: 'failed', p_error: 'resend HTTP 422' });
  });

  it('does nothing outside the window and never throws when the claim fails', async () => {
    const empty = rpcWith([]);
    const send = vi.fn();
    expect(await runNightlyEmailReminders({ rpc: empty.rpc, send })).toEqual({ claimed: 0, sent: 0, failed: 0, released: 0, unmarked: 0 });
    expect(send).not.toHaveBeenCalled();
    const broken = vi.fn(async () => ({ data: null, error: { message: 'boom' } }));
    expect(await runNightlyEmailReminders({ rpc: broken, send })).toEqual({ claimed: 0, sent: 0, failed: 0, released: 0, unmarked: 0, error: 'boom' });
  });

  it('stops sending when its budget runs out and releases the rest for the next run', async () => {
    const { rpc, calls } = rpcWith([claim, { ...claim, user_id: '33333333-3333-4333-8333-333333333333' }]);
    let t = 0;
    const send = vi.fn(async () => { t += 20_000; return { id: 'x' }; });
    const result = await runNightlyEmailReminders({ rpc, send, now: () => t, budgetMs: 12_000 });
    expect(result).toEqual({ claimed: 2, sent: 1, failed: 0, released: 1, unmarked: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(calls[2].args).toMatchObject({ p_status: 'released', p_user_id: '33333333-3333-4333-8333-333333333333' });
  });

  it('counts an outcome the database did not record', async () => {
    const rpc = vi.fn(async (fn: string) => (fn === EMAIL_CLAIM_RPC
      ? { data: { success: true, claims: [claim, claim] }, error: null }
      : fn ? { data: false, error: null } : { data: null, error: null }));
    rpc.mockImplementationOnce(async () => ({ data: { success: true, claims: [claim, claim] }, error: null }))
      .mockImplementationOnce(async () => ({ data: null, error: { message: 'PGRST002' } }))
      .mockImplementationOnce(async () => ({ data: false, error: null }));
    const result = await runNightlyEmailReminders({ rpc, send: vi.fn(async () => ({ id: 'x' })) });
    expect(result.unmarked).toBe(2);
  });

  it('gives every database call an abort signal so a stall cannot hold it', async () => {
    const { rpc } = rpcWith([claim]);
    await runNightlyEmailReminders({ rpc, send: vi.fn(async () => ({ id: 'x' })) });
    for (const call of rpc.mock.calls) expect((call as unknown[])[2]).toBeInstanceOf(AbortSignal);
  });

  it('keeps a display name on one line', () => {
    expect(safeName('Evil\nSubject: x\r\nBcc: y')).toBe('Evil Subject: x Bcc: y');
    expect(buildReminderEmail({ ...claim, display_name: 'A\nB' }).text.split('\n')[0]).toBe('Hi A B,');
  });

  it('runs alongside the tournament owner, never in front of it, only with a Resend key', () => {
    const route = readFileSync(new URL('./trivia-nightly-tournament.ts', import.meta.url), 'utf8');
    const emailAt = route.indexOf('runNightlyEmailReminders(');
    const ownerAt = route.indexOf('await runNightlyTournamentOwner(');
    expect(emailAt).toBeGreaterThan(0);
    expect(route).not.toContain('await runNightlyEmailReminders(');
    expect(route.indexOf('Promise.allSettled([emailStep])')).toBeGreaterThan(ownerAt);
    expect(route).toContain("const resendKey = (process.env.RESEND_API_KEY ?? '').trim();");
  });
});
