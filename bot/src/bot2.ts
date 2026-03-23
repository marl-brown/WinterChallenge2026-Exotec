export {};  // isolate module scope — avoids name collisions with other bot files in the build

// =============================================================================
// Types
// =============================================================================

interface Coord {
    x: number;
    y: number;
}

type Direction = 'UP' | 'DOWN' | 'LEFT' | 'RIGHT';

const DIRECTIONS: Direction[] = ['UP', 'DOWN', 'LEFT', 'RIGHT'];

// Per rules: UP=(0,-1), DOWN=(0,1), LEFT=(-1,0), RIGHT=(1,0)
const DIR_DELTA: Record<Direction, Coord> = {
    UP:    { x:  0, y: -1 },
    DOWN:  { x:  0, y:  1 },
    LEFT:  { x: -1, y:  0 },
    RIGHT: { x:  1, y:  0 },
};

interface Snakebot {
    id: number;
    body: Coord[];   // body[0] is the head
    direction: Direction;
    isMine: boolean;
}

interface GameState {
    grid: string[];          // grid[y][x] === '#' is platform, '.' is free
    width: number;
    height: number;
    myId: number;
    myIds: Set<number>;
    oppIds: Set<number>;
    snakebots: Map<number, Snakebot>;
    powerSources: Coord[];
    turn: number;
}

// =============================================================================
// Parsing Utilities
// =============================================================================

function parseCoord(s: string): Coord {
    const parts = s.split(',');
    return { x: parseInt(parts[0]), y: parseInt(parts[1]) };
}

function parseBody(s: string): Coord[] {
    return s.split(':').map(parseCoord);
}

// =============================================================================
// Coord / Direction Helpers
// =============================================================================

function coordEq(a: Coord, b: Coord): boolean {
    return a.x === b.x && a.y === b.y;
}

