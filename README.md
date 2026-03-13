# Winter Challenge 2026 — Exotec (Snakebots)

> **Rules reference:** [`RULES.md`](RULES.md) — the complete official game rules. All rules below are derived from it and are authoritative.  
> Source code published at: https://github.com/CodinGame/WinterChallenge2026-Exotec

---

## Goal

Snag power sources to grow your snake-like robots and make sure you have the **biggest bots** standing.

---

## Rules

The game is played on a **grid**. Each player controls a team of **snakebots**. On each turn, the snakebots move **simultaneously** according to the players' commands.

### 🗺️ Map

The grid is seen from the side, and is made up of **platforms**. Platforms are impassable cells.

On this grid you may find parts of a snakebot's **body** and **power sources**.

---

### 🐍 Snakebot

- A snakebot is a sequence of **adjacent cell-sized body parts**. The first cell is the **head**.
- Snakebots are affected by **gravity**: at least one body part must be resting above something **solid**, or the snakebot will **fall**.
- Things considered **solid**: platforms, power sources, and other snakebots' body parts.

---

### ↪️ Movement

- Snakebots are **perpetually moving**. Each turn, unless given a new direction, they continue in the **last direction they were facing**.
- The **starting direction is UP**.
- On each turn, the head advances one cell in the current direction; all remaining body parts follow.

**Case 1 — Collision with platform or body part:**  
The snakebot's **head is destroyed** and the next part in its body becomes the **new head**. This only happens if it has at least **three remaining parts**. If not, the **whole snakebot is removed**.

**Case 2 — Collision with a power source:**
- The snakebot **eats** the power source.
  1. It **grows** — a new body part is added at the tail end.
  2. The power source cell is **no longer solid**.

- All collisions are resolved **simultaneously** for all snakebots.
- **Special case:** If multiple snakebot heads land on the same power source cell, **each of those snakebots eats it**.

**After movement:**
- All snakebots **fall downwards** until at least one body part rests on something solid.
- A snakebot may move **beyond the grid borders**, but **falling out of the play area removes it**.

---

### 🎬 Actions

Each turn you must output **at least one action** on stdout. Multiple actions are separated by **semicolons** (`;`).

| Action | Effect |
|--------|--------|
| `id UP` | Set snakebot `id` direction to UP `(x,y) = (0,-1)` |
| `id DOWN` | Set snakebot `id` direction to DOWN `(x,y) = (0,1)` |
| `id LEFT` | Set snakebot `id` direction to LEFT `(x,y) = (-1,0)` |
| `id RIGHT` | Set snakebot `id` direction to RIGHT `(x,y) = (1,0)` |
| `MARK x y` | Place a debug marker at coordinates (up to 4 per turn) |
| `WAIT` | Do nothing |

Any movement action may be followed by a message string that will be displayed above the snakebot for debugging.

Example: `1 LEFT;2 RIGHT;MARK 12 2`

---

### ⛔ Game End

The game ends at the end of a turn if **any** of the following are true:

- All of a player's snakebots have been **removed**.
- There are **no more power sources** left to eat.
- **200 turns** have passed.

---

### 🏆 Victory / Defeat

| | Condition |
|---|---|
| **Victory** | Have more **total body parts** across all your snakebots than your opponent. |
| **Defeat** | Your program does not provide a command in the alloted time or one of the commands is invalid. |

---

## Game Protocol

### Initialization Input

```
Line 1:    myId                  (integer: 0 or 1)
Line 2:    width                 (integer)
Line 3:    height                (integer)
Next height lines:               One row of the grid, width characters each
                                   '#' = platform
                                   '.' = free cell
Next line: snakbotsPerPlayer     (integer)
Next snakbotsPerPlayer lines:    snakebotId  (one per snakebot you control)
Next snakbotsPerPlayer lines:    snakebotId  (one per snakebot your opponent controls)
```

### Input Per Turn

```
Line 1:    powerSourceCount           (integer)
Next powerSourceCount lines:  x y     (coordinates of each power source)
Next line: snakebotCount              (integer)
Next snakebotCount lines:    snakebotId body
                               body = colon-separated "x,y" coordinates, head first
                               e.g. "0,1:1,1:2,1" = head at (0,1), two parts to the right
```

### Output

```
A single line with at least one action, separated by semicolons.
e.g. "1 LEFT;2 RIGHT;MARK 12 2"
```

---

## Constraints

| Constraint | Value |
|---|---|
| Response time per turn | ≤ **50 ms** |
| Response time (first turn) | ≤ **1000 ms** |
| Grid width | 15 ≤ width ≤ 45 |
| Grid height | 10 ≤ height ≤ 30 |
| Snakebots per player | 1 ≤ count ≤ 8 |

---

## Technical Details

- The source code of this game will be published to the [WinterChallenge2026-Exotec GitHub repo](https://github.com/CodinGame/WinterChallenge2026-Exotec).

---

## Debugging Tips

- Use `MARK x y` to highlight up to **4 cells** per turn in the viewer.
- Use `id DIRECTION your message here` to display text above a snakebot.
- Hover over the grid to see extra information on the cell under your mouse.
- Press the gear icon on the viewer to access extra display options.
- Use the keyboard to control the action: space to play/pause, arrows to step 1 frame at a time.
- Use `console.error(...)` (stderr) for debug output that won't be parsed as actions.
