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
const { setAuthStatusProbe } = await import("../src/detect.ts");
const { defaultConfigDir } = await import("../../shared/paths.ts");
const { accountsToWarm, claudeRunner, makeWarmUp, parseWarmUpOutput, WARM_UP_RETRY_MS } = await import("../src/warm-up.ts");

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
  // 8. a turn retried after a 429 calls the hook once
  {
    const dir = fresh(["9a0001", "9a0002"]);
    let calls = 0;
    let turns = 0;
    setWarmUp(() => { calls++; });
    const limited = async () =>
      ++turns === 1 ? Response.json({ error: { code: "claude_session_limit", retry_after: 60 } }, { status: 429 }) : new Response("ok");
    assert.equal((await handlePoolChat(request("s1"), {}, limited, dir)).status, 200);
    assert.equal(turns, 2);
    assert.equal(calls, 1);
  }

  // 9. a hook that throws does not fail the request
  {
    const dir = fresh(["9b0001", "9b0002"]);
    setWarmUp(() => { throw new Error("boom"); });
    assert.equal((await handlePoolChat(request("s1"), {}, ok, dir)).status, 200);
  }

  // 10. an account removed while its warm-up runs leaves no state behind
  {
    const dir = fresh(["9c0001", "9c0002"]);
    setWarmUp(makeWarmUp({ run: async () => {
      updateAccounts((f) => { f.accounts = f.accounts.filter((a) => a.id !== "9c0002"); }, dir);
      updateState((s) => { delete s.accounts["9c0002"]; }, dir);
      return [event({ utilization: 0.01, resetsAt: sec(Date.now() + 5 * H) }), done].join("\n");
    } }));
    await handlePoolChat(request("s1"), {}, ok, dir);
    await settle();
    assert.equal(readState(dir).accounts["9c0002"], undefined);
  }

  // 11. the runner refuses what a normal turn refuses (API key, cloud provider) and sends nothing
  {
    const sent: unknown[] = [];
    const checked: Array<string | undefined> = [];
    const run = claudeRunner({
      resolve: async () => "claude-fake",
      probe: async (_bin, args) => { sent.push(args); return { failed: false, stdout: done } as any; },
    });
    const dir = join(tmpdir(), "pool-warm-auth");
    for (const detail of ["api-key-only", "third-party-provider"]) {
      setAuthStatusProbe((d) => { checked.push(d); return { loggedIn: false, detail }; });
      assert.equal(await run(dir), null);
    }
    assert.equal(sent.length, 0);
    setAuthStatusProbe((d) => { checked.push(d); return { loggedIn: true, detail: "auth-status-oauth" }; });
    assert.equal(await run(dir), done);
    assert.equal(await run(defaultConfigDir()), done);
    assert.equal(sent.length, 2);
    assert.deepEqual(checked, [dir, dir, dir, undefined], "the default dir is checked like a turn on it: without a config dir");
    setAuthStatusProbe(null);
  }
} finally {
  setWarmUp(null);
}
console.log("ok — pool warm-up regression passed");
process.exit(0);
