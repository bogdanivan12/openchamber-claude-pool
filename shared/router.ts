import type { Account } from "./accounts.ts";
import type { AccountState, PoolState, WindowState } from "./state.ts";

export type RouteInput = {
  accounts: Account[];
  state: PoolState;
  now: number;
  current?: string;
  exclude?: ReadonlySet<string>;
};
/** A window at this share is full; the pool uses each account up to its real limit. */
export const FULL_PERCENT = 100;

export type RouteResult = { kind: "account"; account: Account } | { kind: "none"; retryAt: number | null };

const live = (w: WindowState | undefined, now: number): WindowState | undefined =>
  w && (w.resetsAt === null || w.resetsAt > now) ? w : undefined;

const liveWindows = (st: AccountState | undefined, now: number): WindowState[] =>
  Object.values(st?.windows ?? {}).filter((w): w is WindowState => !!live(w, now));

export function isAvailable(account: Account, st: AccountState | undefined, now: number): boolean {
  if (!account.enabled || st?.needsLogin) return false;
  if (st?.limitedUntil != null && st.limitedUntil > now) return false;
  return liveWindows(st, now).every((w) => w.usedPercent < FULL_PERCENT);
}

const HOUR_MS = 3600_000;
const WEEK_HOURS = 7 * 24;
const FIVE_HOURS_MS = 5 * HOUR_MS;
/** Weekly urgency at least this share of the highest one counts as equal to it. */
const URGENCY_TIE = 0.9;
/** 5-hour resets this close to the soonest one count as equal to it. */
const RESET_TIE_MS = 10 * 60_000;

/**
 * Weekly quota (in %) that would expire per hour if left unused. What remains at the weekly reset is
 * lost, so the pool drains the highest value first. An unknown reset counts as a full week away.
 */
export function weeklyUrgency(st: AccountState | undefined, now: number): number {
  const w = live(st?.windows.seven_day, now);
  const left = FULL_PERCENT - (w?.usedPercent ?? 0);
  const hours = w?.resetsAt != null ? Math.max(1, (w.resetsAt - now) / HOUR_MS) : WEEK_HOURS;
  return left / hours;
}

/**
 * The best account to start on. Each step narrows the group and hands it on (a pairwise "close
 * enough" comparison would not be transitive): fastest-expiring weekly quota, then the 5-hour window
 * that resets soonest, then the most 5-hour room, then the list order.
 */
function best(available: Account[], state: PoolState, now: number): Account {
  const rows = available.map((account) => {
    const st = state.accounts[account.id];
    const five = live(st?.windows.five_hour, now);
    return {
      account,
      urgency: weeklyUrgency(st, now),
      // A window that is not running yet would reset five hours after its first message.
      resetsAt: five?.resetsAt ?? now + FIVE_HOURS_MS,
      used: five?.usedPercent ?? 0,
    };
  });
  const top = Math.max(...rows.map((r) => r.urgency));
  const urgent = rows.filter((r) => r.urgency >= top * URGENCY_TIE);
  const soonest = Math.min(...urgent.map((r) => r.resetsAt));
  return urgent
    .filter((r) => r.resetsAt - soonest <= RESET_TIE_MS)
    .sort((a, b) => a.used - b.used || a.account.order - b.account.order)[0].account;
}

export function nextAvailableAt(account: Account, st: AccountState | undefined, now: number): number | null {
  if (!account.enabled || st?.needsLogin) return null;
  let at = now;
  if (st?.limitedUntil != null && st.limitedUntil > at) at = st.limitedUntil;
  for (const w of liveWindows(st, now)) {
    if (w.usedPercent < FULL_PERCENT) continue;
    if (w.resetsAt === null) return null; // full with no known reset
    at = Math.max(at, w.resetsAt);
  }
  return at;
}

export function route(input: RouteInput): RouteResult {
  const { accounts, state, now, current, exclude } = input;
  const candidates = accounts.filter((a) => !exclude?.has(a.id));
  const available = candidates.filter((a) => isAvailable(a, state.accounts[a.id], now));
  const sticky = current ? available.find((a) => a.id === current) : undefined;
  if (sticky) return { kind: "account", account: sticky };
  if (available.length > 0) return { kind: "account", account: best(available, state, now) };
  const times = candidates
    .map((a) => nextAvailableAt(a, state.accounts[a.id], now))
    .filter((t): t is number => t !== null);
  return { kind: "none", retryAt: times.length ? Math.min(...times) : null };
}
