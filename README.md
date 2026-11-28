# Harvest King

A web-based, multiplayer Monopoly-style board game built around the Indian agriculture cycle. Two to four players buy or lease farmland across the country, prepare and sow fields, fight weather and pests, sell to the market, and race to become the **Harvest King**.

The game keeps the familiar rhythm of a property-trading board game but replaces buying houses with a full farming loop: **acquire land -> prepare soil -> sow seed -> grow -> harvest -> sell**. Success depends on crop choice, season timing, irrigation, insurance, and luck.

There is no jail. Instead, the board is loaded with agricultural complications: auction yards, canals, cold storage, government procurement, rural bank loans, farmer fate cards, market price swings, and seasonal weather.

## Highlights

- **Online multiplayer rooms** with a 4-letter join code (2 to 4 players), synced through REST actions plus Server-Sent Events. Hosts can seat computer farmers; a started table can be watched.
- **Local pass-and-play** on a single device, plus **vs computer** with scripted heuristic rivals.
- **Three-dimensional animated dice** rendered with CSS 3D transforms.
- **Player tokens as bouncing letter coins**, colored per farmer, with a turn bob animation.
- **Monopoly-style board**: short labels, color belts, and solid fills on specials (cards, tax, market, corners).
- **Icon-driven tiles**: every square carries an SVG icon (millet, cotton, paddy, tractor, canal, godown, bank, and more).
- **Landing pop-up**: when a player lands on a tile, a styled modal shows the tile, its icon, every event it triggered, and the net cash change.
- **Color-coded farm diary**: gains render green, losses red, with distinct accents for dice rolls, cards, seasons, and crop milestones.
- **Living economy**: crop prices drift each season, cards shift the market, and infrastructure investments improve your yields and margins.
- **Village gazette**: after each season wrap, a 2–3 sentence village notice (weather, mandi, who leads). Template first; optional LLM polish if you set `USER_LLM_*`. UI-only — engine logs stay English.
- **Field note**: on your landing pop-up, a one- or two-sentence coach (why the harvest paid, why the levy doubled). Template first; optional `kind: 'coach'` polish. Advice only — never writes `state.log`.
- **Deterministic rules engine** shared by local and online play, so the same game logic runs everywhere.
- **English / Hindi / Tamil** via an English | Hindi | Tamil toggle (`localStorage` `hk-lang`). Board tiles, crops, cards, weather, and diary display localize; engine log strings stay English for golden fixtures.
- **Web Audio cues**: dice rattle, coin, harvest, insolvency, cards, and a win fanfare, synthesized in the browser (no audio assets) with a **Sound on / off** toggle (`localStorage` `hk-mute`). Sound off is a master bus: it also silences the music bed.
- **Seasonal music bed**: a synthesized ambient loop that shifts tempo and scale with the season and weather, with its own **Music on / off** toggle (`localStorage` `hk-music`).
- **High-contrast palette**: chrome toggle (`localStorage` `hk-contrast`) swaps CSS tokens; the saffron/green/navy board stays the default.
- **Indian number formatting**: money uses lakh/crore shorthand (Rs 12,000 / Rs 1.2 lakh / Rs 1.5 crore) and `en-IN` digit grouping for counts.
- **Phone layout**: the 40-tile board shrinks to the viewport, side panels tab, and the roll dock stays under the board.
- **Installable PWA**: Add to Home Screen. The production service worker precaches the shell and self-hosted Mukta / Cinzel / Tiro woff2 files so Hindi/Tamil type still loads offline. Online rooms still need the network.
- **Farming-cycle tutorial**: six-step overlay on first visit (`localStorage` `hk-tutorial`). Reopen it from **How to farm** in the chrome.

## Board

The board has **40 tiles** in the classic perimeter layout. Tile 0 is the Village Hall (the "GO" corner); passing it pays harvest dues, while landing on it opens a "labour day" where you may work one of your fields if you own any.

