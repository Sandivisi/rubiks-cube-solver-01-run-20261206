// Rubik's Cube solver — a two-phase (Kociemba) search, written from scratch.
// Reads /input/<id>/cube.txt (a 54-letter Kociemba facelet string, faces U R F D L B)
// and writes /output/<id>/solution.txt (moves separated by spaces, half-turn metric).
// Node 22 runs this file directly: erasable TypeScript only, no dependencies, no network.
// Deterministic: every search is bounded by node counts, never by the clock,
// so two runs on the same set write the same bytes.
//
// Method, in brief. A cube is kept as corner/edge cubies (permutation +
// orientation). Phase 1 searches (iterative deepening, with pruning tables
// built by breadth-first search at startup) for a short sequence that puts
// the cube into the subgroup G1: every cubie oriented and the four UD-slice
// edges back in the UD slice. Phase 2 then solves inside G1 with the ten
// moves that keep it there (quarter turns of U and D, half turns of R, F, L,
// B), again by iterative deepening with its own pruning tables. The first
// solution is found at a cap of 22 moves, then the cap is lowered step by
// step while a shorter solution is still found inside a node budget.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Cube model
// ---------------------------------------------------------------------------

const FACES = 'URFDLB';

// The six quarter turns, as cubie permutations and orientation deltas.
// Applying a move m to a cube c gives, for each position `to`:
//   newCp[to] = c.cp[m.cp[to]],  newCo[to] = (c.co[m.cp[to]] + m.co[to]) % 3
// and the same pattern for edges with % 2. Faces are U, R, F, D, L, B.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2],
    ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0],
    ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0],
    ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1],
    ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

type CubieMove = { cp: number[]; co: number[]; ep: number[]; eo: number[] };
type CubeState = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

