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

// Numeric direction encoding for fast array-indexed lookups
const DIR_UP = 0, DIR_DOWN = 1, DIR_LEFT = 2, DIR_RIGHT = 3;
const DIR_DX = [0, 0, -1, 1];
const DIR_DY = [-1, 1, 0, 0];
const DIR_NAMES: Direction[] = ['UP', 'DOWN', 'LEFT', 'RIGHT'];
const DIR_OPPOSITE = [DIR_DOWN, DIR_UP, DIR_RIGHT, DIR_LEFT];

// Map string direction to numeric index
function dirToNum(dir: Direction): number {
    switch (dir) {
        case 'UP':    return DIR_UP;
        case 'DOWN':  return DIR_DOWN;
        case 'LEFT':  return DIR_LEFT;
        case 'RIGHT': return DIR_RIGHT;
    }
}

interface Snakebot {
    id: number;
    body: Coord[];   // body[0] is the head
    direction: Direction;
    dirNum: number;   // numeric direction for fast lookups
    isMine: boolean;
}

interface GameState {
    width: number;
    height: number;
    myId: number;
    myIds: Set<number>;
    oppIds: Set<number>;
    snakebots: Map<number, Snakebot>;
    powerSources: Coord[];
    turn: number;
    // --- Precomputed at init (static, never change) ---
    platformGrid: Uint8Array;       // flat array: 1 = platform, 0 = free
    platformLandingRow: Int16Array;  // for each cell, the y where gravity lands (platforms only)
    // --- Rebuilt each turn (dynamic) ---
    psSet: Set<number>;             // encoded coords of power sources
    bodySet: Set<number>;           // encoded coords of all snake body parts
    bodyOwner: Map<number, number>; // encoded coord → snake ID
}

// =============================================================================
// Coord Encoding — numeric key for O(1) lookups, no string allocation
// =============================================================================

let W = 0;  // set during init, used by encode()

function encode(x: number, y: number): number {
    return y * W + x;
}

function decodeX(enc: number): number {
    return enc % W;
}