| Type | Count | Purpose |
| --- | --- | --- |
| Farm | 22 | Buy or lease land, then run the farming cycle |
| Infrastructure | 4 | Tractor Stand, Cold Storage, Seed Bank, Market Yard |
| Utility | 2 | Irrigation Canal, Borewell Grid (water rights) |
| Farmer Card | 3 | Fate-of-the-fields event cards |
| Market Prices | 3 | Market swing event cards |
| Tax | 2 | Land Revenue and Market Tax |
| Farm Fair | 1 | Bonuses and demonstration plot trials |
| Food Warehouse | 1 | Sell ripe harvest at support price |
| Rural Bank | 1 | Crop loans and repayment |
| Village Hall (start) | 1 | Pass-and-collect corner |

Farms are grouped into eight regional belts. Owning every farm in a belt roughly doubles the rent on those tiles and grants a **+15% yield bonus** on harvests in that belt.

| Group | Belt | Rent multiplier |
| --- | --- | --- |
| arid | Arid Belt | 1.00 |
| oil | Oilseed Belt | 1.10 |
| cotton | Cotton Belt | 1.15 |
| gangetic | Gangetic Plains | 1.20 |
| wheat | Wheat Belt | 1.30 |
| spice | Spice Coast | 1.40 |
| hill | Hill Gardens | 1.50 |
| orchard | Orchard Belt | 1.70 |

## The Farming Cycle

This is the heart of the game. Each farm tracks its own state machine:

```
idle -> prepared -> seeded -> ripe -> (harvest) -> idle
```

1. **Acquire** - Land on an unowned farm and either **buy** it outright or **lease** it for three circuits around the board. Leasing is cheaper but temporary.
2. **Prepare** - Pay the land preparation cost to move the field from `idle` to `prepared`. Preparation also nudges fertility up slightly.
3. **Sow** - Choose one of the crops the tile supports. Sowing out of the crop's natural season costs a **35% seed surcharge** and dents fertility. Sowing returns the farm to `idle` work state but sets the crop growing.
4. **Grow** - At the start of your turn, each of your seeded fields advances its growth counter. When it reaches zero the crop becomes `ripe`.
5. **Harvest** - Collect a yield and get paid. The engine computes yield from crop base yield, field fertility, weather, irrigation, knowledge, group ownership, and a volatility roll. Price comes from the current market. The log reports profit or loss against the seed and preparation cost basis.

You may also **tend** a growing crop to raise fertility, **irrigate** a seeded or ripe field, or **insure** it against disaster. Irrigation and insurance last for that crop only — harvest, warehouse, mortgage, wipe, and village lease expiry clear them. Idle or prepared land cannot carry the flags. After your main action has resolved, you get one extra-labour farm action per turn (working one of your fields). That extra labour costs Rs 400 in monsoon; it is free in winter and summer. Village Hall labour day and Farm Fair demonstration plots stay free.

### Auctions and trades

Walk on an unowned farm (or pass an infrastructure yard) and the lot goes to a **village auction**. Bids step by Rs 100 from about half list price; you may type a higher bid. The highest paying bid wins; if nobody bids, Village Hall keeps the lot. Winning a farm on your own turn opens field work, same as buy or lease. AFK on an auction, trade, acquire, or buy-infra prompt declines that prompt only — it does not skip the whole seat.

On your **end** phase, with no pending prompt, you may **offer a deal**: cash, owned land, and debt (capped at `LOAN_CAP`). The other farmer accepts or turns it down. CPU seats bid, pass, accept, and reject using the same engine.

### Yield formula (harvest)

Roughly, yield is computed as:

```
yield = crop.yield
      * field.fertility
      * weather.mod
      * [1.2 if irrigated, else rainFit * droughtTolerance]
      * [1.12 if know-how active]
      * [1.10 if organic cert on spice or Sikkim]
      * [1.15 if entire group owned]
      * [1.08 if owns Seed Bank]
      * [1.06 if owns Tractor Stand]
      * soil weather (unirrigated drought: black 1.10, red/laterite 0.90, arid 0.85; hail on hill 0.85)
      * randomVolatility(crop.vol)
      -> disaster modifiers (hail shred, flood, pests, spoilage)
```

