# ⛏ Purple Pickaxe CLI

**Mine Twitch & Kick drops from your terminal — no browser required.**

Purple Pickaxe watches streams for you through the platforms' own APIs and claims drop rewards automatically. It runs headless (no Chrome window for Twitch mining), tracks progress per reward, fails over between channels, and shows everything in a live dual-service dashboard.

![purple-pickaxe-cli dashboard](docs/screenshot.png)

## Features

- **Twitch + Kick, concurrently** — one watch slot per account per service; the CLI tracks both independently and runs them side by side in a split dashboard.
- **Game mode** — point it at a game (`--game rust`) and it indexes every drop campaign for that game, picks the best eligible live channel, watches it, and auto-fails over when a stream goes offline or switches category.
- **API-only Twitch mining** — HLS playlist + chunk HEAD requests keep watch-time accruing without a browser open.
- **Tabless Kick mining** — connects to Kick's viewer WebSocket directly (handshake / ping / watch-tracking events), no browser needed.
- **Auto-claim with cooldowns** — detects ready-to-claim rewards, claims them, and respects per-reward cooldowns. Surfaces "link required" rewards with the exact account-link URL instead of retry-looping.
- **Reward catalog** — `--catalog` prints everything you own vs. everything missing for a game.
- **Stale-lock safe** — a PID lock file prevents double-miners, and stale locks (reused PIDs) are verified before blocking.
- **JSON output** — `--oneshot --json` for scripting and integrations.

## Install

```bash
git clone https://github.com/R0U5/purple-pickaxe-cli.git
cd purple-pickaxe-cli
npm install
```

Requires **Node.js 18+**. The only dependency is `ws`.

## Quick start

```bash
# Twitch: one-time browser login (saves your auth token locally)
node index.js --login

# Mine every Rust drop on Twitch
node index.js --twitch --game rust

# Link your Kick account (headless cookie scrape)
node index.js --kick --kick-login

# Mine Rust drops on Kick
node index.js --kick --game rust

# Both services at once (split dashboard)
node index.js --twitch --kick --game rust
```

Tokens are stored in `.purple-pickaxe/` (gitignored) and are never printed to the console.

## Usage

```
node index.js [options]

SERVICE FLAGS
  --twitch            mine Twitch (default when no service flag is given)
  --kick              mine Kick
  --twitch --kick     mine both services concurrently (split dashboard)

OPTIONS
  --game, -g <name>   mine a whole game: index campaigns, watch the best
                      eligible live channel, switch as drops/streams change
  -c, --channel <n>   specific channel/login (Twitch). Comma-separated ok
  --oneshot           run a single scan/pick/claim pass and print the dashboard
  --catalog           print the collected-vs-missing reward catalog and exit
  --json              machine-readable output (includes per-item "service")
  --token <t>         save a Twitch auth-token cookie value
  --kick-login        Kick cookie-scrape login (opens Chrome) and save token
  --kick-token <t>    save a Kick session token (Bearer) for progress/claim
  --login             one-time Twitch browser login
  --debug             verbose internals
```

## How it works

| Service | Watch mechanism | Auth | Claim |
|---------|----------------|------|-------|
| Twitch  | HLS playlist + chunk HEADs (API-only, no browser) | web auth-token cookie or TV/Android token | via GraphQL mutations |
| Kick    | viewer WebSocket (`websockets.kick.com`): handshake every 15s, ping every 30s, watch-tracking events | session token (Bearer) | `web.kick.com/api/v1/drops/claim` |

- Progress is polled every ~60s and mapped to `minutes = round(progress × required_units)`.
- Watch targets refresh every 60s; reconnect backoff ramps 5s → 120s and resets after 60s of stable connection.
- Kick claims enforce a 10-minute per-reward cooldown; suppressed rewards (account-link required) are surfaced once with their `connect_url` instead of being retried.

## Notes & limits

- Twitch and Kick each credit **one watch session per account** at a time; both services can run concurrently since their state is tracked separately.
- Kick watch accrual requires the WebSocket session to stay connected; `--oneshot` reports discovery/progress only.
- Progress and claim endpoints require a valid session token — if auth is rejected, re-run the login flow.
- Some campaign rewards require linking a game/publisher account; until linked, claims are suppressed and the CLI shows the link URL.

## Project layout

```
index.js            the entire CLI (single file, CommonJS)
probe-*.mjs         small GraphQL probe scripts used during development
package.json        metadata + ws dependency
.purple-pickaxe/    runtime data (tokens, logs, PID lock) — gitignored
```

## Disclaimer

This tool automates watching streams you would watch anyway, using the platforms' own public endpoints and your own account credentials. Use it at your own risk and in accordance with each platform's terms of service. The authors are not affiliated with Twitch, Kick, or any game publisher.

## License

[MIT](LICENSE)
