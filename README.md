# PoolHop — Solana Liquidity Migration Atlas

I built PoolHop because screeners only tell half the story. They show a
token's price and its biggest pool. They don't tell you where the liquidity
went, or when it moved.

Solana tokens don't keep their liquidity in one place. They graduate from
launchpads, open new pools on other DEXes, or end up stuck in dead pools
nobody trades. PoolHop tracks those moves with CoinGecko's onchain data and
shows them as a dated feed: what moved, from where to where, and how much.
Each token also gets a page with its pools across DEXes and a health score
for its liquidity, plus shareable cards people can post on X.

**Live demo:** https://poolhop-production.up.railway.app · **Demo video:** https://youtu.be/uxxHJU8zB9s

**Status (10 Dec 2026):** live. The complimentary CoinGecko key was issued
and verified the same day (plan "Other", 500 requests/minute, 500,000
monthly credits; Solana new/trending/top pools, categories, token
pools/info/data, liquidity events and pool OHLCV all returned HTTP 200).
Snapshots are being captured (top + trending + new pools, five pages each,
deduped; the first capture, on 10 Dec 2026 at 11:38 WAT, had 288 pools
across 14 DEXes/launchpads). The Migration Feed detected its first real
move minutes later, when a token opened a pumpswap pool after pump-fun.
Token Trail, the boards, the digest, the flow diagram and the share cards
all run on that dated, real data. Without a key or captures, every data
view shows a waiting state instead. More on that below.

## Views

- **Migration Feed** — a dated feed of detected liquidity moves:
  graduations, new pools for known tokens, and large add/remove events.
  Each one is labelled "detected", links to its evidence, and the
  thresholds behind it are published in the Methodology view.
- **Token Trail** — paste a Solana token address and see its pools across
  DEXes in the order they were created, a price chart for the top pool
  (1-minute, 1-hour or 1-day candles with volume, hover for the exact
  numbers), how holders are spread and whether their count grew or shrank
  over 7 days, the safety flags, and a Liquidity Health Score from 0 to
  100. Every part of the score is shown with the numbers behind it. If an
  input is missing, that part says "no data" and the score is labelled
  partial. PoolHop does not quietly fill in a guess.
- **DEX Share Board** — each Solana DEX and launchpad's share of tracked
  long-tail reserve, plus migration wins and losses over 24h and 7d,
  worked out from timestamped snapshots. Pools with an unknown reserve are
  left out of the shares and counted separately, never treated as $0. When
  a window change uses an older snapshot than the full period, the board
  says so and gives the date it actually used.
- **Zombie Liquidity** — how much classified tracked reserve sits in pools
  that barely trade: 24h volume of $100 or less *and* 5 or fewer
  transactions in 24h. It is split by DEX, and the definition sits next to
  the number. Pools missing volume or transaction data are unclassified
  and reported separately. Pools under 24h old are too young to classify.
- **Today in Liquidity digest + DEX-to-DEX flow** — tracked reserve, zombie
  share, detected moves and new pools, with sparklines from the snapshot
  history. There is also a flow diagram showing where liquidity moved
  between DEXes (only events with a detected route are drawn), a
  fragmentation leaderboard based on effective pool count per token, and a
  graduation watch of launchpad pools by reserve. All of it comes from the
  same dated snapshots, and the empty states stay honest until real events
  exist.
- **Share Cards** — one click makes a dated 1200×630 PNG in the browser: a
  migration event, a Liquidity Health Score, or the daily recap. The
  CoinGecko credit and as-of time are printed on the card. Cards only come
  from real detected events and real scores. There is no placeholder card.
  The server also serves the recap as an OG image at `/og.svg`, and the DEX
  board downloads as CSV.
- **One identity** — the page and the share cards share the same logo
  mark, two-tone wordmark, and typography (subsetted Noto Sans Display
  Bold + Noto Sans Mono, SIL Open Font License 1.1, embedded as base64
  data URIs in the stylesheet and card SVG — no font CDN, so a cloned copy renders identically
  offline).
- **Methodology** — the detector thresholds, the scoring formula, how the
  board and zombie numbers are defined, and the rules PoolHop follows for
  honest data.

## Run it locally

You need Node 20 or newer. There is nothing to install.

```bash
npm start              # http://localhost:4173 — no install step, no key needed to run
npm test               # unit tests (detector, health, snapshots, boards, share cards, transforms, insights, OHLCV)
npm run capture        # capture one live snapshot (needs COINGECKO_API_KEY in env or .env)
```

To connect live data, copy `.env.example` to `.env` and put your own
CoinGecko API key in it (`COINGECKO_API_KEY=...`). The server loads `.env`
at startup, and real environment variables take precedence. `.env` is
gitignored. Never commit it.