// Compose two cubie moves: mulMove(a, b) is "a then b" (apply b after a).
function mulMove(a: CubieMove, b: CubieMove): CubieMove {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    const s = b.cp[i];
    cp[i] = a.cp[s];
    co[i] = (a.co[s] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const s = b.ep[i];
    ep[i] = a.ep[s];
    eo[i] = (a.eo[s] + b.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}

const IDENTITY: CubieMove = {
  cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
  ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};

// The 18 moves, numbered face * 3 + power (0 quarter, 1 half, 2 counter-quarter).
const MOVES18: CubieMove[] = [];
for (let f = 0; f < 6; f++) {
  let m: CubieMove = BASIC[f];
  MOVES18.push(m);
  m = mulMove(m, BASIC[f]);
  MOVES18.push(m);
  m = mulMove(m, BASIC[f]);
  MOVES18.push(m);
}

function moveName(m: number): string {
  return FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
}

function applyMoves(cube: CubeState, moves: number[]): CubeState {
  let c: CubeState = { cp: cube.cp.slice(), co: cube.co.slice(), ep: cube.ep.slice(), eo: cube.eo.slice() };
  for (const m of moves) c = mulMove(c, MOVES18[m]) as CubeState;
  return c;
}

function isSolved(c: CubeState): boolean {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Facelet string -> cubie cube (Kociemba's order: U, R, F, D, L, B)
// ---------------------------------------------------------------------------

// Corner positions URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB; each entry lists the
// three facelet indices (0-based) of that corner, U/D facelet first.
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
// Edge positions UR, UF, UL, UB, DR, DF, DL, DB, FR, FL, BL, BR.
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function cubeFromFacelets(s: string): CubeState | null {
  if (typeof s !== 'string' || s.length !== 54) return null;
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    const fl = CORNER_FACELET[i];
    let ori = 0;
    while (ori < 3 && s[fl[ori]] !== 'U' && s[fl[ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const c0 = s[fl[ori]];
    const c1 = s[fl[(ori + 1) % 3]];
    const c2 = s[fl[(ori + 2) % 3]];
    let j = -1;
    for (let k = 0; k < 8; k++) {
      if (CORNER_COLOR[k][0] === c0 && CORNER_COLOR[k][1] === c1 && CORNER_COLOR[k][2] === c2) { j = k; break; }
    }
    if (j < 0) return null;
    cp[i] = j;
    co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const fl = EDGE_FACELET[i];
    const a = s[fl[0]];
    const b = s[fl[1]];
    let j = -1;
    let o = 0;
    for (let k = 0; k < 12; k++) {
      if (EDGE_COLOR[k][0] === a && EDGE_COLOR[k][1] === b) { j = k; break; }
    }
    if (j < 0) {
      for (let k = 0; k < 12; k++) {
        if (EDGE_COLOR[k][0] === b && EDGE_COLOR[k][1] === a) { j = k; break; }
      }
      o = 1;
    }
    if (j < 0) return null;
    ep[i] = j;
    eo[i] = o;
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------------------
// Coordinates
// ---------------------------------------------------------------------------

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

function cnk(n: number, k: number): number {
  if (k < 0 || k > n || n < 0) return 0;
  if (k === 0) return 1;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

// Corner orientation as a base-3 number over the first seven corners
// (the eighth follows from the orientation sum being 0 mod 3). Range 0..2186.
function twistOf(co: number[]): number {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}
function twistToCo(t: number): number[] {
  const co = new Array(8);
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    co[i] = t % 3;
    sum += co[i];
    t = (t / 3) | 0;
  }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}

// Edge orientation as a base-2 number over the first eleven edges
// (the twelfth follows from the flip parity). Range 0..2047.
function flipOf(eo: number[]): number {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}
function flipToEo(f: number): number[] {
  const eo = new Array(12);
  let sum = 0;
  for (let i = 10; i >= 0; i--) {
    eo[i] = f % 2;
    sum += eo[i];
    f = (f / 2) | 0;
  }
  eo[11] = sum % 2;
  return eo;
}

// Positions of the four UD-slice edges (cubies 8..11) as a combination rank:
// for sorted positions a < b < c < d, rank = C(a,1) + C(b,2) + C(c,3) + C(d,4).
// Range 0..494; the solved slice {8,9,10,11} ranks 494.
const SOLVED_SLICE = 494;
function sliceRank(pos: number[]): number {
  return cnk(pos[0], 1) + cnk(pos[1], 2) + cnk(pos[2], 3) + cnk(pos[3], 4);
}
function sliceOf(ep: number[]): number {
  const pos: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return sliceRank(pos);
}
function sliceToPos(s: number): number[] {
  const pos = new Array(4);
  let d = 11;
  while (cnk(d, 4) > s) d--;
  pos[3] = d;
  s -= cnk(d, 4);
  let c = 10;
  while (cnk(c, 3) > s) c--;
  pos[2] = c;
  s -= cnk(c, 3);
  let b = 9;
  while (cnk(b, 2) > s) b--;
  pos[1] = b;
  s -= cnk(b, 2);
  pos[0] = s;
  return pos;
}

// A permutation as its Lehmer (factorial) code. Range 0..n!-1.
function permOf(a: number[]): number {
  const n = a.length;
  let c = 0;
  for (let i = 0; i < n - 1; i++) {
    let cnt = 0;
    for (let j = i + 1; j < n; j++) if (a[j] < a[i]) cnt++;
    c += cnt * FACT[n - 1 - i];
  }
  return c;
}
function permToArr(c: number, n: number): number[] {
  const a = new Array(n);
  const avail: number[] = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const d = (c / f) | 0;
    c -= d * f;
    a[i] = avail.splice(d, 1)[0];
  }
  return a;
}

// ---------------------------------------------------------------------------
// Move tables (built once at startup from the move definitions above)
// ---------------------------------------------------------------------------

// Phase 1: twist/flip/slice under each of the 18 moves.
let twistMove: Int16Array;
let flipMove: Int16Array;
let sliceMove: Int16Array;
// Phase 2: corner permutation, UD-edge permutation, slice-edge permutation
// under each of the ten moves that keep a cube inside G1.
const P2MOVES = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16]; // U U2 U' R2 F2 D D2 D' L2 B2
let cpMove: Int32Array;
let epUDMove: Int32Array;
let epSliceMove: Int16Array;

function buildMoveTables(): void {
  twistMove = new Int16Array(2187 * 18);
  for (let t = 0; t < 2187; t++) {
    const co = twistToCo(t);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES18[m];
      const co2 = new Array(8);
      for (let i = 0; i < 8; i++) co2[i] = (co[mv.cp[i]] + mv.co[i]) % 3;
      twistMove[t * 18 + m] = twistOf(co2);
    }
  }
  flipMove = new Int16Array(2048 * 18);
  for (let f = 0; f < 2048; f++) {
    const eo = flipToEo(f);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES18[m];
      const eo2 = new Array(12);
      for (let i = 0; i < 12; i++) eo2[i] = (eo[mv.ep[i]] + mv.eo[i]) % 2;
      flipMove[f * 18 + m] = flipOf(eo2);
    }
  }
  sliceMove = new Int16Array(495 * 18);
  for (let s = 0; s < 495; s++) {
    const pos = sliceToPos(s);
    const inSlice = new Array(12).fill(false);
    for (const p of pos) inSlice[p] = true;
    for (let m = 0; m < 18; m++) {
      const mv = MOVES18[m];
      const pos2: number[] = [];
      for (let i = 0; i < 12; i++) if (inSlice[mv.ep[i]]) pos2.push(i);
      sliceMove[s * 18 + m] = sliceRank(pos2);
    }
  }
  cpMove = new Int32Array(40320 * 10);
  for (let c = 0; c < 40320; c++) {
    const cp = permToArr(c, 8);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES18[P2MOVES[k]];
      const cp2 = new Array(8);
      for (let i = 0; i < 8; i++) cp2[i] = cp[mv.cp[i]];
      cpMove[c * 10 + k] = permOf(cp2);
    }
  }
  epUDMove = new Int32Array(40320 * 10);
  for (let e = 0; e < 40320; e++) {
    const ep = permToArr(e, 8);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES18[P2MOVES[k]];
      const ep2 = new Array(8);
      for (let i = 0; i < 8; i++) ep2[i] = ep[mv.ep[i]];
      epUDMove[e * 10 + k] = permOf(ep2);
    }
  }
  epSliceMove = new Int16Array(24 * 10);
  for (let s = 0; s < 24; s++) {
    const sp = permToArr(s, 4);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES18[P2MOVES[k]];
      const sp2 = new Array(4);
      for (let i = 0; i < 4; i++) sp2[i] = sp[mv.ep[8 + i] - 8];
      epSliceMove[s * 10 + k] = permOf(sp2);
    }
  }
}

// ---------------------------------------------------------------------------
// Pruning tables: exact depths from the solved state, by breadth-first search
// ---------------------------------------------------------------------------

// Phase 1 tables. twistFlip[t * 2048 + f], sliceFlip[s * 2048 + f],
// sliceTwist[s * 2187 + t]; each holds the fewest moves that fix that pair of
// coordinates (ignoring the third), so their max is an admissible heuristic.
let twistFlip: Int8Array;
let sliceFlip: Int8Array;
let sliceTwist: Int8Array;
// Phase 2 tables. cpSlice[cp * 24 + slice] and udEdge[epUD]; their max is an
// admissible heuristic inside G1.
let cpSlice: Int8Array;
let udEdge: Int8Array;

function buildPruningTables(): void {
  // twist x flip (2187 x 2048), solved at index 0.
  {
    const size = 2187 * 2048;
    twistFlip = new Int8Array(size).fill(-1);
    const q = new Int32Array(size);
    twistFlip[0] = 0;
    q[0] = 0;
    let head = 0;
    let tail = 1;
    while (head < tail) {
      const idx = q[head++];
      const d = twistFlip[idx];
      const t = (idx / 2048) | 0;
      const f = idx & 2047;
      const tb = t * 18;
      const fb = f * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = twistMove[tb + m] * 2048 + flipMove[fb + m];
        if (twistFlip[nidx] < 0) {
          twistFlip[nidx] = d + 1;
          q[tail++] = nidx;
        }
      }
    }
  }
  // slice x flip (495 x 2048), solved at 494 * 2048.
  {
    const size = 495 * 2048;
    sliceFlip = new Int8Array(size).fill(-1);
    const q = new Int32Array(size);
    const start = SOLVED_SLICE * 2048;
    sliceFlip[start] = 0;
    q[0] = start;
    let head = 0;
    let tail = 1;
    while (head < tail) {
      const idx = q[head++];
      const d = sliceFlip[idx];
      const s = (idx / 2048) | 0;
      const f = idx & 2047;
      const sb = s * 18;
      const fb = f * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = sliceMove[sb + m] * 2048 + flipMove[fb + m];
        if (sliceFlip[nidx] < 0) {
          sliceFlip[nidx] = d + 1;
          q[tail++] = nidx;
        }
      }
    }
  }
  // slice x twist (495 x 2187), solved at 494 * 2187.
  {
    const size = 495 * 2187;
    sliceTwist = new Int8Array(size).fill(-1);
    const q = new Int32Array(size);
    const start = SOLVED_SLICE * 2187;
    sliceTwist[start] = 0;
    q[0] = start;
    let head = 0;
    let tail = 1;
    while (head < tail) {
      const idx = q[head++];
      const d = sliceTwist[idx];
      const s = (idx / 2187) | 0;
      const t = idx % 2187;
      const sb = s * 18;
      const tb = t * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = sliceMove[sb + m] * 2187 + twistMove[tb + m];
        if (sliceTwist[nidx] < 0) {
          sliceTwist[nidx] = d + 1;
          q[tail++] = nidx;
        }
      }
    }
  }
  // corner-perm x slice-edge-perm (40320 x 24) under the ten phase-2 moves.
  {
    const size = 40320 * 24;
    cpSlice = new Int8Array(size).fill(-1);
    const q = new Int32Array(size);
    cpSlice[0] = 0;
    q[0] = 0;
    let head = 0;
    let tail = 1;
    while (head < tail) {
      const idx = q[head++];
      const d = cpSlice[idx];
      const c = (idx / 24) | 0;
      const s = idx % 24;
      const cb = c * 10;
      const sb = s * 10;
      for (let k = 0; k < 10; k++) {
        const nidx = cpMove[cb + k] * 24 + epSliceMove[sb + k];
        if (cpSlice[nidx] < 0) {
          cpSlice[nidx] = d + 1;
          q[tail++] = nidx;
        }
      }
    }
  }
  // UD-edge permutation (40320) under the ten phase-2 moves.
  {
    const size = 40320;
    udEdge = new Int8Array(size).fill(-1);
    const q = new Int32Array(size);
    udEdge[0] = 0;
    q[0] = 0;
    let head = 0;
    let tail = 1;
    while (head < tail) {
      const idx = q[head++];
      const d = udEdge[idx];
      const eb = idx * 10;
      for (let k = 0; k < 10; k++) {
        const nidx = epUDMove[eb + k];
        if (udEdge[nidx] < 0) {
          udEdge[nidx] = d + 1;
          q[tail++] = nidx;
        }
      }
    }
  }
}

