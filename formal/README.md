# Lean 4 specification

Lean 4.36.0 checks a hand-written model of the Solana vault program for direct wallet-funded openings. The main result is that every beneficiary of a modeled withdrawal or outward sweep is the funding signer of an earlier kind-14 wallet opening signed under the credential committed to that vault's setup. The proof says which wallet was signed for. Identifying the real-world owner and displaying the intended wallet require separate evidence.

[Blueprint.lean](Blueprint.lean) certifies **22 public theorems** against independently written proposition types. Two are shared accounting results and 20 concern the vault. The count excludes private lemmas and the aggregate theorem itself.

## Verification

From the repository root, with elan, ripgrep and the pinned toolchain installed, run the following in a shell. Lake uses only libraries bundled with Lean and needs no package downloads.

```sh
cd formal
export PATH="$HOME/.elan/bin:$PATH"
lake clean && lake build
rg -n --hidden --glob '*.lean' --glob '!.lake/**' '\b(sorry|admit|sorryAx)\b' .
lake env lean -DwarningAsError=true AxiomsCheck.lean
```

The build and axiom check must exit 0. The scan must print nothing and exit 1. The `formal-lean` job checks all three statuses. The axiom check traverses the transitive dependencies of the certificate and rejects any name outside the three-name allowlist. The local result was

```text
'Blueprint.certified' depends on axioms: [propext, Classical.choice, Quot.sound]
```

## What the proofs establish

- **Vault.** `Step` checks authorization, balances and swap sequencing before applying `after`. Reachable histories start with an unopened vault and record accepted instruction steps newest first. Wallet opening checks kind 14 under the committed credential, confirms the vault, and enrolls its funding signer as the sole destination in the same step. Induction over the history gives a matching earlier kind-14 signature for every enrolled wallet. A payout proof takes the history *before* the payout and traces the checked token-account owner or direct SOL recipient back to that wallet opening. Before `walletOpen`, no instruction other than `walletOpen` can step (`unopened_no_outflow` concludes `False`), so no outflows, moves or executions occur. Wallet opening pays vault and wrapped-ATA rent shortfalls and agent float, then wraps the positive remainder.
- **Mint enrollment.** A kind-13 approval binds the mint, vault, credential, network, counter and expiry. The guard requires an active expandable vault, a free slot and a new nonzero, non-reserve mint. The step appends that mint and consumes one counter. It preserves both ledgers, the proposal slot, destinations and committed configuration. Proposing a trade checks list membership. The wallet witness funds a vault, enrolls a mint and closes to the signer, reaching counter two.
- **Authorization.** Each accepted passkey message binds the credential, network, program, vault, action kind, counter, expiry and typed payload. Approval signs the recorded proposal including its sequence. The replay proofs give duplicate-free counter and executed-sequence lists for arbitrary reachable histories. Begin saves the vault and token account identities and both token balances, debits the approved input and requires a matching tag 5 as the next vault instruction. While the snapshot is open, only finish can follow. Finish accounts for the external route delivery, checks both balance deltas against the snapshot and clears it. A trace ending at begin represents an instruction prefix within the Solana transaction. Transaction rollback belongs to the runtime.
- **Concrete execution.** The witness supplies three specific signed messages (kind 14 wallet open, kind 2 approve, kind 3 withdraw) and reaches tags `29, 1, 3, 4, 5, 7, 26`. Wallet opening splits 60,000,000 lamports from the funding signer into 6,000,000 vault rent, 800,000 ATA rent, 1,000,000 agent float and 52,200,000 wrapped SOL. The modeled swap spends 1,000 wrapped units and receives 65 output units against a minimum of 60. The withdrawal pays 20 output units to the confirmed wallet. The recovery key then starts an exit to that wallet. The trace ends at action counter 3 and proposal sequence 1, with 52,199,000 wrapped units and 52,999,000 lamports at the wrapped account, 45 output units in the vault, 20 at the wallet and 0 lamports left at the funding signer. A separate proof at the pre-withdrawal state rejects every amount above 65, including 66 and `2^64`, for every signature relation.

The allocation theorem also states the funding signer's role exclusions. It bounds the ATA rent charge by the network rent minimum for a token account minus its modeled pre-opening lamports, floored at zero. The deployment supplies the rent minimum. The charge is an input constrained by this guard, corresponding to the program's check around the ATA invocation.

## Trust boundary

