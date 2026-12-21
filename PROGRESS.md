# Progress: treasury and trading sleeves

Branch `feat/treasury-sleeves` (local only, not pushed). Design:
[docs/SLEEVES.md](docs/SLEEVES.md).

| Stage | State |
|---|---|
| 1. Design note | Done |
| 2. Program, program tests, fuzzer | Done |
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
8. The opening sends each sleeve's reserve as a one-byte code (found in stage
   2: four sleeves otherwise exceed 1,232 bytes).

## Stage 2: what passed

- `programs/vault`: `cargo test --release --locked` 45 + 6 (6 new move,
  token-list and opening-shape tests); SBF build `vault.so` 97,176 bytes.
- `programs/vault/test` `npm test` (LiteSVM): 224 of 224, including
  `move.test.mjs` (12 new), two new four-sleeve opening tests, and the kit
  cross-checks with several sleeves. The fuzzer (10,000 steps, default seed)
  now opens vaults with one to four sleeves (one on USDC), records, approves
  and carries out moves (and refused variants), swaps in every sleeve, and
  checks (g): a move runs once, as approved, and changes only its two sleeve
  balances. Extra seeds 1–5 at 5,000 steps: no violation.
- A deliberate bug (the proposal not cleared after a move) was caught by
  `move.test.mjs` (5 failures) and by the fuzzer; then reverted.
- `packages/vault-client` 30/30; `packages/kit` 220/220; Hermes JS 86 pass,
  1 skipped; Hermes Python 41/41; approval page 120/120 with `page.mjs check`
  passing (page copies and hashes refreshed); verifier copy check passes.

## Observations

- Swap compute rose from about 20,000 to 35,000 units in `npm run measure`
  (still far under 200,000). Not investigated yet.
- `execute_move` is not in the measurement table yet.

## Open

- `scripts/check-extracted.sh` could not run: the Docker daemon does not
  answer (`docker info` shows only the client). Starting Docker Desktop is
  needed for stage 4; the image itself is built from the repo's Dockerfile.
- Stages 3 to 6.