function initTables(): void {
  buildMoveTables();
  buildPruningTables();
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

// Node budget for the search in progress. `nodes` counts every DFS node
// visited; when it passes `nodeLimit` the search aborts (ABORT). Budgets are
// counts, not wall time, so the search is identical on every run.
const ABORT = {};
let nodes = 0;
let nodeLimit = 0;
let p2Limit = 0; // nodes one phase-2 attempt may spend, counted from p2Start
let p2Start = 0;
let maxTotal = 22;
let initialCube: CubeState | null = null;
let resultMoves: number[] | null = null;

function bump(): void {
  nodes++;
  if (nodes > nodeLimit) throw ABORT;
}

// Two faces are opposite when they differ by 3 in U R F D L B order.
function isOpposite(a: number, b: number): boolean {
  return b >= 0 && (a + 3) % 6 === b;
}

// Phase 2: depth-first search inside G1, iterative deepening handled by the
// caller. Returns the move list (from this state) or null.
function phase2DFS(cp: number, epUD: number, epSl: number, depthLeft: number, lastFace: number, moves: number[]): number[] | null {
  bump();
  if (nodes - p2Start > p2Limit) return null;
  const h = Math.max(cpSlice[cp * 24 + epSl], udEdge[epUD]);
  if (h > depthLeft) return null;
  if (depthLeft === 0) return moves.slice();
  for (let k = 0; k < 10; k++) {
    const m = P2MOVES[k];
    const face = (m / 3) | 0;
    if (face === lastFace) continue;
    // Opposite faces commute, so keep one order only (U before D, R before L,
    // F before B) and never repeat a face back to back.
    if (isOpposite(face, lastFace) && face < lastFace) continue;
    moves.push(m);
    const r = phase2DFS(cpMove[cp * 10 + k], epUDMove[epUD * 10 + k], epSliceMove[epSl * 10 + k], depthLeft - 1, face, moves);
    moves.pop();
    if (r) return r;
  }
  return null;
}

// Shortest phase-2 solution of at most `cap` moves, or null.
function solvePhase2(cp: number, epUD: number, epSl: number, cap: number): number[] | null {
  p2Start = nodes;
  for (let d = 0; d <= cap; d++) {
    const r = phase2DFS(cp, epUD, epSl, d, -1, []);
    if (r) return r;
  }
  return null;
}

// Phase 1: depth-first search to G1 at exactly `depthLeft` moves. At a leaf
// (a G1 state) phase 2 is attempted with what the total cap still allows.
function phase1DFS(t: number, f: number, s: number, depthLeft: number, lastFace: number, moves: number[]): boolean {
  bump();
  const h = Math.max(twistFlip[t * 2048 + f], sliceFlip[s * 2048 + f], sliceTwist[s * 2187 + t]);
  if (h > depthLeft) return false;
  if (depthLeft === 0) {
    const cube = applyMoves(initialCube as CubeState, moves);
    const cp = permOf(cube.cp);
    const epUD = permOf(cube.ep.slice(0, 8));
    const epSl = permOf([cube.ep[8] - 8, cube.ep[9] - 8, cube.ep[10] - 8, cube.ep[11] - 8]);
    const m2 = solvePhase2(cp, epUD, epSl, maxTotal - moves.length);
    if (m2) {
      resultMoves = moves.concat(m2);
      return true;
    }
    return false;
  }
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === lastFace) continue;
    if (isOpposite(face, lastFace) && face < lastFace) continue;
    moves.push(m);
    if (phase1DFS(twistMove[t * 18 + m], flipMove[f * 18 + m], sliceMove[s * 18 + m], depthLeft - 1, face, moves)) return true;
    moves.pop();
  }
  return false;
}