Revenue is `yield * currentPrice`. Listed prices already include `marketMod` from the last season tick or market card; harvest does not multiply it again. Profit/loss is revenue minus the seed and preparation cost basis.

Landing on **Food Warehouse** lifts every ripe lot at listed price + 10%. Quantity uses the same field work as an open harvest (weather, irrigation, know-how, belt, tractor, seed bank) without volatility, hail/pest rolls, spoilage, eNAM, or market-yard extras. Fertility drops the same 0.08. The modal prints warehouse vs mandi EV so you can keep grain.

### Weather

Each full round of turns updates the season and rolls new weather, weighted by season: monsoon is likelier in kharif, hail in rabi, drought in zaid. Passing Village Hall pays harvest dues and ticks leases; it does not advance the season. Weather scales both growth and water availability.

| Weather | Growth | Water | Notes |
| --- | --- | --- | --- |
| Fair Skies | 1.00 | 1.00 | Average growing weather |
| Good Monsoon | 1.25 | 1.30 | Water-loving crops thrive |
| Drought | 0.65 | 0.45 | Yields fall unless irrigated or drought-hardy. Black soil holds better; red/laterite dry faster; arid takes an extra cut |
| Flooding | 0.70 | 1.60 | Alluvial lowlands flood; thirsty crops lose yield |
| Hail Belt | 0.75 | 1.00 | Hill and orchard crops take a beating; hill soil takes an extra cut |

### Seasons

Seasons cycle **Monsoon -> Winter -> Summer** (kharif, rabi, zaid). Each crop has a natural season and a water requirement. Off-season sowing is allowed but penalized.

Match length is a lobby choice:

| Preset | Seasons | Instant win |
| --- | --- | --- |
| Short | 12 | Rs 55,000 |
| Classic | 18 | Rs 75,000 |
| Long | 24 | Rs 1,05,000 |

The richest living farmer wins if nobody hits the target by the last season.

### Infrastructure and utilities

- **Tractor Stand (5)** - +6% harvest quantity.
- **Cold Storage (15)** - removes the 12% post-harvest spoilage chance.
- **Seed Bank (25)** - +8% harvest quantity.
- **Market Yard (35)** - +6% sale price.
- **Irrigation Canal (12)** / **Borewell Grid (28)** - reduces irrigation cost from Rs 900 to Rs 400.
- Infrastructure rent scales with how many infrastructure tiles the owner holds.
- Utilities charge rent as a multiple of the dice roll (x40 for one, x80 for both).

### Farmer Cards (18)

Fate cards include support payments, timely monsoon boosts, dry spells, fall armyworm, diesel hikes, seed subsidies, soil health cards, hailstorms, export quota and ban, canal rotation, cooperative dividends, insurance claims, farm school training, cold storage failure, organic certification (a two-season spice/Sikkim harvest premium), support price hikes, and labour shortage. After the last card, the deck is shuffled again.

### Market Cards (12)

Market cards include festival demand, market glut, government procurement, middleman fees, warehouse receipts, highway strike, commodity spikes, unseasonal rain, online market listing, interest relief, urea shortage, and a cane fructose order. After the last card, the deck is shuffled again.

### Loans and insolvency

The Rural Bank offers crop loans in **Rs 3,000 steps** up to a **Rs 9,000 cap**, at **12% interest** applied each season. Interest relief cards can cut debt.

When a player cannot pay, a **raise** prompt opens. The farmer mortgages owned farms (standing crop is lost) or fire-sales infrastructure and utilities at half list. Give-up or a timeout insolvents the seat: land and yards revert to Village Hall, and the last farmer standing wins.

## Crops

Twenty-six crops are modeled, each with a season, seed cost, grow time (in turns), base yield, base price, price volatility, drought tolerance, and water need.