| Boundary | Representation and assumptions | Outside the proof |
|---|---|---|
| Source correspondence | Manual transcription of selected checks and effects. Lean's kernel checks the propositions about those definitions. | Rust-to-Lean refinement, compilers, build artifacts, deployed binaries and an independent audit. |
| Vault identity and owner | One fixed deployment and setup per run. Opening enforces role exclusions on the funding signer, agent and recovery keys (all nonzero, agent distinct from recovery, funding signer distinct from intake, vault, sleeve, recovery and agent). The setup hash stands for all committed settings, including fields that the model never inspects. Credential identity includes key, origin and relying-party binding. | Collision resistance, PDA derivation, passkey ceremony, WebAuthn parsing, secp256r1 verification, browser UI and owner intent. The signature relation is evidence supplied by the environment. |
| Solana execution | Inputs include incorrect authorities, targets, counters, expiries, proposals, snapshots and instruction order. Unknown or malformed instructions have no committed step. `runtimeOK` can reject any submission. All safety proofs quantify over it. The concrete witness sets that predicate to true for its ideal environment. | Solana runtime and rollback, instruction decoding, signer and account metas, instructions-sysvar allowlist, address lookup tables, packet size, ATA derivation, rent computation, token extensions, position/window/cap implementations, CPI success, and external swap routes. |
| Accounting | Integer balances indexed by address. Each modeled lamport movement debits one key and credits another. Every transition updates the state ledger. Induction equates the final and initial sums on every duplicate-free list covering the endpoints of each move in the run. Funded transfers check available units and u64 bounds. The environment supplies initial balances and the modeled route source supplies its output. Token-account destinations can be projected to the checked beneficiary. A native withdrawal transfers wrapped SOL to the destination token account, projected to its owner. A closing native sweep returns the entire token account balance in lamports, including its rent. | Solvency, runtime lamport changes outside the modeled vault effects, token pricing, and exchange-rate or min-out adequacy. Deposits from unrelated transactions between vault instructions and derivation of the initial balances are outside the trace. |

## Rust-to-Lean extraction

The model above is a hand transcription. [`../formal-extracted`](../formal-extracted/README.md) extracts the vault account's layout and the plain-data rules of 11 of the 16 instructions, `withdraw` (7), `cancel_proposal` (2), `approve` (3), `lock_down` (13), `exit` (8), `close_to_source` (26), `sweep` (11), `sweep_sol` (12), `sweep_stray` (27), `wrap_sol` (17) and `sweep_in` (23), from the Rust (`programs/vault/core`) with Charon and Aeneas. On the same Lean version and against this folder's definitions (a Lake path dependency), it proves that whenever each returns `Ok` for an account linked to a model `State`, the model's `Vault.Allowed` holds for the matching event (given the passkey check and the wrapper's address checks, where there are any) and the account afterwards is linked to the model's state after the step. It covers the rules, not the account handling around them, assumes the account invariants listed there for `cancel_proposal`, `approve`, `lock_down`, `wrap_sol` and `sweep`, and does not change this certificate. This folder's build stays free of Mathlib and Aeneas; only `formal-extracted` uses them. Its scope and assumptions are listed there.

## Debit instructions and their proofs

| Tag | Source and destination | Certified result |
|---|---|---|
| 29 | Funding signer pays both rent shortfalls and agent float, then wraps the remainder | `wallet_allocations` |
| 4 and 5 | Begin debits the sleeve and hands the approved input to the executor. Finish checks the output delivered by the external route | `begin_authorized`, `swap_authorized`, `executed_proposals_unique` |
| 7 | Sleeve withdrawal to a token account owned by the confirmed wallet | `withdrawal_authorized`, `payout_to_confirmed_wallet` |
| 11 and 12 | Exit sweep pays tokens, token-account rent, unwrapped SOL, sleeve SOL or vault excess to the selected wallet | `exit_target`, `payout_to_confirmed_wallet` |
| 17 and 23 | Sleeve SOL or intake SOL moves into the sleeve's wrapped account | `wrap_scope`, `sweep_in_scope` |
| 27 | Stray tokens and closed-account lamports at either authority go to the confirmed wallet | `stray_scope`, `payout_to_confirmed_wallet` |

Tags 8 and 26 set the exit target. Rust dispatches 26 to `close_to_source`, which selects the saved funding wallet (`creator_wallet`). Later sweeps check the exit address and token-account owner before the Token or System CPI. In the model, `exit_target` traces that address to its signed kind-14 opening and `payout_to_confirmed_wallet` covers the actual beneficiaries. The local test build executes this sequence in LiteSVM. The certificate has no binary hash or compiler-refinement premise. Network fees lie outside the modeled transfers.

