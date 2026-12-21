# Progress: treasury and trading sleeves

Branch `feat/treasury-sleeves` (local only, not pushed). Design:
[docs/SLEEVES.md](docs/SLEEVES.md).

| Stage | State |
|---|---|
| 1. Design note | Done |
| 2. Program, program tests, fuzzer | Done |
| 3. Hand-written Lean model (`formal/`) | Done |
| 4. Extraction and its proofs (`formal-extracted/`) | Done (`cd0debd`) |
| 5. Approval page and kit | Done |
| 6. Suite side (`solana-trading-suite`, its own local branch) | Done, tested against fakes only |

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

## Stage 3: what passed

`formal/`: `lake clean && lake build` passes; the placeholder scan finds no
`sorry`, `admit` or `sorryAx`; `AxiomsCheck.lean` reports only `propext`,
`Classical.choice` and `Quot.sound`. `Blueprint.certified` now holds **49**
theorems (43 before, none removed).

How the model changed: the setup lists one to four sleeves (reserve,
expandable, starter tokens); sleeve `i` has its own authority, wrapped-SOL
account and token accounts (`holding d i m`); listed tokens are per sleeve;
a trade stays in one sleeve with that sleeve's reserve on one side; exit
sweeps and SOL sweeps name their sleeve; `wrap` works for any sleeve;
proposals carry `sleeve`, `toSleeve` and `isMove`; `executeMove` (tag 30) is
new. Withdraw still pays from the treasury (sleeve 0) only.

Re-proved with the move as one more case, statements unchanged:
`enrolled_origin`, `exit_target`, `payout_to_confirmed_wallet`,
`unopened_no_outflow`, `withdrawal_authorized`, `settings_fixed`,
`final_flags`, `deposit_only_balances`, `lamports_conserved`, `stray_scope`,
`sweep_in_scope`, `wallet_allocations`, `swap_authorized`,
`action_counters_unique`, `executed_proposals_unique` (now also counts
moves), `positive_reachability`, `overdraw_rejected`, `swap_round_trip`,
`begun_proposals_unique`, `begins_bounded_by_approvals`,
`begin_within_window`, the passkey and routing claims, both model-limit
traces, and the eight lock, exit and close claims.

Restated per sleeve (each a strengthening or the one-sleeve claim with the
sleeve as a parameter):

- `enrollment_no_spend`: names the sleeve, and other sleeves' lists stay.
- `wrap_scope`: the move is from some sleeve's authority to that sleeve's
  wrapped account.
- `wallet_enrollment_reachable`: enrolls into sleeve 0.
- `begin_authorized`: also says the proposal is not a move and the snapshot
  accounts are the proposal's sleeve's accounts.
- `exit_sweeps_unsigned`: sweeps from any sleeve of the vault.
- `agent_only_segment`: also covers moves (only the one already approved).
- `treasury_debit_classified`: for every sleeve `i`; adds two cases that
  only exist with several sleeves: an approved move out of the sleeve, and a
  finish of an approved swap whose route source is that sleeve's account
  (a model limit; see below).
- `custody_lamport_debit_classified`: custody now covers every sleeve's
  authority and wrapped account; adds the approved-move case; internal moves
  end at some sleeve's wrapped account.

New (in `formal/Vault/Moves.lean`): `move_authorized` (a move carries out
exactly the proposal an earlier passkey signature approved, whole),
`moves_once`, `move_effect` (two balances inside the vault, sum unchanged,
nothing else but the slot, no beneficiary), `tokens_leave_only_approved`,
`agent_cannot_move` (no signatures, no move, ever), and `move_reachable` (a
concrete two-sleeve trace, so none of the move theorems is vacuous).

Not proved, or proved with a caveat:

- Case 4 of `treasury_debit_classified`: the model's `finishSwap` keeps the
  route source apart only from the output account, so a swap in one sleeve
  can name another sleeve's token account as the route source. The program
  cannot do that (only the vault signs for sleeve accounts), but the model
  has no notion of who signs for an account. It is listed as a case rather
  than hidden; the same gap was already recorded for lamports
  (`swap_output_from_custody`).
- The phrase "wrapped SOL is one side of every trade" was a guard, not a
  named theorem; the guard now says "the sleeve's reserve".
- Positions, caps and windows are still not in this model (they were not
  before either), so "moves retire source positions" is tested in Rust and
  LiteSVM only.

## Stage 5: what passed

