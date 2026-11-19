# HexTyper 🗺️⌨️

A silly-but-deep 3D **typing adventure**. You stand on a procedurally generated
hex island that is slowly falling into the void, and the only way to move is to
**type real words**. Every word you type hops you to the next tile, keeps the
island under your feet solid, and racks up score — until the tide of the void
wins.

Runs in the browser. Everything is client-side Three.js in a single
`index.html`; the optional Node server only serves files, the daily island
seed, and a leaderboard.

## Play

```sh
npm start          # → http://localhost:8765
```

That's it — no build step. Node ≥ 20. The game works fully offline; the
leaderboard simply goes quiet without a database.

Optional environment:

| Variable | Effect |
|---|---|
| `DATABASE_URL` | Postgres connection → enables the daily island + leaderboard API. Without it, the game runs entirely offline. |
| `TOKEN_SECRET` | HMAC secret for signed run tokens (anti-cheat). Defaults to a dev-only secret with a warning. |
| `PORT` | Listen port. Default `8765`. |

## How it plays

- **Type to hop.** Words float over neighbouring hexes; typing one leaps you
  there. Tiles crumble behind you and under your feet if you dawdle.
- **Speed is scored, not punished.** Each word is scored by how fast you typed
  it (40 WPM = ×1, up to ×4), times your streak multiplier. The game quietly
  measures your pace and sets its timers just above it — no difficulty menu.
- **The tide always rises.** Every run ends eventually; the question is your
  score before it does.
- **3 hearts.** Shades that catch you, tiles that collapse, and bosses that
  slam the ground all cost one. `MAX_HEARTS = 3`, hard cap.

### Things you'll meet

| Thing | What it does |
|---|---|
| 🗼 **Spires** | Checkpoints far from shore. Reach one for wards, quests, and progress toward the next zone. |
| 👹 **The Warden** | Every 40 words. Break its curse by typing a full sentence word-by-word while dodging its fists. |
| 🐍 **The Leviathan** | Every third Warden, a three-phase serpent. |
| 🦝 🌫 👥 **Critters** | A thief stealing gems, fog blurring words, an echo trailing your exact path. All zappable. |
| ⭐ **Beacons** | Dash-chains across void gaps for big bonuses. |
| 🎁 **Gift boxes** | Warp you to a mini-game: 🎳 bowling, ⛷ skiing, 🏃 an endless runner. |
| 🛒 **Shop & boons** | Gems buy powers (Long Laser, Magnet, Stone Skin, Ward, Pet Laser…) and one-run boons (Golden Hour, Lucky Clover, Steady Candle…). |
| 🎩 **Wardrobe** | Hats, faces, bodies, capes, and pets earned by achievements. |
| 📜 **Story stones** | Carved tablets revealing the island's story, one line per run, in order. |
| 👻 **Ghosts** | Yesterday's top three runs replay along their real hop paths. |
| ❓ **Quests** | Daily rotating objectives; finishing all of them earns cosmetics. |

### Made for many keyboards

34 word lists ship in `langs.js` — European, Cyrillic, Greek, CJK, Indic,
Semitic — with native-script input (type Greek in Greek), romanized fallback
for abjads, RTL support, and an optional home-row practice mode.

## The daily island

Every run generates a fresh random island; the daily seed drives the shared
date, daily quests, and leaderboard resets (seeded from the date, Mountain time,
`America/Denver`). Leaderboard submissions are server-signed single-use run
tokens with plausibility checks and full keystroke logs, so ghosts can replay
exactly how a run was typed.

## Playtesting URL flags

| Flag | Effect |
|---|---|
| `?boss` | Warden arrives in 3 words. |
| `?boss&leviathan` | Force the Leviathan. |
| `?critters` | A critter every few seconds. |
| `?spire=N` | Spire is N hexes out (teleport aid included). |
| `?shop[=score]` | Shop stall immediately, or once you have `score` points. |
| `?mini=bowling\|ski\|runner` | Force a mini-game. |
| `?weather=snow\|sand` | Force weather. |

## Layout

```
index.html   the whole client: Three.js scene, game logic, UI, music (~4,900 lines)
langs.js     34 languages of word lists, glosses, curses, and story text
server.js    static file serving + daily seed + leaderboard API (~280 lines)
```

## Server API

| Route | Purpose |
|---|---|
| `GET /api/daily` | Today's island seed + whether a leaderboard exists. |
| `POST /api/start` | Begin a run → signed, single-use run token. |
| `POST /api/submit` | Submit initials, stats, and the replay log. |
| `GET /api/board?scope=today\|all` | Top 10 rows. |
| `GET /api/ghosts` | Replay paths for the ghost racers. |