## Source correspondence

Paths and line numbers are relative to the repository root at commit `a56b9a1` on `main`. Each dispatcher row identifies its guard or effect. `Event.tags` gives wire tags, `after` gives control, lamport and token balance updates, and `beneficiaries` and `moves` give payout and lamport effects. The table maps the scope of the model and does not establish source equivalence.

| Check or operation | Production source | Lean specification or proof |
|---|---|---|
| Wire dispatch. The model assumes top-level execution. Rust checks stack height | `programs/vault/src/lib.rs:90` | `formal/Vault/Model.lean:160` |
| 1 · record proposal | `programs/vault/src/ix/proposal.rs:39` | `formal/Vault/Model.lean:208` |
| 2 · cancel proposal | `programs/vault/src/ix/proposal.rs:110` | `formal/Vault/Model.lean:213` |
| 3 · approve | `programs/vault/src/ix/proposal.rs:128` | `formal/Vault/Model.lean:214` |
| 4 · begin swap and require matching finish | `programs/vault/src/ix/swap.rs:68` | `formal/Vault/Model.lean:216` |
| 5 · finish swap, checked input and output deltas | `programs/vault/src/ix/swap.rs:144` | `formal/Vault/Model.lean:193` |
| 7 · withdraw | `programs/vault/src/ix/transfer.rs:27` | `formal/Vault/Model.lean:223` |
| 8 · start or switch exit | `programs/vault/src/ix/exit.rs:35` | `formal/Vault/Model.lean:225` |
| 11 · sweep tokens or close account | `programs/vault/src/ix/exit.rs:94` | `formal/Vault/Model.lean:229` |
| 12 · sweep sleeve SOL and vault excess | `programs/vault/src/ix/exit.rs:140` | `formal/Vault/Model.lean:230` |
| 13 · lock down | `programs/vault/src/ix/settings.rs:47` | `formal/Vault/Model.lean:234` |
| 17 · wrap sleeve SOL | `programs/vault/src/ix/housekeeping.rs:21` | `formal/Vault/Model.lean:235` |
| 23 · sweep intake to wrapped SOL | `programs/vault/src/ix/open.rs:147` | `formal/Vault/Model.lean:236` |
| 26 · close to source | `programs/vault/src/ix/exit.rs:66` | `formal/Vault/Model.lean:227` |
| 27 · sweep stray tokens | `programs/vault/src/ix/stray.rs:47` | `formal/Vault/Model.lean:231` |
| 28 · check and enroll a new mint | `programs/vault/src/ix/settings.rs:26`, `programs/vault/src/config.rs:154` | `formal/Vault/Model.lean:206`, `formal/Vault/Safety.lean:134` |
| 29 · restore the setup from the starter mint accounts and check each mint before funding | `programs/vault/src/ix/open.rs:256`, `programs/vault/src/token.rs:71` | `formal/Vault/Model.lean:202`, `formal/Vault/Safety.lean:116` |
| Setup commitment, role exclusions and fee limits | `programs/vault/src/ix/open.rs:46`, `programs/vault/src/ix/open.rs:63`, `programs/vault/src/ix/open.rs:131`, `programs/vault/src/limits.rs:49–53` | `formal/Vault/Model.lean:173` |
| Counter and signature domain | `programs/vault/src/passkey.rs:71` | `formal/Vault/Model.lean:122` |
| Signed proposal projection. Rust also encodes kind, sleeve and to-sleeve | `programs/vault/src/state.rs:167` | `formal/Vault/Model.lean:46` |
| Post-open configuration and credential | `programs/vault/src/ix/open.rs:116` | `formal/Vault/Safety.lean:191` |
| Kind 14 takes the key from the precompile and the origin from clientDataJSON and checks the signed wallet and committed credential | `programs/vault/src/ix/open.rs:193`, `programs/vault/src/ix/open.rs:268`, `programs/vault/src/ix/open.rs:172` | `formal/Vault/Safety.lean:6` |
| First following vault instruction | `programs/vault/src/ix/swap.rs:36` | `formal/Vault/Model.lean:216` |
| Transfer and close beneficiaries | `programs/vault/src/ix/stray.rs:88`, `programs/vault/src/token.rs:173` | `formal/Vault/Model.lean:273` |
