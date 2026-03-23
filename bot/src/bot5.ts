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
    claimedPS: Set<number>
): number {
    if (!cand.alive) {
        // Dead snake: heavy penalty proportional to how much body was lost.
        return -500 - originalBody.length * 10;
    }

    let score = 0;

    // -- Growth reward: each new body part is +20 --
    const growth = cand.body.length - originalBody.length;
    score += growth * 20;

    // -- Proximity to food: manhattan distance to nearest uneaten PS --
    // We use manhattan distance as a fast approximation (no BFS per candidate).
    // Claimed PS (targeted by earlier snakes) use reduced weight.
    const head = cand.body[0];
    let minPSDist = Infinity;
    let minClaimedPSDist = Infinity;
    for (const ps of state.powerSources) {
        const psEnc = encode(ps.x, ps.y);
        if (cand.eatenPS.has(psEnc)) continue;
        const dist = manhattanDist(head, ps);
        if (claimedPS.has(psEnc)) {
            if (dist < minClaimedPSDist) minClaimedPSDist = dist;
        } else {
            if (dist < minPSDist) minPSDist = dist;
        }
    }
    if (minPSDist < Infinity) {
        score -= Math.min(minPSDist, 30) * 3;
    } else if (minClaimedPSDist < Infinity) {
        // Only claimed PS available — still pursue but with reduced weight
        score -= Math.min(minClaimedPSDist, 30) * 2;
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

    // -- Opponent head danger: penalize being adjacent to opponent heads --
    for (const [otherId, otherSb] of state.snakebots) {
        if (state.myIds.has(otherId)) continue;
        const oppHead = otherSb.body[0];
        const dist = manhattanDist(head, oppHead);
        if (dist <= 1) score -= 15;
        else if (dist <= 2) score -= 5;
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
function beamSearchForSnake(
    sb: Snakebot,
    state: GameState,
    timeStart: number,
    timeLimitMs: number,
    claimedPS: Set<number>
): Direction | null {
    const originalBody = sb.body;

    // Seed the beam: one candidate per valid direction from the current state.
    // Depth 0 → depth 1: use full simulateMove for accuracy (proper body physics).
    let beam: BeamCandidate[] = [];
    for (const dir of DIRECTIONS) {
        if (dir === oppositeDir(sb.direction)) continue;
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
        const delta = DIR_DELTA[dir];
        const preGravHead = { x: sb.body[0].x + delta.x, y: sb.body[0].y + delta.y };
        const preGravEnc = encode(preGravHead.x, preGravHead.y);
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
        cand.score = evaluateBeamCandidate(cand, originalBody, state, sb.id, claimedPS);
        beam.push(cand);
    }

    // If no candidates survived depth 1, return null (all lethal)
    if (beam.length === 0) return null;

    // Prune to beam width after depth 1
    beam.sort((a, b) => b.score - a.score);
    beam = beam.slice(0, BEAM_WIDTH);

    // --- Deepen the beam for BEAM_DEPTH-1 more levels ---
    for (let depth = 2; depth <= BEAM_DEPTH; depth++) {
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
                child.score = evaluateBeamCandidate(child, originalBody, state, sb.id, claimedPS);
                nextBeam.push(child);
            }
        }

        // Prune: keep only the top BEAM_WIDTH candidates
        nextBeam.sort((a, b) => b.score - a.score);
        beam = nextBeam.slice(0, BEAM_WIDTH);
    }

    // Return the rootDir of the best surviving candidate.
    if (beam.length > 0) {
        return beam[0].rootDir;
    }
    return null;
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

// =============================================================================
// Command Builder — runs per-snake beam search for each alive snake
// =============================================================================

function chooseMoves(state: GameState): string {
    const cmds: string[] = [];
    const timeStart = Date.now();

    // Determine time limit based on turn number
    const timeLimitMs = state.turn === 1 ? FIRST_TURN_TIME_LIMIT_MS : TIME_LIMIT_MS;

    // Collect alive snakes for per-snake time budgeting
    const aliveSnakes: Snakebot[] = [];
    for (const id of state.myIds) {
        const sb = state.snakebots.get(id);
        if (sb) aliveSnakes.push(sb);
    }

    // Track claimed PS for multi-snake deconfliction
    const claimedPS = new Set<number>();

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

        const bestDir = beamSearchForSnake(sb, state, snakeTimeStart, perSnakeBudget, claimedPS);

        if (bestDir !== null) {
            cmds.push(`${sb.id} ${bestDir}`);
            directionCache.set(sb.id, bestDir);

            // Claim the PS this snake is heading toward so later snakes avoid it
            const goals = bfsAllPowerSources(sb, state);
            for (const goal of goals) {
                if (goal.firstDir === bestDir) {
                    claimedPS.add(encode(goal.target.x, goal.target.y));
                    break;
                }
            }
        } else {
            // Absolute fallback: all directions are lethal. Try any non-opposite.
            for (const dir of DIRECTIONS) {
                if (dir === oppositeDir(sb.direction)) continue;
                cmds.push(`${sb.id} ${dir}`);
                directionCache.set(sb.id, dir);
                break;
            }
        }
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
