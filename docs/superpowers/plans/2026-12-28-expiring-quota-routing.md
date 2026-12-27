# Expiring-quota routing and 5-hour warm-up Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The pool picks the account whose weekly quota is expiring fastest and starts idle accounts' 5-hour windows early.

**Architecture:** `shared/router.ts` gets the new ordering (used by the plugin, the panel's "Next for new chats" and the usage card). A new `plugin/src/warm-up.ts` runs one minimal `claude -p` per idle account, triggered from `handlePoolChat` through an injectable hook like the usage freshener. A `warmUp` flag in `accounts.json` is exposed by the service and toggled in the panel.

**Tech Stack:** TypeScript, Bun 1.4.4, zod, happy-dom, `@openchamber/sdk` UI kit, Claude Code CLI.

**Spec:** `docs/superpowers/specs/2026-12-28-expiring-quota-routing-design.md`

## Global Constraints

- Warm-up is on by default: `warmUp` absent in `accounts.json` means on; only `false` turns it off.
- No timers, polling or daemons; warm-up is triggered only by a Claude Pool request.
- Warm-up never delays or fails the user's request.
- Tests never start the real `claude` CLI or read real logins.
- Never log tokens or credential values.
- All code, comments, docs and UI text in English. Comments explain why, in the density of the surrounding code.
- Must work on macOS and Windows (no POSIX-only paths in shared/service/ui tests or `pool-*` plugin tests).
- Do not commit rebuilt bundles before Task 4 (`bun run build` rewrites `service/main.js`, `ui/*/main.js`, `plugin/index.js`).

---

### Task 1: Expiring-quota account order

**Files:**
- Modify: `shared/router.ts`
- Test: `shared/router.test.ts`

**Interfaces:**
- Consumes: `AccountState`, `WindowState`, `PoolState` from `shared/state.ts`.
- Produces: `route()` and `isAvailable()` keep their signatures. New export `weeklyUrgency(st: AccountState | undefined, now: number): number`. `headroom` is removed.

- [ ] **Step 1: Write the failing tests.** In `shared/router.test.ts` import `weeklyUrgency` instead of `headroom`; delete the test "headroom is the tightest window"; drop the `headroom` assertion from "a window whose reset passed counts as empty"; replace "otherwise picks the most headroom, ties by order" with:

```ts
  const H = 3600_000;
  const pick = (accounts: Account[], s: ReturnType<typeof emptyState>, exclude?: ReadonlySet<string>) => {
    const r = route({ accounts, state: s, now: NOW, exclude });
    return r.kind === "account" ? r.account.id : null;
  };

  it("weekly urgency is the share left per hour until the reset", () => {
    const s = emptyState();
    expect(weeklyUrgency(undefined, NOW)).toBeCloseTo(100 / 168);
    recordWindow(s, "aaaaaa", "seven_day", win(70, NOW + 24 * H));
    expect(weeklyUrgency(s.accounts.aaaaaa, NOW)).toBeCloseTo(30 / 24);
    recordWindow(s, "aaaaaa", "seven_day", win(90, NOW + 60_000));
    expect(weeklyUrgency(s.accounts.aaaaaa, NOW)).toBeCloseTo(10); // floored at one hour
    recordWindow(s, "aaaaaa", "seven_day", win(40, null));
    expect(weeklyUrgency(s.accounts.aaaaaa, NOW)).toBeCloseTo(60 / 168);
    recordWindow(s, "aaaaaa", "seven_day", win(99, NOW - 1));
    expect(weeklyUrgency(s.accounts.aaaaaa, NOW)).toBeCloseTo(100 / 168); // already reset
  });

  it("picks the weekly quota that expires fastest, not the most room", () => {
    const s = emptyState();
    recordWindow(s, "aaaaaa", "seven_day", win(60, NOW + 144 * H)); // 0.28 %/h
    recordWindow(s, "bbbbbb", "seven_day", win(70, NOW + 24 * H)); // 1.25 %/h
    expect(pick([A, B], s)).toBe("bbbbbb");
  });

  it("weekly urgency wins over the 5-hour window", () => {
    const s = emptyState();
    recordWindow(s, "aaaaaa", "seven_day", win(0, NOW + 160 * H));
    recordWindow(s, "aaaaaa", "five_hour", win(0, NOW + 1 * H));
    recordWindow(s, "bbbbbb", "seven_day", win(50, NOW + 10 * H));
    recordWindow(s, "bbbbbb", "five_hour", win(80, NOW + 4 * H));
    expect(pick([A, B], s)).toBe("bbbbbb");
  });

  it("close weekly urgency: the 5-hour window that resets soonest", () => {
    const s = emptyState();
    recordWindow(s, "aaaaaa", "seven_day", win(0, NOW + 100 * H)); // 1.00
    recordWindow(s, "bbbbbb", "seven_day", win(5, NOW + 100 * H)); // 0.95
    recordWindow(s, "aaaaaa", "five_hour", win(0, NOW + 4 * H));
    recordWindow(s, "bbbbbb", "five_hour", win(50, NOW + 1 * H));
    expect(pick([A, B], s)).toBe("bbbbbb");
    // No running window counts as five hours away.
    expect(pick([A, C], emptyState())).toBe("aaaaaa");
    const t = emptyState();
    recordWindow(t, "cccccc", "five_hour", win(10, NOW + 2 * H));
    expect(pick([A, C], t)).toBe("cccccc");
  });

  it("5-hour resets within ten minutes: the most 5-hour room, then the list order", () => {
    const s = emptyState();
    recordWindow(s, "aaaaaa", "five_hour", win(50, NOW + 1 * H));
    recordWindow(s, "bbbbbb", "five_hour", win(20, NOW + 1 * H + 5 * 60_000));
    expect(pick([A, B], s)).toBe("bbbbbb");
    recordWindow(s, "aaaaaa", "five_hour", win(20, NOW + 1 * H));
    expect(pick([B, A], s)).toBe("aaaaaa");
  });

  it("groups are measured against the best account, so the list order of the input does not matter", () => {
    const s = emptyState();
    recordWindow(s, "aaaaaa", "seven_day", win(0, NOW + 100 * H)); // 1.00
    recordWindow(s, "bbbbbb", "seven_day", win(8, NOW + 100 * H)); // 0.92, in the group
    recordWindow(s, "cccccc", "seven_day", win(16, NOW + 100 * H)); // 0.84, out, though close to B
    recordWindow(s, "aaaaaa", "five_hour", win(0, NOW + 3 * H));
    recordWindow(s, "bbbbbb", "five_hour", win(0, NOW + 2 * H));
    recordWindow(s, "cccccc", "five_hour", win(0, NOW + 1 * H));
    for (const list of [[A, B, C], [C, B, A], [B, C, A]]) expect(pick(list, s)).toBe("bbbbbb");
  });
```

- [ ] **Step 2: Run** `bun test shared/router.test.ts`. Expected: FAIL, `weeklyUrgency` is not exported.

- [ ] **Step 3: Implement.** In `shared/router.ts` replace `headroom` with:

```ts
const HOUR_MS = 3600_000;
const WEEK_HOURS = 7 * 24;
const FIVE_HOURS_MS = 5 * HOUR_MS;
/** Weekly urgency at least this share of the highest one counts as equal to it. */
const URGENCY_TIE = 0.9;
/** 5-hour resets this close to the soonest one count as equal to it. */
const RESET_TIE_MS = 10 * 60_000;

const live = (w: WindowState | undefined, now: number): WindowState | undefined =>
  w && (w.resetsAt === null || w.resetsAt > now) ? w : undefined;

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
```

In `route()` replace the sort with `if (available.length > 0) return { kind: "account", account: best(available, state, now) };`. Let `liveWindows` reuse `live` so the rule exists once.

- [ ] **Step 4: Run** `bun test shared/router.test.ts`, then `bun run check && bun run test:shared && bun run test:plugin`. Expected: all pass. In `plugin/test/pool-failover-regression.ts` change the two comments that say the pool picks by headroom ("picks by headroom" in the header, "pool picks the most headroom") to name the new rule; its assertions must stay valid unchanged.

- [ ] **Step 5: Commit** `feat: route by the weekly quota that expires fastest`.

---

### Task 2: Warm-up engine

**Files:**
- Create: `plugin/src/warm-up.ts`
- Create: `plugin/test/pool-warm-up-regression.ts`
- Modify: `shared/accounts.ts`, `shared/accounts.test.ts`, `shared/state.ts`, `plugin/src/auth-env.ts`, `service/src/auth-status.ts`, `plugin/src/executable-path.ts`, `plugin/src/pool-proxy.ts`, `plugin/src/proxy.ts`, `plugin/test/run.ts`

**Interfaces:**
- Consumes: `isAvailable` from `shared/router.ts`.
- Produces:
  - `AccountsFile.warmUp?: boolean` and `warmUpEnabled(file: AccountsFile): boolean` in `shared/accounts.ts`.
  - `AccountState.warmUpNextAt?: number` in `shared/state.ts`.
  - `envForDir(configDir)` moves from `service/src/auth-status.ts` to `plugin/src/auth-env.ts`; the service re-exports it, so its importers do not change.
  - `runCliProbe` options accept `cwd?: string`.
  - `setWarmUp(fn: WarmUp | null)`, `type WarmUp = (accounts: Account[], dataDir: string, servingId: string | undefined) => void` in `plugin/src/pool-proxy.ts`.
  - `accountsToWarm`, `parseWarmUpOutput`, `makeWarmUp`, `installWarmUp` in `plugin/src/warm-up.ts`.

- [ ] **Step 1: Setting, test first.** In `shared/accounts.test.ts` add a test in the file's existing temp-dir style: `warmUpEnabled(emptyAccounts())` is `true`; after `updateAccounts((f) => { f.warmUp = false; }, dir)` it is `false` for `readAccounts(dir)`; after a later unrelated `updateAccounts` it is still `false`. Then in `shared/accounts.ts` add `warmUp: z.boolean().optional(),` to `fileSchema` with the comment `/** Start idle accounts' 5-hour windows early. Absent = on. */` and:

```ts
export const warmUpEnabled = (file: AccountsFile): boolean => file.warmUp !== false;
```

In `shared/state.ts` add to `accountSchema`:

```ts
  /** No warm-up message to this account before then; claimed under the lock so requests do not send it twice. */
  warmUpNextAt: z.number().optional(),
```

- [ ] **Step 2: Shared helpers.** Move `envForDir` (with its comment) to `plugin/src/auth-env.ts` (import `isDefaultConfigDir` from `../../shared/paths.ts`); in `service/src/auth-status.ts` import it, use it, and `export { envForDir }`. Add `cwd?: string` to `runCliProbe`'s options and pass `cwd: options.cwd` to `spawn`.

- [ ] **Step 3: Write the failing test** `plugin/test/pool-warm-up-regression.ts`:

```ts
/**
 * Regression: a pool request starts the 5-hour window of the other idle accounts with one tiny
 * message each; it is claimed once, recorded, never blocks the request, and can be switched off.
 * Run: bun plugin/test/pool-warm-up-regression.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { updateAccounts, readAccounts } = await import("../../shared/accounts.ts");
const { readState, updateState, recordWindow, setNeedsLogin, markLimited, bindConversation } = await import("../../shared/state.ts");
const { handlePoolChat, setWarmUp } = await import("../src/pool-proxy.ts");
const { putBridge, deleteBridge } = await import("../src/bridge-pool.ts");
const { accountsToWarm, makeWarmUp, parseWarmUpOutput, WARM_UP_RETRY_MS } = await import("../src/warm-up.ts");

const H = 3600_000;
const sec = (ms: number) => Math.floor(ms / 1000);
const settle = () => new Promise((r) => setTimeout(r, 20));
const event = (five: object | undefined, extra: object = {}) =>
  JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", ...(five ? { unifiedWindows: { five_hour: five, seven_day: { utilization: 0.25, resetsAt: sec(Date.now() + 100 * H) } } } : {}), ...extra } });
const done = JSON.stringify({ type: "result", is_error: false });

const fresh = (ids: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), "pool-warm-"));
  updateAccounts((f) => {
    ids.forEach((id, i) => f.accounts.push({ id, label: id, configDir: join(dir, id), order: i, enabled: true }));
  }, dir);
  return dir;
};
const request = (session: string, tag = "pool", kind?: string) =>
  new Request("http://x/v1/chat/completions", {
    method: "POST",
    headers: { "x-claude-pool-account": tag, "x-opencode-claude-session": session, ...(kind ? { "x-opencode-claude-kind": kind } : {}) },
  });
const ok = async () => new Response("ok");

// 1. parsing: both windows, the older single-window event, a refusal, noise
{
  const now = Date.now();
  const r = parseWarmUpOutput(["not json", event({ utilization: 0.03, resetsAt: sec(now + 5 * H) }), done].join("\n"));
  assert.equal(r.ok, true);
  assert.deepEqual(r.windows.five_hour, { usedPercent: 3, resetsAt: sec(now + 5 * H) * 1000 });
  assert.equal(r.windows.seven_day?.usedPercent, 25);
  assert.equal(r.limitedUntil, null);
  const single = parseWarmUpOutput([event(undefined, { rateLimitType: "five_hour", utilization: 0.1, resetsAt: sec(now + H) }), done].join("\n"));
  assert.deepEqual(single.windows.five_hour, { usedPercent: 10, resetsAt: sec(now + H) * 1000 });
  const refused = parseWarmUpOutput([event(undefined, { status: "rejected", rateLimitType: "seven_day", resetsAt: sec(now + H) }), JSON.stringify({ type: "result", is_error: true })].join("\n"));
  assert.equal(refused.ok, false);
  assert.equal(refused.limitedUntil, sec(now + H) * 1000);
  assert.deepEqual(parseWarmUpOutput(""), { ok: false, windows: {}, limitedUntil: null });
}

// 2. selection
{
  const dir = fresh(["a00001", "a00002", "a00003", "a00004", "a00005", "a00006", "a00007"]);
  const now = Date.now();
  const st = updateState((s) => {
    recordWindow(s, "a00002", "five_hour", { usedPercent: 10, resetsAt: now + H, updatedAt: now }); // running
    recordWindow(s, "a00003", "five_hour", { usedPercent: 100, resetsAt: now - 1, updatedAt: now }); // ended
    recordWindow(s, "a00004", "seven_day", { usedPercent: 100, resetsAt: now + H, updatedAt: now }); // weekly full
    setNeedsLogin(s, "a00005", true);
    markLimited(s, "a00006", now + H);
    recordWindow(s, "a00007", "five_hour", { usedPercent: 0, resetsAt: null, updatedAt: now }); // not started
  }, dir);
  const all = readAccounts(dir).accounts;
  assert.deepEqual(accountsToWarm(all, st, now, undefined).map((a) => a.id), ["a00001", "a00003", "a00007"]);
  assert.deepEqual(accountsToWarm(all, st, now, "a00001").map((a) => a.id), ["a00003", "a00007"]);
}

try {
  // 3. a pool request warms the others once, without waiting, and records the answer
  {
    const dir = fresh(["b00001", "b00002", "b00003"]);
    const runs: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const reset = sec(Date.now() + 5 * H) * 1000;
    setWarmUp(makeWarmUp({ run: async (d) => { runs.push(d); await gate; return [event({ utilization: 0.01, resetsAt: sec(reset) }), done].join("\n"); } }));
    const res = await handlePoolChat(request("s1"), {}, ok, dir);
    assert.equal(res.status, 200, "answered while the warm-ups are still running");
    await handlePoolChat(request("s2"), {}, ok, dir); // in flight: claimed, not sent again
    assert.deepEqual(runs.sort(), [join(dir, "b00002"), join(dir, "b00003")]);
    release();
    await settle();
    const st = readState(dir).accounts;
    assert.equal(st.b00002.windows.five_hour?.resetsAt, reset);
    assert.equal(st.b00002.windows.seven_day?.usedPercent, 25);
    assert.equal(st.b00002.warmUpNextAt, reset, "not again before the window ends");
    assert.equal(st.b00001?.warmUpNextAt, undefined, "the serving account is not warmed");
  }

  // 4. failure: the request is unaffected, retried only after the pause; no reported window = five hours
  {
    const dir = fresh(["c00001", "c00002"]);
    let now = Date.now();
    let runs = 0;
    let out: string | null = null;
    setWarmUp(makeWarmUp({ now: () => now, run: async () => { runs++; if (out === null) throw new Error("boom"); return out; } }));
    assert.equal((await handlePoolChat(request("s1"), {}, ok, dir)).status, 200);
    await settle();
    await handlePoolChat(request("s1"), {}, ok, dir);
    await settle();
    assert.equal(runs, 1, "no retry inside the pause");
    now += WARM_UP_RETRY_MS + 1;
    out = done;
    await handlePoolChat(request("s1"), {}, ok, dir);
    await settle();
    assert.equal(runs, 2);
    assert.equal(readState(dir).accounts.c00002.warmUpNextAt, now + 5 * H);
  }

  // 5. switched off, or a per-account provider: nothing is sent
  {
    const dir = fresh(["d00001", "d00002"]);
    let runs = 0;
    setWarmUp(makeWarmUp({ run: async () => { runs++; return done; } }));
    await handlePoolChat(request("s1", "d00001"), {}, ok, dir);
    updateAccounts((f) => { f.warmUp = false; }, dir);
    await handlePoolChat(request("s1"), {}, ok, dir);
    await settle();
    assert.equal(runs, 0);
  }

  // 6. a turn parked on tool results also warms the others (long tool loops outlive a window)
  {
    const dir = fresh(["e00001", "e00002"]);
    const runs: string[] = [];
    setWarmUp(makeWarmUp({ run: async (d) => { runs.push(d); return done; } }));
    updateState((s) => bindConversation(s, "s-parked", "e00002", Date.now()), dir);
    putBridge({
      id: "warm-bridge", conversationKey: "s-parked", pendingTools: new Map(), reportedUsage: new Map(),
      forwardedSteering: new Set(), createdAt: Date.now(), configDir: join(dir, "e00002"),
      handle: { stream: (async function* () {})(), interrupt: async () => {}, close: () => {}, getPid: () => null },
    } as any);
    await handlePoolChat(request("s-parked"), {}, ok, dir);
    await settle();
    deleteBridge("warm-bridge");
    assert.deepEqual(runs, [join(dir, "e00001")]);
  }

  // 7. a refusal marks the account limited
  {
    const dir = fresh(["f00001", "f00002"]);
    const until = sec(Date.now() + 2 * H) * 1000;
    setWarmUp(makeWarmUp({ run: async () => [event(undefined, { status: "rejected", rateLimitType: "seven_day", resetsAt: sec(until) }), JSON.stringify({ type: "result", is_error: true })].join("\n") }));
    await handlePoolChat(request("s1"), {}, ok, dir);
    await settle();
    assert.equal(readState(dir).accounts.f00002.limitedUntil, until);
  }
} finally {
  setWarmUp(null);
}
console.log("ok — pool warm-up regression passed");
process.exit(0);
```

- [ ] **Step 4: Run** `bun plugin/test/pool-warm-up-regression.ts`. Expected: FAIL, `../src/warm-up.ts` not found.

- [ ] **Step 5: Implement** `plugin/src/warm-up.ts`:

```ts
/**
 * Warm-up: a 5-hour window starts counting at the account's first message, so an account the pool
 * reaches later also resets later. While a pool request runs, every other available account without a
 * running window gets one tiny message. Triggered by requests only; nothing runs on a timer.
 */
import { tmpdir } from "node:os";
import type { Account } from "../../shared/accounts.ts";
import { isAvailable } from "../../shared/router.ts";
import { accountState, fractionToPercent, markLimited, readState, recordWindow, updateState, type PoolState, type WindowName } from "../../shared/state.ts";
import { envForDir } from "./auth-env.js";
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

async function runClaude(configDir: string): Promise<string | null> {
  const env = envForDir(configDir);
  const bin = await resolveClaudeCli(env);
  if (!bin) return null;
  // A neutral cwd: the server's own may be a project.
  const result = await runCliProbe(bin, ARGS, { env, cwd: tmpdir(), timeoutMs: RUN_TIMEOUT_MS });
  return result.failed ? null : result.stdout;
}

export type WarmUpDeps = {
  /** Sends the message for one config dir and returns the CLI's stdout; null = it did not run. */
  run?: (configDir: string) => Promise<string | null>;
  now?: () => number;
};

async function warmOne(account: Account, dataDir: string, run: NonNullable<WarmUpDeps["run"]>, clock: () => number): Promise<void> {
  const result = parseWarmUpOutput((await run(account.configDir)) ?? "");
  const now = clock();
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
  const run = deps.run ?? runClaude;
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
```

In `plugin/src/pool-proxy.ts` (import `warmUpEnabled`):

```ts
/** Starts the 5-hour window of idle accounts; must return at once. `servingId` is the account that runs this request. */
export type WarmUp = (accounts: Account[], dataDir: string, servingId: string | undefined) => void;
let warmUp: WarmUp | null = null;
export function setWarmUp(fn: WarmUp | null): void {
  warmUp = fn;
}
```

Inside `handlePoolChat`, after the `enabled.length === 0` check:

```ts
  const warmOthers = (servingId: string | undefined) => {
    if (!warmUp || !warmUpEnabled(file)) return;
    try { warmUp(enabled, dataDir, servingId); } catch (err) {
      log.warn("[claude-pool] warm-up failed", err instanceof Error ? err.message : err);
    }
  };
```

Call it in the parked branch before `handle`, with `findByConfigDir(file, parked.configDir)?.id`, and in the loop right after `const account = choice.account;` as `if (tried.size === 0) warmOthers(account.id);` (once per request, after the usage refresh so it judges on fresh numbers).

In `plugin/src/proxy.ts` call `installWarmUp()` after `installUsageFreshener()`. In `plugin/test/run.ts` add `CLAUDE_POOL_WARM_UP: "off"` to the env and extend the comment above it.

- [ ] **Step 6: Run** `bun plugin/test/pool-warm-up-regression.ts`, then `bun run check && bun run test`. Expected: all pass.

- [ ] **Step 7: Commit** `feat: start idle accounts' 5-hour windows on a pool request`.

---

### Task 3: The setting in the service and the panel

**Files:**
- Modify: `service/src/accounts-api.ts`, `ui/shared/api.ts`, `ui/panel/ctx.ts`, `ui/panel/views.ts`, `ui/panel/index.html`, `ui/panel/test-helpers.ts`
- Test: `service/src/accounts-api.test.ts`, `ui/panel/panel.smoke.test.ts`

**Interfaces:**
- Consumes: `warmUpEnabled(file)` and `AccountsFile.warmUp` from Task 2.
- Produces: `GET /api/accounts` body gains `warmUp: boolean`; `PUT /api/settings` with `{ "warmUp": boolean }` answers `{ "warmUp": boolean }`; client method `settings(p: { warmUp: boolean })`.

- [ ] **Step 1: Service tests first**, in the file's existing style: `GET /api/accounts` has `warmUp: true` on a fresh dir; `PUT /api/settings` with `{warmUp:false}` answers 200 `{warmUp:false}`, the next GET says `false` and `readAccounts(dir).warmUp` is `false`; `{warmUp:"no"}` and `{}` answer 400 with `warmUp must be true or false`; a JSON array answers `NOT_OBJECT`. Run `bun test service/src/accounts-api.test.ts`; expected FAIL.

- [ ] **Step 2: Implement.** Add `warmUp: warmUpEnabled(file),` to the GET body and:

```ts
    "PUT /api/settings": (r) => {
      const body = bodyObject(r);
      if (!body) return NOT_OBJECT;
      const { warmUp } = body;
      if (typeof warmUp !== "boolean") return bad("warmUp must be true or false");
      return { status: 200, body: { warmUp: warmUpEnabled(updateAccounts((f) => { f.warmUp = warmUp; }, dataDir)) } };
    },
```

Run the test again; expected PASS.

- [ ] **Step 3: Panel test first.** `FakeService` gets `warmUp = true`, returns it in the list and handles `PUT /api/settings` by storing `body.warmUp`. In `panel.smoke.test.ts`: with one account, the panel shows "Start 5-hour windows early" with its switch on; toggling it sends exactly one `PUT /api/settings` with `{ warmUp: false }` and the switch is off afterwards; with no accounts the setting is not shown. Find the switch the way the file already finds "In pool" switches. Run `bun test ui`; expected FAIL.

- [ ] **Step 4: Implement.** Client: `settings: (p: { warmUp: boolean }) => call<{ warmUp: boolean }>(host, "PUT", "/api/settings", p),`; add `warmUp: boolean` to the list answer type and `ListData`. In `renderList`, after the accounts list and only when there are accounts, a quiet settings block: a `mountSwitch` labelled `Start 5-hour windows early`, and under it a `muted small hint` paragraph:

> When you send a Claude Pool message, accounts with no 5-hour window running get one tiny Haiku message, so their windows reset sooner. It adds no weekly quota.

Match the panel's existing look (spacing, radius, hairlines, variables in `ui/panel/index.html`); add only the CSS it needs. It must read well at narrow panel widths. Run `bun test ui`; expected PASS.

- [ ] **Step 5: Run** `bun run check && bun run test:shared`. Expected: all pass. Commit `feat: warm-up switch in the panel`.

---

### Task 4: Documentation, bundles and release 0.6.0

**Files:**
- Modify: `ui/panel/help.ts`, `README.md`, `CHANGELOG.md`, `docs/e2e-checklist.md`, `package.json`, the committed bundles
- Test: `ui/panel/panel.smoke.test.ts` (only if it asserts changed FAQ text)

**Interfaces:** Consumes the behavior of Tasks 1 to 3; produces no code interfaces.

- [ ] **Step 1: FAQ (`ui/panel/help.ts`).**
  - "Which account does a new chat start on?": keep the first and last paragraph; replace the middle one with these two:
    - "Among the available accounts, a new chat gets the one whose weekly allowance is expiring fastest: the share left divided by the hours until its weekly reset. What is unused at the reset is lost, so 30% left with a day to go is used before 40% left with six days to go."
    - "When two accounts are about equal (within 10%), the one whose 5-hour window resets sooner wins, then the one with more 5-hour room, then the one higher in the list (reorder with Move up / Move down in the account’s ⋯ menu)."
  - "When does a running chat move to another account?": append to its first paragraph: " The next account is chosen by the same rule as for a new chat."
  - New item right after it, "What does “Start 5-hour windows early” do?":
    - "An account's 5-hour window starts at its first message and resets five hours later. If the pool only reached your second account after two hours, it would also reset two hours later."
    - "So when you send a Claude Pool message, every other available account with no 5-hour window running gets one tiny Haiku message (under 1,000 tokens), without delaying yours. It is sent only when you use the pool, never on a timer, and at most once per window; a failed one is retried after 10 minutes at the earliest."
    - "It adds no weekly allowance; it only makes the 5-hour resets come sooner. It is on by default and can be switched off under the account list."
  - "Where do the usage numbers come from…": it says nothing polls in the background; that stays true, leave it.
  - "Is this safe for my login?": append to the paragraph about Anthropic's terms: " “Start 5-hour windows early” sends an automatic message from each idle account, which makes using several accounts easier to notice; switch it off if you prefer."
- [ ] **Step 2: README.** In "How the pool behaves" replace the "most headroom" bullet with the new order (same rule and tie-breaks as the FAQ, with the retry sentence kept), and add a warm-up bullet covering trigger, size, default, the switch, no weekly gain and that per-account providers never trigger it. Mention the switch under "Other panel actions". In "Use at your own risk" add that the warm-up sends automatic messages from every idle account and can be switched off. In "How it works" keep "nothing polls" and add that the warm-up runs `claude -p` from the plugin, only during a pool request. Status line: `0.6.0`.
- [ ] **Step 3: CHANGELOG** `## 0.6.0` on top: the new order and why; the warm-up (on by default, how to switch it off, cost, `warmUp` in `accounts.json`); FAQ and README updated; "Restart OpenChamber to load the updated plugin."
- [ ] **Step 4: e2e checklist.** Add **A21** (the switch is on by default, survives Refresh, can be turned off), **C7** (with an account that shows no 5-hour reset time, send a `Claude Pool` message: within about 10 s after Refresh that account shows a 5-hour reset about 5 h away) and **C8** ("Next for new chats" is the account with the highest weekly % left per hour to its weekly reset). Extend the ranges in the Results table and E1.
- [ ] **Step 5: Release.** `package.json` version `0.6.0`; `bun run build`; then `bun run check && bun run test && bun run check:bundles && bunx openchamber-guest-check .`. Expected: all pass. `grep -rn headroom README.md ui/panel/help.ts shared plugin/src service/src` finds nothing.
- [ ] **Step 6: Commit** `docs: document the new order and warm-up; release 0.6.0` (docs, version and bundles).
