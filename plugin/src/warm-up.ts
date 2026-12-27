/**
 * Warm-up: a 5-hour window starts counting at the account's first message, so an account the pool
 * reaches later also resets later. While a pool request runs, every other available account without a
 * running window gets one tiny message. Triggered by requests only; nothing runs on a timer.
 */
import { tmpdir } from "node:os";
import { readAccounts, type Account } from "../../shared/accounts.ts";
import { isDefaultConfigDir } from "../../shared/paths.ts";
import { isAvailable } from "../../shared/router.ts";
import { accountState, fractionToPercent, markLimited, readState, recordWindow, updateState, type PoolState, type WindowName } from "../../shared/state.ts";
import { envForDir } from "./auth-env.js";
import { checkSubscriptionAuth } from "./detect.js";
import { resolveClaudeCli, runCliProbe } from "./executable-path.js";
import { log } from "./log.js";
import { setWarmUp, type WarmUp } from "./pool-proxy.js";

/** After an attempt that did not work, the account is left alone this long. */
export const WARM_UP_RETRY_MS = 10 * 60_000;
const FIVE_HOURS_MS = 5 * 3600_000;
const RUN_TIMEOUT_MS = 60_000;

/**
 * The smallest turn the CLI can make: Haiku, no tools, MCP servers, settings, hooks or CLAUDE.md, and
 * no transcript on disk. stream-json because its rate_limit_event reports both windows.
 */
const ARGS = [
  "-p", "Reply with OK",
  "--model", "haiku",
  "--system-prompt", "Reply with OK.",
  "--tools", "",
  "--setting-sources", "",
  "--strict-mcp-config",
  "--no-session-persistence",
  "--output-format", "stream-json",
  "--verbose",
];

export type WarmUpResult = {
  ok: boolean;
  windows: Partial<Record<WindowName, { usedPercent: number; resetsAt: number | null }>>;
  limitedUntil: number | null;
};

/** The SDK reports epoch seconds. */
const toMs = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? (v > 1e12 ? v : v * 1000) : null);

export function parseWarmUpOutput(stdout: string): WarmUpResult {
  const out: WarmUpResult = { ok: false, windows: {}, limitedUntil: null };
  for (const line of stdout.split("\n")) {
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg?.type === "result") out.ok = msg.is_error === false;
    if (msg?.type !== "rate_limit_event") continue;
    const info = msg.rate_limit_info ?? {};
    for (const name of ["five_hour", "seven_day"] as const) {
      // Older CLIs report only the window named by rateLimitType.
      const w = info.unifiedWindows?.[name] ?? (info.rateLimitType === name ? info : undefined);
      if (typeof w?.utilization === "number") out.windows[name] = { usedPercent: fractionToPercent(w.utilization), resetsAt: toMs(w.resetsAt) };
    }
    if (info.status === "rejected") out.limitedUntil = toMs(info.resetsAt);
  }
  return out;
}

/** Accounts whose 5-hour window should be started now; `servingId` gets a real message anyway. */
export function accountsToWarm(accounts: Account[], state: PoolState, now: number, servingId: string | undefined): Account[] {
  return accounts.filter((a) => {
    const st = state.accounts[a.id];
    if (a.id === servingId || !isAvailable(a, st, now)) return false;
    return (st?.windows.five_hour?.resetsAt ?? 0) <= now && (st?.warmUpNextAt ?? 0) <= now;
  });
}

/** `run` for the real CLI; `cli` is injected by tests. */
export function claudeRunner(cli = { resolve: resolveClaudeCli, probe: runCliProbe }) {
  return async (configDir: string): Promise<string | null> => {
    // What a turn would refuse (API key, cloud provider) must not be billed here either.
    if (await checkSubscriptionAuth(isDefaultConfigDir(configDir) ? undefined : configDir)) return null;
    const env = envForDir(configDir);
    const bin = await cli.resolve(env);
    if (!bin) return null;
    // A neutral cwd: the server's own may be a project.
    const result = await cli.probe(bin, ARGS, { env, cwd: tmpdir(), timeoutMs: RUN_TIMEOUT_MS });
    return result.failed ? null : result.stdout;
  };
}

export type WarmUpDeps = {
  /** Sends the message for one config dir and returns the CLI's stdout; null = it did not run. */
  run?: (configDir: string) => Promise<string | null>;
  now?: () => number;
};

async function warmOne(account: Account, dataDir: string, run: NonNullable<WarmUpDeps["run"]>, clock: () => number): Promise<void> {
  const result = parseWarmUpOutput((await run(account.configDir)) ?? "");
  const now = clock();
  // Removed meanwhile: leave no state behind. Read outside the state lock, as in refreshUsage.
  if (!readAccounts(dataDir).accounts.some((a) => a.id === account.id)) return;
  updateState((s) => {
    for (const [name, w] of Object.entries(result.windows)) recordWindow(s, account.id, name as WindowName, { ...w, updatedAt: now });
    if (result.ok) {
      const reset = result.windows.five_hour?.resetsAt ?? 0;
      accountState(s, account.id).warmUpNextAt = reset > now ? reset : now + FIVE_HOURS_MS;
    } else if (result.limitedUntil !== null) {
      markLimited(s, account.id, result.limitedUntil);
    }
  }, dataDir);
  if (result.ok) log.info("[claude-pool] started the 5-hour window of an idle account", { account: account.id });
  else log.warn("[claude-pool] warm-up message did not go through", { account: account.id });
}

export function makeWarmUp(deps: WarmUpDeps = {}): WarmUp {
  const run = deps.run ?? claudeRunner();
  const clock = deps.now ?? Date.now;
  return (accounts, dataDir, servingId) => {
    const now = clock();
    if (accountsToWarm(accounts, readState(dataDir), now, servingId).length === 0) return;
    let claimed: Account[] = [];
    updateState((s) => {
      // Checked again under the lock: another request or process may have claimed them meanwhile.
      claimed = accountsToWarm(accounts, s, now, servingId);
      for (const a of claimed) accountState(s, a.id).warmUpNextAt = now + WARM_UP_RETRY_MS;
    }, dataDir);
    for (const a of claimed) {
      void warmOne(a, dataDir, run, clock).catch((err) =>
        log.warn("[claude-pool] warm-up failed", { account: a.id, error: err instanceof Error ? err.message : String(err) }));
    }
  };
}

/** CLAUDE_POOL_WARM_UP=off turns it off (the plugin test runner does, so tests never message real accounts). */
export function installWarmUp(): void {
  setWarmUp(process.env.CLAUDE_POOL_WARM_UP === "off" ? null : makeWarmUp());
}
