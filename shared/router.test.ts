import { describe, expect, it } from "bun:test";
import type { Account } from "./accounts.ts";
import { emptyState, markLimited, recordWindow, setNeedsLogin } from "./state.ts";
import { isAvailable, nextAvailableAt, route, weeklyUrgency } from "./router.ts";

const acc = (id: string, order: number, enabled = true): Account => ({ id, label: id, configDir: `/${id}`, order, enabled });
const A = acc("aaaaaa", 0), B = acc("bbbbbb", 1), C = acc("cccccc", 2);
const NOW = 1_000_000;
const win = (pct: number, resetsAt: number | null = NOW + 3600_000) => ({ usedPercent: pct, resetsAt, updatedAt: NOW });

describe("router", () => {
  it("availability honours enabled, needsLogin, limitedUntil and full windows", () => {
    const s = emptyState();
    expect(isAvailable(A, s.accounts.aaaaaa, NOW)).toBe(true);
    expect(isAvailable(acc("dddddd", 3, false), undefined, NOW)).toBe(false);
    setNeedsLogin(s, "aaaaaa", true);
    expect(isAvailable(A, s.accounts.aaaaaa, NOW)).toBe(false);
    setNeedsLogin(s, "aaaaaa", false);
    markLimited(s, "aaaaaa", NOW + 10);
    expect(isAvailable(A, s.accounts.aaaaaa, NOW)).toBe(false);
    expect(isAvailable(A, s.accounts.aaaaaa, NOW + 11)).toBe(true);
    recordWindow(s, "bbbbbb", "seven_day", win(99));
    expect(isAvailable(B, s.accounts.bbbbbb, NOW)).toBe(true);
    recordWindow(s, "bbbbbb", "seven_day", win(100));
    expect(isAvailable(B, s.accounts.bbbbbb, NOW)).toBe(false);
  });

  it("a window whose reset passed counts as empty", () => {
    const s = emptyState();
    recordWindow(s, "aaaaaa", "five_hour", win(99, NOW - 1));
    expect(isAvailable(A, s.accounts.aaaaaa, NOW)).toBe(true);
  });

  it("keeps the conversation's current account while it is available", () => {
    const s = emptyState();
    recordWindow(s, "bbbbbb", "five_hour", win(80));
    const r = route({ accounts: [A, B], state: s, now: NOW, current: "bbbbbb" });
    expect(r.kind === "account" && r.account.id).toBe("bbbbbb");
  });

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

  it("skips excluded and unavailable accounts and moves off a full current one", () => {
    const s = emptyState();
    recordWindow(s, "aaaaaa", "five_hour", win(100));
    const r = route({ accounts: [A, B], state: s, now: NOW, current: "aaaaaa", exclude: new Set(["cccccc"]) });
    expect(r.kind === "account" && r.account.id).toBe("bbbbbb");
  });

  it("none available returns the earliest moment one frees up", () => {
    const s = emptyState();
    markLimited(s, "aaaaaa", NOW + 500);
    recordWindow(s, "bbbbbb", "five_hour", win(100, NOW + 200));
    expect(nextAvailableAt(B, s.accounts.bbbbbb, NOW)).toBe(NOW + 200);
    expect(route({ accounts: [A, B], state: s, now: NOW })).toEqual({ kind: "none", retryAt: NOW + 200 });
  });

  it("none with only logged-out accounts has no retry time", () => {
    const s = emptyState();
    setNeedsLogin(s, "aaaaaa", true);
    expect(route({ accounts: [A], state: s, now: NOW })).toEqual({ kind: "none", retryAt: null });
  });
});
