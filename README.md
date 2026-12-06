# Rubik's Cube Solver — make.fun bounty

[![make.fun](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/Sandivisi/rubiks-cube-solver-01-run-20261206/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/Sandivisi/rubiks-cube-solver-01-run-20261206/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)

A Rubik's Cube solver for make.fun's
[Build the best Rubik's Cube solver, 6 December 2026](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)
bounty. One program, `main.ts`, answers a set of 10 scrambled cubes:
it reads `/input/<id>/cube.txt` (a 54-letter Kociemba facelet string) and
writes `/output/<id>/solution.txt` (moves separated by spaces, half-turn
metric). Node 22 runs it directly — no dependencies, no network.

## How it works

A two-phase (Kociemba) search, written from scratch:

- **Phase 1** searches for a short sequence that brings the cube into the
  subgroup G1 (every cubie oriented, UD-slice edges back in the UD slice),
  guided by three pruning tables built at startup by breadth-first search
  (corner-twist × edge-flip, slice × flip, slice × twist).
- **Phase 2** solves inside G1 with the ten moves that keep it there
  (quarter turns of U and D, half turns of R, F, L, B), guided by two more
  pruning tables (corner-perm × slice-edge-perm, UD-edge-perm).
- Both phases use iterative deepening with node-count budgets, so the search
  is deterministic: two runs on the same set write the same bytes. A first
  solution is found at a cap of 22 moves, then the cap is lowered step by
  step while a shorter solution is still found inside its budget.

## Results (practice set)

| | Score (of 1,000,000) |
|---|---:|
| This entry | **663,744** |
| House baseline (two-phase 1.0.0) | 585,405 |

All 10 practice instances answered, average solution length 19.8 moves
(baseline: ~21.5). Local run of the whole practice set takes about 8 s
(wall budget is 60 s).

## Run locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`MAKEFUN_DEBUG=1` prints each solution's length to stderr.
