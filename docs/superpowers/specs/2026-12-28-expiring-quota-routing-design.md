# Expiring-quota routing and 5-hour warm-up

Date: 2026-12-28. Status: approved by the user in conversation. Target release: 0.6.0.

## Goal

Use as much as possible of every account's allowance. Unused weekly quota is lost at the account's
fixed weekly reset, and a 5-hour window only starts counting at the account's first message.

## 1. Account order

Applies when the pool has to pick (new chat, or the current account became unavailable). A running chat
stays on its account while that account is available: moving means a cold prompt cache.

Among available accounts (unchanged `isAvailable`), in this order:

1. **Most weekly quota expiring per hour**: `weekly % left / hours until the weekly reset`. Hours are
   floored at 1. A window with no known reset, a reset in the past, or no data counts as a full week (168 h)
   away; with a past reset or no data it also counts as 100% left. Accounts within 10% of the highest value
   are considered equal.
2. Among those, the 5-hour window that **resets soonest**. An account with no running 5-hour window counts
   as resetting in 5 h. Within 10 minutes of the soonest counts as equal.
3. Among those, the most room in the 5-hour window.
4. The order of the list.

Steps 1 and 2 keep a group and pass it on; they are never a pairwise "close enough" comparison, which would
not be transitive.

## 2. Warm-up

When a Claude Pool request runs, every other available account with no running 5-hour window gets one tiny
Haiku message, so its window starts now and resets sooner.

- Event-driven only: a pool request triggers it. No timers, no polling, no daemon.
- Fire and forget: it never delays or fails the user's request.
- The account serving the request is excluded; the request itself starts that window.
- Skipped: accounts that are off, signed out, limited, or full in a live window.
- One attempt per account per 10 minutes, claimed in `state.json` under the lock, so parallel requests and
  processes do not duplicate it. After a success, not again until the 5-hour reset the answer reports (or
  5 h when it reports none, which also covers plans without a 5-hour limit).
- The answer's rate-limit event carries both windows; they are recorded in `state.json`.
- **On by default.** Setting `warmUp` in `accounts.json` (absent = on), a switch in the panel.
- Per-account providers (`Claude · name`) never trigger it.

Measured with Claude Code 2.1.357: about 720 input tokens, 2 s, USD 0.000145 at list price.

## 3. Documentation

README, the in-app "How it works" FAQ, the e2e checklist and CHANGELOG describe the new order and the
warm-up, including that it adds no weekly quota and that it sends automatic messages from every account,
next to the existing suspension warning.