function decodeY(enc: number): number {
    return (enc / W) | 0;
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

// Gravity-aware distance: horizontal moves + upward vertical moves only.
// Downward movement (toward larger y) is free because of gravity.
// Much more accurate than Manhattan distance on gravity-based levels.
function gravityAwareDist(hx: number, hy: number, px: number, py: number): number {
    // py > hy means the PS is below the head (larger y = lower on screen) — free vertical.
    return Math.abs(hx - px) + Math.max(0, hy - py);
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
// Grid Query Helpers — O(1) lookups using precomputed/per-turn data
// =============================================================================

function isPlatform(x: number, y: number, state: GameState): boolean {
    if (x < 0 || x >= state.width || y < 0 || y >= state.height) return false;
    return state.platformGrid[encode(x, y)] === 1;
}

function hasPowerSource(x: number, y: number, state: GameState): boolean {
    return state.psSet.has(encode(x, y));
}

function hasSnakebotBody(x: number, y: number, state: GameState, excludeId?: number): boolean {
    const enc = encode(x, y);
    if (!state.bodySet.has(enc)) return false;
    if (excludeId === undefined) return true;
    return state.bodyOwner.get(enc) !== excludeId;
}

function hasSnakebotBodyFast(enc: number, state: GameState, excludeId?: number): boolean {
    if (!state.bodySet.has(enc)) return false;
    if (excludeId === undefined) return true;
    return state.bodyOwner.get(enc) !== excludeId;
}

// A cell is solid if it contains a platform, a power source, or any snakebot body part.
function isSolid(x: number, y: number, state: GameState, excludeId?: number): boolean {
    const enc = encode(x, y);
    return state.platformGrid[enc] === 1
        || state.psSet.has(enc)
        || hasSnakebotBodyFast(enc, state, excludeId);
}

// =============================================================================
// Gravity Helpers — uses precomputed platformLandingRow for fast gravity
// =============================================================================

// Returns how many cells the body would fall. Uses platformLandingRow as an
// upper bound, then scans only for dynamic obstacles (PS, bodies) in between.
// eatenPS: optional set of encoded PS coords to ignore (already eaten in beam search).
function computeDropDistance(body: Coord[], state: GameState, excludeId: number, eatenPS?: Set<number>): number {
    // Find the maximum drop constrained by platforms only (from precomputed table)
    let maxPlatformDrop = Infinity;
    for (const part of body) {
        const landing = state.platformLandingRow[encode(part.x, part.y)];
        const drop = landing - part.y;
        if (drop < maxPlatformDrop) maxPlatformDrop = drop;
    }

    // Now scan for dynamic obstacles (PS, bodies) between 1 and maxPlatformDrop
    let drop = 0;
    while (drop < maxPlatformDrop) {
        const nextDrop = drop + 1;
        for (const part of body) {
            const ny = part.y + nextDrop;
            if (ny >= state.height) return drop;
            const enc = encode(part.x, ny);
            if (state.psSet.has(enc) && !(eatenPS && eatenPS.has(enc))) return drop;
            if (hasSnakebotBodyFast(enc, state, excludeId)) return drop;
        }
        drop = nextDrop;
    }
    return drop;
}

// Returns a copy of body shifted down by the drop distance.
function applyGravity(body: Coord[], state: GameState, excludeId: number, eatenPS?: Set<number>): Coord[] {
    const drop = computeDropDistance(body, state, excludeId, eatenPS);
    if (drop === 0) return body;
    return body.map(part => ({ x: part.x, y: part.y + drop }));
}

// =============================================================================
// Move Simulator
// =============================================================================

// Simulates one move of snakebot `sb` in direction `dir` against game `state`.
// Returns the resulting body after movement and gravity, or null if the bot dies.
// Uses O(1) lookups via bodySet/bodyOwner for collision detection.
function simulateMove(sb: Snakebot, dir: Direction, state: GameState): Coord[] | null {
    const head = sb.body[0];
    const delta = DIR_DELTA[dir];
    const newHead: Coord = { x: head.x + delta.x, y: head.y + delta.y };

    // Moving outside the horizontal grid bounds is lethal.
    if (newHead.x < 0 || newHead.x >= state.width) return null;
    if (newHead.y < 0 || newHead.y >= state.height) return null;

    const nhEnc = encode(newHead.x, newHead.y);

    // Is newHead a platform?
    const hitsWall = state.platformGrid[nhEnc] === 1;

    // Does newHead collide with any body part?
    // Own tail vacates this turn so it doesn't count.
    // Own head moves, so body[0] doesn't block at its old position.
    // We check: is there any body at newHead? If it's our own snake's tail, it's fine.
    let hitsBody = false;
    if (state.bodySet.has(nhEnc)) {
        const ownerId = state.bodyOwner.get(nhEnc)!;
        if (ownerId !== sb.id) {
            // Opponent body part — collision.
            hitsBody = true;
        } else {
            // Own body — check if it's the tail (which vacates).
            const ownTail = sb.body[sb.body.length - 1];
            if (!(newHead.x === ownTail.x && newHead.y === ownTail.y)) {
                hitsBody = true;
            }
        }
    }

    const eats = state.psSet.has(nhEnc);

    let newBody: Coord[];

    if (hitsWall || hitsBody) {
        if (sb.body.length <= 3) return null;
        // Beheading: the snake moved forward (head added, tail removed),
        // then the new head is destroyed. Result = old body minus the tail.
        newBody = sb.body.slice(0, -1);
    } else if (eats) {
        newBody = [newHead, ...sb.body];
    } else {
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

interface BfsStepResult {
    pos: Coord;         // where the head settles (for onward BFS exploration)
    atePS: Coord | null; // power source consumed on this step (if any)
}

// One-step head-only movement for BFS traversal (no body tracking).
// Uses O(1) lookups via psSet/bodyOwner/platformGrid.
function bfsStep(head: Coord, dir: Direction, state: GameState, sbId: number): BfsStepResult | null {
    const delta = DIR_DELTA[dir];
    const nx = head.x + delta.x;
    const ny = head.y + delta.y;

    if (nx < 0 || nx >= state.width) return null;
    if (ny < 0 || ny >= state.height) return null;

    const nEnc = encode(nx, ny);

    // Platform: head collision, impassable.
    if (state.platformGrid[nEnc] === 1) return null;

    // Opponent body part: impassable (O(1) via bodyOwner).
    if (state.bodySet.has(nEnc) && state.bodyOwner.get(nEnc) !== sbId) return null;

    // Eating a power source.
    if (state.psSet.has(nEnc)) {
        const atePS: Coord = { x: nx, y: ny };
        const ateEnc = nEnc;
        // Gravity after eating: the eaten PS is removed, drop until solid below.
        // Use platformLandingRow as upper bound, scan for dynamic obstacles.
        let cy = ny;
        const landingY = state.platformLandingRow[nEnc];
        while (cy < landingY) {
            const below = cy + 1;
            if (below >= state.height) return null;
            const belowEnc = encode(nx, below);
            // Eaten PS is gone, skip it
            if (belowEnc !== ateEnc && state.psSet.has(belowEnc)) break;
            if (state.bodySet.has(belowEnc)) break;
            cy = below;
        }
        return { pos: { x: nx, y: cy }, atePS };
    }

    // Normal gravity: drop until solid below.
    let cy = ny;
    const landingY = state.platformLandingRow[nEnc];
    while (cy < landingY) {
        const below = cy + 1;
        if (below >= state.height) return null;
        const belowEnc = encode(nx, below);
        if (state.psSet.has(belowEnc)) break;
        if (state.bodySet.has(belowEnc)) break;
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
// Uses numeric coord encoding for visited set (zero string allocation).
function bfsAllPowerSources(sb: Snakebot, state: GameState): Goal[] {
    const goals: Goal[] = [];
    if (state.powerSources.length === 0) return goals;

    const start = sb.body[0];
    const queue: Array<{ pos: Coord; firstDir: Direction; dist: number }> = [];
    const visited = new Set<number>();
    visited.add(encode(start.x, start.y));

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
        const key = encode(newHead.x, newHead.y);
        if (!visited.has(key)) {
            visited.add(key);
            queue.push({ pos: newHead, firstDir: dir, dist: 1 });
        }
    }

    let qi = 0;
    while (qi < queue.length) {
        const { pos, firstDir, dist } = queue[qi++];

        // Check if this resting position is itself a power source.
        if (hasPowerSource(pos.x, pos.y, state)) {
            goals.push({ target: pos, firstDir, dist });
        }

        // Expand neighbours using the head-only approximation for steps 2+.
        for (const dir of DIRECTIONS) {
            const step = bfsStep(pos, dir, state, sb.id);
            if (step === null) continue;
            if (step.atePS !== null) {
                const psKey = encode(step.atePS.x, step.atePS.y);
                if (!visited.has(psKey)) {
                    goals.push({ target: step.atePS, firstDir, dist: dist + 1 });
                }
            }
            const key = encode(step.pos.x, step.pos.y);
            if (visited.has(key)) continue;
            visited.add(key);
            queue.push({ pos: step.pos, firstDir, dist: dist + 1 });
        }
    }

    goals.sort((a, b) => a.dist - b.dist);
    return goals;
}

interface SimSnakebot {
    id: number;
    body: Coord[];
    direction: Direction;
    isMine: boolean;
    atePowerSource: boolean;
}

interface TurnSimulationResult {
    snakebots: Map<number, SimSnakebot>;
    remainingPowerSources: Coord[];
    remainingPsSet: Set<number>;
    occupancyCount: Map<number, number>;
    myAlive: number;
    oppAlive: number;
    myLength: number;
    oppLength: number;
    myEaten: number;
    oppEaten: number;
}

interface ChosenMove {
    id: number;
    dir: Direction;
}

interface PowerSourceRaceInfo {
    myEta: number;
    oppEta: number;
    myReachers: number;
    oppReachers: number;
}

// =============================================================================
// Game Simulation & Scoring
// =============================================================================

const ROOT_PROFILE_LIMIT = 3;  // max opponent behavior profiles

function getLegalDirections(currentDir: Direction): Direction[] {
    const blocked = oppositeDir(currentDir);
    return DIRECTIONS.filter(dir => dir !== blocked);
}

function buildOccupancyCount(snakes: Iterable<{ body: Coord[] }>): Map<number, number> {
    const occupancy = new Map<number, number>();
    for (const sb of snakes) {
        for (const part of sb.body) {
            const enc = encode(part.x, part.y);
            occupancy.set(enc, (occupancy.get(enc) ?? 0) + 1);
        }
    }
    return occupancy;
}

function chooseGreedyDirection(sb: Snakebot, state: GameState): Direction {
    const legalDirs = getLegalDirections(sb.direction);
    let bestDir = legalDirs[0];
    let bestScore = -Infinity;

    for (const dir of legalDirs) {
        const result = simulateMove(sb, dir, state);
        if (result === null) continue;

        const delta = DIR_DELTA[dir];
        const preHead = { x: sb.body[0].x + delta.x, y: sb.body[0].y + delta.y };
        let score = 0;
        if (preHead.x >= 0 && preHead.x < state.width && preHead.y >= 0 && preHead.y < state.height) {
            if (state.psSet.has(encode(preHead.x, preHead.y))) score += 180;
        }

        const head = result[0];
        let minDist = Infinity;
        for (const ps of state.powerSources) {
            const dist = manhattanDist(head, ps);
            if (dist < minDist) minDist = dist;
        }
        if (minDist < Infinity) score -= minDist * 6;
        score += (result.length - sb.body.length) * 40;
        score += result.length * 3;

        if (score > bestScore) {
            bestScore = score;
            bestDir = dir;
        }
    }

    return bestDir;
}

function chooseSafeDirection(sb: Snakebot, state: GameState): Direction {
    const legalDirs = getLegalDirections(sb.direction);
    let bestDir = legalDirs[0];
    let bestScore = -Infinity;

    for (const dir of legalDirs) {
        const result = simulateMove(sb, dir, state);
        if (result === null) continue;

        const head = result[0];
        let safeMoves = 0;
        for (const nextDir of DIRECTIONS) {
            if (nextDir === oppositeDir(dir)) continue;
            const delta = DIR_DELTA[nextDir];
            const nx = head.x + delta.x;
            const ny = head.y + delta.y;
            if (nx < 0 || nx >= state.width || ny < 0 || ny >= state.height) continue;
            const enc = encode(nx, ny);
            if (state.platformGrid[enc] === 1) continue;
            if (state.bodySet.has(enc) && state.bodyOwner.get(enc) !== sb.id) continue;
            safeMoves++;
        }

        const score = safeMoves * 20 + result.length * 2;
        if (score > bestScore) {
            bestScore = score;
            bestDir = dir;
        }
    }

    return bestDir;
}

function buildOpponentProfiles(state: GameState): Array<Map<number, Direction>> {
    const opponentIds = Array.from(state.oppIds).sort((a, b) => a - b);
    const profiles: Array<Map<number, Direction>> = [];
    const seen = new Set<string>();

    const profileFactories = [
        (sb: Snakebot) => sb.direction,
        (sb: Snakebot) => chooseGreedyDirection(sb, state),
        (sb: Snakebot) => chooseSafeDirection(sb, state),
    ];

    for (const factory of profileFactories) {
        const profile = new Map<number, Direction>();
        for (const id of opponentIds) {
            const sb = state.snakebots.get(id);
            if (!sb) continue;
            profile.set(id, factory(sb));
        }

        const key = opponentIds
            .filter(id => profile.has(id))
            .map(id => `${id}:${profile.get(id)}`)
            .join('|');
        if (!seen.has(key)) {
            seen.add(key);
            profiles.push(profile);
        }
        if (profiles.length >= ROOT_PROFILE_LIMIT) break;
    }

    return profiles.length > 0 ? profiles : [new Map<number, Direction>()];
}

function botIsBlockedFromFalling(
    bot: SimSnakebot,
    snakes: SimSnakebot[],
    blockedIds: Set<number>,
    remainingPsSet: Set<number>,
    state: GameState
): boolean {
    for (const part of bot.body) {
        const ny = part.y + 1;
        if (ny >= state.height) continue;

        const enc = encode(part.x, ny);
        if (state.platformGrid[enc] === 1) return true;
        if (remainingPsSet.has(enc)) return true;

        for (const other of snakes) {
            if (other.id === bot.id || !blockedIds.has(other.id)) continue;
            for (const otherPart of other.body) {
                if (otherPart.x === part.x && otherPart.y === ny) {
                    return true;
                }
            }
        }
    }

    return false;
}

function applySimultaneousGravity(
    snakes: Map<number, SimSnakebot>,
    remainingPsSet: Set<number>,
    state: GameState
): void {
    while (true) {
        const active = Array.from(snakes.values()).filter(sb => sb.body.length > 0);
        if (active.length === 0) return;

        const blockedIds = new Set<number>();
        let changed = true;

        while (changed) {
            changed = false;
            for (const sb of active) {
                if (blockedIds.has(sb.id)) continue;
                if (botIsBlockedFromFalling(sb, active, blockedIds, remainingPsSet, state)) {
                    blockedIds.add(sb.id);
                    changed = true;
                }
            }
        }

        if (blockedIds.size === active.length) return;

        for (const sb of active) {
            if (blockedIds.has(sb.id)) continue;
            sb.body = sb.body.map(part => ({ x: part.x, y: part.y + 1 }));
        }

        for (const sb of active) {
            if (sb.body.some(part => part.y >= state.height)) {
                snakes.delete(sb.id);
            }
        }
    }
}

function simulateSimultaneousTurn(
    state: GameState,
    myMoves: Map<number, Direction>,
    oppMoves: Map<number, Direction>
): TurnSimulationResult {
    const intents = new Map<number, { dir: Direction; head: Coord; enc: number | null; eats: boolean }>();
    const persistentOccupancy = buildOccupancyCount(state.snakebots.values());

    for (const [id, sb] of state.snakebots) {
        const dir = sb.isMine
            ? (myMoves.get(id) ?? sb.direction)
            : (oppMoves.get(id) ?? sb.direction);
        const delta = DIR_DELTA[dir];
        const head = { x: sb.body[0].x + delta.x, y: sb.body[0].y + delta.y };
        const inside = head.x >= 0 && head.x < state.width && head.y >= 0 && head.y < state.height;
        const enc = inside ? encode(head.x, head.y) : null;
        const eats = enc !== null && state.psSet.has(enc);
        intents.set(id, { dir, head, enc, eats });

        if (!eats) {
            const tail = sb.body[sb.body.length - 1];
            const tailEnc = encode(tail.x, tail.y);
            const count = persistentOccupancy.get(tailEnc) ?? 0;
            if (count <= 1) persistentOccupancy.delete(tailEnc);
            else persistentOccupancy.set(tailEnc, count - 1);
        }
    }

    const targetGroups = new Map<number, number[]>();
    for (const [id, intent] of intents) {
        if (intent.enc === null) continue;
        const group = targetGroups.get(intent.enc) ?? [];
        group.push(id);
        targetGroups.set(intent.enc, group);
    }

    const headCollisionIds = new Set<number>();
    for (const [enc, ids] of targetGroups) {
        if (ids.length <= 1) continue;
        if (state.psSet.has(enc)) continue;
        for (const id of ids) headCollisionIds.add(id);
    }

    const snakes = new Map<number, SimSnakebot>();
    const eatenPs = new Set<number>();

    for (const [id, sb] of state.snakebots) {
        const intent = intents.get(id)!;
        const head = intent.head;
        const enc = intent.enc;
        const outside = enc === null;
        const hitsWall = enc !== null && state.platformGrid[enc] === 1;
        const hitsBody = enc !== null && (persistentOccupancy.get(enc) ?? 0) > 0;
        const hitsHead = enc !== null && headCollisionIds.has(id);

        if (outside) continue;

        let newBody: Coord[] | null;
        if (hitsWall || hitsBody || hitsHead) {
            if (sb.body.length <= 3) {
                newBody = null;
            } else {
                newBody = sb.body.slice(0, -1);
            }
        } else if (intent.eats) {
            newBody = [head, ...sb.body];
            eatenPs.add(enc!);
        } else {
            newBody = [head, ...sb.body.slice(0, -1)];
        }

        if (newBody === null) continue;

        snakes.set(id, {
            id,
            body: newBody,
            direction: intent.dir,
            isMine: sb.isMine,
            atePowerSource: intent.eats,
        });
    }

    const remainingPowerSources = state.powerSources.filter(ps => !eatenPs.has(encode(ps.x, ps.y)));
    const remainingPsSet = new Set<number>();
    for (const ps of remainingPowerSources) remainingPsSet.add(encode(ps.x, ps.y));

    applySimultaneousGravity(snakes, remainingPsSet, state);

    const occupancyCount = buildOccupancyCount(snakes.values());
    let myAlive = 0;
    let oppAlive = 0;
    let myLength = 0;
    let oppLength = 0;
    let myEaten = 0;
    let oppEaten = 0;

    for (const sb of snakes.values()) {
        if (sb.isMine) {
            myAlive++;
            myLength += sb.body.length;
            if (sb.atePowerSource) myEaten++;
        } else {
            oppAlive++;
            oppLength += sb.body.length;
            if (sb.atePowerSource) oppEaten++;
        }
    }

    return {
        snakebots: snakes,
        remainingPowerSources,
        remainingPsSet,
        occupancyCount,
        myAlive,
        oppAlive,
        myLength,
        oppLength,
        myEaten,
        oppEaten,
    };
}

function nearestPowerSourceDistance(head: Coord, powerSources: Coord[]): number {
    let best = Infinity;
    for (const ps of powerSources) {
        const dist = gravityAwareDist(head.x, head.y, ps.x, ps.y);
        if (dist < best) best = dist;
    }
    return best;
}

function countImmediateSafeMoves(bot: SimSnakebot, sim: TurnSimulationResult, state: GameState): number {
    const head = bot.body[0];
    const tail = bot.body[bot.body.length - 1];
    let safe = 0;

    for (const dir of DIRECTIONS) {
        if (dir === oppositeDir(bot.direction)) continue;
        const delta = DIR_DELTA[dir];
        const nx = head.x + delta.x;
        const ny = head.y + delta.y;
        if (nx < 0 || nx >= state.width || ny < 0 || ny >= state.height) continue;

        const enc = encode(nx, ny);
        if (state.platformGrid[enc] === 1) continue;
        if (sim.remainingPsSet.has(enc)) continue;

        const occ = sim.occupancyCount.get(enc) ?? 0;
        const ownTailOnly = tail.x === nx && tail.y === ny && occ === 1;
        if (occ > 0 && !ownTailOnly) continue;

        safe++;
    }

    return safe;
}

function estimateOpenArea(bot: SimSnakebot, sim: TurnSimulationResult, state: GameState, maxCells: number): number {
    const start = bot.body[0];
    const startEnc = encode(start.x, start.y);
    const queue = [startEnc];
    const visited = new Set<number>([startEnc]);
    let qi = 0;

    while (qi < queue.length && visited.size < maxCells) {
        const enc = queue[qi++];
        const x = decodeX(enc);
        const y = decodeY(enc);

        for (let i = 0; i < 4; i++) {
            const nx = x + DIR_DX[i];
            const ny = y + DIR_DY[i];
            if (nx < 0 || nx >= state.width || ny < 0 || ny >= state.height) continue;

            const nextEnc = encode(nx, ny);
            if (visited.has(nextEnc)) continue;
            if (state.platformGrid[nextEnc] === 1) continue;
            if (sim.remainingPsSet.has(nextEnc)) continue;
            if ((sim.occupancyCount.get(nextEnc) ?? 0) > 0) continue;

            visited.add(nextEnc);
            queue.push(nextEnc);
            if (visited.size >= maxCells) break;
        }
    }

    return visited.size;
}

function buildPowerSourceRaceTable(derivedState: GameState): Map<number, PowerSourceRaceInfo> {
    const raceTable = new Map<number, PowerSourceRaceInfo>();

    // Use gravity-aware distance for ETA — O(snakes×PS) vs O(snakes×BFS).
    // Downward-PS access is gravity-assisted so vertical cost is asymmetric.
    for (const sb of derivedState.snakebots.values()) {
        const head = sb.body[0];
        for (const ps of derivedState.powerSources) {
            const dist = gravityAwareDist(head.x, head.y, ps.x, ps.y);
            const enc = encode(ps.x, ps.y);

            let info = raceTable.get(enc);
            if (!info) {
                info = {
                    myEta: Infinity,
                    oppEta: Infinity,
                    myReachers: 0,
                    oppReachers: 0,
                };
                raceTable.set(enc, info);
            }

            if (sb.isMine) {
                if (dist < info.myEta) {
                    info.myEta = dist;
                    info.myReachers = 1;
                } else if (dist === info.myEta) {
                    info.myReachers++;
                }
            } else {
                if (dist < info.oppEta) {
                    info.oppEta = dist;
                    info.oppReachers = 1;
                } else if (dist === info.oppEta) {
                    info.oppReachers++;
                }
            }
        }
    }

    return raceTable;
}

function scorePowerSourceRaces(derivedState: GameState, raceTable: Map<number, PowerSourceRaceInfo>): number {
    let score = 0;

    for (const ps of derivedState.powerSources) {
        const enc = encode(ps.x, ps.y);
        const info = raceTable.get(enc);
        if (!info) continue;

        const myEta = info.myEta;
        const oppEta = info.oppEta;

        if (myEta < Infinity && oppEta === Infinity) {
            score += 28 + Math.max(0, 8 - myEta) * 2;
            continue;
        }

        if (oppEta < Infinity && myEta === Infinity) {
            score -= 24 + Math.max(0, 8 - oppEta) * 2;
            continue;
        }

        if (!(myEta < Infinity && oppEta < Infinity)) continue;

        const diff = oppEta - myEta;
        if (diff > 0) {
            score += 16 + Math.min(diff, 4) * 10;
            if (myEta <= 2) score += 6;
        } else if (diff < 0) {
            score -= 14 + Math.min(-diff, 4) * 12;
            if (oppEta <= 2) score -= 6;
        } else {
            // On equal ETA the special rule can still let both sides eat the PS.
            score += info.myReachers * 4;
            score -= info.oppReachers * 3;
        }
    }

    return score;
}

function scoreTurnSimulation(sim: TurnSimulationResult, state: GameState, derivedState: GameState): number {
    let score = 0;
    const raceTable = buildPowerSourceRaceTable(derivedState);

    score += (sim.myAlive - sim.oppAlive) * 700;
    score += (sim.myLength - sim.oppLength) * 90;
    score += (sim.myEaten - sim.oppEaten) * 140;
    // Race-aware bonus on top of individual food pressure.
    score += scorePowerSourceRaces(derivedState, raceTable);

    if (sim.remainingPowerSources.length === 0) {
        score += (sim.myLength - sim.oppLength) * 120;
    }

    for (const sb of sim.snakebots.values()) {
        const head = sb.body[0];
        const nearestPs = nearestPowerSourceDistance(head, sim.remainingPowerSources);
        const safeMoves = countImmediateSafeMoves(sb, sim, state);
        const openArea = estimateOpenArea(sb, sim, state, 24);

        if (sb.isMine) {
            // Individual urgency: push each snake toward food (matches copy 2 baseline).
            if (nearestPs < Infinity) score -= nearestPs * 4;
            score += safeMoves * 22;
            score += openArea * 5;
            score += sb.body.length * 8;
        } else {
            if (nearestPs < Infinity) score += nearestPs * 3;
            score -= safeMoves * 18;
            score -= openArea * 4;
            score -= sb.body.length * 6;
        }
    }

    return score;
}

function formatMovesForDebug(moves: ChosenMove[]): string {
    return moves.map(move => `${move.id}:${move.dir}`).join(',');
}

function createDerivedStateFromSimulation(state: GameState, sim: TurnSimulationResult): GameState {
    const derivedSnakebots = new Map<number, Snakebot>();
    for (const simSb of sim.snakebots.values()) {
        const body = simSb.body.map(part => ({ x: part.x, y: part.y }));
        derivedSnakebots.set(simSb.id, {
            id: simSb.id,
            body,
            direction: simSb.direction,
            dirNum: dirToNum(simSb.direction),
            isMine: simSb.isMine,
        });
    }

    const derivedState: GameState = {
        width: state.width,
        height: state.height,
        myId: state.myId,
        myIds: state.myIds,
        oppIds: state.oppIds,
        snakebots: derivedSnakebots,
        powerSources: sim.remainingPowerSources.map(ps => ({ x: ps.x, y: ps.y })),
        turn: state.turn + 1,
        platformGrid: state.platformGrid,
        platformLandingRow: state.platformLandingRow,
        psSet: new Set<number>(sim.remainingPsSet),
        bodySet: new Set<number>(),
        bodyOwner: new Map<number, number>(),
    };

    for (const [id, sb] of derivedSnakebots) {
        for (const part of sb.body) {
            const enc = encode(part.x, part.y);
            derivedState.bodySet.add(enc);
            derivedState.bodyOwner.set(enc, id);
        }
    }

    return derivedState;
}





// =============================================================================
// Monte Carlo Tree Search (MCTS / UCT)
// =============================================================================
//
// Replaces beam search with UCT-based MCTS for better long-horizon planning.
//
// Algorithm (UCT):
//   1. SELECT:  From root, descend via UCB1 until reaching an unexpanded node.
//   2. EXPAND:  Try one untried joint action, creating a new child node.
//   3. ROLLOUT: From the child, simulate MCTS_ROLLOUT_DEPTH turns with fast
//               greedy/random play and return a normalised cumulative score.
//   4. BACKPROP: Update visit counts and score totals back to root.
//
// After the time budget expires, return the root child with the most visits
// (the "robust child" criterion — highest confidence, not highest mean score).
//
// JOINT ACTIONS:
//   All my snakes commit simultaneously per node. We enumerate safe
//   (non-immediately-lethal) direction combos per node (up to 3^N combos).
//
// OPPONENT MODELING:
//   60/40 mix of greedy and random opponent moves during expansion and rollout.
//

// =============================================================================
// Monte Carlo Tree Search — Flat UCT over joint root actions
// =============================================================================
//
// Replaces per-snake beam search with a flat UCT that evaluates every possible
// joint action (all my snakes simultaneously) using full-physics simulation and
// the existing rich `scoreTurnSimulation` evaluator.
//
// Why flat UCT instead of a deep MCTS tree?
//   - Full joint simulation (simulateSimultaneousTurn) costs ~0.5ms per eval.
//   - With 42ms budget we get ~80 evaluations.
//   - A deep tree at that rate would average <1 visit per node — useless.
//   - Flat UCT concentrates all evaluations at depth-1 root actions, giving
//     ~8–10 samples per action (9 actions for 2 snakes) with strong evaluation.
//   - On turn 1 (950ms budget) we get ~1500 samples — extremely stable.
//
// Algorithm:
//   1. Enumerate all safe joint actions at root (up to 3^N combos).
//   2. Warmup: evaluate each action once with a sampled opponent move.
//   3. UCT loop: pick the action with highest UCB1 score, sample one more
//      evaluation (different random opponent move), update stats.
//   4. Return the action with the highest mean score.
//
// Evaluation per sample:
//   simulateSimultaneousTurn(myMoves, sampledOppMoves)
//   → scoreTurnSimulation (includes race table, open area, proximity)
//

const MCTS_TIME_LIMIT_MS = 42;
const MCTS_FIRST_TURN_TIME_LIMIT_MS = 950;
const MCTS_UCB_C = 0.8;        // exploration constant (lower = more exploit)
const MCTS_SCORE_NORM = 3000.0; // score normalisation for UCB numerical stability
const MCTS_CONTINUATION_DEPTH = 3; // greedy turns added after the 1 joint step

// One candidate joint action at the root with UCB statistics
interface FlatAction {
    myMoves: Map<number, Direction>;
    visits: number;
    totalScore: number;
}

// Enumerate safe joint actions for my alive snakes.
// "Safe" = simulateMove does not return null immediately.
// Falls back to all legal directions if all are lethal for a snake.
function buildJointActions(state: GameState): Array<Map<number, Direction>> {
    const mySnakes = Array.from(state.myIds)
        .map(id => state.snakebots.get(id))
        .filter((sb): sb is Snakebot => sb !== undefined)
        .sort((a, b) => a.id - b.id);

    if (mySnakes.length === 0) return [new Map()];

    const dirsPerSnake: Direction[][] = [];
    for (const sb of mySnakes) {
        const legal = getLegalDirections(sb.direction);
        const safe = legal.filter(dir => simulateMove(sb, dir, state) !== null);
        dirsPerSnake.push(safe.length > 0 ? safe : legal);
    }

    let combos: Array<Map<number, Direction>> = [new Map()];
    for (let i = 0; i < mySnakes.length; i++) {
        const next: Array<Map<number, Direction>> = [];
        for (const combo of combos) {
            for (const dir of dirsPerSnake[i]) {
                const m = new Map(combo);
                m.set(mySnakes[i].id, dir);
                next.push(m);
            }
        }
        combos = next;
    }
    // Shuffle to remove any ordering bias from UCT exploration
    for (let i = combos.length - 1; i > 0; i--) {
        const j = (Math.random() * (i + 1)) | 0;
        [combos[i], combos[j]] = [combos[j], combos[i]];
    }
    return combos;
}

// Sample opponent moves: 60% greedy, 40% random for realistic coverage.
function sampleOppMoves(state: GameState): Map<number, Direction> {
    const moves = new Map<number, Direction>();
    for (const id of state.oppIds) {
        const sb = state.snakebots.get(id);
        if (!sb) continue;
        if (Math.random() < 0.6) {
            moves.set(id, chooseGreedyDirection(sb, state));
        } else {
            const legal = getLegalDirections(sb.direction);
            moves.set(id, legal[(Math.random() * legal.length) | 0]);
        }
    }
    return moves;
}

// UCB1 score for a flat action — returns Infinity for unvisited actions.
function flatUCB1(action: FlatAction, totalVisits: number): number {
    if (action.visits === 0) return Infinity;
    return (action.totalScore / action.visits)
        + MCTS_UCB_C * Math.sqrt(Math.log(totalVisits) / action.visits);
}

// Evaluate one joint action:
//   Step 1 — full joint simulation with a sampled opponent move (models opponent uncertainty).
//   Steps 2..N — deterministic greedy continuation for BOTH sides (representative future play).
//   Final score — scoreTurnSimulation on the leaf state.
//
// `state` is passed to scoreTurnSimulation only for grid constants (platformGrid,
// width, height) which never change between turns, so it is safe to reuse the root state.
function evalAction(myMoves: Map<number, Direction>, state: GameState): number {
    // Step 1: joint sim with sampled opponent
    const oppMoves = sampleOppMoves(state);
    let sim = simulateSimultaneousTurn(state, myMoves, oppMoves);
    let curState = createDerivedStateFromSimulation(state, sim);

    // Steps 2..MCTS_CONTINUATION_DEPTH+1: greedy continuation for both sides
    for (let d = 0; d < MCTS_CONTINUATION_DEPTH; d++) {
        if (curState.powerSources.length === 0) break;
        const myAlive  = Array.from(curState.myIds).some(id => curState.snakebots.has(id));
        const oppAlive = Array.from(curState.oppIds).some(id => curState.snakebots.has(id));
        if (!myAlive || !oppAlive) break;

        const nextMy  = new Map<number, Direction>();
        const nextOpp = new Map<number, Direction>();
        for (const id of curState.myIds) {
            const sb = curState.snakebots.get(id);
            if (sb) nextMy.set(id, chooseGreedyDirection(sb, curState));
        }
        for (const id of curState.oppIds) {
            const sb = curState.snakebots.get(id);
            if (sb) nextOpp.set(id, chooseGreedyDirection(sb, curState));
        }
        sim = simulateSimultaneousTurn(curState, nextMy, nextOpp);
        curState = createDerivedStateFromSimulation(curState, sim);
    }

    // Score the leaf.  Pass root `state` for grid constants (always valid).
    return scoreTurnSimulation(sim, state, curState) / MCTS_SCORE_NORM;
}

// Run flat UCT for the given time budget and return the best joint action.
function runMCTS(
    state: GameState,
    timeLimitMs: number
): { moves: Map<number, Direction>; iters: number } {
    const deadline = Date.now() + timeLimitMs;

    const allCombos = buildJointActions(state);
    if (allCombos.length === 0) {
        const fallback = new Map<number, Direction>();
        for (const id of state.myIds) {
            const sb = state.snakebots.get(id);
            if (sb) fallback.set(id, chooseGreedyDirection(sb, state));
        }
        return { moves: fallback, iters: 0 };
    }

    const actions: FlatAction[] = allCombos.map(m => ({ myMoves: m, visits: 0, totalScore: 0 }));

    // Phase 1: warmup — evaluate every action at least once
    for (const a of actions) {
        if (Date.now() >= deadline) break;
        a.totalScore += evalAction(a.myMoves, state);
        a.visits++;
    }

    // Phase 2: UCT loop — focus samples on promising / uncertain actions
    let totalVisits = actions.reduce((s, a) => s + a.visits, 0);
    while (Date.now() < deadline) {
        // Find highest-UCB action
        let best = actions[0];
        let bestUCB = flatUCB1(best, totalVisits);
        for (let i = 1; i < actions.length; i++) {
            const u = flatUCB1(actions[i], totalVisits);
            if (u > bestUCB) { bestUCB = u; best = actions[i]; }
        }

        best.totalScore += evalAction(best.myMoves, state);
        best.visits++;
        totalVisits++;
    }

    // Return the action with the highest mean score
    let bestAction = actions[0];
    let bestMean = bestAction.visits > 0 ? bestAction.totalScore / bestAction.visits : -Infinity;
    for (const a of actions) {
        if (a.visits === 0) continue;
        const mean = a.totalScore / a.visits;
        if (mean > bestMean) { bestMean = mean; bestAction = a; }
    }

    return { moves: bestAction.myMoves, iters: totalVisits };
}




// =============================================================================
// Goal Assignment (for BFS debug markers)
// =============================================================================




// =============================================================================
// Goal Assignment (for snakes that beam search didn't cover)
// =============================================================================

function assignGoals(state: GameState): Map<number, Goal> {
    const assigned = new Map<number, Goal>();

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
    const takenTargets = new Set<number>();

    for (const { id, goal } of candidates) {
        if (takenBots.has(id)) continue;
        const key = encode(goal.target.x, goal.target.y);
        if (takenTargets.has(key)) continue;
        takenBots.add(id);
        takenTargets.add(key);
        assigned.set(id, goal);
    }

    return assigned;
}

function buildGoalOptions(aliveSnakes: Snakebot[], state: GameState): Map<number, Goal[]> {
    const goalOptionsById = new Map<number, Goal[]>();
    for (const sb of aliveSnakes) {
        goalOptionsById.set(sb.id, bfsAllPowerSources(sb, state));
    }
    return goalOptionsById;
}

function assignGoalsFromOptions(goalOptionsById: Map<number, Goal[]>): Map<number, Goal> {
    const assigned = new Map<number, Goal>();
    const candidates: Array<{ id: number; goal: Goal }> = [];

    for (const [id, goals] of goalOptionsById) {
        for (const goal of goals) {
            candidates.push({ id, goal });
        }
    }
    candidates.sort((a, b) => a.goal.dist - b.goal.dist);

    const takenBots = new Set<number>();
    const takenTargets = new Set<number>();

    for (const { id, goal } of candidates) {
        if (takenBots.has(id)) continue;
        const key = encode(goal.target.x, goal.target.y);
        if (takenTargets.has(key)) continue;
        takenBots.add(id);
        takenTargets.add(key);
        assigned.set(id, goal);
    }

    return assigned;
}

function chooseGoalForDirection(goals: Goal[] | undefined, fallbackGoal: Goal | undefined, dir: Direction): Goal | null {
    if (goals) {
        for (const goal of goals) {
            if (goal.firstDir === dir) return goal;
        }
    }
    return fallbackGoal ?? (goals && goals.length > 0 ? goals[0] : null);
}

function appendGoalMarks(
    commandText: string,
    moves: ChosenMove[],
    goalOptionsById: Map<number, Goal[]>,
    assignedGoals: Map<number, Goal>
): string {
    const commands = commandText.length > 0 ? commandText.split(';') : [];
    const seen = new Set<number>();
    let markCount = 0;

    for (const move of moves) {
        if (markCount >= 4) break;
        const goal = chooseGoalForDirection(goalOptionsById.get(move.id), assignedGoals.get(move.id), move.dir);
        if (goal === null) continue;

        const enc = encode(goal.target.x, goal.target.y);
        if (seen.has(enc)) continue;
        seen.add(enc);
        commands.push(`MARK ${goal.target.x} ${goal.target.y}`);
        markCount++;
    }

    return commands.length > 0 ? commands.join(';') : 'WAIT';
}

// =============================================================================
// Command Builder — runs MCTS and builds output command string
// =============================================================================

function chooseMoves(state: GameState): string {
    const timeStart = Date.now();
    const timeLimitMs = state.turn === 1 ? MCTS_FIRST_TURN_TIME_LIMIT_MS : MCTS_TIME_LIMIT_MS;
    const budget = Math.max(5, timeLimitMs - (Date.now() - timeStart));

    // Build goal options for debug MARK commands
    const aliveSnakes: Snakebot[] = [];
    for (const id of state.myIds) {
        const sb = state.snakebots.get(id);
        if (sb) aliveSnakes.push(sb);
    }
    const goalOptionsById = buildGoalOptions(aliveSnakes, state);
    const assignedGoals = assignGoalsFromOptions(goalOptionsById);

    // Run MCTS
    const { moves, iters } = runMCTS(state, budget);

    if (state.turn <= 20) {
        console.error(
            `[MCTS] turn=${state.turn} iters=${iters}`
            + ` moves=${Array.from(moves.entries()).map(([id, dir]) => `${id}:${dir}`).join(',')}`
        );
    }

    // Build command string, updating direction cache
    const chosenMoves: ChosenMove[] = [];
    const cmds: string[] = [];

    for (const id of state.myIds) {
        const sb = state.snakebots.get(id);
        if (!sb) continue;

        let dir = moves.get(id);
        if (dir === undefined) {
            // Fallback for any snake not covered by the MCTS result
            const goals = goalOptionsById.get(id) ?? [];
            dir = goals.length > 0 ? goals[0].firstDir : getLegalDirections(sb.direction)[0];
        }

        cmds.push(`${id} ${dir}`);
        chosenMoves.push({ id, dir });
        directionCache.set(id, dir);
    }

    const commandText = cmds.length > 0 ? cmds.join(';') : 'WAIT';
    return appendGoalMarks(commandText, chosenMoves, goalOptionsById, assignedGoals);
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
        sb.dirNum = dirToNum(inferred);
    } else {
        const dir = directionCache.get(sb.id) ?? 'UP';
        sb.direction = dir;
        sb.dirNum = dirToNum(dir);
    }
}

// =============================================================================
// Initialization — 1000ms budget. Precompute static structures.
// =============================================================================

const myId: number = parseInt(readline());
const width: number = parseInt(readline());
const height: number = parseInt(readline());

// Set global width for encode/decode
W = width;

// Read the grid and build platformGrid (Uint8Array) in one pass.
const platformGrid = new Uint8Array(width * height);
for (let y = 0; y < height; y++) {
    const row = readline();
    for (let x = 0; x < width; x++) {
        if (row[x] === '#') {
            platformGrid[y * width + x] = 1;
        }
    }
}

// Precompute platformLandingRow: for each cell (x,y), the y where gravity
// would stop considering ONLY platforms. This is static and never changes.
// landingRow[enc] = the y such that the cell below is a platform or the grid bottom.
const platformLandingRow = new Int16Array(width * height);
for (let x = 0; x < width; x++) {
    // Process column bottom-up.
    // A cell "lands" at y if y+1 is platform or y+1 >= height.
    // If y itself is a platform, landingRow = y (you're inside a wall, but that's OK —
    // we never use landingRow for platforms, the isPlatform check filters those first).
    let landingY = height - 1;  // bottom of grid, falls off
    for (let y = height - 1; y >= 0; y--) {
        if (platformGrid[y * width + x] === 1) {
            // This cell is a platform — set itself (though we'll never query it)
            platformLandingRow[y * width + x] = y;
            // The cell above this platform would land at y-1 (sitting on top)
            landingY = y - 1;
        } else {
            platformLandingRow[y * width + x] = landingY;
        }
    }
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
    width,
    height,
    myId,
    myIds,
    oppIds,
    snakebots: new Map<number, Snakebot>(),
    powerSources: [],
    turn: 0,
    // Precomputed static data
    platformGrid,
    platformLandingRow,
    // Per-turn caches (rebuilt each turn)
    psSet: new Set<number>(),
    bodySet: new Set<number>(),
    bodyOwner: new Map<number, number>(),
};

// =============================================================================
// Per-turn cache rebuild — O(PS + total body parts)
// =============================================================================

function rebuildCaches(state: GameState): void {
    // Rebuild power source set
    state.psSet.clear();
    for (const ps of state.powerSources) {
        state.psSet.add(encode(ps.x, ps.y));
    }

    // Rebuild body cell set + owner map
    state.bodySet.clear();
    state.bodyOwner.clear();
    for (const [id, sb] of state.snakebots) {
        for (const part of sb.body) {
            const enc = encode(part.x, part.y);
            state.bodySet.add(enc);
            state.bodyOwner.set(enc, id);
        }
    }
}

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
        const dir = directionCache.get(id) ?? 'UP';
        const sb: Snakebot = {
            id,
            body,
            direction: dir,
            dirNum: dirToNum(dir),
            isMine: myIds.has(id),
        };
        updateSnakebotDirection(sb);
        state.snakebots.set(id, sb);
    }

    // Rebuild O(1) lookup caches for this turn
    rebuildCaches(state);

    // --- Debug: log bot state (first 3 turns) ---
    if (state.turn <= 3) {
        console.error(`=== TURN ${state.turn} === grid ${state.width}x${state.height}, PS=${state.powerSources.length}, bots=${state.snakebots.size}`);
        for (const [id, sb] of state.snakebots) {
            const bodyStr = sb.body.map(p => `(${p.x},${p.y})`).join('-');
            const mine = sb.isMine ? 'MINE' : 'OPP';
            console.error(`  bot${id}[${mine}]: dir=${sb.direction} body=${bodyStr}`);
        }
    }

    // --- Strategy ---
    console.log(chooseMoves(state));
}