Without a key, the app still runs and every data view shows a "waiting for
live data" state. PoolHop never shows sample numbers as if they were real.
The Migration Feed, DEX Share Board, Zombie Liquidity and Share Cards read
from local timestamped snapshots under `data/snapshots/` once captures
exist. Those snapshots are append-only and gitignored.

One stack note, since it is a deliberate choice: this is a zero-dependency
Node (ESM) server with a plain frontend, so a judge can clone it and run
it with one command and no install step. The server is also the security
boundary. The API key only ever exists in the server process.

## Deploy on Railway

PoolHop runs on Railway's free/trial tier with no code changes. The
`railway.toml` in this repo pins the start command and the `/healthz`
healthcheck. The rest is dashboard setup, done once:

1. Create a Railway account with GitHub, then **New Project → Deploy from
   GitHub repo** and pick this repo. Railway builds it with Railpack and
   runs `npm start`. It assigns `PORT` itself — do not set `PORT`.
2. Open the service's **Variables** tab and add the variables from the
   table below. Paste your own CoinGecko key there. It lives only in
   Railway's variables and the server process, never in this repo.
3. Add a **volume** to the service and mount it at `/data`. Snapshots
   are the product's memory, so they must live on the volume, not the
   container disk (which is wiped on redeploy). `POOLHOP_DATA_DIR`
   points the app at `/data/snapshots` on that volume.
4. In **Settings → Networking**, generate a public domain. That URL is
   the live demo link.
5. Check `https://<your-domain>/healthz`. It should answer
   `{"ok":true,...}` with the snapshot count. On first boot the server
   captures a snapshot straight away, then every 15 minutes.

Captures run inside the web process on purpose. A Railway volume
attaches to one service only, so a separate cron service could not
write to the web service's volume. With
`POOLHOP_CAPTURE_INTERVAL_MINUTES=15` the server captures when the
latest snapshot is at least 15 minutes old, which also means restarts
and redeploys never create duplicates. If you would rather run captures
as a Railway cron service anyway (for example against a database later),
the setup is: a second service from this repo, start command
`npm run capture`, cron schedule `*/15 * * * *`, restart policy
`NEVER`, and the same variables — but it cannot share this volume, so
it is not how the demo runs.

Between full captures, a quick scan of new and trending pools runs
every 2 minutes (4 API credits a scan), so a graduation or a new pool
usually shows in the feed within about 2 minutes instead of waiting
for the next full capture. Quick scans are not snapshots: they never
enter the snapshot folder, and the boards keep using full captures
only. A move found by a quick scan is marked "quick scan" and the next
full capture confirms it; the same move never shows twice. The server
pushes each update to open pages the moment it lands
(Server-Sent Events at `/api/stream`), with slow polling as a fallback.
The server counts the API credits it spends; at 70% of the budget the
quick scan slows to every 5 minutes, at 85% it pauses. Full captures
keep running either way. Set `POOLHOP_LIVE_UPDATES=0` to turn quick
scans and push off completely.

Seeding old snapshots onto the volume is optional. The simplest safe
option is to skip it: the server captures a fresh snapshot on first
boot and the feed builds history from there, while the local captures
stay as the archive. If you do want the history moved, upload the
snapshot JSON files into `/data/snapshots/` with the Railway CLI
(`railway volume files upload`) after the first deploy, then restart
the service. Never commit snapshot files to git to seed them.

| Variable | Needed | What it does |
| --- | --- | --- |
| `COINGECKO_API_KEY` | Yes | Your CoinGecko API key. Server-side only. |
| `POOLHOP_DATA_DIR` | On Railway | Snapshot folder on the volume: `/data/snapshots`. Local default is `data/snapshots/`. |
| `POOLHOP_CAPTURE_INTERVAL_MINUTES` | On Railway | Capture schedule in minutes: `15`. Unset means no scheduled captures. |
| `PORT` | No | Railway assigns it. Local default is `4173`. |
| `POOLHOP_CAPTURE_PAGES` | No | Pool pages per cohort per capture. Default `5`. |
| `POOLHOP_CAPTURE_LIQ_POOLS` | No | Pools checked for liquidity events per capture. Default `12`. |
| `POOLHOP_LIVE_UPDATES` | No | Quick scans + push updates. On by default when captures are scheduled; set `0` to switch both off and go back to 15-minute captures with page polling. |
| `POOLHOP_FAST_SCAN_MINUTES` | No | Quick-scan interval in minutes. Default `2`. |
| `POOLHOP_CREDIT_BUDGET` | No | API credit budget the guardrail watches. Default `500000`. |

## How CoinGecko API is used

CoinGecko's onchain data is the core of PoolHop. There is no other market
data source. A server-side proxy (`server/index.mjs`) holds
`COINGECKO_API_KEY` from the environment or a local `.env`. The key never
reaches the browser and is never committed; `.env.example` holds a
placeholder only. The proxy whitelists the routes the frontend may call.
These endpoints were verified live on 10 Dec 2026 against the
complimentary key, and all returned HTTP 200:

