/**
 * GET/POST /cron/anti-cheat-multi-account
 *
 * Multi-account detector v3 (2026-10-22). Replaces v2 and multi_account_ip_match_v1.
 *
 * v3 adds what an IP address cannot tell: the same app/browser INSTALL on two
 * accounts (anti_cheat_device_sightings, reported by the client), and whether
 * the two accounts were actually DEALT INTO the same hands (hand_history),
 * instead of merely connecting to the same table. Verdicts:
 *   critical  same device and the same hands
 *   high      same device, or same household address and the same hands
 *             while both were on it
 *   medium    2+ distinct household addresses shared
 * After detection, one stale published shared-address list (Apple Private
 * Relay, AWS, Google Cloud, Cloudflare, GitHub Actions, Azure) is refreshed,
 * so those addresses never count as a household (lib/sharedIpRanges.ts).
 *
 * Why v1 was retired. v1 flagged every pair of accounts that opened an engine
 * socket from the same IP inside 24 hours. That is "two people logged in from
 * the same place", not "one person running two accounts". In practice it
 * flagged SmarterPokerOfficial and the other admin accounts, the synthetic
 * PostDeploy smoke accounts, players behind iCloud Private Relay and cloud
 * egress addresses, and re-flagged the same people every day. Dan, 2026-10-22:
 * never flag SmarterPokerOfficial or any admin account; only flag real
 * multiple accounts, not multiple log-ins.
 *
 * The rules live in public.detect_multi_account_v3(p_since, p_until):
 *   - Never-flag accounts are removed before any matching: admin/staff/owner
 *     accounts (SmarterPokerOfficial is role 'god'), synthetic PostDeploy
 *     accounts, and anti_cheat_exemptions (KingFish, Danimal). They neither
 *     get flagged nor cause anyone else to be flagged, and a device any of
 *     them ever used is a staff device that flags nobody.
 *   - Shared-infrastructure IPs are ignored: private, carrier NAT, published
 *     relay and cloud lists (public.anti_cheat_shared_ip_ranges), and any IP
 *     used by 6+ accounts in the window (a venue, a carrier NAT).
 *   - One shared address on its own is never a flag.
 * The anti_cheat_flags insert trigger is a second wall: it drops any flag on
 * a staff account and any multi-account flag on a synthetic account.
 *
 * Horses: identity filtering here is about staff and synthetic smoke
 * accounts only. Horses go through every rule exactly as humans do
 * (CLAUDE.md 10.5).
 *
 * FLAG-ONLY. No auto-block. Admin disposition happens in the dashboard.
 * Auth: /cron/* middleware chain.
 */
import type { Context } from 'hono';
import { getSupabase, getSupabaseWithTimeout } from '../lib/supabase.js';
import { resolveScanWindow, ScanWindowError, dedupeSinceFor } from '../lib/scanWindow.js';
import { refreshOneStaleSource, type RefreshOutcome } from '../lib/sharedIpRanges.js';
import { withDeadline } from '../lib/withDeadline.js';

const DETECTOR = 'multi_account_v3';
const SCAN_WINDOW_HOURS = 24 * 14; // 2+ shared household IPs needs more than a day of history
const FLAG_DEDUPE_HOURS = 24 * 7; // the same pair is not re-flagged for a week
export const DEADLINE_MS = 90_000;
export const RPC_DEADLINE_MS = 65_000; // above detect_multi_account_v3 statement_timeout ('60s')
export const RECEIPT_QUERY_DEADLINE_MS = 15_000;
export const SIGNAL_SAMPLE_LIMIT = 1_000;
export const MIN_EVENTS_FOR_NON_VACUOUS_RECEIPT = 10;

export interface MultiAccountScanReceipt {
  events_scanned: number;
  sessions_scanned: number;
  distinct_users_extracted: number;
  distinct_devices_extracted: number;
  distinct_ips_extracted: number;
  distinct_signals_extracted: number;
  clusters_evaluated: number;
}

interface SightingRow {
  user_id?: unknown;
  device_id?: unknown;
  ip?: unknown;
}

interface ScanResult {
  pairs_scanned: number;
  flags_written: number;
  flags_skipped_existing: number;
  errors: string[];
}