| Crop | Season | Seed | Grow | Yield | Price |
| --- | --- | --- | --- | --- | --- |
| Pearl Millet | Monsoon | 400 | 1 | 18 | 55 |
| Sorghum | Monsoon | 450 | 1 | 20 | 52 |
| Groundnut | Monsoon | 800 | 1 | 16 | 90 |
| Cotton | Monsoon | 1200 | 2 | 14 | 140 |
| Sugarcane | Summer | 1600 | 2 | 28 | 48 |
| Paddy | Monsoon | 900 | 1 | 24 | 62 |
| Jute | Monsoon | 700 | 1 | 15 | 85 |
| Wheat | Winter | 1000 | 1 | 26 | 70 |
| Mustard | Winter | 650 | 1 | 12 | 110 |
| Apple | Winter | 2200 | 2 | 10 | 260 |
| Spices | Monsoon | 1800 | 2 | 8 | 340 |
| Coffee | Monsoon | 2000 | 2 | 9 | 300 |
| Tea | Monsoon | 2100 | 2 | 11 | 280 |
| Mango | Summer | 2400 | 2 | 12 | 250 |
| Grapes | Winter | 2300 | 2 | 13 | 240 |
| Cumin | Winter | 1400 | 1 | 7 | 380 |
| Saffron | Winter | 3200 | 2 | 4 | 900 |
| Mung Bean | Summer | 500 | 1 | 10 | 120 |
| Soybean | Monsoon | 750 | 1 | 17 | 88 |
| Maize | Monsoon | 500 | 1 | 22 | 48 |
| Onion | Winter | 850 | 1 | 18 | 95 |
| Potato | Winter | 800 | 1 | 22 | 68 |
| Chili | Monsoon | 1100 | 1 | 9 | 210 |
| Turmeric | Monsoon | 1250 | 2 | 10 | 190 |
| Coconut | Monsoon | 1800 | 2 | 12 | 150 |
| Rubber | Monsoon | 2400 | 2 | 8 | 270 |

## Winning

A player wins immediately by reaching the **preset target net worth** (Rs 55,000 / 75,000 / 1,05,000). Net worth counts cash minus debt, plus farm value, plus infrastructure and utility value, with bonuses for irrigated fields, insured fields, and fields holding a standing crop.

If no one reaches that threshold, the game ends after the chosen number of seasons and the richest living player is crowned Harvest King. Becoming the last solvent farmer also wins.

## Landing Pop-up and Farm Diary

Every dice roll in the UI is followed by a **landing pop-up** and a **farm diary** entry, so players always understand what just happened and why their cash changed.

### Landing pop-up

When a player lands on a tile, a modal appears showing:

- The player's coin color and name, in the form "Green lands on".
- The tile icon in a circular badge, plus the tile name and its region or description.
- The **full list of events** the landing triggered, in order (for example, a card drawn and then the payment it caused).
- A **net cash badge** for that landing: green with `+Rs ...` for a net gain, red with `-Rs ...` for a net loss, or a neutral "No cash change" when nothing moved.

The pop-up is dismissed with a **Continue** button. It is displayed before any follow-up action modal (such as buying land), so the player sees the outcome first and then chooses what to do.

### Color-coded diary

The **Farm diary** panel pages through the log 20 entries at a time (`DIARY_PAGE`) and colors each one by its outcome:

| Kind | Color | Meaning |
| --- | --- | --- |
| `gain` | Green | Money or value received (prizes, harvest revenue, subsidies, insurance) |
| `loss` | Red | Money paid out (tax, seed and preparation costs, rent, interest, damage) |
| `roll` | Navy | The dice roll and the tile reached |
| `card` | Saffron | A Farmer Card or Market Prices card drawn |
| `season` | Gold | A new season, its weather, and market drift |
| `grow` | Dark green | A crop reaching ripeness |
| `info` | Neutral | Everything else |

### Structured log entries

To support this, `src/engine.js` writes log entries as objects rather than plain strings:

```js
{ id: 42, kind: 'gain', text: 'Green receives Rs 677 — Farm Fair prize.', meta: { amount: 677, pid: 0 } }
```

- `id` is a monotonically increasing counter (`state.logId`) used by the client to detect new entries.
- `kind` drives the color and icon styling.
- `meta` carries machine-readable data (`amount`, `pid`, `tileId`, `dice`, `pnl`) used for the net-change badge and to group the events belonging to a single landing.

