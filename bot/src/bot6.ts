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

// =============================================================================
// Opponent Prediction
// =============================================================================
//
// Predicts where opponent snakes will be in future turns so beam search can
// avoid collisions with moving opponents (not just their static turn-0 positions).
//
// Strategy:
//   Depth 1: branch all 3 valid directions per opponent (they could turn).
//   Depth 2+: continue each depth-1 path straight only (most likely behavior,
//             limits branching to 3 paths per opponent across all depths).
//

interface OpponentPrediction {
    headCells: Map<number, Set<number>>;  // depth → predicted opponent head positions
    bodyCells: Map<number, Set<number>>;  // depth → predicted opponent body positions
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

interface JointRootChoice {
    moves: ChosenMove[];
    score: number;
}

interface BeamSearchResult {
    bestDir: Direction | null;
    bestScore: number;
}

interface PowerSourceRaceInfo {
    myEta: number;
    oppEta: number;
    myReachers: number;
    oppReachers: number;
}

function predictOpponents(state: GameState, maxDepth: number): OpponentPrediction {
    const headCells = new Map<number, Set<number>>();
    const bodyCells = new Map<number, Set<number>>();
    for (let d = 1; d <= maxDepth; d++) {
        headCells.set(d, new Set());
        bodyCells.set(d, new Set());
    }

    for (const [id, sb] of state.snakebots) {
        if (state.myIds.has(id)) continue;

        // Depth 1: branch all 3 valid directions
        const d1Paths: Array<{ body: Coord[]; dir: Direction }> = [];
        for (const dir of DIRECTIONS) {
            if (dir === oppositeDir(sb.direction)) continue;
            const result = simulateMove(sb, dir, state);
            if (result === null) continue;
            headCells.get(1)!.add(encode(result[0].x, result[0].y));
            for (const part of result) bodyCells.get(1)!.add(encode(part.x, part.y));
            d1Paths.push({ body: result, dir });
        }

        // Depth 2+: continue each d1 path straight only
        let currentPaths = d1Paths;
        for (let d = 2; d <= maxDepth; d++) {
            const nextPaths: Array<{ body: Coord[]; dir: Direction }> = [];
            for (const { body, dir } of currentPaths) {
                const tempSb: Snakebot = {
                    id, body, direction: dir,
                    dirNum: dirToNum(dir), isMine: false,
                };
                const result = simulateMove(tempSb, dir, state);
                if (result === null) continue;
                headCells.get(d)!.add(encode(result[0].x, result[0].y));
                for (const part of result) bodyCells.get(d)!.add(encode(part.x, part.y));
                nextPaths.push({ body: result, dir });
            }
            currentPaths = nextPaths;
        }
    }

    return { headCells, bodyCells };
}

// =============================================================================
// Joint Root Search — exact simultaneous one-turn simulation
// =============================================================================

const ROOT_PROFILE_LIMIT = 3;
const ROOT_SEARCH_TIME_SHARE = 0.75;
const ROOT_OPEN_AREA_CAP = 24;
const ROOT_CONTINUATION_DEPTH = 2;
const ROOT_CONTINUATION_WIDTH = 12;
const ROOT_CONTINUATION_WEIGHT = 2;
const ROOT_OVERRIDE_MARGIN = 100;
const ROOT_DEBUG_TURNS = 20;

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
        const openArea = estimateOpenArea(sb, sim, state, ROOT_OPEN_AREA_CAP);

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

function evaluateContinuationAfterRoot(
    derivedState: GameState,
    deadline: number
): number {
    if (Date.now() >= deadline) return 0;

    // Early exit if all our snakes died — nothing left to continue with.
    const hasAlive = Array.from(derivedState.myIds).some(id => derivedState.snakebots.has(id));
    if (!hasAlive) return 0;

    const continuationOppPred = predictOpponents(derivedState, ROOT_CONTINUATION_DEPTH);
    const continuationClaimedPS = new Set<number>();
    const aliveSnakes = Array.from(derivedState.myIds)
        .map(id => derivedState.snakebots.get(id))
        .filter((sb): sb is Snakebot => sb !== undefined)
        .sort((a, b) => a.id - b.id);

    let continuationScore = 0;
    for (let i = 0; i < aliveSnakes.length; i++) {
        const remainingTime = deadline - Date.now();
        if (remainingTime <= 0) break;

        const remainingSnakes = aliveSnakes.length - i;
        const perSnakeBudget = Math.max(1, Math.floor(remainingTime / remainingSnakes));
        const result = runBeamSearchForSnake(
            aliveSnakes[i],
            derivedState,
            Date.now(),
            perSnakeBudget,
            continuationClaimedPS,
            continuationOppPred,
            ROOT_CONTINUATION_WIDTH,
            ROOT_CONTINUATION_DEPTH
        );
        continuationScore += result.bestScore;
    }

    return continuationScore * ROOT_CONTINUATION_WEIGHT;
}

function evaluateJointAction(
    state: GameState,
    myMoves: Map<number, Direction>,
    opponentProfiles: Array<Map<number, Direction>>,
    deadline: number
): number {
    let worstScore = Infinity;
    let totalScore = 0;

    for (const oppMoves of opponentProfiles) {
        const sim = simulateSimultaneousTurn(state, myMoves, oppMoves);
        const derivedState = createDerivedStateFromSimulation(state, sim);
        let score = scoreTurnSimulation(sim, state, derivedState);
        if (Date.now() < deadline) {
            score += evaluateContinuationAfterRoot(derivedState, deadline);
        }
        if (score < worstScore) worstScore = score;
        totalScore += score;
    }

    const averageScore = totalScore / opponentProfiles.length;
    return worstScore * 0.7 + averageScore * 0.3;
}

function chooseMovesByJointRoot(
    state: GameState,
    timeStart: number,
    timeLimitMs: number,
    candidateDirsById?: Map<number, Direction[]>
): JointRootChoice | null {
    const mySnakes = Array.from(state.myIds)
        .map(id => state.snakebots.get(id))
        .filter((sb): sb is Snakebot => sb !== undefined)
        .sort((a, b) => a.id - b.id);
    if (mySnakes.length === 0) return null;

    const opponentProfiles = buildOpponentProfiles(state);
    const elapsed = Date.now() - timeStart;
    const remainingTime = timeLimitMs - elapsed;
    if (remainingTime <= 3) return null;

    const rootTimeBudget = Math.max(3, Math.floor(remainingTime * ROOT_SEARCH_TIME_SHARE));
    const deadline = Date.now() + rootTimeBudget;

    const legalBySnake = mySnakes.map(sb => {
        const candidateDirs = candidateDirsById?.get(sb.id);
        if (!candidateDirs || candidateDirs.length === 0) return getLegalDirections(sb.direction);

        const unique: Direction[] = [];
        for (const dir of candidateDirs) {
            if (!unique.includes(dir)) unique.push(dir);
        }
        return unique;
    });
    const currentDirs = new Array<Direction>(mySnakes.length);
    let bestDirs: Direction[] | null = null;
    let bestScore = -Infinity;

    function dfs(index: number): boolean {
        if (Date.now() >= deadline) return true;

        if (index === mySnakes.length) {
            const moves = new Map<number, Direction>();
            for (let i = 0; i < mySnakes.length; i++) {
                moves.set(mySnakes[i].id, currentDirs[i]);
            }

            const score = evaluateJointAction(state, moves, opponentProfiles, deadline);
            if (score > bestScore) {
                bestScore = score;
                bestDirs = [...currentDirs];
            }
            return false;
        }

        for (const dir of legalBySnake[index]) {
            currentDirs[index] = dir;
            if (dfs(index + 1)) return true;
        }
        return false;
    }

    dfs(0);

    if (bestDirs === null) return null;
    return {
        moves: mySnakes.map((sb, index) => ({ id: sb.id, dir: bestDirs![index] })),
        score: bestScore,
    };
}

// =============================================================================
// Beam Search
// =============================================================================
//
// BEAM SEARCH OVERVIEW:
//
// Instead of choosing each snake's move with 1-step lookahead, beam search
// explores multiple turns into the future to find the best action sequence.
//
// The idea:
//   1. Start with the current position as the single "candidate".
//   2. For each candidate, try every valid direction for this snake.
//      Each direction produces a new candidate (a future body position).
//   3. Score every new candidate with a heuristic evaluation function.
//   4. Keep only the top-K highest-scoring candidates (the "beam width").
//      Discard the rest — this is what makes it tractable.
//   5. Repeat steps 2-4 for N depth levels (turns into the future).
//   6. After N depths, look at which depth-1 move led to the best surviving
//      candidate. That's the move we output this turn.
//
// IMPORTANT DESIGN CHOICE: PER-SNAKE BEAM SEARCH
//
// We run beam search INDEPENDENTLY for each of our snakes, rather than
// searching all snakes' moves jointly. Why?
//   - Joint search has branching factor 3^N where N = number of alive snakes.
//     With 4 snakes: 3^4 = 81 combos per beam candidate per depth level.
//     At beam width 30 × depth 4 = 81 × 30 × 4 = 9,720 simulations = timeout.
//   - Per-snake search has branching factor 3 per snake.
//     3 × 30 × 4 = 360 simulations per snake = very fast.
//   - The tradeoff: we lose multi-snake coordination. Two snakes might collide
//     or compete for the same PS. We mitigate this with goal deconfliction
//     in the evaluation function (penalize snakes near the same PS).
//
// TIME BUDGETING:
//   The search monitors elapsed time and aborts early if approaching the 50ms
//   turn limit. This guarantees we always output a move, even if the search
//   is cut short. The first turn gets 1000ms, subsequent turns get 50ms.
//

// =============================================================================
// Race-aware PS priority for beam search
//
// Precomputed once per turn from the current state using Manhattan distance.
// Returns PSes where the opponent is clearly winning the race (2+ steps closer),
// so the beam can deprioritize them in favour of free/contested PSes.
// =============================================================================
function computeOppFavoredPS(state: GameState): Set<number> {
    const myMinDist = new Map<number, number>();
    const oppMinDist = new Map<number, number>();

    for (const [, sb] of state.snakebots) {
        const head = sb.body[0];
        for (const ps of state.powerSources) {
            const enc = encode(ps.x, ps.y);
            const dist = gravityAwareDist(head.x, head.y, ps.x, ps.y);
            if (sb.isMine) {
                const prev = myMinDist.get(enc) ?? Infinity;
                if (dist < prev) myMinDist.set(enc, dist);
            } else {
                const prev = oppMinDist.get(enc) ?? Infinity;
                if (dist < prev) oppMinDist.set(enc, dist);
            }
        }
    }

    const favored = new Set<number>();
    for (const ps of state.powerSources) {
        const enc = encode(ps.x, ps.y);
        const myDist = myMinDist.get(enc) ?? Infinity;
        const oppDist = oppMinDist.get(enc) ?? Infinity;
        // Opponent is at least 2 steps closer and actually reachable
        if (oppDist !== Infinity && oppDist < myDist - 1) {
            favored.add(enc);
        }
    }
    return favored;
}

// Per-snake beam parameters — these are per-snake, not joint, so they're cheap.
const BEAM_WIDTH = 50;   // keep top 50 candidates per depth level per snake
const BEAM_DEPTH = 6;    // look 6 turns ahead per snake
const TIME_LIMIT_MS = 40; // abort beam search if >40ms elapsed (leave 10ms buffer)
const FIRST_TURN_TIME_LIMIT_MS = 900; // first turn has 1000ms budget

// -----------------------------------------------------------------------------
// BeamCandidate: a snapshot of one possible future for a SINGLE snake.
//
// Each candidate tracks:
//   - The snake's body position at this depth
//   - Which PS were eaten along the path (so we don't double-count)
//   - The root move (depth-1 direction) that led here — this is what we output
//   - A heuristic score for ranking
// -----------------------------------------------------------------------------
interface BeamCandidate {
    body: Coord[];          // the snake's body at this future state
    direction: Direction;   // the direction it's currently facing
    alive: boolean;         // whether the snake survived
    eatenPS: Set<number>;   // encoded coords of PS eaten along this path
    rootDir: Direction;     // the depth-1 direction that started this path
    depth: number;          // how many turns into the future this candidate is
    score: number;          // heuristic evaluation score
}

// -----------------------------------------------------------------------------
// Evaluation Function
//
// Assigns a numeric score to a future snake state. Higher = better.
// This is the "brain" of beam search — its quality determines move quality.
//
// Score components (per snake):
//   +20 × 0.9^depth × (body parts gained)  — eating sooner is better
//   -500 if snake died               — survival is critical
//   -3 × (manhattan dist to nearest uneaten PS)  — prefer being close to food
//   +reachable cells (flood-fill, capped at 12) — avoid getting trapped
//   +1 × body.length                 — tiebreaker: longer snakes are better
//   -15/-5 for proximity to opponent heads   — avoid head-on collisions
// -----------------------------------------------------------------------------
function evaluateBeamCandidate(
    cand: BeamCandidate,
    originalBody: Coord[],
    state: GameState,
    snakeId: number,
    claimedPS: Set<number>,
    oppPred: OpponentPrediction,
    oppFavoredPS?: Set<number>
): number {
    if (!cand.alive) {
        // Dead snake: heavy penalty proportional to how much body was lost.
        return -500 - originalBody.length * 10;
    }

    let score = 0;

    // -- Growth reward: each new body part is +20 --
    const growth = cand.body.length - originalBody.length;
    score += growth * 20;

    // -- 3-tier PS proximity scoring --
    // Free PS (we're clearly closer):   weight 3 — chase aggressively
    // Claimed PS (teammate) or closely contested: weight 2 — chase if nothing better
    // Opp-favored PS (opp 2+ steps closer): weight 1 — low urgency, redirect if possible
    const head = cand.body[0];
    let minFreePSDist = Infinity;
    let minClaimedPSDist = Infinity;
    let minOppFavoredDist = Infinity;
    for (const ps of state.powerSources) {
        const psEnc = encode(ps.x, ps.y);
        if (cand.eatenPS.has(psEnc)) continue;
        const dist = gravityAwareDist(head.x, head.y, ps.x, ps.y);
        if (claimedPS.has(psEnc)) {
            if (dist < minClaimedPSDist) minClaimedPSDist = dist;
        } else if (oppFavoredPS && oppFavoredPS.has(psEnc)) {
            if (dist < minOppFavoredDist) minOppFavoredDist = dist;
        } else {
            if (dist < minFreePSDist) minFreePSDist = dist;
        }
    }
    if (minFreePSDist < Infinity) {
        score -= Math.min(minFreePSDist, 30) * 3;
    } else if (minClaimedPSDist < Infinity) {
        score -= Math.min(minClaimedPSDist, 30) * 2;
    } else if (minOppFavoredDist < Infinity) {
        // Opp is winning but it's all that's left — still pursue, low urgency
        score -= Math.min(minOppFavoredDist, 30) * 1;
    }

    // -- Safety: count non-lethal adjacent directions --
    // A snake cornered with 0 escape routes is about to die.
    let safeFollowUps = 0;
    for (const dir of DIRECTIONS) {
        if (dir === oppositeDir(cand.direction)) continue;
        const d = DIR_DELTA[dir];
        const nx = head.x + d.x;
        const ny = head.y + d.y;
        if (nx < 0 || nx >= state.width || ny < 0 || ny >= state.height) continue;
        const enc = encode(nx, ny);
        if (state.platformGrid[enc] === 1) continue;
        if (state.bodySet.has(enc) && state.bodyOwner.get(enc) !== snakeId) continue;
        safeFollowUps++;
    }
    score += safeFollowUps * 3;

    // -- Opponent prediction danger: penalize overlap with predicted opponent positions --
    const headEnc = encode(head.x, head.y);
    const predHeads = oppPred.headCells.get(cand.depth);
    const predBodies = oppPred.bodyCells.get(cand.depth);
    if (predHeads && predHeads.has(headEnc)) {
        score -= 25;  // head-on collision risk with opponent head
    }
    if (predBodies && predBodies.has(headEnc)) {
        score -= 10;  // moving into predicted opponent body
    }
    // Penalize being adjacent to predicted opponent heads
    if (predHeads) {
        for (let di = 0; di < 4; di++) {
            const ax = head.x + DIR_DX[di];
            const ay = head.y + DIR_DY[di];
            if (ax < 0 || ax >= state.width || ay < 0 || ay >= state.height) continue;
            if (predHeads.has(encode(ax, ay))) {
                score -= 5;
                break;  // one adjacency penalty is enough
            }
        }
    }

    // -- Body length tiebreaker --
    score += cand.body.length;

    return score;
}

// -----------------------------------------------------------------------------
// simulateMoveForBeam
//
// Simulates a single move for a beam candidate. Similar to simulateMove but
// takes a raw body + direction instead of a Snakebot, and respects the set
// of already-eaten PS (so gravity doesn't stop on eaten PS, and we don't
// re-eat them).
//
// Returns the new body (null if dead) and encoded coord of eaten PS (if any).
// -----------------------------------------------------------------------------
interface BeamMoveResult {
    newBody: Coord[] | null;
    atePS: number | null;
}

function simulateMoveForBeam(
    body: Coord[],
    dir: Direction,
    state: GameState,
    eatenPS: Set<number>,
    snakeId: number
): BeamMoveResult {
    const head = body[0];
    const delta = DIR_DELTA[dir];
    const newHead: Coord = { x: head.x + delta.x, y: head.y + delta.y };

    if (newHead.x < 0 || newHead.x >= state.width) return { newBody: null, atePS: null };
    if (newHead.y < 0 || newHead.y >= state.height) return { newBody: null, atePS: null };

    const nhEnc = encode(newHead.x, newHead.y);

    // Platform collision
    const hitsWall = state.platformGrid[nhEnc] === 1;

    // Body collision (check real-state bodies — opponents are static,
    // own snake's body is checked but tail vacates)
    let hitsBody = false;
    if (!hitsWall && state.bodySet.has(nhEnc)) {
        const owner = state.bodyOwner.get(nhEnc)!;
        if (owner !== snakeId) {
            hitsBody = true;
        } else {
            const tail = body[body.length - 1];
            if (!(newHead.x === tail.x && newHead.y === tail.y)) {
                hitsBody = true;
            }
        }
    }

    // Check for an uneaten PS at the target cell
    const psHere = state.psSet.has(nhEnc) && !eatenPS.has(nhEnc);

    let newBody: Coord[];

    if (hitsWall || hitsBody) {
        if (body.length <= 3) return { newBody: null, atePS: null };
        // Beheading: the snake moved forward (head added, tail removed),
        // then the new head is destroyed. Result = old body minus the tail.
        newBody = body.slice(0, -1);
    } else if (psHere) {
        newBody = [newHead, ...body];
    } else {
        newBody = [newHead, ...body.slice(0, -1)];
    }

    // Apply gravity — pass eatenPS so eaten power sources don't act as solid ground
    const newEatenPS = psHere ? new Set([...eatenPS, nhEnc]) : eatenPS;
    const fallen = applyGravity(newBody, state, snakeId, newEatenPS);
    if (fallen.some(p => p.y >= state.height)) return { newBody: null, atePS: null };

    return { newBody: fallen, atePS: psHere ? nhEnc : null };
}

// -----------------------------------------------------------------------------
// beamSearchForSnake — runs beam search for a SINGLE snake
//
// Returns the best direction for this snake, or null if all moves are lethal.
//
// Algorithm per depth level:
//   1. For each candidate in the beam, try all 3 valid directions.
//   2. Simulate the move, producing a child candidate.
//   3. Score the child with the evaluation function.
//   4. Collect all children, sort by score, keep top BEAM_WIDTH.
//   5. Repeat for BEAM_DEPTH levels.
//   6. Return the rootDir of the best candidate at the final depth.
// -----------------------------------------------------------------------------
function runBeamSearchForSnake(
    sb: Snakebot,
    state: GameState,
    timeStart: number,
    timeLimitMs: number,
    claimedPS: Set<number>,
    oppPred: OpponentPrediction,
    beamWidth: number,
    beamDepth: number,
    oppFavoredPS?: Set<number>,
    friendlyNextHeads?: Set<number>
): BeamSearchResult {
    const originalBody = sb.body;

    // Seed the beam: one candidate per valid direction from the current state.
    // Depth 0 → depth 1: use full simulateMove for accuracy (proper body physics).
    let beam: BeamCandidate[] = [];
    for (const dir of DIRECTIONS) {
        if (dir === oppositeDir(sb.direction)) continue;

        // Compute pre-gravity target cell (used for PS check and friendly-head check).
        const delta = DIR_DELTA[dir];
        const preGravHead = { x: sb.body[0].x + delta.x, y: sb.body[0].y + delta.y };
        const preGravEnc = encode(preGravHead.x, preGravHead.y);

        // Friendly head collision: an earlier snake is also targeting this cell and
        // it is not a power source (power sources can be shared on the same turn).
        if (friendlyNextHeads !== undefined
            && friendlyNextHeads.has(preGravEnc)
            && !state.psSet.has(preGravEnc)) {
            beam.push({
                body: [],
                direction: dir,
                alive: false,
                eatenPS: new Set(),
                rootDir: dir,
                depth: 1,
                score: -500 - sb.body.length * 10,
            });
            continue;
        }

        const result = simulateMove(sb, dir, state);
        if (result === null) {
            // Record dead candidate so we know this direction is lethal
            beam.push({
                body: [],
                direction: dir,
                alive: false,
                eatenPS: new Set(),
                rootDir: dir,
                depth: 1,
                score: -500 - sb.body.length * 10,
            });
            continue;
        }

        // Check if this move ate a PS
        const eaten = new Set<number>();
        if (state.psSet.has(preGravEnc)) eaten.add(preGravEnc);

        const cand: BeamCandidate = {
            body: result,
            direction: dir,
            alive: true,
            eatenPS: eaten,
            rootDir: dir,
            depth: 1,
            score: 0,
        };
        cand.score = evaluateBeamCandidate(cand, originalBody, state, sb.id, claimedPS, oppPred, oppFavoredPS);
        beam.push(cand);
    }

    // If no candidates survived depth 1, return null (all lethal)
    if (beam.length === 0) return { bestDir: null, bestScore: -500 - sb.body.length * 10 };

    // Prune to beam width after depth 1
    beam.sort((a, b) => b.score - a.score);
    beam = beam.slice(0, beamWidth);

    // --- Deepen the beam for BEAM_DEPTH-1 more levels ---
    for (let depth = 2; depth <= beamDepth; depth++) {
        // Time check: abort if we're running low on time.
        // This guarantees we always return a move even if search is cut short.
        const elapsed = Date.now() - timeStart;
        if (elapsed > timeLimitMs) break;

        const nextBeam: BeamCandidate[] = [];

        for (const cand of beam) {
            if (!cand.alive) {
                // Dead candidates carry forward unchanged
                nextBeam.push(cand);
                continue;
            }

            // Try all valid directions from this candidate's position
            for (const dir of DIRECTIONS) {
                if (dir === oppositeDir(cand.direction)) continue;

                const result = simulateMoveForBeam(
                    cand.body, dir, state, cand.eatenPS, sb.id
                );

                if (result.newBody === null) {
                    nextBeam.push({
                        body: [],
                        direction: dir,
                        alive: false,
                        eatenPS: cand.eatenPS,
                        rootDir: cand.rootDir,
                        depth,
                        score: -500 - originalBody.length * 10,
                    });
                    continue;
                }

                const newEaten = result.atePS !== null
                    ? new Set([...cand.eatenPS, result.atePS])
                    : cand.eatenPS;

                const child: BeamCandidate = {
                    body: result.newBody,
                    direction: dir,
                    alive: true,
                    eatenPS: newEaten,
                    rootDir: cand.rootDir,
                    depth,
                    score: 0,
                };
                child.score = evaluateBeamCandidate(child, originalBody, state, sb.id, claimedPS, oppPred, oppFavoredPS);
                nextBeam.push(child);
            }
        }

        // Prune: keep only the top BEAM_WIDTH candidates
        nextBeam.sort((a, b) => b.score - a.score);
        beam = nextBeam.slice(0, beamWidth);
    }

    // Return the rootDir of the best surviving candidate.
    if (beam.length > 0) {
        return { bestDir: beam[0].rootDir, bestScore: beam[0].score };
    }
    return { bestDir: null, bestScore: -500 - sb.body.length * 10 };
}

function beamSearchForSnake(
    sb: Snakebot,
    state: GameState,
    timeStart: number,
    timeLimitMs: number,
    claimedPS: Set<number>,
    oppPred: OpponentPrediction,
    oppFavoredPS?: Set<number>,
    friendlyNextHeads?: Set<number>
): Direction | null {
    return runBeamSearchForSnake(
        sb,
        state,
        timeStart,
        timeLimitMs,
        claimedPS,
        oppPred,
        BEAM_WIDTH,
        BEAM_DEPTH,
        oppFavoredPS,
        friendlyNextHeads
    ).bestDir;
}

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
// Command Builder — runs per-snake beam search for each alive snake
// =============================================================================

function chooseMoves(state: GameState): string {
    const timeStart = Date.now();

    // Determine time limit based on turn number
    const timeLimitMs = state.turn === 1 ? FIRST_TURN_TIME_LIMIT_MS : TIME_LIMIT_MS;

    // Collect alive snakes for per-snake time budgeting
    const aliveSnakes: Snakebot[] = [];
    for (const id of state.myIds) {
        const sb = state.snakebots.get(id);
        if (sb) aliveSnakes.push(sb);
    }

    const goalOptionsById = buildGoalOptions(aliveSnakes, state);
    const assignedGoals = assignGoalsFromOptions(goalOptionsById);

    const cmds: string[] = [];
    const defaultMoves: ChosenMove[] = [];

    // Track claimed PS for multi-snake deconfliction
    const claimedPS = new Set<number>();

    // Track where earlier snakes are heading (pre-gravity) to prevent friendly head collisions.
    // HEAD collision happens at the directional target cell before gravity is applied.
    const friendlyNextHeads = new Set<number>();

    // Predict opponent future positions (computed once, shared across all snakes)
    const oppPred = predictOpponents(state, BEAM_DEPTH);

    // Precompute PS the opponent is clearly winning the race to (2+ steps closer).
    // Used by beam search for 3-tier food prioritisation: free > contested > opp-favored.
    const oppFavoredPS = computeOppFavoredPS(state);

    // Run beam search independently for each of our alive snakes.
    // Each snake gets its own beam, finding the best multi-turn path.
    for (let i = 0; i < aliveSnakes.length; i++) {
        const sb = aliveSnakes[i];

        // Per-snake time budget: divide remaining time by remaining snakes
        const elapsed = Date.now() - timeStart;
        const remaining = timeLimitMs - elapsed;
        const remainingSnakes = aliveSnakes.length - i;
        const perSnakeBudget = Math.max(remaining / remainingSnakes, 5);
        const snakeTimeStart = Date.now();
        const goalOptions = goalOptionsById.get(sb.id) ?? [];
        const assignedGoal = assignedGoals.get(sb.id);

        const bestDir = beamSearchForSnake(sb, state, snakeTimeStart, perSnakeBudget, claimedPS, oppPred, oppFavoredPS, friendlyNextHeads);

        if (bestDir !== null) {
            cmds.push(`${sb.id} ${bestDir}`);
            defaultMoves.push({ id: sb.id, dir: bestDir });
            directionCache.set(sb.id, bestDir);

            // Record this snake's pre-gravity target so later snakes avoid colliding with it.
            const fDelta = DIR_DELTA[bestDir];
            const fNextX = sb.body[0].x + fDelta.x;
            const fNextY = sb.body[0].y + fDelta.y;
            if (fNextX >= 0 && fNextX < state.width && fNextY >= 0 && fNextY < state.height) {
                friendlyNextHeads.add(encode(fNextX, fNextY));
            }

            // Claim the PS this snake is heading toward so later snakes avoid it
            const chosenGoal = chooseGoalForDirection(goalOptions, assignedGoal, bestDir);
            if (chosenGoal !== null) {
                claimedPS.add(encode(chosenGoal.target.x, chosenGoal.target.y));
            }
        } else {
            const fallbackGoal = assignedGoal ?? (goalOptions.length > 0 ? goalOptions[0] : undefined);
            if (fallbackGoal) {
                cmds.push(`${sb.id} ${fallbackGoal.firstDir}`);
                defaultMoves.push({ id: sb.id, dir: fallbackGoal.firstDir });
                directionCache.set(sb.id, fallbackGoal.firstDir);

                // Record fallback head too.
                const fDelta = DIR_DELTA[fallbackGoal.firstDir];
                const fNextX = sb.body[0].x + fDelta.x;
                const fNextY = sb.body[0].y + fDelta.y;
                if (fNextX >= 0 && fNextX < state.width && fNextY >= 0 && fNextY < state.height) {
                    friendlyNextHeads.add(encode(fNextX, fNextY));
                }

                claimedPS.add(encode(fallbackGoal.target.x, fallbackGoal.target.y));
            } else {
                // Absolute fallback: no reachable goal. Try any non-opposite.
                for (const dir of DIRECTIONS) {
                    if (dir === oppositeDir(sb.direction)) continue;
                    cmds.push(`${sb.id} ${dir}`);
                    defaultMoves.push({ id: sb.id, dir });
                    directionCache.set(sb.id, dir);

                    // Record fallback head too.
                    const fDelta = DIR_DELTA[dir];
                    const fNextX = sb.body[0].x + fDelta.x;
                    const fNextY = sb.body[0].y + fDelta.y;
                    if (fNextX >= 0 && fNextX < state.width && fNextY >= 0 && fNextY < state.height) {
                        friendlyNextHeads.add(encode(fNextX, fNextY));
                    }
                    break;
                }
            }
        }
    }

    if (defaultMoves.length > 0) {
        const defaultMoveById = new Map<number, Direction>();
        for (const move of defaultMoves) defaultMoveById.set(move.id, move.dir);

        const candidateDirsById = new Map<number, Direction[]>();
        for (const sb of aliveSnakes) {
            const candidates: Direction[] = [];
            const defaultMove = defaultMoveById.get(sb.id);
            if (defaultMove !== undefined && !candidates.includes(defaultMove)) candidates.push(defaultMove);
            if (!candidates.includes(sb.direction)) candidates.push(sb.direction);

            const assignedGoal = assignedGoals.get(sb.id);
            if (assignedGoal && !candidates.includes(assignedGoal.firstDir)) {
                candidates.push(assignedGoal.firstDir);
            }

            const goals = goalOptionsById.get(sb.id) ?? [];
            for (let i = 0; i < Math.min(goals.length, 2); i++) {
                const goalDir = goals[i].firstDir;
                if (!candidates.includes(goalDir)) candidates.push(goalDir);
            }

            candidateDirsById.set(sb.id, candidates);
        }

        const exactRootChoice = chooseMovesByJointRoot(state, timeStart, timeLimitMs, candidateDirsById);
        if (exactRootChoice !== null && exactRootChoice.moves.length > 0) {
            const opponentProfiles = buildOpponentProfiles(state);
            const remainingTime = Math.max(2, timeLimitMs - (Date.now() - timeStart));
            const evalDeadline = Date.now() + Math.floor(remainingTime * 0.5);
            const defaultScore = evaluateJointAction(state, defaultMoveById, opponentProfiles, evalDeadline);

            const straightOppMoves = opponentProfiles[0] ?? new Map<number, Direction>();
            const defaultImmediate = simulateSimultaneousTurn(state, defaultMoveById, straightOppMoves);
            const exactMoveById = new Map<number, Direction>();
            for (const move of exactRootChoice.moves) {
                exactMoveById.set(move.id, move.dir);
            }
            const exactImmediate = simulateSimultaneousTurn(state, exactMoveById, straightOppMoves);

            const changedMove = exactRootChoice.moves.some(move => defaultMoveById.get(move.id) !== move.dir);
            const keepsMaterial = exactImmediate.myAlive >= defaultImmediate.myAlive
                && exactImmediate.myLength >= defaultImmediate.myLength;
            const clearlyBetter = exactRootChoice.score > defaultScore + ROOT_OVERRIDE_MARGIN;

            if (state.turn <= ROOT_DEBUG_TURNS) {
                console.error(
                    `[ROOT] turn=${state.turn}`
                    + ` baselineScore=${defaultScore.toFixed(1)}`
                    + ` exactScore=${exactRootChoice.score.toFixed(1)}`
                    + ` changed=${changedMove}`
                    + ` keepsMaterial=${keepsMaterial}`
                    + ` baselineAlive=${defaultImmediate.myAlive}/${defaultImmediate.myLength}`
                    + ` exactAlive=${exactImmediate.myAlive}/${exactImmediate.myLength}`
                    + ` baselineMoves=${formatMovesForDebug(defaultMoves)}`
                    + ` exactMoves=${formatMovesForDebug(exactRootChoice.moves)}`
                    + ` applied=${changedMove && keepsMaterial && clearlyBetter}`
                );
            }

            if (changedMove && keepsMaterial && clearlyBetter) {
                for (const move of exactRootChoice.moves) {
                    directionCache.set(move.id, move.dir);
                }
                const exactCommandText = exactRootChoice.moves.map(move => `${move.id} ${move.dir}`).join(';');
                return appendGoalMarks(exactCommandText, exactRootChoice.moves, goalOptionsById, assignedGoals);
            }
        }
    }

    const defaultCommandText = cmds.length > 0 ? cmds.join(';') : 'WAIT';
    return appendGoalMarks(defaultCommandText, defaultMoves, goalOptionsById, assignedGoals);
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
