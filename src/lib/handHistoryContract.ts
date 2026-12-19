/**
 * CANONICAL ENGINE `hand_history` SCHEMA CONTRACT (2026-12-19)
 * ═══════════════════════════════════════════════════════════════════════════
 * Single source of truth for the JSONB shapes written by the Club Arena poker
 * engine (`server/src/services/supabase/handHistory.ts` &
 * `server/src/engine/ServerTableEngineSettlement.ts`) into `public.hand_history`.
 *
 * Four separate production bugs across three repositories (Club Arena
 * `detect_chip_dump_v1`, World Hub `anti-cheat.js`, Workers `SOFT_PLAY`, and
 * Workers `player-stats-refresh`) came from consumers guessing fields that the
 * engine never writes:
 *
 *   1. `players[]` carries `{ userId, username, seat, stack, cards, anonymous? }`
 *      — NEVER `chips_invested` and NEVER `hand_name`!
 *   2. `actions[]` carries `{ seat, userId?, action, amount?, stage, timestamp?,
 *      dead?, isFullRaise?, historyEvent? }` — `stage` (NEVER `street`), and
 *      the all-in action verb is `'all_in'` (UNDERSCORE, NEVER `'all-in'`).
 *      Amount semantics:
 *        - `'sb' | 'bb' | 'ante' | 'straddle' | 'call'` (and `dead === true`):
 *          incremental chips added by that action.
 *        - `'bet' | 'raise' | 'all_in'`: street-level total (`to-amount` on
 *          that street), superseding prior non-dead actions by that player on
 *          that street.
 *        - `'return'` (or `historyEvent === 'uncalled_bet_returned'`):
 *          uncalled chips returned to the player (subtracted from invested).
 *   3. `winners[]` carries `{ userId, amount, potIndex?, hand? }` where
 *      `amount` is the exact post-rake chip payout awarded to `userId` (NEVER
 *      split `pot_size / winners.length`, which misstates side pots, hi/lo
 *      splits, and pre-rake vs post-rake totals).
 */
import { computeActionsInvested, type ScanHandAction } from './integrityScanAccumulators.js';

export type CanonicalStreet = 'preflop' | 'flop' | 'turn' | 'river' | 'showdown';

export type CanonicalActionVerb =
  | 'sb'
  | 'bb'
  | 'ante'
  | 'straddle'
  | 'check'
  | 'call'
  | 'bet'
  | 'raise'
  | 'all_in'
  | 'fold'
  | 'muck'
  | 'show'
  | 'return';

export interface CanonicalHandPlayer {
  userId: string;
  username?: string;
  seat: number;
  stack: number;
  cards?: string[];
  anonymous?: boolean;
}

export interface CanonicalHandAction {
  seat?: number;
  userId?: string;
  action: CanonicalActionVerb | string;
  amount?: number;
  stage: CanonicalStreet | string;
  timestamp?: number;
  dead?: boolean;
  isFullRaise?: boolean;
  historyEvent?: 'uncalled_bet_returned' | string;
}

export interface CanonicalHandWinner {
  userId: string;
  amount: number;
  potIndex?: number;
  hand?: { name?: string; ranking?: number };
}

export interface CanonicalHandHistoryRow {
  id: string;
  club_id?: string | null;
  table_id?: string | null;
  hand_number?: number | null;
  rake_amount?: number | string | null;
  big_blind?: number | string | null;
  pot_size?: number | string | null;
  players?: Array<CanonicalHandPlayer | Record<string, unknown>> | null;
  winners?: Array<CanonicalHandWinner | Record<string, unknown>> | null;
  actions?: Array<CanonicalHandAction | Record<string, unknown>> | null;
  created_at: string;
}

export function extractActorUserId(record: Record<string, unknown> | null | undefined): string | null {
  if (!record) return null;
  const raw = record.userId ?? record.user_id ?? record.playerId ?? record.id ?? null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed && trimmed !== 'system' ? trimmed : null;
}

export function normalizeActionStreet(action: Record<string, unknown> | null | undefined): string {
  if (!action) return '';
  return String(action.stage ?? action.street ?? '').trim().toLowerCase();
}

export function normalizeActionVerb(action: Record<string, unknown> | null | undefined): string {
  if (!action) return '';
  const verb = String(action.action ?? '').trim().toLowerCase();
  if (verb === 'all-in' || verb === 'allin') return 'all_in';
  if (action.historyEvent === 'uncalled_bet_returned') return 'return';
  return verb;
}

export function isRaiseOrBetVerb(verb: string): boolean {
  return verb === 'bet' || verb === 'raise' || verb === 'all_in';
}

export function isVoluntaryPreflopVerb(verb: string): boolean {
  return verb === 'call' || isRaiseOrBetVerb(verb);
}

/**
 * Exact post-rake chips won by each `userId` from `hand.winners[]`.
 * Falls back to equal `potSize / winnerIds.size` ONLY for synthetic legacy test
 * fixtures where `winners[]` omitted `amount` on every entry.
 */
export function computeWinnerPayouts(
  winners: Array<Record<string, unknown>> | null | undefined,
  fallbackPotSize = 0,
): Map<string, number> {
  const payouts = new Map<string, number>();
  if (!Array.isArray(winners) || winners.length === 0) return payouts;

  let anyExplicitAmount = false;
  const winnerIds = new Set<string>();

  for (const w of winners) {
    const uid = extractActorUserId(w);
    if (!uid) continue;
    winnerIds.add(uid);
    const amt = typeof w.amount === 'number' ? w.amount : Number(w.amount);
    if (Number.isFinite(amt) && amt >= 0 && w.amount !== undefined && w.amount !== null) {
      anyExplicitAmount = true;
      payouts.set(uid, (payouts.get(uid) ?? 0) + amt);
    }
  }

  if (!anyExplicitAmount && winnerIds.size > 0 && fallbackPotSize > 0) {
    const share = fallbackPotSize / winnerIds.size;
    for (const uid of winnerIds) {
      payouts.set(uid, share);
    }
  }

  return payouts;
}

