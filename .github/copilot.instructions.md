# Copilot Instructions — Winter Challenge 2026 (Snakebots)

> These rules are derived from the official game text: [`RULES.md`](../RULES.md) and [`README.md`](../README.md).  
> **They are absolute constraints. Every piece of code written for this project must respect them without exception.**

---

## Project Context

This is a **CodingGame bot** for the Winter Challenge 2026 (Exotec / Snakebots).  
The bot is written in **TypeScript** (`bot/src/bot2.ts`), compiled to CommonJS, and run with the polyfill pre-loaded via `--require ./dist/polyfill.js`.  
The global `readline()` function (provided by `polyfill.ts`) is used to read stdin — it must never be imported in bot files.

---

## Absolute Game Rules (never violate these)

### Grid & Map
- The grid is 2D. `#` = platform (impassable/solid). `.` = free cell.
- **Platforms are solid.** Power sources are solid. Snakebot body parts are solid.
- Grid dimensions: **15 ≤ width ≤ 45**, **10 ≤ height ≤ 30**.

### Snakebots
- A snakebot is an ordered list of body parts; index `0` is the **head**.
- **Gravity applies every turn**: a snakebot must have at least one body part resting on something solid, otherwise it falls. Falling out of bounds removes the snakebot.
- A snakebot with **fewer than 3 parts** that loses its head is **entirely removed**.
- There are **1–8 snakebots per player** at any time.

### Movement (per turn, simultaneous)
- Default direction is **UP** at game start.
- The snakebot continues in its last direction unless commanded otherwise.
- **Coordinate system**: `UP = (0,-1)`, `DOWN = (0,1)`, `LEFT = (-1,0)`, `RIGHT = (1,0)`.
- Head collision with a **platform or body part** → head destroyed and next part becomes new head, but **only if it had at least 3 parts**. If it had fewer than 3, the **whole snakebot is removed** instead.
- Head collision with a **power source** → snakebot eats it: grows by 1 tail part, power source removed.
- Multiple heads on the same power source: **each snakebot eats it**.
- All collisions resolved **simultaneously**, then gravity applied.

### Game End
- Game ends when: a player has **no snakebots left**, **no power sources remain**, or **200 turns** have elapsed.
- **Victory**: player with the most total body parts across all snakebots wins.
- **Defeat**: program does not provide a command in the alloted time, or one of the commands is invalid.

---

## I/O Protocol (must be followed exactly)

### Initialization (read once at startup)
```
myId                        — integer (0 or 1)
width                       — integer
height                      — integer
[height lines]              — grid rows, each width chars ('#' or '.')
snakbotsPerPlayer           — integer
[snakbotsPerPlayer lines]   — one snakebotId per line (your bots)
[snakbotsPerPlayer lines]   — one snakebotId per line (opponent bots)
```

### Per-Turn Input
```
powerSourceCount            — integer
[powerSourceCount lines]    — "x y" per power source
snakebotCount               — integer
[snakebotCount lines]       — "snakebotId body"
                              body = "x,y:x,y:..." head-first, colon-separated
```

### Output (every turn, stdout only)
- **A single line** with at least one action, actions separated by **semicolons** (`;`).
- Valid actions:
  - `id UP` / `id DOWN` / `id LEFT` / `id RIGHT` — optionally followed by a debug message
  - `MARK x y` — up to **4** per turn
  - `WAIT`
- Example: `0 LEFT;1 UP my debug msg;MARK 5 3`
- **Never output multiple lines.** Never output an empty line. Never output actions for snakebots you don't control.

---

## Java — Off Limits

**DO NOT read, edit, create, or delete any Java files in this repository unless explicitly asked.**

The only Java file that may be touched without explicit permission is:
- [`src/test/java/Main.java`](../src/test/java/Main.java)

Everything under `src/main/java/` is strictly off limits. Do not suggest changes to it, refactor it, or modify it for any reason — even if it appears broken, incomplete, or inconsistent. Only act on it when the user specifically requests it by name or says so directly.

---

## Code Constraints

- `bot2.ts` (and any future bot file) **must NOT import** `readline`, `polyfill`, or any stdin utility. The global `readline()` is available at runtime via `--require ./dist/polyfill.js`.
- Use `console.error(...)` for **all debug output** (stderr). Never use `console.log` for debug output — it will be parsed as a game action.
- `console.log(...)` is used only to **output the final action string** each turn.
- Response time is critical: **≤ 50 ms per turn**. Avoid any blocking I/O or heavy computation inside the game loop beyond what is strictly necessary.
- The TypeScript project compiles with `strict: true`. All types must be correct.

---

## Reference Files
- [`RULES.md`](../RULES.md) — complete official game rules (canonical source)
- [`README.md`](../README.md) — project overview and condensed rules reference
- [`bot/src/bot2.ts`](../bot/src/bot2.ts) — main bot entry point
- [`bot/src/polyfill.ts`](../bot/src/polyfill.ts) — installs global `readline`, `print`, `printErr`, `putstr`
- [`bot/src/globals.d.ts`](../bot/src/globals.d.ts) — ambient type declarations for those globals