Because entries are created inside the shared rules engine, the pop-up and colored diary work identically in local pass-and-play, vs computer, and online play. In vs computer, a rival's landing pop-up waits for **Continue** before the computer acts. In online games every client sees the same landing announcement.

## Vs Computer

Local **vs computer** seats you as farmer 0 against one to three scripted rivals. Online hosts can seat the same personas in a waiting room (`POST /api/cpu`).

Rivals are **heuristic farmers**, not an LLM. They use the same legal actions as a human (`roll`, buy/lease, prepare, sow, harvest, irrigate, insure, tend, warehouse, loans, extra labour, end turn). The engine remains the referee; `src/ai.js` only chooses among legal moves.

| Persona | Table name | Habit |
| --- | --- | --- |
| Thrifty | Malwa | Leases more than it buys, prefers millets and a cash buffer |
| Landlord | Kaveri | Buys land and hunts full regional belts |
| Gambler | Idukki | Chases spices, orchards, and market swings |
| Banker | Narmada | Buys canal and cold store, uses crop loans |

Difficulty (`easy` / `normal` / `hard`) changes the cash reserve the AI tries to keep, how often it misses a good move, and how often it takes a speculative crop. Easy rivals skip more; hard rivals almost never miss and keep a larger buffer.

The sidebar labels the current rival, shows a short status line for each computer action, and still presents the 3D dice plus landing pop-up so CPU turns stay visible.

## Tech Stack

- **Frontend**: vanilla ES modules, no framework. Custom CSS (checkerboard board, grid layout, 3D dice), inline SVG icons.
- **Backend**: Node.js built-in `http` server. No runtime dependencies.
- **Transport**: REST for actions (server-authoritative) plus Server-Sent Events for live snapshots. Create/join are rate-limited. Late join to a started room is spectator-only.
- **Build tool**: Vite 5 for dev server and bundling.
- **State**: a single plain-JavaScript game object, cloned as JSON between client and server.

The only dependency is Vite (dev dependency). The server runs on the Node standard library alone.

## Project Structure

```
.
├── index.html          # Entry HTML, fonts, title, PWA head tags
├── start.mjs           # Runs backend + frontend together
├── vite.config.js      # Dev server, allowedHosts, /api reverse proxy
├── package.json
├── public/
│   ├── manifest.webmanifest
│   ├── sw.js           # Precache shell, cache-first assets/fonts, network-first /api
│   ├── fonts.css       # Self-hosted Mukta / Cinzel / Tiro @font-face
│   ├── fonts/          # Local woff2 (no Google Fonts)
│   ├── hero.webp
│   └── icons/          # 192/512 any + maskable, apple-touch, favicon
├── server/
│   ├── index.js        # Session rooms, REST API, SSE sync, action validation
│   ├── gazette-llm.js  # Optional USER_LLM_* polish for the village gazette
│   └── visitor.js      # HMAC visitor cookie (hk-vid)
└── src/
    ├── main.js         # Session, bind, CPU loop, SSE, local record
    ├── chrome.js       # Shell chrome, language, How to farm
    ├── board.js        # Tile buttons, tokens, inspect
    ├── lobby.js        # Lobby, waiting room, tables
    ├── hud.js          # Sidebar, diary, win modal, farm work, gazette overlay
    ├── gazette.js      # Season-wrap gazette facts + template (no engine log)
    ├── coach.js        # Landing field-note facts + template (no engine log)
    ├── view-util.js    # Shared markup helpers
    ├── a11y.js         # Focus trap, reduced motion
    ├── engine.js       # Game rules, farming cycle, cards, seasons, structured log, win logic
    ├── names.js        # HI/TA tile, crop, card, weather names
    ├── i18n.js         # EN/HI/TA chrome strings
    ├── format.js       # Indian numbers, escapeHtml
    ├── ai.js           # Heuristic farmer: personas, difficulty, chooseAction
    ├── data.js         # Tiles, crops, groups, cards, weather, constants
    ├── net.js          # Client fetch wrappers for the session API
    ├── pwa.js          # Production-only service worker registration
    ├── tutorial.js     # First-visit farming-cycle overlay steps
    ├── rng.js          # Seeded mulberry32, daily IST seed
    ├── profile.js      # Local visitor id for match history
    ├── dice.js         # CSS 3D dice rendering and animation
    ├── icons.js        # Inline SVG tile icons
    └── style.css       # Layout, board, special fills, coin tokens, sidebar, dice, modals
```

