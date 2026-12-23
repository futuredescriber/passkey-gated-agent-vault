# Progress: treasury and trading sleeves

A record of how this was built, stage by stage; it is now on `main`, and
[Status](docs/STATUS.md) is current. Design:
[docs/SLEEVES.md](docs/SLEEVES.md).
Seven claims have been renamed and some dropped since; this file keeps the
names of the time, and [Status](docs/STATUS.md#six-changes-to-the-claims-claudeproject-thread-r7pe7z)
lists both.

| Stage | State |
|---|---|
| 1. Design note | Done |
| 2. Program, program tests, fuzzer | Done |
| 3. Hand-written Lean model (`formal/`) | Done |
| 4. Extraction and its proofs (`formal-extracted/`) | Done (`cd0debd`) |
| 5. Approval page and kit | Done |
| 6. Suite side (`solana-trading-suite`, its own branch) | Done, tested against fakes only |
| 7. The owner's three decisions: the treasury never trades, moves uncapped, default names | Done (`b184065`, `b843dc9`, `43a33cf`) |

## Baseline before any change (`main` at `e46517e`)

- `formal`: `lake build` passes in about 20 s.

## Decisions taken (5, 6 and 10 decided by the owner, the others to confirm)

See "Choices taken" in [docs/SLEEVES.md](docs/SLEEVES.md). In short:

1. The opening carries a token list per sleeve; each sleeve fixed or expandable.
2. Per-reserve hard ceilings unchanged and shared across all sleeves.
3. The account always has room for four sleeves: 5,593 bytes.
4. Anyone may carry out an approved move.
5. The treasury never trades: the program refuses it (was: it trades like any
   sleeve if given caps and tokens).
6. Moves retire source positions, arrive unpositioned, need only the passkey
   and are not capped.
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
  (`swap_output_from_custody`). Later removed (`dfa92fa`): the owner chose
  to add the route-source assumption, see "Claim statements changed since
  `main`".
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
Decision 10: sleeves are shown as "Treasury" and "Sleeve N". An owner can give
trading sleeves names of their own; those are labels in an approval link or in
the suite's settings, never on chain (stage 7).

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

## Claim statements changed since `main`

This section compares `main` with `1ef13db`; stage 7's changes are listed in
its own section at the end. Every other claim in `formal/Blueprint.lean` (49,
was 43) and `formal-extracted/Proofs/Blueprint.lean` (26, was 23) has the
same text as on `main`, though the model definitions they use (`Step`, `Config`,
`Deployment`, `holding`) now cover several sleeves. New claims: the six move
claims in `formal/Vault/Moves.lean` and `program_move_authorized`,
`program_move_effect`, `program_moves_once` in `formal-extracted`.

Since `dfa92fa` the model's finish guard carries one assumption about the
token program, `RouteOutsideSleeves` (`formal/Vault/Model.lean`): a finished
swap's route source is never the account where a sleeve holds the swap's
output mint. It is assumed, not proved (the program does not check the
route's source; the token program debits an account only with its owner's
signature, and only the vault program signs for a sleeve). In
`formal-extracted` it is `Exec.finishSwap`'s hypothesis `hsleeves`, passed
to `finish_swap_refines_model`. With it, `treasury_debit_classified` has no
`finishSwap` case (on the branch before `dfa92fa` it allowed a finish whose
route source was that sleeve account), and `custody_lamport_debit_classified`
names the finish's own sleeve.

### `enrollment_no_spend` (`formal/Blueprint.lean`)

Old:
```lean
    ∀ {env : Vault.Env} {s : Vault.State} {m : Spec.Address} {t : Vault.Ticket} {z : Vault.State},
      Vault.Step env s (.enroll m t) z →
      ∃ now, Vault.Active s ∧ s.cfg.expandable = true ∧ Vault.verify env.deployment env.signed s now 13 t (.addMint m) ∧
        z.listed = s.listed ++ [m] ∧ z.lamports = s.lamports ∧ z.tokens = s.tokens ∧
        z.slot = s.slot ∧ z.destinations = s.destinations ∧ z.cfg = s.cfg
```
New:
```lean
    ∀ {env : Vault.Env} {s : Vault.State} {i : Nat} {m : Spec.Address} {t : Vault.Ticket} {z : Vault.State},
      Vault.Step env s (.enroll i m t) z →
      ∃ now, Vault.Active s ∧ i < s.cfg.count ∧ (s.cfg.sleeve i).expandable = true ∧
        Vault.verify env.deployment env.signed s now 13 t (.addMint m i) ∧
        z.listed i = s.listed i ++ [m] ∧ (∀ j, j ≠ i → z.listed j = s.listed j) ∧
        z.lamports = s.lamports ∧ z.tokens = s.tokens ∧
        z.slot = s.slot ∧ z.destinations = s.destinations ∧ z.cfg = s.cfg
```

### `begin_authorized` (`formal/Blueprint.lean`)

Old:
```lean
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {signer : Spec.Address}
      {p : Vault.Proposal} {a : Vault.SwapAccounts} {following : Option (Nat × Vault.SwapAccounts)}
      {to : Vault.Payee} {z : Vault.State},
      Vault.Reach env hist s →
        Vault.Step env s (Vault.Event.beginSwap signer p a following to) z →
          Vault.ApprovedBy env s.cfg p hist ∧
            signer = s.cfg.agent ∧
            s.locked = false ∧ s.exitTo = none ∧ following = some (5, a) ∧ z.swap = some (Vault.snapshot s p a)
```
New:
```lean
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {signer : Spec.Address}
      {p : Vault.Proposal} {a : Vault.SwapAccounts} {following : Option (Nat × Vault.SwapAccounts)}
      {to : Vault.Payee} {z : Vault.State},
      Vault.Reach env hist s →
        Vault.Step env s (Vault.Event.beginSwap signer p a following to) z →
          Vault.ApprovedBy env s.cfg p hist ∧
            signer = s.cfg.agent ∧
            s.locked = false ∧ s.exitTo = none ∧ following = some (5, a) ∧ z.swap = some (Vault.snapshot s p a) ∧
            p.isMove = false ∧ a.input = Vault.holding env.deployment p.sleeve p.input ∧
            a.output = Vault.holding env.deployment p.sleeve p.output
```

### `wrap_scope` (`formal/Blueprint.lean`)

Old:
```lean
    ∀ {env : Vault.Env} {s : Vault.State} {a b n : Nat} {z : Vault.State},
      Vault.Step env s (.wrap a b n) z →
      s.opened ∧ Vault.moves env.deployment (.wrap a b n) = [⟨env.deployment.sleeve, env.deployment.wrapped, n⟩]
```
New:
```lean
    ∀ {env : Vault.Env} {s : Vault.State} {a b n : Nat} {z : Vault.State},
      Vault.Step env s (.wrap a b n) z →
      s.opened ∧ ∃ i, i < s.cfg.count ∧
        Vault.moves env.deployment (.wrap a b n) = [⟨env.deployment.sleeveAt i, env.deployment.wrappedAt i, n⟩]
```

### `wallet_enrollment_reachable` (`formal/Blueprint.lean`)

Old:
```lean
    ∃ (world : Vault.Env) (o : Vault.Opening) (z : Vault.State),
      Vault.Reach world [.close o.signer, .enroll 13 Vault.Example.t1, .walletOpen o Vault.Example.t0] z ∧
      z.destinations = [o.signer] ∧ z.exitTo = some o.signer ∧ z.listed = [12,13] ∧ z.counter = 2
```
New:
```lean
    ∃ (world : Vault.Env) (o : Vault.Opening) (z : Vault.State),
      Vault.Reach world [.close o.signer, .enroll 0 13 Vault.Example.t1, .walletOpen o Vault.Example.t0] z ∧
      z.destinations = [o.signer] ∧ z.exitTo = some o.signer ∧ z.listed 0 = [12,13] ∧ z.counter = 2
```

### `treasury_debit_classified` (`formal/Vault/AgentBounds.lean`)

Old:
```lean
def treasury_debit_classified : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address},
    Reach env hist s → Step env s e z →
    z.tokens m (treasury env.deployment m) < s.tokens m (treasury env.deployment m) →
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧ p.input = m ∧
        signer = s.cfg.agent ∧ ApprovedBy env s.cfg p hist ∧
        z.tokens m (treasury env.deployment m) =
          s.tokens m (treasury env.deployment m) - p.amount) ∨
      (∃ w to t, e = .withdraw w to t ∧ w.mint = m ∧ to.owner = s.creator ∧
        ConfirmedBy env s.cfg s.creator hist ∧
        z.tokens m (treasury env.deployment m) =
          s.tokens m (treasury env.deployment m) - w.amount) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        beneficiaries env.deployment e ≠ [] ∧
        (∀ b ∈ beneficiaries env.deployment e, b = s.creator) ∧
        ConfirmedBy env s.cfg s.creator hist)
```
New:
```lean
def treasury_debit_classified : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address} {i : Nat},
    Reach env hist s → Step env s e z →
    z.tokens m (holding env.deployment i m) < s.tokens m (holding env.deployment i m) →
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧ p.input = m ∧
        holding env.deployment p.sleeve m = holding env.deployment i m ∧
        signer = s.cfg.agent ∧ ApprovedBy env s.cfg p hist ∧
        z.tokens m (holding env.deployment i m) =
          s.tokens m (holding env.deployment i m) - p.amount) ∨
      (∃ w to t, e = .withdraw w to t ∧ w.mint = m ∧
        treasury env.deployment m = holding env.deployment i m ∧ to.owner = s.creator ∧
        ConfirmedBy env s.cfg s.creator hist ∧
        z.tokens m (holding env.deployment i m) =
          s.tokens m (holding env.deployment i m) - w.amount) ∨
      (∃ p, e = .executeMove p ∧ p.isMove = true ∧ p.input = m ∧
        holding env.deployment p.sleeve m = holding env.deployment i m ∧
        p.sleeve < s.cfg.count ∧ p.toSleeve < s.cfg.count ∧ ApprovedBy env s.cfg p hist ∧
        z.tokens m (holding env.deployment i m) =
          s.tokens m (holding env.deployment i m) - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        beneficiaries env.deployment e ≠ [] ∧
        (∀ b ∈ beneficiaries env.deployment e, b = s.creator) ∧
        ConfirmedBy env s.cfg s.creator hist)
```
Branch before `dfa92fa` (`177aa83`): as New, with one more case before the
sweep case:
```lean
      (∃ p a n, e = .finishSwap p a (holding env.deployment i m) n ∧ p.output = m ∧
        a.output ≠ holding env.deployment i m ∧ ApprovedBy env s.cfg p hist) ∨
```

### `custody_lamport_debit_classified` (`formal/Vault/AgentBounds.lean`)

Old:
```lean
def custody_lamport_debit_classified : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {k : Address},
    Reach env hist s → Step env s e z →
    k ∈ custodyLamports env.deployment → OutsideFunded env.deployment e →
    z.lamports k < s.lamports k →
      (e.passkeySigned = true ∧
        ((∃ o t, e = .walletOpen o t ∧ k = o.signer) ∨
         (∃ w to t, e = .withdraw w to t ∧ to.owner = s.creator ∧
           ConfirmedBy env s.cfg s.creator hist))) ∨
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧
        signer = s.cfg.agent ∧ ApprovedBy env s.cfg p hist ∧
        p.input = env.deployment.nativeMint ∧ k = env.deployment.wrapped ∧
        z.lamports k = s.lamports k - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ (∃ kind w, e = .stray kind w) ∨ ∃ w a b, e = .sweepSol w a b) ∧
        beneficiaries env.deployment e ≠ [] ∧
        (∀ b ∈ beneficiaries env.deployment e, b = s.creator) ∧
        ConfirmedBy env s.cfg s.creator hist) ∨
      (((∃ p a route n, e = .finishSwap p a route n) ∨ (∃ a b n, e = .wrap a b n) ∨
          ∃ a b n, e = .sweepIn a b n) ∧
        ∀ mv ∈ moves env.deployment e, mv.dst = env.deployment.wrapped)
```
New:
```lean
def custody_lamport_debit_classified : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {k : Address},
    Reach env hist s → Step env s e z →
    k ∈ custodyLamports env.deployment s.cfg.count → OutsideFunded env.deployment s.cfg.count e →
    z.lamports k < s.lamports k →
      (e.passkeySigned = true ∧
        ((∃ o t, e = .walletOpen o t ∧ k = o.signer) ∨
         (∃ w to t, e = .withdraw w to t ∧ to.owner = s.creator ∧
           ConfirmedBy env s.cfg s.creator hist))) ∨
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧
        signer = s.cfg.agent ∧ ApprovedBy env s.cfg p hist ∧
        p.input = env.deployment.nativeMint ∧ k = env.deployment.wrappedAt p.sleeve ∧
        z.lamports k = s.lamports k - p.amount) ∨
      (∃ p, e = .executeMove p ∧ p.isMove = true ∧ ApprovedBy env s.cfg p hist ∧
        p.input = env.deployment.nativeMint ∧ k = env.deployment.wrappedAt p.sleeve ∧
        p.toSleeve < s.cfg.count ∧ z.lamports k = s.lamports k - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ (∃ kind w, e = .stray kind w) ∨ ∃ w a b i, e = .sweepSol w a b i) ∧
        beneficiaries env.deployment e ≠ [] ∧
        (∀ b ∈ beneficiaries env.deployment e, b = s.creator) ∧
        ConfirmedBy env s.cfg s.creator hist) ∨
      (∃ p a route n, e = .finishSwap p a route n ∧ ApprovedBy env s.cfg p hist ∧
        p.sleeve < s.cfg.count ∧ (∀ j, k ≠ env.deployment.wrappedAt j) ∧
        ∀ mv ∈ moves env.deployment e, mv.dst = env.deployment.wrappedAt p.sleeve) ∨
      (((∃ a b n, e = .wrap a b n) ∨ ∃ a b n, e = .sweepIn a b n) ∧
        ∀ mv ∈ moves env.deployment e, ∃ j, j < s.cfg.count ∧ mv.dst = env.deployment.wrappedAt j)
```
Branch before `dfa92fa` (`177aa83`): as New, with the last two cases as one:
```lean
      (((∃ p a route n, e = .finishSwap p a route n) ∨ (∃ a b n, e = .wrap a b n) ∨
          ∃ a b n, e = .sweepIn a b n) ∧
        ∀ mv ∈ moves env.deployment e, ∃ j, j < s.cfg.count ∧ mv.dst = env.deployment.wrappedAt j)
```

### `agent_only_segment` (`formal/Vault/AgentBounds.lean`)

Old:
```lean
def agent_only_segment : Prop :=
  ∀ {env : Env} {hist seg : List Event} {s₀ z : State},
    Reach env hist s₀ → Run (Step env) s₀ seg z →
    (∀ e ∈ seg, e.agentOrAnyone = true) →
      (z.cfg = s₀.cfg ∧ z.creator = s₀.creator ∧ z.destinations = s₀.destinations ∧
        z.listed = s₀.listed ∧ z.counter = s₀.counter ∧ z.opened = s₀.opened ∧
        z.confirmed = s₀.confirmed ∧ z.locked = s₀.locked ∧ z.exitTo = s₀.exitTo) ∧
      (∀ signer p a following to, Event.beginSwap signer p a following to ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p a route n, Event.finishSwap p a route n ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (seg.filterMap Event.begun).length ≤ 1 ∧
      (seg.filterMap Event.executed).length ≤ 1 ∧
      (s₀.exitTo = none → ∀ e ∈ seg, beneficiaries env.deployment e ≠ [] →
        ∃ kind w, e = .stray kind w)
```
New:
```lean
def agent_only_segment : Prop :=
  ∀ {env : Env} {hist seg : List Event} {s₀ z : State},
    Reach env hist s₀ → Run (Step env) s₀ seg z →
    (∀ e ∈ seg, e.agentOrAnyone = true) →
      (z.cfg = s₀.cfg ∧ z.creator = s₀.creator ∧ z.destinations = s₀.destinations ∧
        z.listed = s₀.listed ∧ z.counter = s₀.counter ∧ z.opened = s₀.opened ∧
        z.confirmed = s₀.confirmed ∧ z.locked = s₀.locked ∧ z.exitTo = s₀.exitTo) ∧
      (∀ signer p a following to, Event.beginSwap signer p a following to ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p a route n, Event.finishSwap p a route n ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p, Event.executeMove p ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (seg.filterMap Event.begun).length ≤ 1 ∧
      (seg.filterMap Event.executed).length ≤ 1 ∧
      (s₀.exitTo = none → ∀ e ∈ seg, beneficiaries env.deployment e ≠ [] →
        ∃ kind w, e = .stray kind w)
```

### `exit_sweeps_unsigned` (`formal/Vault/Lockdown.lean`)

Old:
```lean
def exit_sweeps_unsigned : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {x : Address} (now : Int),
    Reach env hist s → s.exitTo = some x →
    (∀ w : Sweep, w.wallet = x → w.authority = env.deployment.sleeve →
      w.owner = env.deployment.sleeve → tokenTarget env.deployment w →
      balancesOK env.deployment s (.sweep w) → env.runtimeOK now s (.sweep w) →
      Step env.unsignedWorld s (.sweep w) (after env.deployment now s (.sweep w))) ∧
    (∀ held excess : Nat, balancesOK env.deployment s (.sweepSol x held excess) →
      env.runtimeOK now s (.sweepSol x held excess) →
      Step env.unsignedWorld s (.sweepSol x held excess)
        (after env.deployment now s (.sweepSol x held excess)))
```
New:
```lean
def exit_sweeps_unsigned : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {x : Address} (now : Int),
    Reach env hist s → s.exitTo = some x →
    (∀ w : Sweep, w.wallet = x → w.sleeve < s.cfg.count →
      w.authority = env.deployment.sleeveAt w.sleeve →
      w.owner = env.deployment.sleeveAt w.sleeve → tokenTarget env.deployment w →
      balancesOK env.deployment s (.sweep w) → env.runtimeOK now s (.sweep w) →
      Step env.unsignedWorld s (.sweep w) (after env.deployment now s (.sweep w))) ∧
    (∀ held excess i : Nat, i < s.cfg.count →
      balancesOK env.deployment s (.sweepSol x held excess i) →
      env.runtimeOK now s (.sweepSol x held excess i) →
      Step env.unsignedWorld s (.sweepSol x held excess i)
        (after env.deployment now s (.sweepSol x held excess i)))
```

### `program_wrap_scope` (`formal-extracted/Proofs/Blueprint.lean`)

Old:
```lean
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {e : Vault.Event} {a b : Spec.Address} {n : Nat},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s e v' W W1 →
            (e = .wrap a b n ∨ e = .sweepIn a b n) →
              s.opened ∧ ∀ k, VS k → (W1.lam k : Int) = W.lam k + Spec.net (· == addr k)
                [⟨if e = .wrap a b n then env.deployment.sleeve else env.deployment.intake,
                  env.deployment.wrapped, n⟩]
```
New:
```lean
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {e : Vault.Event} {a b : Spec.Address} {n : Nat},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s e v' W W1 →
            (e = .wrap a b n ∨ e = .sweepIn a b n) →
              s.opened ∧ ∃ i, i < s.cfg.count ∧ ∀ k, VS k → (W1.lam k : Int) = W.lam k +
                Spec.net (· == addr k)
                [⟨if e = .wrap a b n then env.deployment.sleeveAt i else env.deployment.intake,
                  env.deployment.wrappedAt i, n⟩]
```

## Second round (owner's go-ahead after the six stages)

Results and commands are in `docs/STATUS.md` ("Second round at `38859b6`").

- `treasury_debit_classified` not tightened: not provable as stated, nothing
  loosened. Missing: a fact that a finished swap's route source is never a
  vault sleeve account. The program does not check it (`finish_swap`,
  `src/ix/swap.rs`, never sees the route's source; `trade::check_finish`
  and `trade::finish` check only the two snapshot accounts and their
  balances); the token program's owner-signature rule is what protects the
  other sleeves. Making it provable means adding that fact to the model's
  finish guard as an assumption about the token program, and a matching
  assumption in `formal-extracted`: an owner decision, not taken then
  (the owner later chose to add it, `dfa92fa`).
- SBF target check and 14 mutation checks passed; local validator run with
  moves and treasury withdrawals added and passing; `execute_move` measured;
  page browser and phone suites passing (phone test fixed, the fault was
  also on `main`).
- Not run: canister suite (download), suite fork run (mainnet and Jupiter).

## Decided after the second round

- Whether to add "a swap route's source is not a vault account" to the
  model as a token-program assumption: the owner chose to add it
  (`dfa92fa`). It is stated as `RouteOutsideSleeves` (the route's source is
  no sleeve's account for the swap's output mint) in the model's finish
  guard and as `Exec.finishSwap`'s `hsleeves` in `formal-extracted`; it is
  assumed, not proved. The vault account, intake and sleeve authorities are
  not excluded (excluding them would falsify `swap_output_from_custody`).
  Results in `docs/STATUS.md` ("Route-source assumption").

## Open

- Stage 4 assumptions for the owner: `Keys` now also maps the program's USDC
  mint to the model's; `Exec.executeMove` assumes its two sleeve token
  accounts are different accounts (`Chain` is not assumed injective) and
  that the move's transfer withholds no fee (reserve assets only).
- `scripts/expected-build.json` refreshed at `2313096` with
  `node scripts/reviewer-demo.mjs --record-build --skip-extracted`: verified
  build, `vault.so` 97,176 bytes; the demo's opening, closing, changed
  invitation and cited-theorem rows passed (the extraction row was run
  separately: `scripts/check-extracted.sh` exit 0, 26 claims, 851 theorems).

## Stage 7: the owner's decisions

What the owner decided: the treasury never trades, blocked in the program and
not only in the tools; moves between sleeves stay uncapped and each needs the
passkey; sleeves come with default names that the owner can change.

- **Program (`b184065`).** `check_swap` refuses a swap whose sleeve is 0
  (`InvalidInstruction`). It is the only place a swap's sleeve is chosen, so
  nothing in the treasury can be approved, begun or finished either. The
  opening refuses a treasury with caps, tokens or an expandable list
  (`is_treasury`, `BadConfig`). What only a trading treasury needed is gone:
  `withdraw` no longer touches positions. `vault.so` 96,824 bytes (97,176
  before); same account layout, same wire formats.
- **Consequences.** Opening money lands in the treasury, so a first trade needs
  one approved move first. A token bought in a trading sleeve leaves it only by
  a sale or by closing the vault.
- **Names (`43a33cf`).** A name is a label in an approval link
  (`names=1:Meme`), never on chain. The approval page shows the default and the
  number first and the name after it in quotes, says that names are not
  checked, leaves names out of the sentence the passkey signs, and refuses a
  name that starts with "Treasury" or "Sleeve", repeats another, or holds
  anything but letters, digits, single spaces, `-` and `_`.
- **Client, kit, plugin (`b184065`).** The kit's token and cap options
  describe the first trading sleeve; a setup has one unless asked for more. The
  Hermes plugin has a tool for proposing a move and trades in the sleeve asked
  for, 1 by default.
- **Proofs (`b843dc9`).** `formal` certifies 51 claims (49 before),
  `formal-extracted` 29 (26 before) over 860 theorems (851 before). No claim
  was removed. Every changed statement is below; none is weaker, and the five
  that only changed their example did so because the old examples traded, or
  listed tokens, in the treasury.

Checks, and what was not run, are in `docs/STATUS.md` ("The treasury never
trades").

### Claim statements changed in stage 7 (`1ef13db` to `b843dc9`)

#### `tokens_leave_only_approved` (`formal/Vault/Moves.lean`)

Stronger. The swap case is now one event, an approved begin, and says that the
swap is not in the treasury; a finish is no longer listed because it never
lowers a sleeve's balance.

Old:
```lean
def tokens_leave_only_approved : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address} {i : Nat},
    Reach env hist s → Step env s e z →
    z.tokens m (holding env.deployment i m) < s.tokens m (holding env.deployment i m) →
      (∃ p, e = .executeMove p ∧ ApprovedBy env s.cfg p hist ∧ p.input = m ∧
        p.toSleeve < s.cfg.count ∧
        z.tokens m (holding env.deployment p.toSleeve m) =
          s.tokens m (holding env.deployment p.toSleeve m) + p.amount) ∨
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧ p.sleeve ≠ 0 ∧
        ApprovedBy env s.cfg p hist) ∨
      (∃ w to t, e = .withdraw w to t ∧ e.passkeySigned = true ∧
        treasury env.deployment m = holding env.deployment i m ∧
        to.owner = s.creator ∧ ConfirmedBy env s.cfg s.creator hist) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        ∀ b ∈ beneficiaries env.deployment e, b = s.creator)
```

New:
```lean
def tokens_leave_only_approved : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address} {i : Nat},
    Reach env hist s → Step env s e z →
    z.tokens m (holding env.deployment i m) < s.tokens m (holding env.deployment i m) →
      (∃ p, e = .executeMove p ∧ ApprovedBy env s.cfg p hist ∧ p.input = m ∧
        p.toSleeve < s.cfg.count ∧
        z.tokens m (holding env.deployment p.toSleeve m) =
          s.tokens m (holding env.deployment p.toSleeve m) + p.amount) ∨
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧ p.sleeve ≠ 0 ∧
        ApprovedBy env s.cfg p hist) ∨
      (∃ w to t, e = .withdraw w to t ∧ e.passkeySigned = true ∧
        treasury env.deployment m = holding env.deployment i m ∧
        to.owner = s.creator ∧ ConfirmedBy env s.cfg s.creator hist) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        ∀ b ∈ beneficiaries env.deployment e, b = s.creator)
```

#### `positive_reachability` (`formal/Blueprint.lean`)

A concrete trace. The old one traded in the treasury, which can no longer
happen; the new one moves money to sleeve 1, trades there and withdraws
wrapped SOL from the treasury.

Old:
```lean
  positive_reachability :
    ∃ z,
      Vault.Reach Vault.Example.env Vault.Example.events.reverse z ∧
        List.flatMap Vault.Event.tags Vault.Example.events = [29, 1, 3, 30, 1, 3, 4, 5, 7, 26] ∧
          z.confirmed = true ∧
            z.exitTo = some 11 ∧
            z.counter = 4 ∧
            z.seq = 2 ∧
            z.tokens 8 5 = 51199980 ∧ z.tokens 8 201 = 999000 ∧
            z.tokens 12 322 = 65 ∧ z.tokens 8 15 = 20 ∧ z.lamports 11 = 0 ∧ z.lamports 5 = 51999980
```

New:
```lean
  positive_reachability :
    ∃ z,
      Vault.Reach Vault.Example.env Vault.Example.events.reverse z ∧
        List.flatMap Vault.Event.tags Vault.Example.events = [29, 1, 3, 30, 1, 3, 4, 5, 7, 26] ∧
          z.confirmed = true ∧
            z.exitTo = some 11 ∧
            z.counter = 4 ∧
            z.seq = 2 ∧
            z.tokens 8 5 = 51199980 ∧ z.tokens 8 201 = 999000 ∧
            z.tokens 12 322 = 65 ∧ z.tokens 8 15 = 20 ∧ z.lamports 11 = 0 ∧ z.lamports 5 = 51999980
```

#### `overdraw_rejected` (`formal/Blueprint.lean`)

The same rule on the new trace: the bound is the treasury's balance just
before the withdrawal, now wrapped SOL.

Old:
```lean
  overdraw_rejected :
    ∀ (amount : Nat),
      51200000 < amount →
        ∀ (sig : Vault.Signatures) (to : Vault.Payee) (t : Vault.Ticket) (z : Vault.State),
          ¬Vault.Step
            { Vault.Example.env with signed := sig }
            Vault.Example.settled
            (Vault.Event.withdraw
            { Vault.Example.request with amount }
            to t)
            z
  -- What the agent key can do alone, and two traces that mark the model's limits.
  -- Each proposition is the `Vault.Claim` definition of the same name in Vault/AgentBounds.lean.
  passkey_events_signed : Vault.Claim.passkey_events_signed
  passkey_events_need_signature : Vault.Claim.passkey_events_need_signature
  unsigned_step_keeps_routing : Vault.Claim.unsigned_step_keeps_routing
  agent_key_distinct : Vault.Claim.agent_key_distinct
  begun_proposals_unique : Vault.Claim.begun_proposals_unique
  begins_bounded_by_approvals : Vault.Claim.begins_bounded_by_approvals
  begin_within_window : Vault.Claim.begin_within_window
  swap_round_trip : Vault.Claim.swap_round_trip
  treasury_debit_classified : Vault.Claim.treasury_debit_classified
  custody_lamport_debit_classified : Vault.Claim.custody_lamport_debit_classified
  agent_only_segment : Vault.Claim.agent_only_segment
  deposit_source_unchecked : Vault.Claim.deposit_source_unchecked
  swap_output_from_custody : Vault.Claim.swap_output_from_custody
  -- Each proposition is the `Vault.Claim` definition of the same name in Vault/Lockdown.lean.
  lock_effective : Vault.Claim.lock_effective
  lock_permanent : Vault.Claim.lock_permanent
  lock_keeps_exits_open : Vault.Claim.lock_keeps_exits_open
  exit_effective : Vault.Claim.exit_effective
  exit_pays_target : Vault.Claim.exit_pays_target
  close_always_available : Vault.Claim.close_always_available
  close_waits_for_open_swap : Vault.Claim.close_waits_for_open_swap
  exit_sweeps_unsigned : Vault.Claim.exit_sweeps_unsigned
  -- Moves between sleeves. Each proposition is the `Vault.Claim` definition of the
  -- same name in Vault/Moves.lean.
  move_authorized : Vault.Claim.move_authorized
  moves_once : Vault.Claim.moves_once
  move_effect : Vault.Claim.move_effect
  tokens_leave_only_approved : Vault.Claim.tokens_leave_only_approved
  treasury_never_trades : Vault.Claim.treasury_never_trades
  treasury_spent_by_owner : Vault.Claim.treasury_spent_by_owner
  agent_cannot_move : Vault.Claim.agent_cannot_move
  move_reachable : Vault.Claim.move_reachable
```

New:
```lean
  overdraw_rejected :
    ∀ (amount : Nat),
      51200000 < amount →
        ∀ (sig : Vault.Signatures) (to : Vault.Payee) (t : Vault.Ticket) (z : Vault.State),
          ¬Vault.Step
            { Vault.Example.env with signed := sig }
            Vault.Example.settled
            (Vault.Event.withdraw
            { Vault.Example.request with amount }
            to t)
            z
  -- What the agent key can do alone, and two traces that mark the model's limits.
  -- Each proposition is the `Vault.Claim` definition of the same name in Vault/AgentBounds.lean.
  passkey_events_signed : Vault.Claim.passkey_events_signed
  passkey_events_need_signature : Vault.Claim.passkey_events_need_signature
  unsigned_step_keeps_routing : Vault.Claim.unsigned_step_keeps_routing
  agent_key_distinct : Vault.Claim.agent_key_distinct
  begun_proposals_unique : Vault.Claim.begun_proposals_unique
  begins_bounded_by_approvals : Vault.Claim.begins_bounded_by_approvals
  begin_within_window : Vault.Claim.begin_within_window
  swap_round_trip : Vault.Claim.swap_round_trip
  treasury_debit_classified : Vault.Claim.treasury_debit_classified
  custody_lamport_debit_classified : Vault.Claim.custody_lamport_debit_classified
  agent_only_segment : Vault.Claim.agent_only_segment
  deposit_source_unchecked : Vault.Claim.deposit_source_unchecked
  swap_output_from_custody : Vault.Claim.swap_output_from_custody
  -- Each proposition is the `Vault.Claim` definition of the same name in Vault/Lockdown.lean.
  lock_effective : Vault.Claim.lock_effective
  lock_permanent : Vault.Claim.lock_permanent
  lock_keeps_exits_open : Vault.Claim.lock_keeps_exits_open
  exit_effective : Vault.Claim.exit_effective
  exit_pays_target : Vault.Claim.exit_pays_target
  close_always_available : Vault.Claim.close_always_available
  close_waits_for_open_swap : Vault.Claim.close_waits_for_open_swap
  exit_sweeps_unsigned : Vault.Claim.exit_sweeps_unsigned
  -- Moves between sleeves. Each proposition is the `Vault.Claim` definition of the
  -- same name in Vault/Moves.lean.
  move_authorized : Vault.Claim.move_authorized
  moves_once : Vault.Claim.moves_once
  move_effect : Vault.Claim.move_effect
  tokens_leave_only_approved : Vault.Claim.tokens_leave_only_approved
  treasury_never_trades : Vault.Claim.treasury_never_trades
  treasury_spent_by_owner : Vault.Claim.treasury_spent_by_owner
  agent_cannot_move : Vault.Claim.agent_cannot_move
  move_reachable : Vault.Claim.move_reachable
```

#### `wallet_enrollment_reachable` (`formal/Blueprint.lean`)

The token is added to sleeve 1, since the treasury has no list; it also says
that the treasury's list stays empty.

Old:
```lean
  wallet_enrollment_reachable :
    ∃ (world : Vault.Env) (o : Vault.Opening) (z : Vault.State),
      Vault.Reach world [.close o.signer, .enroll 1 13 Vault.Example.t1, .walletOpen o Vault.Example.t0] z ∧
      z.destinations = [o.signer] ∧ z.exitTo = some o.signer ∧ z.listed 0 = [] ∧ z.listed 1 = [12,13] ∧ z.counter = 2
```

New:
```lean
  wallet_enrollment_reachable :
    ∃ (world : Vault.Env) (o : Vault.Opening) (z : Vault.State),
      Vault.Reach world [.close o.signer, .enroll 1 13 Vault.Example.t1, .walletOpen o Vault.Example.t0] z ∧
      z.destinations = [o.signer] ∧ z.exitTo = some o.signer ∧ z.listed 0 = [] ∧ z.listed 1 = [12,13] ∧ z.counter = 2
```

#### `swap_output_from_custody` (`formal/Vault/AgentBounds.lean`)

A model limit shown by a trace. The same trace in sleeve 1.

Old:
```lean
def swap_output_from_custody : Prop :=
  ∃ z, Reach SelfFunded.world
      [.finishSwap SelfFunded.sale ⟨2, 322, 201⟩ 101 1000,
       .beginSwap 9 SelfFunded.sale ⟨2, 322, 201⟩ (some (5, ⟨2, 322, 201⟩)) ⟨16, 9, {}⟩,
       .approve SelfFunded.sale Example.t1, .record 9 SelfFunded.sale,
       .deposit 99 101 1000 8 1000, .deposit 99 322 0 12 50,
       .walletOpen Example.opening Example.t0] z ∧
    Example.deployment.sleeveAt 1 = 101 ∧ Example.deployment.wrappedAt 1 = 201 ∧
    z.tokens 12 322 = 0 ∧ z.tokens 12 16 = 50 ∧
    z.lamports 101 = 0 ∧ z.lamports 201 = 1000 ∧ z.tokens 8 201 = 1000
```

New:
```lean
def swap_output_from_custody : Prop :=
  ∃ z, Reach SelfFunded.world
      [.finishSwap SelfFunded.sale ⟨2, 322, 201⟩ 101 1000,
       .beginSwap 9 SelfFunded.sale ⟨2, 322, 201⟩ (some (5, ⟨2, 322, 201⟩)) ⟨16, 9, {}⟩,
       .approve SelfFunded.sale Example.t1, .record 9 SelfFunded.sale,
       .deposit 99 101 1000 8 1000, .deposit 99 322 0 12 50,
       .walletOpen Example.opening Example.t0] z ∧
    Example.deployment.sleeveAt 1 = 101 ∧ Example.deployment.wrappedAt 1 = 201 ∧
    z.tokens 12 322 = 0 ∧ z.tokens 12 16 = 50 ∧
    z.lamports 101 = 0 ∧ z.lamports 201 = 1000 ∧ z.tokens 8 201 = 1000
```

#### `move_reachable` (`formal/Vault/Moves.lean`)

The same trace and numbers, read from the shared example instead of a
separate two-sleeve one.

Old:
```lean
def move_reachable : Prop :=
  ∃ z, Reach Example.env
      [.executeMove Example.move, .approve Example.move Example.t1,
       .record 9 Example.move, .walletOpen Example.opening Example.t0] z ∧
    Example.deployment.wrappedAt 0 = 5 ∧ Example.deployment.wrappedAt 1 = 201 ∧
    z.tokens 8 5 = 51200000 ∧ z.tokens 8 201 = 1000000 ∧
    z.lamports 5 = 52000000 ∧ z.lamports 201 = 1000000 ∧ z.slot = .empty
```

New:
```lean
def move_reachable : Prop :=
  ∃ z, Reach Example.env
      [.executeMove Example.move, .approve Example.move Example.t1,
       .record 9 Example.move, .walletOpen Example.opening Example.t0] z ∧
    Example.deployment.wrappedAt 0 = 5 ∧ Example.deployment.wrappedAt 1 = 201 ∧
    z.tokens 8 5 = 51200000 ∧ z.tokens 8 201 = 1000000 ∧
    z.lamports 5 = 52000000 ∧ z.lamports 201 = 1000000 ∧ z.slot = .empty
```

### New claims in stage 7

#### `treasury_never_trades` (`formal/Vault/Moves.lean`)

```lean
def treasury_never_trades : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s →
    s.listed 0 = [] ∧
    (∀ m t, Event.enroll 0 m t ∉ hist) ∧
    (∀ p, (s.slot = .pending p ∨ ∃ tm, s.slot = .approved p tm) → p.isMove = false → p.sleeve ≠ 0) ∧
    (∀ signer p, Event.record signer p ∈ hist → p.isMove = false → p.sleeve ≠ 0) ∧
    (∀ p t, Event.approve p t ∈ hist → p.isMove = false → p.sleeve ≠ 0) ∧
    (∀ signer p a following to, Event.beginSwap signer p a following to ∈ hist → p.sleeve ≠ 0) ∧
    (∀ p a route n, Event.finishSwap p a route n ∈ hist → p.sleeve ≠ 0)
```

#### `treasury_spent_by_owner` (`formal/Vault/Moves.lean`)

```lean
def treasury_spent_by_owner : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address},
    Reach env hist s → Step env s e z →
    (∀ j, j ≠ 0 → holding env.deployment j m ≠ treasury env.deployment m) →
    z.tokens m (treasury env.deployment m) < s.tokens m (treasury env.deployment m) →
      (∃ w to t, e = .withdraw w to t ∧ e.passkeySigned = true ∧ w.mint = m ∧ to.owner = s.creator ∧
        z.tokens m (treasury env.deployment m) = s.tokens m (treasury env.deployment m) - w.amount) ∨
      (∃ p, e = .executeMove p ∧ p.sleeve = 0 ∧ p.input = m ∧ p.toSleeve < s.cfg.count ∧
        ApprovedBy env s.cfg p hist ∧
        z.tokens m (treasury env.deployment m) = s.tokens m (treasury env.deployment m) - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        ∀ b ∈ beneficiaries env.deployment e, b = s.creator)
```

#### `record_refuses_treasury_swap` (`formal-extracted/Proofs/Blueprint.lean`)

```lean
  record_refuses_treasury_swap :
    ∀ (v : state.Vault) (now : I64) (t : proposal.Terms),
      t.sleeve = 0#u8 → t.kind ≠ 3#u8 →
        proposal.record v now t = ok (.Err .InvalidInstruction, v)
```

#### `program_treasury_never_trades` (`formal-extracted/Proofs/Blueprint.lean`)

```lean
  program_treasury_never_trades :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W : Bal} {hist : List Vault.Event} {v : state.Vault} {s : Vault.State},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          listedOf v 0 = [] ∧
            (v.proposal.state = 1#u8 ∨ v.proposal.state = 2#u8 → v.proposal.kind ≠ 3#u8 →
              v.proposal.sleeve ≠ 0#u8) ∧
            (∀ m t, Vault.Event.enroll 0 m t ∉ hist) ∧
            (∀ signer p, Vault.Event.record signer p ∈ hist → p.isMove = false → p.sleeve ≠ 0) ∧
            (∀ p t, Vault.Event.approve p t ∈ hist → p.isMove = false → p.sleeve ≠ 0) ∧
            (∀ signer p a following payee,
              Vault.Event.beginSwap signer p a following payee ∈ hist → p.sleeve ≠ 0) ∧
            (∀ p a route n, Vault.Event.finishSwap p a route n ∈ hist → p.sleeve ≠ 0)
```

#### `program_treasury_spent_by_owner` (`formal-extracted/Proofs/Blueprint.lean`)

```lean
  program_treasury_spent_by_owner :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {e : Vault.Event} {m : Spec.Address},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s e v' W W1 →
            let treasury := Vault.treasury env.deployment m
            let z := Vault.after env.deployment now s e
            (∀ j, j ≠ 0 → Vault.holding env.deployment j m ≠ treasury) →
              z.tokens m treasury < s.tokens m treasury →
                (∃ w payee t, e = .withdraw w payee t ∧ e.passkeySigned = true ∧ w.mint = m ∧
                  payee.owner = addr v.creator_wallet ∧
                  z.tokens m treasury = s.tokens m treasury - w.amount) ∨
                (∃ p, e = .executeMove p ∧ p.sleeve = 0 ∧ p.input = m ∧
                  p.toSleeve < v.sleeve_count.val ∧ Vault.ApprovedBy env s.cfg p hist ∧
                  z.tokens m treasury = s.tokens m treasury - p.amount) ∨
                (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
                  ∀ b ∈ Vault.beneficiaries env.deployment e, b = addr v.creator_wallet)
```

## Stage 8: sale lists (`vault/sale-list`, not merged)

One passkey approval can cover up to eight sales. Design and reasons:
[docs/SLEEVES.md](docs/SLEEVES.md#sale-lists). The branch sits on top of the
treasury branch and nothing in that branch depends on it.

- **Program.** Three instructions (`record_sales` 31, `approve_sales` 32,
  `load_sale` 33) and one message kind (15). `core/src/sales.rs` has the rules,
  `src/ix/sales.rs` the handlers. The account grows from 5,593 to 6,300 bytes,
  so accounts of the size before are refused. A sleeve's 24-hour sell limit is
  now the larger of its 24-hour cap and eight per-trade caps. Everything that
  moves money is unchanged: a listed sale runs through the same `begin_swap`
  and `finish_swap`.
- **Page, client, kit.** The approval page shows a list's total minimum first,
  then every sale. The Hermes plugin here has no tool for lists.
- **Proofs.** `formal` certifies 55 claims (51 before), `formal-extracted` 32
  (29 before) over 930 theorems (860 before). No assumption was added, no claim
  was removed. New in `formal`: `sales_only_sell`, `loaded_sale_authorized`,
  `sales_loaded_once`, `sale_list_reachable`; in `formal-extracted`:
  `program_sales_only_sell`, `program_loaded_sale_authorized`,
  `program_sales_loaded_once`.

Checks, and what was not run, are in `docs/STATUS.md` ("Sale lists").

### Claim statements changed in stage 8

`ApprovedBy`, which many claims use, now means "the passkey signed this
proposal, with exactly its terms, alone or as one entry of a signed list".
That widens these without changing their text: `begin_authorized`,
`swap_authorized`, `treasury_debit_classified`,
`custody_lamport_debit_classified`, `tokens_leave_only_approved`,
`treasury_spent_by_owner` and their extracted counterparts. Old and new
meaning:

```lean
-- old
def ApprovedBy (env : Env) (cfg : Config) (p : Proposal) (hist : List Event) :=
  ∃ t, Event.approve p t ∈ hist ∧ env.signed cfg.credential
    ⟨cfg.network, env.deployment.program, env.deployment.vault, 2, t, .approve p⟩
-- new
def ApprovedAlone (env : Env) (cfg : Config) (p : Proposal) (t : Ticket) (hist : List Event) : Prop :=
  Event.approve p t ∈ hist ∧ env.signed cfg.credential
    ⟨cfg.network, env.deployment.program, env.deployment.vault, 2, t, .approve p⟩
def ApprovedInList (env : Env) (cfg : Config) (p : Proposal) (t : Ticket) (hist : List Event) : Prop :=
  ∃ ps, p ∈ ps ∧ Event.approveSales ps t ∈ hist ∧ env.signed cfg.credential
    ⟨cfg.network, env.deployment.program, env.deployment.vault, 15, t, .approveSales ps⟩
def ApprovedBy (env : Env) (cfg : Config) (p : Proposal) (hist : List Event) : Prop :=
  ∃ t, ApprovedAlone env cfg p t hist ∨ ApprovedInList env cfg p t hist
```

`program_move_authorized` changed as `move_authorized` below. The events of a
list count as trades (`Trades`), so `final_flags` also says that none of them
happens on a locked or closing vault.

#### `begins_bounded_by_approvals` (`formal/Vault/AgentBounds.lean`)

Reworded, because one signature can now approve several swaps. `Event.approvals` lists the sequence numbers an event approves: one for a signed proposal, up to eight for a signed list.

Old:
```lean
def begins_bounded_by_approvals : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s →
    (hist.filterMap Event.begun).length ≤ (hist.filterMap Event.approval).length
```

New:
```lean
def begins_bounded_by_approvals : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s →
    (hist.filterMap Event.begun).length ≤ (hist.flatMap Event.approvals).length
```

#### `begin_within_window` (`formal/Vault/AgentBounds.lean`)

The approval may be of the proposal alone or of a list that holds it. The time bound is unchanged, and a listed sale is held to the time its list was approved.

Old:
```lean
def begin_within_window : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {signer : Address} {p : Proposal}
    {a : SwapAccounts} {following : Option (Nat × SwapAccounts)} {to : Payee} {z : State},
    Reach env hist s → Step env s (.beginSwap signer p a following to) z →
      ∃ now t, env.runtimeOK now s (.beginSwap signer p a following to) ∧
        Event.approve p t ∈ hist ∧
        env.signed s.cfg.credential
          ⟨s.cfg.network, env.deployment.program, env.deployment.vault, 2, t, .approve p⟩ ∧
        now ≤ p.approveBy + s.cfg.window ∧ now ≤ t.expires + s.cfg.window
```

New:
```lean
def begin_within_window : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {signer : Address} {p : Proposal}
    {a : SwapAccounts} {following : Option (Nat × SwapAccounts)} {to : Payee} {z : State},
    Reach env hist s → Step env s (.beginSwap signer p a following to) z →
      ∃ now t, env.runtimeOK now s (.beginSwap signer p a following to) ∧
        (ApprovedAlone env s.cfg p t hist ∨ ApprovedInList env s.cfg p t hist) ∧
        now ≤ p.approveBy + s.cfg.window ∧ now ≤ t.expires + s.cfg.window
```

#### `agent_only_segment` (`formal/Vault/AgentBounds.lean`)

**The one real loosening.** Without a new signature, the agent could begin at most one swap; now it can begin as many as stood approved when the run of events started: one, or up to eight when a signed list stood. `State.approved` is the slot's approved proposal plus the sales left in an approved list.

Old:
```lean
def agent_only_segment : Prop :=
  ∀ {env : Env} {hist seg : List Event} {s₀ z : State},
    Reach env hist s₀ → Run (Step env) s₀ seg z →
    (∀ e ∈ seg, e.agentOrAnyone = true) →
      (z.cfg = s₀.cfg ∧ z.creator = s₀.creator ∧ z.destinations = s₀.destinations ∧
        z.listed = s₀.listed ∧ z.counter = s₀.counter ∧ z.opened = s₀.opened ∧
        z.confirmed = s₀.confirmed ∧ z.locked = s₀.locked ∧ z.exitTo = s₀.exitTo) ∧
      (∀ signer p a following to, Event.beginSwap signer p a following to ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p a route n, Event.finishSwap p a route n ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p, Event.executeMove p ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (seg.filterMap Event.begun).length ≤ 1 ∧
      (seg.filterMap Event.executed).length ≤ 1 ∧
      (s₀.exitTo = none → ∀ e ∈ seg, beneficiaries env.deployment e ≠ [] →
        ∃ kind w, e = .stray kind w)
```

New:
```lean
def agent_only_segment : Prop :=
  ∀ {env : Env} {hist seg : List Event} {s₀ z : State},
    Reach env hist s₀ → Run (Step env) s₀ seg z →
    (∀ e ∈ seg, e.agentOrAnyone = true) →
      (z.cfg = s₀.cfg ∧ z.creator = s₀.creator ∧ z.destinations = s₀.destinations ∧
        z.listed = s₀.listed ∧ z.counter = s₀.counter ∧ z.opened = s₀.opened ∧
        z.confirmed = s₀.confirmed ∧ z.locked = s₀.locked ∧ z.exitTo = s₀.exitTo) ∧
      (∀ signer p a following to, Event.beginSwap signer p a following to ∈ seg →
        p ∈ s₀.approved ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p a route n, Event.finishSwap p a route n ∈ seg →
        p ∈ s₀.approved ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p, Event.executeMove p ∈ seg →
        p ∈ s₀.approved ∧ ApprovedBy env s₀.cfg p hist) ∧
      (seg.filterMap Event.begun).length ≤ s₀.approved.length ∧
      (seg.filterMap Event.executed).length ≤ s₀.approved.length ∧
      s₀.approved.length ≤ 8 ∧
      (s₀.exitTo = none → ∀ e ∈ seg, beneficiaries env.deployment e ≠ [] →
        ∃ kind w, e = .stray kind w)
```

#### `lock_effective` (`formal/Vault/Lockdown.lean`)

Stronger: a locked vault holds no sale list either.

Old:
```lean
def lock_effective : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s → s.locked = true →
    s.slot = .empty ∧ s.swap = none ∧
    ∀ e z, Step env s e z → e.afterLock = true
```

New:
```lean
def lock_effective : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s → s.locked = true →
    s.slot = .empty ∧ s.sales = .empty ∧ s.swap = none ∧
    ∀ e z, Step env s e z → e.afterLock = true
```

#### `exit_effective` (`formal/Vault/Lockdown.lean`)

Stronger: a closing vault holds no sale list either.

Old:
```lean
def exit_effective : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s → s.exitTo ≠ none →
    s.slot = .empty ∧ s.swap = none ∧
    ∀ e z, Step env s e z → e.afterExit = true
```

New:
```lean
def exit_effective : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s → s.exitTo ≠ none →
    s.slot = .empty ∧ s.sales = .empty ∧ s.swap = none ∧
    ∀ e z, Step env s e z → e.afterExit = true
```

#### `move_authorized` (`formal/Vault/Moves.lean`)

Stronger: a move is always approved on its own, never as part of a list.

Old:
```lean
def move_authorized : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {p : Proposal} {z : State},
    Reach env hist s → Step env s (.executeMove p) z →
      ApprovedBy env s.cfg p hist ∧ p.isMove = true ∧ s.locked = false ∧
      s.exitTo = none ∧ s.swap = none ∧ z.slot = .empty
```

New:
```lean
def move_authorized : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {p : Proposal} {z : State},
    Reach env hist s → Step env s (.executeMove p) z →
      (∃ t, ApprovedAlone env s.cfg p t hist) ∧ p.isMove = true ∧ s.locked = false ∧
      s.exitTo = none ∧ s.swap = none ∧ z.slot = .empty
```