- Approval page: a move proposal (kind 3) reads as one sentence ("Move
  exactly 10.00 USDC from Treasury to Sleeve 2, inside this vault."), banner
  `MOVE BETWEEN SLEEVES`, no typed word (a move pays no one). `addtoken`
  takes `sleeve` (0 to 3) and the passkey signs the 33-byte mint|sleeve
  payload. The overview and exit sweeps already went over every sleeve.
- Setup page: the open link takes optional `sleeves=sol,sol,usdc`; the
  summary and the opened-vault page name each sleeve, its reserve and caps.
  Same bytes as the kit's `buildSetup` for the same input (tested).
- Kit: `buildSetup({ sleeves })` and `setup --sleeves`; `close` sweeps every
  sleeve by its own index; the `recover` dry run lists every sleeve.
- `npm test` in `apps/approval-page`: 122/122. `page.mjs check` passed
  (hashes pinned again). Kit: 222/222. Client: 30/30. Verifier copy check
  passed. Hermes: 86 passed, 1 skipped; Python 41 OK. Leak gate passed.
- Not run: the page's Playwright, phone and canister suites, and the kit's
  local-validator runs (`scripts/reviewer-demo.mjs`).

Decision 9: trading sleeves made by the setup page or `--sleeves` open with
an empty expandable list and default caps: 0.01/0.05 SOL for a SOL sleeve,
5/25 USDC for a USDC sleeve (four sleeves stay within the shared ceilings).
Decision 10: sleeves are shown as "Treasury" and "Sleeve N"; desk names
(meme, alt, blue chip) live in the suite, not on chain.

## Stage 4: what passed (`cd0debd`)

- No Rust changed. `extract.sh` also extracts `moves::check_execute` and
  `moves::execute`; the generated Lean was refreshed in the pinned
  container.
- `scripts/check-extracted.sh`: exit 0, `Generated files match.`, build
  completed (3,648 jobs), `Proofs.Blueprint.certified` and all 851 theorems
  (796 before) on `[propext, Classical.choice, Quot.sound]`; 26 certified
  claims (23 before). `lake build` in `formal` passes; `formal/` unchanged.
- The one-sleeve assumption (`OneSleeve`, `sleeve0`, `sleeve_count = 1`) is
  gone: the account invariant is 1 to 4 sleeves, sleeve 0 the wrapped-SOL
  treasury, every sleeve below the count well formed with a wrapped-SOL or
  USDC reserve. Every per-instruction refinement was re-proved per sleeve.
- New: `Proofs/Move.lean` (`check_execute_spec`, `execute_spec`,
  `execute_move_refines_model`), `move_ledger`, `Exec.executeMove`,
  `Step.move`, and claims `program_move_authorized`, `program_move_effect`,
  `program_moves_once`.
- Claim statements: only `program_wrap_scope` changed, to name the sleeve
  `i` a `wrap_sol` moves from (`sleeveAt i` to `wrappedAt i`, `i` below the
  count), as the model's `wrap_scope` now does. The other 22 read as before.
- Not run: the opt-in SBF target check, `--from-source`, mutation checks.

## Stage 6: what passed (suite repository, local branch `feat/treasury-sleeves`)

Commits there: `abc0f33` (client copy), `b4c2dc3` (one vault shared by desks,
moves through the worker), `48cc873` (`desk_vault_propose_move` tool, moves
in the pending list). Not pushed; `main` untouched.

- Vaults file version 2: one vault, a sleeve number (1 to 3) per desk;
  version 1 unchanged.
- One proposal slot per vault, shared by its desks: protective exits, then
  take-profits, then moves, then buys.
- A move: the assistant asks through the control method, the worker records
  it (kind 3), the owner taps the link, the worker sends `execute_move`.
- The status view lists the treasury and each sleeve for a version 2 file.
- Trader: build and type checks clean; vitest 1,958/1,958 (141 files;
  1,936 before); `npm run sim` and `sim:perps` 65 PASS, 0 FAIL. Plugin
  pytest 669 passed (659 before). Client 30/30. Leak gate exit 0.
- Not exercised: any run against the real program (validator or devnet);
  the sims' stand-in vault has no moves or version 2 layout. Risk and
  balance readers unchanged: a USDC desk in a shared vault is untested
  there. `scripts/test-demo.sh` and `scripts/suite/test-run-vault-suite.sh`
  not run.

Suite choices for the owner: moves only with a version 2 file; one move
waiting at a time; a lapsed move is not put to the owner again by itself;
the treasury's own balance is not read in the status view.

## Observations

- Swap compute rose from about 20,000 to 35,000 units in `npm run measure`
  (still far under 200,000). Not investigated yet.
- `execute_move` is not in the measurement table yet.

## Open

- Stage 4 choices for the owner: `Keys` now also maps the program's USDC
  mint to the model's; `Exec.executeMove` assumes its two sleeve token
  accounts are different accounts (`Chain` is not assumed injective) and
  that the move's transfer withholds no fee (reserve assets only).
- `scripts/expected-build.json` is stale after stage 2 (recorded at
  `870550c`); refreshing it needs Docker and `solana-verify` too.
- The Hermes plugin in this repository (`integrations/hermes`) still proposes
  swaps in sleeve 0 only and has no move tool (the suite has its own).