// Find a solution of at most `cap` moves, or null when none is found inside
// the node budget (or none exists). Phase-1 depths are tried from 0 up:
// the shallowest phase-1 leaves leave the deepest phase-2 allowance, and
// the phase-1 tree is smallest at the shallow depths.
function searchCap(cube: CubeState, cap: number, nodeLimit_: number, p2Limit_: number): number[] | null {
  initialCube = cube;
  maxTotal = cap;
  nodeLimit = nodeLimit_;
  p2Limit = p2Limit_;
  nodes = 0;
  resultMoves = null;
  const t = twistOf(cube.co);
  const f = flipOf(cube.eo);
  const s = sliceOf(cube.ep);
  try {
    for (let d1 = 0; d1 <= 12; d1++) {
      if (d1 > cap) continue;
      if (phase1DFS(t, f, s, d1, -1, [])) return resultMoves;
    }
  } catch (e) {
    if (e !== ABORT) throw e;
  }
  return null;
}

// Solve one cube: first a solution at a cap of 22 moves, then keep lowering
// the cap while a shorter solution is still found inside its node budget.
function solveCube(cube: CubeState): number[] | null {
  let best = searchCap(cube, 22, 6000000, 400000);
  if (!best) best = searchCap(cube, 24, 10000000, 600000);
  if (!best) best = searchCap(cube, 26, 15000000, 800000);
  if (!best) return null;
  for (let d = best.length - 1; d >= 16; d--) {
    const shorter = searchCap(cube, d, 8000000, 400000);
    if (shorter) best = shorter;
    else break;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const DEBUG = process.env.MAKEFUN_DEBUG === '1';

function main(): void {
  initTables();
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(inputDir).sort()) {
    const facelets = readFileSync(join(inputDir, id, 'cube.txt'), 'utf8').trim();
    const cube = cubeFromFacelets(facelets);
    let text = '\n';
    if (cube) {
      const moves = solveCube(cube);
      if (moves) {
        if (isSolved(applyMoves(cube, moves))) {
          text = moves.map(moveName).join(' ') + '\n';
          if (DEBUG) console.error(`${id}: ${moves.length} moves, nodes=${nodes}`);
        } else if (DEBUG) {
          console.error(`${id}: INTERNAL ERROR: solution does not solve the cube`);
        }
      } else if (DEBUG) {
        console.error(`${id}: no solution found`);
      }
    } else if (DEBUG) {
      console.error(`${id}: cube.txt does not parse`);
    }
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'solution.txt'), text);
  }
}

main();
