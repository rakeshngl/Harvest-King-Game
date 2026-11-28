# Tasks — 10 Nov 2026

Grounded in `a57bf7b` after the 4 Nov sequence. Already shipped and not re-proposed: rooms + SSE, HMAC `hk-vid`, Hindi/Tamil board/diary, online CPU, mobile board, trade/auctions, raise/mortgage, round-based seasons, crop-scoped irrigation/insurance, hail/pest/labour copy, warehouse EV, AI tests, rematch-after-over, standings, PWA, tutorial, CI/ESLint, goldens.

Walk one item at a time. Commit and push each finished item to `origin/master`.

## Must-fix (fairness + honesty)

1. **Farmer/Market decks never reshuffle.** `drawCard` does `deck[kisanI % length]` (`src/engine.js`). After one pass the same order repeats, so long matches are predictable.
2. **Flood copy vs rules.** EN/HI/TA say orchards suffer (`src/data.js` `WEATHER.flood`, `src/names.js`). Engine is alluvial soil + `crop.water < 0.7` (`floodCut`).
3. **`state.doubles` is dead.** Set in `createGame`, zeroed in `nextTurn`, never read. Either drop it or give doubles an extra roll (Monopoly-style, cap 3).

## Suggested sequence (small → larger)

1. Reshuffle Farmer and Market decks when the draw index wraps. Keep engine log English. Goldens may change if seed-42 draws past one cycle — regen only if they fail. — done (`drawCard` reshuffles at wrap; diary “deck is shuffled.”).
2. Flood copy matches the engine: alluvial + thirsty crops, not orchards. EN/HI/TA together. — done (`WEATHER.flood` + HI/TA packs).
3. Drop `state.doubles` (no extra-turn rule today). If you later want doubles-as-extra-roll, that is a new item. — done (removed from `createGame` / `nextTurn`).
4. CI smoke beyond `GET /api/health`: after the server is up, `POST /api/create` and assert 200 + `code`. Lint/test/build already run. — done (`.github/workflows/ci.yml`).
5. Room passwords: salted hash (scrypt or pbkdf2), not unsalted SHA-256. Keep `passOk` compatible with empty (unlocked) rooms. CORS stays env `CORS_ORIGIN` (default `*` for local); document that production must set it — do not change the default here. — done (`scrypt$salt$hash`; empty still unlocked; legacy 64-hex SHA-256 still verifies).
6. Soil besides hail+hill and flood+alluvial: black holds drought better, red/laterite dries faster, arid extra drought cut, hill extra hail. Display-only soils should move the needle a little, not a new board. — done (`soilWeather` on unirrigated drought and hill hail; flood unchanged).
7. Season-weighted weather: monsoon more likely in kharif, hail more likely in rabi hills, drought in zaid. Still uses `WEATHER` ids. — done (`WEATHER_WEIGHTS`; one `rngNext` still).
8. Belt regroup: Vidarbha Cotton → `cotton`, Shimla Orchards → `hill` or `orchard`, Baghpat Cane → `gangetic`. Regen goldens if farm ownership snapshots shift. — done (Vidarbha `cotton`, Shimla `hill`, Baghpat `gangetic`).
9. Organic as a lasting counter (like `knowHow` / `enam`), not instant Rs 800. Card still targets Sikkim Organic / spice farms; harvest or net-worth reads the counter. — done (`organic` 2 seasons; spice/Sikkim harvest ×1.1 and +Rs 400 net).
10. High-contrast / colour-blind palette. CSS tokens + a chrome toggle; keep the saffron/green/navy board as default. — done (`hk-contrast`; `html.contrast` tokens; chrome toggle).
11. Self-host Mukta / Cinzel / Tiro (or drop third-origin Google Fonts). SW already skips other origins, so PWA Hindi/Tamil fall back today. — done (`public/fonts` woff2 + `fonts.css`; `hk-shell-4`).
12. Extra crops via existing tile `crops` lists: soybean, maize, onion, potato, chili, turmeric, coconut, rubber. One or two per belt, not a new map. Onion unblocks the old export-ban flavour. — done (26 crops; ban is onion + spice panic).

## Later (fits current engine, lower urgency)

- Human tokens no longer written to `data/rooms.json` — done. Raw seat tokens stay in memory; disk keeps only an HMAC-SHA256 verifier (`tokenHash`), and `hk-seat` / `hk-seat-CODE` / `X-Seat-Token` resume after a restart (covered by `test/restart.test.js`).
- Labour shortage as a cash cost on extra labour in peak season. — done (monsoon extra labour Rs 400; Village Hall / Farm Fair stay free).
- More Farmer/Market cards via existing `fn` keys. — done (6 Farmer + 6 Market; `unlessOwn` also checks utilities).
- AI trade eval still list-price arithmetic. — done (`lotWorth` / harvest quotes, irrigation, insurance, fertility, organic, belt; accept/reject from the recipient).

## Later (needs accounts / new board)

OAuth, daily leaderboard, friends, Telugu/Marathi/Bengali, 5–6 players, extra maps, Redis replicas, itch.io, TypeScript.

## Do not do yet

Multi-replica, WebSockets, mid-game seat late-join. One Coolify replica + spectator/token resume already covers restarts if `data/` is a volume.

## Notes

- Goldens: `{ seed, seasons: 2, winNet: 999999, preset: 'short' }` at `test/fixtures/golden-*-42.json`. Sequence 1 and 8 are the ones most likely to force a regen.
- Sequence 5: never print password hashes or salts in logs.
- Sequence 11: bump `CACHE_VERSION` / `public/sw.js` `VERSION` together if the shell gains font files.
- Trade panel stays collapsed behind Make a Deal.
- Cosmetic RNG (dice spin, audio, room codes) stays unseeded; game RNG stays seeded.
