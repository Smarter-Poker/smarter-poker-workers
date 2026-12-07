/**
 * Nightly Trivia backup email reminder (2026-12-06).
 *
 * The 3-minute reminder is a device push. From Dec 2 to Dec 5, 3 of the 6
 * entrants it was sent for had no push subscription anywhere, so nothing
 * reached them and one was a Round 1 no-show. A few minutes before a public
 * Nightly starts, the every-minute Nightly job calls this once:
 *
 *   1. trivia_nightly_email_reminder_claim_v1 returns, at most once per player
 *      per event, each entered human with no active push subscription, a real
 *      outside inbox and no email unsubscribe. Outside that window it returns
 *      nothing and this costs one cheap call.
 *   2. One Resend email per claim, each with its own short timeout.
 *   3. trivia_nightly_email_reminder_mark_v1 records sent or failed, or
 *      releases a claim that was never attempted so the next minute's run
 *      picks it up again.
 *
 * The step never throws and every database call carries an abort signal, so
 * no stall can hold it past its budget. The route runs it ALONGSIDE the
 * tournament owner, never in front of it (2026-12-06 audit: run first, a slow
 * claim plus N slow marks delayed the 8 PM start by 20 + N x 20 seconds). A
 * claim is recorded before the send: a crash loses one email, never sends two.
 */
export const EMAIL_CLAIM_RPC = 'trivia_nightly_email_reminder_claim_v1';
export const EMAIL_MARK_RPC = 'trivia_nightly_email_reminder_mark_v1';
export const EMAIL_LEAD_MINUTES = 6;
export const EMAIL_STEP_BUDGET_MS = 12_000;
export const EMAIL_SEND_TIMEOUT_MS = 5_000;
/** A mark after the step deadline still gets this long: an outcome must be written. */
export const EMAIL_MARK_GRACE_MS = 3_000;
export const RESEND_URL = 'https://api.resend.com/emails';
export const DEFAULT_TRIVIA_FROM = 'Smarter.Poker Trivia <alerts@smarter.poker>';

export interface EmailClaim {
  tournament_id: string;
  user_id: string;
  email: string;
  display_name?: string | null;
  tournament_name?: string | null;
  start_time?: string | null;
}

export interface EmailStepDeps {
  rpc: (fn: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ data: unknown; error: { message?: string } | null }>;
  send: (mail: { from: string; to: string; subject: string; text: string }) => Promise<{ id?: string }>;
  from?: string;
  now?: () => number;
  budgetMs?: number;
}

export interface EmailStepResult {
  claimed: number;
  sent: number;
  failed: number;
  /** Claims returned to the queue because the budget ran out before their send. */
  released: number;
  /** Outcomes the database did not record (error or no matching claim row). */
  unmarked: number;
  error?: string;
}

const CENTRAL = 'America/Chicago';

export function startLabel(startTime: string | null | undefined): string {
  const date = startTime ? new Date(startTime) : null;
  if (!date || Number.isNaN(date.getTime())) return '8:00 PM CT';
  const label = new Intl.DateTimeFormat('en-US', { timeZone: CENTRAL, hour: 'numeric', minute: '2-digit' }).format(date);
  return `${label} CT`;
}

/** One line, no control characters, bounded: a display name cannot add lines to the email. */
export function safeName(value: string | null | undefined): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}

export function buildReminderEmail(claim: EmailClaim): { subject: string; text: string } {
  const when = startLabel(claim.start_time);
  const url = `https://smarter.poker/hub/trivia/tournaments?tournamentId=${encodeURIComponent(claim.tournament_id)}`;
  const name = safeName(claim.display_name);
  const subject = `Nightly Trivia Starts At ${when}: Open It Now`;
  const text = [
    name ? `Hi ${name},` : 'Hi,',
    '',
    `You are entered in Nightly Trivia. Round 1 opens at ${when}.`,
    'A player who does not open Round 1 before it closes is out, so open the tournament page now and your questions load by themselves:',
    '',
    url,
    '',
    'This email came because your account has no device set up for Trivia alerts.',
    'Turn On Alerts For This Device on the tournament page to get a push next time.',
    '',
    'Smarter.Poker',
  ].join('\n');
  return { subject, text };
}

function isClaim(value: unknown): value is EmailClaim {
  const v = value as Record<string, unknown>;
  return Boolean(v) && typeof v.tournament_id === 'string' && typeof v.user_id === 'string'
    && typeof v.email === 'string' && v.email.includes('@');
}

export async function runNightlyEmailReminders(deps: EmailStepDeps): Promise<EmailStepResult> {
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.budgetMs ?? EMAIL_STEP_BUDGET_MS);
  const result: EmailStepResult = { claimed: 0, sent: 0, failed: 0, released: 0, unmarked: 0 };
  const budgetLeft = () => AbortSignal.timeout(Math.max(1, deadline - now()));
  try {
    const { data, error } = await deps.rpc(EMAIL_CLAIM_RPC, { p_lead_minutes: EMAIL_LEAD_MINUTES }, budgetLeft());
    if (error) throw new Error(error.message || 'claim_failed');
    const claims = ((data as { claims?: unknown[] } | null)?.claims ?? []).filter(isClaim);
    result.claimed = claims.length;
    for (const claim of claims) {
      let status: 'sent' | 'failed' | 'released' = 'failed';
      let providerId: string | null = null;
      let failure: string | null = null;
      if (now() >= deadline) {
        // Never attempted: hand it back so the next run (one minute later) sends it.
        status = 'released';
      } else {
        try {
          const mail = buildReminderEmail(claim);
          const sent = await deps.send({ from: deps.from || DEFAULT_TRIVIA_FROM, to: claim.email, ...mail });
          status = 'sent';
          providerId = sent.id ?? null;
        } catch (err) {
          failure = (err instanceof Error ? err.message : String(err)).slice(0, 200);
        }
      }
      if (status === 'sent') result.sent += 1;
      else if (status === 'released') result.released += 1;
      else result.failed += 1;
      try {
        const marked = await deps.rpc(EMAIL_MARK_RPC, {
          p_tournament_id: claim.tournament_id, p_user_id: claim.user_id,
          p_status: status, p_provider_id: providerId, p_error: failure,
        }, AbortSignal.timeout(Math.max(EMAIL_MARK_GRACE_MS, deadline - now())));
        if (marked?.error || marked?.data !== true) result.unmarked += 1;
      } catch {
        result.unmarked += 1;
      }
    }
  } catch (err) {
    result.error = (err instanceof Error ? err.message : String(err)).slice(0, 200);
  }
  return result;
}

/** One Resend POST with its own timeout; a non-2xx answer throws. The key never enters an error. */
export function resendSender(key: string) {
  return async (mail: { from: string; to: string; subject: string; text: string }): Promise<{ id?: string }> => {
    let response: Response;
    try {
      response = await fetch(RESEND_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: mail.from, to: [mail.to], subject: mail.subject, text: mail.text }),
        signal: AbortSignal.timeout(EMAIL_SEND_TIMEOUT_MS),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : 'error';
      throw new Error(`resend request failed before a response (${name})`);
    }
    if (!response.ok) throw new Error(`resend HTTP ${response.status}`);
    const body = (await response.json().catch(() => null)) as { id?: unknown } | null;
    return typeof body?.id === 'string' ? { id: body.id } : {};
  };
}