## Getting Started

Requires Node.js 20 or newer.

```bash
# Install dependencies
npm install
```

```bash
# Start backend (port 3001) and frontend (port 5173) together
npm run dev
```

Then open `http://localhost:5173`.

### Individual scripts

```bash
# Backend only
npm run server
```

```bash
# Frontend only
npm run frontend
```

```bash
# Production build
npm run build
```

```bash
# Preview the production build
npm run preview
```

```bash
# Engine unit tests (harvest, insolvency, win, auctions, trades)
npm test
```

```bash
# Lint every source file
npm run lint
```

```bash
# Lint and apply safe autofixes
npm run lint:fix
```

CI runs on every push and pull request (`.github/workflows/ci.yml`): Node 20 and 22, then `npm ci`, lint, tests, build, and an API smoke check (`GET /api/health` then `POST /api/create`).

## How to Play Online

1. One player opens the game and **creates a room**. A 4-letter code is generated.
2. Other players open the same URL, choose **join**, and enter the code.
3. The host starts the game once at least two farmers are seated. Up to four can join.
4. Players act in turn order. Only the player whose turn it is can roll and act; everyone else watches the shared state update in near real time. The host can remove a waiting farmer or pass the gavel. If the host is away for 45 seconds, the most recently seen farmer becomes host.
5. Closing and reopening the tab keeps your seat via a token stored in `localStorage`. Join the same code, or tap Resume on the lobby.

### Local play

- **Pass-and-play**: 2 to 4 named farmers on one device; every seat is human.
- **Vs computer**: enter your name, pick 1 to 3 rivals and a difficulty, then **Play vs computer**. You always sit first.
- **Daily challenge**: same board, weather and card order for everyone on the IST calendar date. Classic length, you vs Thrifty. Results are tagged `DYYMMDD` in your record.

### Your record

The lobby shows a **Your record** panel: games, wins, win rate, best net worth, times insolvent, and the last few results. No sign-up is needed.

- Online games are recorded server-side when the match ends, keyed by an HttpOnly HMAC cookie `hk-vid` (`GET /api/profile` with credentials). The server stores them in `data/profiles.json` and caps the file at 5,000 profiles, keeping the most recently active.
- Local pass-and-play and vs-computer games are recorded on the device (`hk-record` in `localStorage`) and merged into the same panel.
- Clearing cookies resets the visitor id, so the server-side history is no longer reachable. Real accounts are still on the roadmap.

## Architecture Notes

### Shared rules engine

`src/engine.js` is imported by both the browser UI and the Node server. Online play is authoritative on the server: the server owns the room state, validates every action, and broadcasts snapshots. This means an online client cannot invent moves, and the same rules apply to local play.

`src/ai.js` is used locally and on the session server. Hosts can seat computer farmers in an online waiting room; the server then calls `chooseAction` and `POST`-equivalent `applyAction` on those seats. Local vs computer still never talks to the room API. `createGame` stores `cpu` and `persona` on each player so the lobby and sidebar can label rivals.

### Live sync (SSE)

Actions stay on REST (`POST /api/action`). The client opens `GET /api/events?code=...` as an EventSource. The seat token is an HttpOnly `hk-seat` cookie (minted on create/join); session restore may send `X-Seat-Token` instead. Query `token` is ignored. The server pushes a `snapshot` event on every room change and a comment ping every 15 seconds. `GET /api/session` returns the current snapshot once (used on boot). If several rolls were missed while disconnected, the client queues landing pop-ups from the farm diary so dice and cash changes can be fast-forwarded. Raw seat tokens stay in memory only; `data/rooms.json` stores an HMAC-SHA256 verifier (`tokenHash`), so a restart resumes the seat from `hk-seat` / `hk-seat-CODE` / `X-Seat-Token` without ever writing the token to disk.