export interface PlayerHandOutcome {
  userId: string;
  invested: number;
  won: number;
  netChips: number;
  netBb: number;
  vpip: boolean;
  pfr: boolean;
  threeBet: boolean;
  postflopBets: number;
  postflopRaises: number;
  postflopCalls: number;
  reachedShowdown: boolean;
}

/**
 * Deterministic per-player hand analysis adhering strictly to the canonical
 * Club Arena engine `hand_history` contract.
 */
export function analyzeCanonicalHand(hand: CanonicalHandHistoryRow): Map<string, PlayerHandOutcome> {
  const out = new Map<string, PlayerHandOutcome>();
  const players = Array.isArray(hand.players) ? hand.players : [];
  if (players.length === 0) return out;

  const actions = (Array.isArray(hand.actions) ? hand.actions : []) as Array<Record<string, unknown>>;
  const winners = (Array.isArray(hand.winners) ? hand.winners : []) as Array<Record<string, unknown>>;
  const bb = Number(hand.big_blind ?? 1) || 1;
  const potSize = Number(hand.pot_size ?? 0) || 0;

  // Resolve seat -> userId when an action carries only `seat`
  const seatToUser = new Map<number, string>();
  for (const p of players) {
    const rec = p as Record<string, unknown>;
    const uid = extractActorUserId(rec);
    const seat = typeof rec.seat === 'number' ? rec.seat : Number(rec.seat);
    if (uid && Number.isInteger(seat)) seatToUser.set(seat, uid);
  }

  const normalizedActions: ScanHandAction[] = actions.map((a) => {
    const directUid = extractActorUserId(a);
    const seat = typeof a.seat === 'number' ? a.seat : Number(a.seat);
    const resolvedUid = directUid ?? (Number.isInteger(seat) ? seatToUser.get(seat) : undefined);
    return {
      ...(a as ScanHandAction),
      userId: resolvedUid,
      action: normalizeActionVerb(a),
      stage: normalizeActionStreet(a) || 'preflop',
    };
  });

  const investedMap = computeActionsInvested(normalizedActions);
  const payoutMap = computeWinnerPayouts(winners, potSize);

  // Preflop 3-bet tracking: a 3-bet occurs when a player raises/shoves preflop
  // AFTER at least one prior preflop raise/bet/shove by ANY player.
  let priorPreflopRaises = 0;
  let sawRiver = false;
  let sawShowdownStage = false;
  const vpipUsers = new Set<string>();
  const pfrUsers = new Set<string>();
  const threeBetUsers = new Set<string>();
  const foldedUsers = new Set<string>();
  const showdownActors = new Set<string>();
  const postflopStats = new Map<string, { bets: number; raises: number; calls: number }>();

  for (const raw of normalizedActions) {
    const rec = raw as unknown as Record<string, unknown>;
    const uid = extractActorUserId(rec);
    if (!uid) continue;
    const street = normalizeActionStreet(rec);
    const verb = normalizeActionVerb(rec);

    if (street === 'river') sawRiver = true;
    if (street === 'showdown' || verb === 'show' || verb === 'muck') {
      sawShowdownStage = true;
      showdownActors.add(uid);
    }
    if (verb === 'fold') {
      foldedUsers.add(uid);
      continue;
    }

    if (street === 'preflop') {
      if (isVoluntaryPreflopVerb(verb)) vpipUsers.add(uid);
      if (isRaiseOrBetVerb(verb)) {
        pfrUsers.add(uid);
        if (priorPreflopRaises >= 1) threeBetUsers.add(uid);
        priorPreflopRaises += 1;
      }
    } else if (street === 'flop' || street === 'turn' || street === 'river') {
      const pf = postflopStats.get(uid) ?? { bets: 0, raises: 0, calls: 0 };
      if (verb === 'bet') pf.bets += 1;
      else if (verb === 'raise' || verb === 'all_in') pf.raises += 1;
      else if (verb === 'call') pf.calls += 1;
      postflopStats.set(uid, pf);
    }
  }

  const nonFoldedCount = players.reduce((acc, p) => {
    const uid = extractActorUserId(p as Record<string, unknown>);
    return uid && !foldedUsers.has(uid) ? acc + 1 : acc;
  }, 0);
  const handWentToShowdown = sawShowdownStage || (sawRiver && nonFoldedCount >= 2);

  for (const p of players) {
    const rec = p as Record<string, unknown>;
    const uid = extractActorUserId(rec);
    if (!uid) continue;
    const fromActions = investedMap.get(uid);
    const invested =
      fromActions !== undefined
        ? fromActions
        : Number(rec.chips_invested ?? 0) || 0;
    const won = payoutMap.get(uid) ?? 0;
    const netChips = won - invested;
    const pf = postflopStats.get(uid) ?? { bets: 0, raises: 0, calls: 0 };
    const reachedShowdown =
      !foldedUsers.has(uid) && (showdownActors.has(uid) || (handWentToShowdown && nonFoldedCount >= 2));

    out.set(uid, {
      userId: uid,
      invested,
      won,
      netChips,
      netBb: netChips / bb,
      vpip: vpipUsers.has(uid),
      pfr: pfrUsers.has(uid),
      threeBet: threeBetUsers.has(uid),
      postflopBets: pf.bets,
      postflopRaises: pf.raises,
      postflopCalls: pf.calls,
      reachedShowdown,
    });
  }

  return out;
}
