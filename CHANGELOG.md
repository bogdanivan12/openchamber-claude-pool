# Changelog

## 0.6.0

- New order for picking an account (new chats and moves): the one whose weekly allowance is expiring fastest (share left divided by the hours until the weekly reset), because what is unused at the reset is lost. Accounts within 10% of each other are settled by the sooner 5-hour reset (within 10 minutes counts as the same), then more 5-hour room, then the list order. Before, the account with the most room left was picked.
- Start 5-hour windows early (on by default): while a `Claude Pool` request runs, every other available account with no 5-hour window running gets one tiny Haiku message (under 1,000 tokens), so its window resets sooner. It adds no weekly allowance, is never sent on a timer and never from the per-account providers. Switch it off under the account list, or set `warmUp` to `false` in `accounts.json`. These automatic messages make using several accounts easier to notice.
- A chat that has to move (its account is full, limited, signed out or out of the pool) is now routed on fresh usage of every account, like a new chat.
- Signing in again clears the account's warm-up wait, and warm-up skips logins that normal turns refuse (API key, Bedrock, Vertex).
- Settings in `accounts.json` that this version does not know are now kept when it writes the file. Versions up to 0.5.0 drop the `warmUp` setting when they write it, so check the switch after using an older version.
- FAQ and README updated to match.
- Restart OpenChamber to load the updated plugin.

## 0.5.0

- Opus 5.6 and Sonnet 5.6 are in the model catalog. They show up as soon as the CLI reports them; before that (first start, signed out) they are in the built-in fallback list, with their full 1M window. Restart OpenChamber to load the updated plugin.

## 0.4.0

- The switch threshold is gone: the pool uses every account up to its real limit (100% of the 5-hour or weekly window). The "Switching" section and `PUT /api/settings` are removed. `accounts.json` keeps a `threshold` field fixed at 100 so 0.3.x and older can still read it.
- Fresh usage before routing: a `Claude Pool` request re-reads usage older than 2 minutes before it picks an account (every account on a new conversation, accounts at 85% or more on a running one). It waits at most 1.5 s; a slower read is saved for the next request. A 429 from the usage endpoint now pauses reads in both the service and the plugin (kept in `state.json`). Restart OpenChamber to load the updated plugin.
- How it works FAQ updated to match.
- Text that wraps onto several lines (the FAQ intro and answers, banners, empty states, the widget's error lines) is justified, with automatic hyphenation to keep the gaps small.

## 0.3.0

- Panel redesign: a header with a one-line pool summary (how many accounts are available and where a new chat goes); all accounts on one surface split by hairlines instead of separate cards; per account a status dot, the badge next to the name, the "In pool" switch and a "⋯" menu (Rename, Move up, Move down, Remove); 5-hour and weekly usage one under the other (like the Work Status widget), each with its reset time beside the label, neutral until 70%, then warning and error; "Sign in again" takes the badge's place on a signed-out account; a "Switching" section for the threshold; skeleton rows while loading.
- Work Status widget polished (same labels, clock-style resets and 50% / 80% tones as the built-in Usage block): a thin bar under every window, hairlines between accounts, the ↻ button moved to a footer with the time of the last update so it no longer overlaps the first account, skeleton rows while loading.
- New **How it works** button in the panel: a FAQ explaining how an account is chosen, when a chat moves and what happens to its history, what happens when every account is at its limit, what the labels and the threshold mean, where the numbers come from, and basic troubleshooting.

## 0.2.3

- Fix: "Bun is not defined" when OpenChamber's built-in OpenCode (which runs on Node, not Bun) starts the plugin's proxy. The proxy now uses `Bun.serve` under Bun and a `node:http` server otherwise. Restart OpenChamber to load the updated plugin.

## 0.2.2

- A response that is still streaming keeps its account green: the proxy renews the conversation's activity every 10 s while the body is open and once more when it ends (the 5-minute window then starts). Cancelling or finishing the stream stops the heartbeat. Restart OpenChamber to load the updated plugin.

## 0.2.1

- Fix: the pool state keeps fields it does not know. An older service or plugin process rewriting `state.json` used to drop the new conversation activity, so busy accounts flickered back to grey. Restart OpenChamber after updating so every process runs the same version.

## 0.2.0

- Real usage in the panel and Work Status: the account list now refreshes 5h and 7d usage (at most every 45 s) instead of showing an empty stored state.
- Work Status section restyled like the built-in Usage block: label with reset time on the left, used share on the right, with the same tone rules (50% warning, 80% error) and theme variables.
- A colored dot per account: green = has active conversations (with a chat count), hollow grey = available, red = unavailable (limit reached, limited or sign-in needed). "Next for new chats" marks where the router sends new conversations. The widget refreshes itself every 30 s.
- The proxy records conversation activity (at most every 15 s per conversation); a conversation counts as active for 5 minutes after its last request. Restart OpenChamber to load the updated plugin.
- Tests no longer assume POSIX paths; CI passes on Windows again.

## 0.1.0

- `claude-pool` provider: failover across enabled accounts. A conversation sticks to its account until it passes the threshold (default 90% of the 5h or 7d window) or hits a limit, then moves to the account with the most headroom.
- One `claude-pool-<id>` provider per account, shown as "Claude · name".
- Failover retries a turn on the next account when no output was streamed yet, and copies the Claude session transcript to the new account's folder. When every account is at its limit the proxy answers 429 with the earliest reset.
- Claude Pool panel: in-app sign-in, import of existing `~/.claude*` logins, rename, reorder, enable or disable, safe removal, threshold setting, duplicate and changed-account warnings.
- Usage card with the pool's current account windows on top and a group per account.
- Work Status section with a 5h bar per account.
- Committed bundles with a freshness check; CI on macOS and Windows.
- Hardening after review: a Keychain denial or other credential read error no longer marks an account as signed out; `claude` is found in homebrew, nvm, volta, bun and npm-global locations; the default account never inherits the server's `CLAUDE_CONFIG_DIR`; rate-limit resets no longer leak across windows; transient file errors no longer empty the account list; directory comparison is case-insensitive on Windows; CI runs a portable plugin test subset on Windows.