function manhattanDist(a: Coord, b: Coord): number {
    return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function dirToDelta(dir: Direction): Coord {
    return DIR_DELTA[dir];
}

function deltaToDir(dx: number, dy: number): Direction | null {
    for (const dir of DIRECTIONS) {
        const d = DIR_DELTA[dir];
        if (d.x === dx && d.y === dy) return dir;
    }
    return null;
}

function oppositeDir(dir: Direction): Direction {
    switch (dir) {
        case 'UP':    return 'DOWN';
        case 'DOWN':  return 'UP';
        case 'LEFT':  return 'RIGHT';
        case 'RIGHT': return 'LEFT';
    }
}

// Infers direction from head movement relative to neck. Returns null if body < 2.
function inferDirection(body: Coord[]): Direction | null {
    if (body.length < 2) return null;
    const head = body[0];
    const neck = body[1];
    return deltaToDir(head.x - neck.x, head.y - neck.y);
}

// =============================================================================
// Grid Query Helpers
// =============================================================================

function isInBounds(x: number, y: number, state: GameState): boolean {
    return x >= 0 && x < state.width && y >= 0 && y < state.height;
}

function isPlatform(x: number, y: number, state: GameState): boolean {
    if (!isInBounds(x, y, state)) return false;
    return state.grid[y][x] === '#';
}

function hasPowerSource(x: number, y: number, state: GameState): boolean {
    return state.powerSources.some(p => p.x === x && p.y === y);
}

function hasSnakebotBody(x: number, y: number, state: GameState, excludeId?: number): boolean {
    for (const [id, sb] of state.snakebots) {
        if (id === excludeId) continue;
        if (sb.body.some(part => part.x === x && part.y === y)) return true;
    }
    return false;
}

// A cell is solid if it contains a platform, a power source, or any snakebot body part.
function isSolid(x: number, y: number, state: GameState, excludeId?: number): boolean {
    return isPlatform(x, y, state)
        || hasPowerSource(x, y, state)
        || hasSnakebotBody(x, y, state, excludeId);
}

// =============================================================================
// Gravity Helpers
// =============================================================================

// Returns how many cells the body would fall before at least one part lands on solid.
function computeDropDistance(body: Coord[], state: GameState, excludeId: number): number {
    let drop = 0;
    while (true) {
        const nextDrop = drop + 1;
        // Check if any part would land out-of-bounds or on something solid below
        for (const part of body) {
            const ny = part.y + nextDrop;
            // Fell out of the grid entirely — stop here (the bot will be removed by the engine)
            if (ny >= state.height) return drop;
            if (isSolid(part.x, ny, state, excludeId)) return drop;
        }
        drop = nextDrop;
    }
}

// Returns a copy of body shifted down by the drop distance.
function applyGravity(body: Coord[], state: GameState, excludeId: number): Coord[] {
    const drop = computeDropDistance(body, state, excludeId);
    return body.map(part => ({ x: part.x, y: part.y + drop }));
}

// =============================================================================
// Move Simulator
// =============================================================================

// Simulates one move of snakebot `sb` in direction `dir` against game `state`.
// Returns the resulting body after movement and gravity, or null if the bot dies.
//
// Rules modeled:
//  - Head enters platform or body part (excluding own tail, which vacates) → head collision.
//    * body.length > 3: head is destroyed, body.slice(1) is the new body (≥3 parts remain).
//    * body.length <= 3: bot is removed entirely → return null.
//  - Head enters power source → bot grows: [newHead, ...body].
//  - Head enters free cell → bot slides: [newHead, ...body.slice(0, -1)].
//  - After movement, gravity is applied.
//  - Any part falling below the grid → return null (bot removed).
function simulateMove(sb: Snakebot, dir: Direction, state: GameState): Coord[] | null {
    const head = sb.body[0];
    const delta = DIR_DELTA[dir];
    const newHead: Coord = { x: head.x + delta.x, y: head.y + delta.y };

    // Moving outside the horizontal grid bounds is lethal — no ground exists outside.
    if (newHead.x < 0 || newHead.x >= state.width) return null;

    // Own tail vacates this turn, so exclude it from the solid check.
    const ownTail = sb.body[sb.body.length - 1];

    // Is newHead a platform?
    const hitsWall = isPlatform(newHead.x, newHead.y, state);

    // Does newHead collide with any body part that will still be occupying that cell?
    // Own body[0..n-2] shift forward; own body[n-1] (tail) vacates — so body[1..n-2] block.
    // Opponent bodies are entirely solid (assumed static).
    let hitsBody = false;
    for (const [id, other] of state.snakebots) {
        if (id === sb.id) {
            // Own body: segments [1..n-2] remain; [0] (head) moves; [n-1] (tail) vacates.
            for (let i = 1; i < other.body.length - 1; i++) {
                if (coordEq(other.body[i], newHead)) { hitsBody = true; break; }
            }
        } else {
            // Opponent body: treat all parts as static obstacles.
            for (const part of other.body) {
                if (coordEq(part, newHead)) { hitsBody = true; break; }
            }
        }
        if (hitsBody) break;
    }

    const eats = hasPowerSource(newHead.x, newHead.y, state);

    let newBody: Coord[];

    if (hitsWall || hitsBody) {
        // Head collision: head is destroyed.
        // Referee: body.size() <= 3 → bot dies entirely (need >3 parts to survive behead).
        if (sb.body.length <= 3) return null;
        newBody = sb.body.slice(1);             // body[1] becomes new head
    } else if (eats) {
        // Power source: bot grows.
        newBody = [newHead, ...sb.body];
    } else {
        // Normal move: slide forward, tail vacates.
        newBody = [newHead, ...sb.body.slice(0, -1)];
    }

    // Apply gravity.
    const fallen = applyGravity(newBody, state, sb.id);

    // If any part is below the grid the bot is removed.
    if (fallen.some(p => p.y >= state.height)) return null;

    return fallen;
}

// =============================================================================
// BFS Pathfinding
// =============================================================================

function coordKey(c: Coord): string {
    return `${c.x},${c.y}`;
}

interface BfsStepResult {
    pos: Coord;         // where the head settles (for onward BFS exploration)
    atePS: Coord | null; // power source consumed on this step (if any)
}

// One-step head-only movement for BFS traversal (no body tracking).
// Moves the head in `dir`, then applies gravity using the static obstacle map.
// Head collision with a platform or opponent body returns null (impassable).
// Returns { pos, atePS } where:
//   pos    — head's settled position after gravity (use for onward BFS expansion)
//   atePS  — the power source cell that was eaten this step, or null
function bfsStep(head: Coord, dir: Direction, state: GameState, sbId: number): BfsStepResult | null {
    const delta = DIR_DELTA[dir];
    const nx = head.x + delta.x;
    const ny = head.y + delta.y;

    // Moving outside horizontal bounds is lethal — no ground exists outside the grid.
    if (nx < 0 || nx >= state.width) return null;

    // Platform: head collision, treated as impassable in BFS.
    if (isPlatform(nx, ny, state)) return null;

    // Any opponent body part: impassable.
    for (const [id, sb] of state.snakebots) {
        if (id === sbId) continue;
        if (sb.body.some(p => p.x === nx && p.y === ny)) return null;
    }

    // If the head moves directly onto a power source, it eats it.
    // The power source is removed, then gravity applies (skipping the eaten cell).
    if (hasPowerSource(nx, ny, state)) {
        const atePS: Coord = { x: nx, y: ny };
        // Apply gravity after eating: the eaten PS is no longer solid.
        // We fall from ny downward, ignoring the eaten PS at ny.
        let cy = ny;
        while (true) {
            const below = cy + 1;
            if (below >= state.height) return null;  // falls off bottom
            if (isPlatform(nx, below, state)) break;
            // Do NOT break for the eaten PS position (it's gone)
            if (hasPowerSource(nx, below, state) && below !== ny) break;
            if ([...state.snakebots.values()].some(s => s.body.some(p => p.x === nx && p.y === below))) break;
            cy = below;
        }
        return { pos: { x: nx, y: cy }, atePS };
    }

    // Apply gravity: drop from (nx, ny) until the cell below is solid.
    // Cells above the grid (ny < 0) are valid; keep falling until landing.
    let cy = ny;
    while (true) {
        const below = cy + 1;
        if (below >= state.height) return null;  // fell out of the grid
        if (isPlatform(nx, below, state)) break;
        if (hasPowerSource(nx, below, state)) break;
        if ([...state.snakebots.values()].some(s => s.body.some(p => p.x === nx && p.y === below))) break;
        cy = below;
    }

    return { pos: { x: nx, y: cy }, atePS: null };
}

interface Goal {
    target: Coord;      // power source being targeted
    firstDir: Direction; // direction of the first step toward it
    dist: number;       // BFS hop count to reach it
}

// BFS from the head of `sb`. Returns all reachable power sources with the
// direction of the first step toward each, sorted by distance (closest first).
// Step 1 uses simulateMove for accuracy (full body physics).
// Subsequent steps use bfsStep (head-only approximation).
function bfsAllPowerSources(sb: Snakebot, state: GameState): Goal[] {
    const goals: Goal[] = [];
    if (state.powerSources.length === 0) return goals;

    const start = sb.body[0];
    const queue: Array<{ pos: Coord; firstDir: Direction; dist: number }> = [];
    const visited = new Set<string>();
    visited.add(coordKey(start));

    // Seed queue with all valid first moves using the accurate simulator.
    for (const dir of DIRECTIONS) {
        if (dir === oppositeDir(sb.direction)) continue;
        const delta = DIR_DELTA[dir];
        const preGravityHead: Coord = { x: start.x + delta.x, y: start.y + delta.y };
        const result = simulateMove(sb, dir, state);
        if (result === null) continue;
        // Check if the pre-gravity position (where the head moves before physics)
        // is a power source — simulateMove consumes it and gravity drops the head further,
        // so the post-gravity head position won't match the power source cell.
        if (hasPowerSource(preGravityHead.x, preGravityHead.y, state)) {
            goals.push({ target: preGravityHead, firstDir: dir, dist: 1 });
        }
        const newHead = result[0];
        const key = coordKey(newHead);
        if (!visited.has(key)) {
            visited.add(key);
            queue.push({ pos: newHead, firstDir: dir, dist: 1 });
        }
    }

    let qi = 0;
    while (qi < queue.length) {
        const { pos, firstDir, dist } = queue[qi++];

        // Check if this resting position is itself a power source — only possible when
        // the gravity loop in bfsStep stops exactly at the PS (solid directly below it).
        if (hasPowerSource(pos.x, pos.y, state)) {
            goals.push({ target: pos, firstDir, dist });
            // Continue expanding from the post-eat resting position (pos is already there).
        }

        // Expand neighbours using the head-only approximation for steps 2+.
        for (const dir of DIRECTIONS) {
            const step = bfsStep(pos, dir, state, sb.id);
            if (step === null) continue;
            // If this step ate a power source, record it as a goal.
            if (step.atePS !== null) {
                const psKey = coordKey(step.atePS);
                if (!visited.has(psKey)) {
                    goals.push({ target: step.atePS, firstDir, dist: dist + 1 });
                    // Don't add psKey to visited — the exploration continues from step.pos
                    // (the post-eat position), not from the eaten PS cell.
                }
            }
            // Continue BFS exploration from the settled post-gravity position.
            const key = coordKey(step.pos);
            if (visited.has(key)) continue;
            visited.add(key);
            queue.push({ pos: step.pos, firstDir, dist: dist + 1 });
        }
    }

    goals.sort((a, b) => a.dist - b.dist);
    return goals;
}

// =============================================================================
// Goal Assignment
// =============================================================================

// Assigns each alive bot a goal (target power source + first direction toward it).
// Uses a greedy nearest-first deduplication: if two bots compete for the same
// power source, the closer one wins and the other is assigned its next best target.
// Bots with no reachable power source receive no goal.
function assignGoals(state: GameState): Map<number, Goal> {
    const assigned = new Map<number, Goal>();

    // Collect all (bot, goal) candidates and sort by distance globally.
    const candidates: Array<{ id: number; goal: Goal }> = [];
    for (const id of state.myIds) {
        const sb = state.snakebots.get(id);
        if (!sb) continue;
        const goals = bfsAllPowerSources(sb, state);
        for (const goal of goals) {
            candidates.push({ id, goal });
        }
    }
    candidates.sort((a, b) => a.goal.dist - b.goal.dist);

    const takenBots = new Set<number>();
    const takenTargets = new Set<string>();

    for (const { id, goal } of candidates) {
        if (takenBots.has(id)) continue;
        const key = coordKey(goal.target);
        if (takenTargets.has(key)) continue;
        takenBots.add(id);
        takenTargets.add(key);
        assigned.set(id, goal);
    }

    return assigned;
}

// =============================================================================
// Command Builder
// =============================================================================

// Assigns goals via BFS, then emits one direction command per alive bot.
// Every bot gets a command — if the BFS goal direction would kill the bot,
// or if no goal exists, we pick the safest available direction.
//
// Direction scoring (highest wins):
//   - Lethal (simulateMove returns null): skip
//   - Head collision (body shrinks): score = -100 (last resort, one more collision kills)
//   - Stuck (body identical to before): score = 1 (survives but makes no progress)
//   - Safe move: score = 10 + followUpCount + goalBonus
function chooseMoves(state: GameState): string {
    const cmds: string[] = [];
    const goals = assignGoals(state);

    for (const id of state.myIds) {
        const sb = state.snakebots.get(id);
        if (!sb) continue;

        const goal = goals.get(id);

        let bestDir: Direction | null = null;
        let bestScore = -Infinity;

        for (const dir of DIRECTIONS) {
            if (dir === oppositeDir(sb.direction)) continue;
            const simResult = simulateMove(sb, dir, state);
            if (simResult === null) continue;

            let score: number;

            // Head collision: body shrunk (head was destroyed).
            if (simResult.length < sb.body.length) {
                score = -100;
            }
            // Stuck: body ended up in the exact same position (gravity pulled us back).
            else if (simResult.length === sb.body.length &&
                     simResult.every((p, i) => p.x === sb.body[i].x && p.y === sb.body[i].y)) {
                score = 1;
            }
            // Genuine safe move: count follow-up directions for lookahead.
            else {
                const tempSb: Snakebot = { id, body: simResult, direction: dir, isMine: true };
                let followUps = 0;
                for (const nextDir of DIRECTIONS) {
                    if (nextDir === oppositeDir(dir)) continue;
                    const nextSim = simulateMove(tempSb, nextDir, state);
                    if (nextSim !== null && nextSim.length >= tempSb.body.length) {
                        // Only count follow-ups that don't cause head collision.
                        followUps++;
                    }
                }
                score = 10 + followUps;
            }

            // Bonus for goal direction (pursuing power sources).
            if (goal !== undefined && dir === goal.firstDir) {
                score += 5;
            }

            if (score > bestScore) {
                bestScore = score;
                bestDir = dir;
            }
        }

        if (bestDir !== null) {
            cmds.push(`${id} ${bestDir}`);
            directionCache.set(id, bestDir);
        }
        // If no direction survives at all, bot is doomed — don't emit a command.
    }

    return cmds.length > 0 ? cmds.join(';') : 'WAIT';
}

// =============================================================================
// Direction Cache — persists the current direction for each snakebot across turns
// =============================================================================

const directionCache = new Map<number, Direction>();

// Infers direction from body pose and updates the cache.
// Falls back to the cached value when the body has fewer than 2 parts.
function updateSnakebotDirection(sb: Snakebot): void {
    const inferred = inferDirection(sb.body);
    if (inferred !== null) {
        directionCache.set(sb.id, inferred);
        sb.direction = inferred;
    } else {
        sb.direction = directionCache.get(sb.id) ?? 'UP';
    }
}

// =============================================================================
// Initialization — runs once, following botV1.ts parse order
// =============================================================================

const myId: number = parseInt(readline());
const width: number = parseInt(readline());
const height: number = parseInt(readline());

const grid: string[] = [];
for (let i = 0; i < height; i++) {
    grid.push(readline());
}

const snakebotsPerPlayer: number = parseInt(readline());

const myIds = new Set<number>();
for (let i = 0; i < snakebotsPerPlayer; i++) {
    myIds.add(parseInt(readline()));
}

const oppIds = new Set<number>();
for (let i = 0; i < snakebotsPerPlayer; i++) {
    oppIds.add(parseInt(readline()));
}

// Seed direction cache — starting direction per rules is UP
for (const id of myIds) directionCache.set(id, 'UP');
for (const id of oppIds) directionCache.set(id, 'UP');

const state: GameState = {
    grid,
    width,
    height,
    myId,
    myIds,
    oppIds,
    snakebots: new Map<number, Snakebot>(),
    powerSources: [],
    turn: 0,
};

// =============================================================================
// Game Loop
// =============================================================================

while (true) {
    state.turn++;

    // --- Power sources ---
    const powerSourceCount: number = parseInt(readline());
    state.powerSources = [];
    for (let i = 0; i < powerSourceCount; i++) {
        const inputs: string[] = readline().split(' ');
        state.powerSources.push({ x: parseInt(inputs[0]), y: parseInt(inputs[1]) });
    }

    // --- Snakebots ---
    state.snakebots = new Map<number, Snakebot>();
    const snakebotCount: number = parseInt(readline());
    for (let i = 0; i < snakebotCount; i++) {
        const inputs: string[] = readline().split(' ');
        const id: number = parseInt(inputs[0]);
        const body: Coord[] = parseBody(inputs[1]);
        const sb: Snakebot = {
            id,
            body,
            direction: directionCache.get(id) ?? 'UP',
            isMine: myIds.has(id),
        };
        updateSnakebotDirection(sb);
        state.snakebots.set(id, sb);
    }

    // --- Debug: log bot state and move decisions (first 3 turns) ---
    if (state.turn <= 3) {
        console.error(`=== TURN ${state.turn} === grid ${state.width}x${state.height}, PS=${state.powerSources.length}, bots=${state.snakebots.size}`);
        for (const [id, sb] of state.snakebots) {
            const bodyStr = sb.body.map(p => `(${p.x},${p.y})`).join('-');
            const mine = sb.isMine ? 'MINE' : 'OPP';
            console.error(`  bot${id}[${mine}]: dir=${sb.direction} body=${bodyStr}`);
        }
        for (const id of state.myIds) {
            const sb = state.snakebots.get(id);
            if (!sb) { console.error(`  bot${id}: DEAD`); continue; }
            const head = sb.body[0];
            for (const dir of DIRECTIONS) {
                const opp = oppositeDir(sb.direction);
                if (dir === opp) { console.error(`  bot${id} ${dir}: SKIP(opposite of ${sb.direction})`); continue; }
                const delta = DIR_DELTA[dir];
                const rawHead = { x: head.x + delta.x, y: head.y + delta.y };
                const sim = simulateMove(sb, dir, state);
                if (sim === null) {
                    console.error(`  bot${id} ${dir}: LETHAL (rawHead=${rawHead.x},${rawHead.y})`);
                } else {
                    console.error(`  bot${id} ${dir}: SAFE -> body=${sim.map(p => `(${p.x},${p.y})`).join('-')}`);
                }
            }
        }
    }

    // --- Strategy ---
    console.log(chooseMoves(state));
}