Create is limited to 8 rooms per IP per 10 minutes; join/watch to 20. A started room can be watched by up to 12 spectators. Spectators cannot submit actions.

Each online turn has a 90 second clock (`TURN_MS`, seconds). The timer covers the whole turn, not each click. If the seat does not finish in time, the server declines any pending prompt, logs the skip, and passes the turn. The sidebar shows a live countdown.

On SIGTERM/SIGINT the server drains for up to 25 seconds (`DRAIN_MS`): no new rooms, no new joins except resume, no new starts. CPU seats finish the current turn. Then rooms are written to `data/rooms.json` (seat `tokenHash` verifiers, not raw tokens) and the process exits.

JSON bodies are capped at 64 KB. Rate limits use `x-forwarded-for` when `TRUST_PROXY` is not `0` (Coolify sits behind a proxy). Create is 8 rooms per IP per 10 minutes; join/watch 20; gazette polish 30. Set `CORS_ORIGIN` to the Vercel origin in production; it defaults to `*` for local. Optional room passwords are salted scrypt (`scrypt$salt$hash`); unlocked tables stay empty. Visitor cookies are HMAC-signed (`VISITOR_SECRET`, or `data/visitor.secret`). Query/body `visitor` is ignored.

Optional village-gazette polish reads `USER_LLM_API_KEY`, `USER_LLM_BASE_URL`, and `USER_LLM_MODEL` from the Coolify box (see `.env.example`). Missing keys, timeout, or a bad reply keep the template. The rewrite never writes `state.log`.

The process writes one JSON object per line to stdout (`ts`, `event`, fields). Tokens are never logged. Coolify can scrape these. `/api/health` is 503 while draining so a load balancer can stop sending new traffic.

### Reverse proxy

The frontend **dev** and **preview** servers proxy `/api` to the backend at `http://localhost:3001`:

```js
// vite.config.js — same block on server and preview
proxy: {
  '/api': { target: 'http://localhost:3001', changeOrigin: true, timeout: 0 }
}
```

`npm run dev` (`start.mjs`) starts the API and Vite together and forwards `SIGTERM` / `SIGINT` to both children so the API can drain. This keeps a single exposed port for preview environments and avoids cross-origin issues in development.

## API Reference

Base URL: `/api` (proxied to port 3001).

| Method | Path | Body / Query | Description |
| --- | --- | --- | --- |
| GET | `/api/health` | - | Health. `{ ok, rooms, roomsBy, persist, persistWritable, streams, uptimeMs, memory, draining }`. 503 while draining. |
| GET | `/api/lobby` | - | Unlocked waiting rooms (`code`, `seats`, `host`, `names`). Locked rooms are omitted. |
| GET | `/api/profile` | cookie `hk-vid` | Per-device match history and stats (`games`, `wins`, `insolvencies`, `bestNet`, `recent[]`). Mints a signed cookie if missing. Empty for a new visitor. |
| POST | `/api/presence` | `{ playing? }` + cookie | Heartbeat. Tracks online players and returns hall counters. |
| POST | `/api/create` | `{ name, password?, preset? }` + cookie | Create a room. Optional password locks join/watch. Optional `preset` is `short` / `classic` / `long`. Returns a snapshot plus your `token`. |
| POST | `/api/join` | `{ code, name, watch?, password?, token? }` + cookie | Join an unstarted room, or spectate a started one. Resume with `token` (or the `hk-seat` cookie) skips the password. |
| POST | `/api/start` | `{ code, token }` | Host-only. Starts the game; requires at least 2 players. |
| POST | `/api/kick` | `{ code, token, seat }` | Host-only, waiting room. Remove a farmer and compact seats. |
| POST | `/api/host` | `{ code, token, seat }` | Host-only. Pass the gavel to another seated farmer. Humans only. |
| POST | `/api/cpu` | `{ code, token, difficulty? }` | Host-only, waiting room. Seat a computer farmer (`easy` / `normal` / `hard`). |
| POST | `/api/preset` | `{ code, token, preset }` | Host-only, waiting room. Set match length (`short` / `classic` / `long`). |
| POST | `/api/rematch` | `{ code, token }` | Host-only after `phase === 'over'`. Reseats the same farmers via `beginMatch`. |
| POST | `/api/action` | `{ code, token, action }` | Submit a validated game action for the current turn. Spectators are rejected. |
| GET | `/api/session` | `?code` + cookie `hk-seat` or header `X-Seat-Token` | Current snapshot (boot / restore). Query `token` is ignored. |
| GET | `/api/events` | `?code` + cookie `hk-seat` | SSE stream of `snapshot` events. Query `token` is ignored. |
| POST | `/api/gazette` | `{ facts, lang?, kind? }` | Optional LLM rewrite of a season-wrap gazette (`kind` omitted or `gazette`) or a landing field note (`kind: 'coach'`). Empty `text` if `USER_LLM_API_KEY` / `USER_LLM_BASE_URL` are unset. Never writes `state.log`. |