- `GET /onchain/networks/solana/pools`, `.../trending_pools`,
  `.../new_pools` (five pages each, deduped by pool address) — captured as
  timestamped, append-only snapshots by `npm run capture`. The migration
  detector compares consecutive snapshots. The field mapping (reserve, 24h
  volume, transactions, FDV, pool creation, DEX/base/quote relationships)
  was checked against real responses. Fields the API does not return stay
  null.
- `GET /onchain/networks/solana/tokens/{address}/pools` — a token's pools
  across DEXes, which is the trail. Served, transformed, at
  `/api/trail/{address}`.
- `GET /onchain/networks/solana/tokens/{address}/info` — GT score and its
  breakdown, holders and how they are distributed, mint/freeze authority,
  honeypot flag, developer holding, launchpad graduation and the migrated
  destination pool.
- `GET /onchain/networks/solana/tokens/{address}` — price, FDV, volume.
  One thing I found while wiring this up: its `total_reserve_in_usd` can be
  smaller than the top pool's reserve, so PoolHop's denominators use the
  sum of the pools actually shown.
- `GET /onchain/networks/solana/pools/{pool}/liquidity_events` — add/remove
  liquidity evidence for large-move detection. CoinGecko only tracks this
  for some DEXes. Pumpswap returns events; several major AMMs return HTTP
  400 "not tracked for this network or DEX". Capture skips those DEXes and
  prints a warning.
- `GET /onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}` — the
  Token Trail price chart for the token's top pool. Minute, hour and day
  candles all returned HTTP 200 on 10 Dec 2026, with USD volume per
  candle. Served, transformed, at `/api/pool/{pool}/ohlcv`, with the
  timeframe checked against a fixed list. It is price context for the
  liquidity story, not a trading signal.
- `GET /onchain/networks/solana/tokens/{address}/holders_chart?days=7` —
  verified live on 10 Dec 2026 (HTTP 200, holder counts roughly every 15
  minutes). The first and last counts in the series give the 7-day holder
  trend, which feeds the holder-structure part of the health score. With
  it, a token with every other input present gets a full score instead of
  a partial one. If the series is missing or too thin, the trend stays
  marked missing and the score keeps its partial label.

Responses are cached on the server. If an endpoint is rate-limited or
blocked by plan tier, only its own panel goes down, with the reason shown,
and the other panels stay live. Stale snapshots are bannered with their
as-of time. Every data view carries "Data: CoinGecko API" with an as-of
timestamp. The snapshot views are served locally at `/api/feed` and
`/api/boards`. With no captures yet, they report a waiting status instead
of sample data.

## How Solana is used

Solana is the product here, not a filter on some other dataset. PoolHop
tracks liquidity moving between Solana DEXes and launchpads (Raydium,
Meteora, Orca, Pump.fun, and the rest) using CoinGecko's Solana onchain
data (`network=solana`): pool reserves, launchpad graduation and
migrated-pool fields, liquidity events, holder distribution, and authority
flags. Every detected event links to the pool addresses involved, so anyone
can check it on a Solana explorer. There is no wallet connection, no
trading and no signals. It is read-only analytics on Solana onchain state.

## Built during the hackathon — separation note

PoolHop was built from **10 December 2026** for the Long Tail hackathon.
It is a new, separate build, not a reskin of my earlier projects. Token
Launch Radar estimates expected value for *pre-launch* protocols. The CMC
momentum screener ranks *price momentum*. PoolHop is about something else:
the migration event itself, and a launched Solana token's liquidity trail
across DEXes, rebuilt from CoinGecko onchain snapshots. Different data,
different question.

## Honest data rules

- No fabricated or sample market data shown as real. That would be
  disqualifying, and it is also against the point of the tool. Test
  fixtures live only under `test/` and are never rendered.
- Detected events are labelled "detected". The thresholds are published in
  the Methodology view, and every event links to its evidence.
- Partial health scores are labelled partial, and the missing parts are
  named.
- Suspicious reserve: a pool claiming at least $1,000,000 of reserve with
  24h volume under 0.1% of that reserve is flagged "⚠ Suspicious reserve"
  everywhere it appears (tables, feed, token trail, share cards, CSV) and
  excluded from tracked reserve, DEX shares, zombie share, flow amounts
  and health-score inputs. The excluded count and claimed amount are shown
  next to the totals. This came from a real pool on 11 Dec 2026 claiming
  $903.8M of reserve against $299 of daily volume; counting it would have
  taken the tracked total from ~$140M to $1.04B. The quietest legitimate
  million-dollar pool in the captures still traded ~0.5% of its reserve in
  a day, so the 0.1% line sits well clear of real quiet pools. It is a
  sanity check ("likely inflated"), not proof of a scam, and unknown
  volume never flags a pool.

*Analytics only. Not financial advice.*