interface PairRow {
  user_a: string;
  user_b: string;
  severity: 'medium' | 'high' | 'critical';
  evidence: string[];
  shared_devices: number;
  shared_ips: number;
  ips: string[];
  shared_hands: number;
  hand_numbers: Array<number | string>;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function antiCheatMultiAccount(c: Context) {
  const supabase = getSupabase();
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();

  let scanWindow;
  try {
    scanWindow = await resolveScanWindow(c, SCAN_WINDOW_HOURS);
  } catch (err) {
    if (err instanceof ScanWindowError) return c.json({ ok: false, error: err.message }, 400);
    throw err;
  }
  const since = scanWindow.start.toISOString();
  const until = scanWindow.end.toISOString();
  const dedupeSince = dedupeSinceFor(scanWindow, FLAG_DEDUPE_HOURS).toISOString();

  const result: ScanResult = {
    pairs_scanned: 0,
    flags_written: 0,
    flags_skipped_existing: 0,
    errors: [],
  };

  // Non-vacuous input signal sample from anti_cheat_device_sightings so schema
  // drift or empty device/IP fields cannot silently masquerade as a clean 0-pair run.
  let sightingRows: SightingRow[] = [];
  let sightingsCount: number | null = null;
  try {
    const receiptClient = getSupabaseWithTimeout(RECEIPT_QUERY_DEADLINE_MS);
    const { data: sightingsData, count, error: sightingsErr } = await withDeadline(
      receiptClient
        .from('anti_cheat_device_sightings')
        .select('user_id, device_id, ip', { count: 'exact' })
        .gte('last_seen', since)
        .lt('last_seen', until)
        .order('last_seen', { ascending: false })
        .limit(SIGNAL_SAMPLE_LIMIT),
      RECEIPT_QUERY_DEADLINE_MS,
      'anti_cheat_device_sightings receipt scan',
    );
    if (sightingsErr) {
      return c.json(
        {
          ok: false,
          detector: DETECTOR,
          error: `anti_cheat_device_sightings: ${sightingsErr.message}`,
        },
        500,
      );
    }
    if (!Array.isArray(sightingsData)) {
      return c.json(
        {
          ok: false,
          detector: DETECTOR,
          error: 'anti_cheat_device_sightings: malformed rows payload',
        },
        500,
      );
    }
    sightingRows = sightingsData as SightingRow[];
    sightingsCount = typeof count === 'number' ? count : null;
  } catch (err) {
    return c.json(
      {
        ok: false,
        detector: DETECTOR,
        error: `anti_cheat_device_sightings: ${err instanceof Error ? err.message : 'read failed'}`,
      },
      500,
    );
  }

  const distinctUsers = new Set<string>();
  const distinctDevices = new Set<string>();
  const distinctIps = new Set<string>();
  const deviceClusters = new Map<string, Set<string>>();
  const ipClusters = new Map<string, Set<string>>();

  for (const row of sightingRows) {
    const uid = nonEmptyString(row?.user_id);
    if (!uid) continue;
    const deviceId = nonEmptyString(row?.device_id);
    const ipAddr = nonEmptyString(row?.ip);
    if (!deviceId && !ipAddr) continue;

    distinctUsers.add(uid);
    if (deviceId) {
      distinctDevices.add(deviceId);
      const bucket = deviceClusters.get(deviceId) ?? new Set<string>();
      bucket.add(uid);
      deviceClusters.set(deviceId, bucket);
    }
    if (ipAddr) {
      distinctIps.add(ipAddr);
      const bucket = ipClusters.get(ipAddr) ?? new Set<string>();
      bucket.add(uid);
      ipClusters.set(ipAddr, bucket);
    }
  }

  // No fallback to raw audit rows: a detector that cannot apply its rules
  // reports an error instead of flagging on a weaker signal.
  let rawRpcData: unknown;
  try {
    const rpcClient = getSupabaseWithTimeout(RPC_DEADLINE_MS);
    const { data, error: rpcErr } = await withDeadline(
      rpcClient.rpc('detect_multi_account_v3', {
        p_since: since,
        p_until: until,
      } as Record<string, unknown>),
      RPC_DEADLINE_MS,
      'detect_multi_account_v3 RPC',
    );
    if (rpcErr) {
      return c.json(
        { ok: false, detector: DETECTOR, error: `detect_multi_account_v3: ${rpcErr.message}` },
        500,
      );
    }
    rawRpcData = data;
  } catch (err) {
    return c.json(
      {
        ok: false,
        detector: DETECTOR,
        error: `detect_multi_account_v3: ${err instanceof Error ? err.message : 'rpc failed'}`,
      },
      500,
    );
  }

  if (!Array.isArray(rawRpcData)) {
    return c.json(
      { ok: false, detector: DETECTOR, error: 'detect_multi_account_v3: expected array payload' },
      500,
    );
  }

  const rawPairs = rawRpcData as PairRow[];
  const pairs: PairRow[] = [];
  let pairSignalsExtracted = 0;
  for (const candidate of rawPairs) {
    const userA = nonEmptyString(candidate?.user_a);
    const userB = nonEmptyString(candidate?.user_b);
    const hasLinkSignal =
      Number(candidate?.shared_devices ?? 0) > 0 ||
      Number(candidate?.shared_ips ?? 0) > 0 ||
      (Array.isArray(candidate?.ips) && candidate.ips.length > 0) ||
      (Array.isArray(candidate?.evidence) && candidate.evidence.length > 0);
    if (!userA || !userB || userA === userB || !hasLinkSignal) continue;
    distinctUsers.add(userA);
    distinctUsers.add(userB);
    if (Array.isArray(candidate.ips)) {
      for (const ip of candidate.ips) {
        const cleanIp = nonEmptyString(ip);
        if (cleanIp) distinctIps.add(cleanIp);
      }
    }
    pairSignalsExtracted +=
      Math.max(0, Number(candidate.shared_devices ?? 0)) +
      Math.max(0, Number(candidate.shared_ips ?? 0));
    pairs.push(candidate);
  }

  const sessionsScanned = sightingRows.length;
  const eventsScanned = Math.max(sightingsCount ?? sessionsScanned, sessionsScanned);
  const distinctSignalsExtracted =
    distinctDevices.size + distinctIps.size > 0
      ? distinctDevices.size + distinctIps.size
      : pairSignalsExtracted;
  const clustersEvaluated = deviceClusters.size + ipClusters.size + pairs.length;

  const scanReceipt: MultiAccountScanReceipt = {
    events_scanned: eventsScanned,
    sessions_scanned: sessionsScanned,
    distinct_users_extracted: distinctUsers.size,
    distinct_devices_extracted: distinctDevices.size,
    distinct_ips_extracted: distinctIps.size,
    distinct_signals_extracted: distinctSignalsExtracted,
    clusters_evaluated: clustersEvaluated,
  };

  if (rawPairs.length > 0 && pairs.length === 0) {
    return c.json(
      {
        ok: false,
        detector: DETECTOR,
        error: `detect_multi_account_v3 blind scan: ${rawPairs.length} candidate pair rows had 0 extractable user/device/IP signals`,
        ...scanReceipt,
        scan_receipt: scanReceipt,
      },
      500,
    );
  }

  if (
    sessionsScanned >= MIN_EVENTS_FOR_NON_VACUOUS_RECEIPT &&
    (distinctSignalsExtracted === 0 || distinctUsers.size === 0)
  ) {
    return c.json(
      {
        ok: false,
        detector: DETECTOR,
        error:
          `anti-cheat-multi-account blind scan: ${sessionsScanned} session rows scanned ` +
          `(${eventsScanned} total in window) with 0 extractable user/device/IP signals`,
        ...scanReceipt,
        scan_receipt: scanReceipt,
      },
      500,
    );
  }

  result.pairs_scanned = pairs.length;

  for (const p of pairs) {
    for (const [playerId, otherId] of [
      [p.user_a, p.user_b],
      [p.user_b, p.user_a],
    ] as const) {
      try {
        // Dedupe on the pair, not just the player: an open or already
        // reviewed flag for this same pair inside the window is enough.
        const { data: existing } = await supabase
          .from('anti_cheat_flags')
          .select('id')
          .eq('player_id', playerId)
          .eq('flag_type', 'multi_account')
          .in('status', ['open', 'reviewed', 'dismissed'])
          .gte('flagged_at', dedupeSince)
          .like('reason', `%${otherId}%`)
          .limit(1);

        if (existing && existing.length > 0) {
          result.flags_skipped_existing += 1;
          continue;
        }

        if (scanWindow.dryRun) {
          result.flags_written += 1;
          continue;
        }
        const { error: insErr } = await supabase.from('anti_cheat_flags').insert({
          player_id: playerId,
          flag_type: 'multi_account',
          severity: p.severity,
          reason: JSON.stringify({
            detector: DETECTOR,
            evidence: p.evidence,
            other_user_ids: [otherId],
            shared_devices: p.shared_devices,
            shared_ips: p.shared_ips,
            ips: p.ips,
            shared_hands: p.shared_hands,
            hand_numbers: (p.hand_numbers ?? []).map(Number),
            window_hours: SCAN_WINDOW_HOURS,
          }),
          status: 'open',
        });

        if (insErr) {
          result.errors.push(`insert ${playerId}: ${insErr.message}`);
          continue;
        }
        result.flags_written += 1;
      } catch (err) {
        result.errors.push(`${playerId}: ${(err as Error).message}`);
      }
    }
  }

  // Keep the published shared-address lists current: at most one source per
  // run, after detection, never failing the run.
  let sharedIpRefresh: RefreshOutcome = { source: null, skipped: 'dry run' };
  if (!scanWindow.dryRun) sharedIpRefresh = await refreshOneStaleSource(supabase);

  return c.json({
    ok: result.errors.length === 0,
    shared_ip_refresh: sharedIpRefresh,
    detector: DETECTOR,
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    duration_ms: Date.now() - startedMs,
    window_hours: SCAN_WINDOW_HOURS,
    window: { start: since, end: until },
    window_overridden: scanWindow.overridden,
    dry_run: scanWindow.dryRun,
    ...scanReceipt,
    scan_receipt: scanReceipt,
    ...result,
  });
}