### Action types

The action endpoint accepts these `action.type` values, each validated against the current phase and pending state:

`roll`, `endTurn`, `skip`, `buy`, `lease`, `buyinfra`, `prepare`, `tend`, `harvest`, `irrigate`, `insure`, `unmortgage`, `fci`, `loan`, `repay`, `seed`, `work`, `bid`, `passbid`, `offer`, `accept`, `reject`, `raise`, `giveup`, `mortgage`.

## Game Constants

All defined in `src/data.js` and used by the engine:

| Constant | Value | Meaning |
| --- | --- | --- |
| `START_CASH` | 12000 | Starting cash per player |
| `PASS_GO` | 1500 | Payment for passing Village Hall |
| `WIN_NET` | 75000 | Default instant-win net worth (classic) |
| `MAX_SEASONS` | 18 | Default season limit (classic) |
| `SEASON_PRESETS` | short / classic / long | 12 / 18 / 24 seasons with Rs 55k / 75k / 1.05 lakh targets |
| `LOAN_STEP` | 3000 | Crop loan increment |
| `LOAN_CAP` | 9000 | Maximum outstanding debt |
| `INTEREST` | 0.12 | Per-season interest on debt |

## Design Palette

Player tokens still use the Indian flag palette from `src/data.js`. The board itself uses high-contrast fills so short labels stay readable: farms are white with a colored belt; specials are solid (GO orange, Fair green, Warehouse blue, Bank amber, Farmer Card magenta, Market teal, Tax red, infra slate, canal/well sky).

| Token | Hex | Use |
| --- | --- | --- |
| Saffron | `#FF9933` | Primary accent, player one |
| White | `#FFF8F0` | Backgrounds |
| Green | `#138808` | Secondary accent, player two |
| Navy | `#000080` | Text and structure, player three |
| Gold | `#C9A227` | Player four, ornamentation |
| Earth / Soil | `#5C3A1E` / `#8B5A2B` | Field tones |

## Notes and Limitations

- Room state is kept in memory and also written to `data/rooms.json`, so a Coolify/VPS restart can restore open games. Mount `data/` as a volume. SIGTERM waits up to 25s (`DRAIN_MS`) for the current turn, then flushes. Finished rooms expire after 24 hours, waiting rooms after 6 hours, idle in-progress games after 48 hours.
- Seat tokens live in `localStorage` on the device, and resume rides the HttpOnly `hk-seat` cookie. Closing a tab, then opening the same origin or joining the same code, restores that farmer, including after a server restart (disk holds only a hashed verifier). Leave parks the seat; Forget / Play again drops it. There is no account login.
- Designed for casual session play, not for high concurrency.
- UI chrome, board tiles, crops, cards, weather, and diary display are English, Hindi, or Tamil. Engine diary `log.text` stays English for golden fixtures. Internal tile ids (`kisan`, `mandi`, `nabard`) stay in code only.
- Hosts can seat computer farmers in an online waiting room (`POST /api/cpu`). The server plays those seats with the same personas as local vs computer. A computer cannot host.
- Online turns skip after 90 seconds of no finish (`TURN_MS`). Computer seats still use the clock if the server stalls.

## License

MIT. See `LICENSE`.
