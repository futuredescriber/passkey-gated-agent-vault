# Progress: treasury and trading sleeves

Branch `feat/treasury-sleeves` (local only, not pushed). Design:
[docs/SLEEVES.md](docs/SLEEVES.md).

| Stage | State |
|---|---|
| 1. Design note | Done |
| 2. Program, program tests, fuzzer | Open |
| 3. Hand-written Lean model (`formal/`) | Open |
| 4. Extraction and its proofs (`formal-extracted/`) | Open |
| 5. Approval page and kit | Open |
| 6. Suite side (`solana-trading-suite`, its own local branch) | Open |

## Baseline before any change (`main` at `e46517e`)

- `formal`: `lake build` passes in about 20 s.

## Decisions taken, for the owner to confirm

See "Choices taken" in [docs/SLEEVES.md](docs/SLEEVES.md). In short:

1. The opening carries a token list per sleeve; each sleeve fixed or expandable.
2. Per-reserve hard ceilings unchanged and shared across all sleeves.
3. The account always has room for four sleeves: 5,593 bytes.
4. Anyone may carry out an approved move.
5. The treasury trades like any sleeve if given caps and tokens.
6. Moves retire source positions, arrive unpositioned, and are not capped.
7. `add_token` keeps kind 13; its payload gains the sleeve byte.

## Open

Everything from stage 2 on.
