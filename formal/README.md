# Lean 4 specification

Lean 4.36.0 checks a hand-written model of the Solana vault program for direct wallet-funded openings. The main result is that every beneficiary of a modeled withdrawal or outward sweep is the funding signer of an earlier kind-14 wallet opening signed under the credential committed to that vault's setup. The proof says which wallet was signed for. Identifying the real-world owner and displaying the intended wallet require separate evidence.

[Blueprint.lean](Blueprint.lean) certifies **43 public theorems**. Two are shared accounting results and 41 concern the vault. The first 22 are checked against proposition types written out independently in Blueprint.lean; the 13 added for the agent key's bounds and the 8 added for lock, exit and close are checked against the `Vault.Claim` definitions of the same names in [Vault/AgentBounds.lean](Vault/AgentBounds.lean) and [Vault/Lockdown.lean](Vault/Lockdown.lean). The count excludes private lemmas and the aggregate theorem itself.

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

- **Vault.** `Step` checks authorization, balances and swap sequencing before applying `after`. Reachable histories start with an unopened vault and record accepted instruction steps newest first. Wallet opening checks kind 14 under the committed credential, confirms the vault, and enrolls its funding signer as the sole destination in the same step. Induction over the history gives a matching earlier kind-14 signature for every enrolled wallet. A payout proof takes the history *before* the payout and traces the checked token-account owner or direct SOL recipient back to that wallet opening. Before `walletOpen`, no instruction other than `walletOpen` or an outside deposit can step (`unopened_no_outflow` concludes `False` for every other event), so no outflows or executions occur. Wallet opening pays vault and wrapped-ATA rent shortfalls and agent float, then wraps the positive remainder.
- **Mint enrollment.** A kind-13 approval binds the mint, vault, credential, network, counter and expiry. The guard requires an active expandable vault, a free slot and a new nonzero, non-reserve mint. The step appends that mint and consumes one counter. It preserves both ledgers, the proposal slot, destinations and committed configuration. Proposing a trade checks list membership. The wallet witness funds a vault, enrolls a mint and closes to the signer, reaching counter two.
- **Authorization.** Each accepted passkey message binds the credential, network, program, vault, action kind, counter, expiry and typed payload. Approval signs the recorded proposal including its sequence. The replay proofs give duplicate-free counter and executed-sequence lists for arbitrary reachable histories. Begin saves the vault and token account identities and both token balances, debits the approved input and requires a matching tag 5 as the next vault instruction. While the snapshot is open, only finish can follow. Finish accounts for the external route delivery, checks both balance deltas against the snapshot and clears it. A trace ending at begin represents an instruction prefix within the Solana transaction. Transaction rollback belongs to the runtime.
- **Concrete execution.** The witness supplies three specific signed messages (kind 14 wallet open, kind 2 approve, kind 3 withdraw) and reaches tags `29, 1, 3, 4, 5, 7, 26`. Wallet opening splits 60,000,000 lamports from the funding signer into 6,000,000 vault rent, 800,000 ATA rent, 1,000,000 agent float and 52,200,000 wrapped SOL. The modeled swap spends 1,000 wrapped units and receives 65 output units against a minimum of 60. The withdrawal pays 20 output units to the confirmed wallet's token account. The recovery key then starts an exit to that wallet. The trace ends at action counter 3 and proposal sequence 1, with 52,199,000 wrapped units and 52,999,000 lamports at the wrapped account, 45 output units in the vault, 20 at the wallet's token account and 0 lamports left at the funding signer. A separate proof at the pre-withdrawal state rejects every amount above 65, including 66 and `2^64`, for every signature relation.

The allocation theorem also states the funding signer's role exclusions. It bounds the ATA rent charge by the network rent minimum for a token account minus its modeled pre-opening lamports, floored at zero. The deployment supplies the rent minimum. The charge is an input constrained by this guard, corresponding to the program's check around the ATA invocation.
- **What the agent key can do alone.** Events are sorted by what their guard demands: `walletOpen`, `enroll`, `approve`, `withdraw`, `exit` and `lock` need a passkey signature and consume a counter; every other event is accepted unchanged when the signature relation is empty (`passkey_events_signed`, `passkey_events_need_signature`). No event without a passkey signature changes the configuration, funding wallet, destinations, listed mints or counter, and only `close`, from the funding wallet or recovery key and never the agent key, sets the exit target (`unsigned_step_keeps_routing`, `agent_key_distinct`). A step that lowers the sleeve's balance of a mint is an approved begin for exactly the approved amount, a signed withdrawal to the funding wallet's token account, or a sweep paying only the funding wallet (`treasury_debit_classified`); the same holds for the lamports of the vault, sleeve, intake and wrapped accounts, plus internal moves into the wrapped account, provided a deposit's source is outside those four accounts (`custody_lamport_debit_classified`). Each approval is begun at most once, there are never more begins than signed approvals, and a begin is checked at a clock reading within the signed approve-by time plus the window (`begun_proposals_unique`, `begins_bounded_by_approvals`, `begin_within_window`). From a begin to its finish the input falls by exactly the approved amount and the output rises by at least the approved minimum (`swap_round_trip`). Over any run made only of events the agent or anyone can submit, at most one swap is begun and finished, and only the one approved beforehand (`agent_only_segment`).
- **Lock, exit and close.** After an accepted lock, every later reachable state is locked, and only withdraw, exit, close, sweeps, wraps and deposits can step; after an exit or close, no proposal, approval or swap steps, and every payout goes to the exit target, which is the funding wallet (`lock_effective`, `lock_permanent`, `lock_keeps_exits_open`, `exit_effective`, `exit_pays_target`). In every reachable opened state with no swap snapshot open, `close` from the funding wallet or recovery key, and once an exit is set, sweeps to it, are accepted with an empty signature relation, subject only to `runtimeOK` and the balance checks; the model's only blocker is a snapshot open between a passkey-approved begin and its finish (`close_always_available`, `close_waits_for_open_swap`, `exit_sweeps_unsigned`).
- **Limits of the model shown by its own traces.** The `deposit` event debits its source without a guard, so without the outside-source premise an unsigned deposit can drain a vault-held lamport account (`deposit_source_unchecked`). The finish only keeps the route source apart from the output account, so the approved minimum can be met from the sleeve's own lamports when wrapped units are credited at the sleeve authority's address (`swap_output_from_custody`). Both describe the model's untyped addresses and outside-deposit event, not the program. `stray` sweeps, and sweeps after an exit is set, need no signature and pay the funding wallet. The model has no global clock and no notion of a synced wrapped-SOL account, so the program's synced-balance checks are not covered. These results say nothing about the value of what a swap delivers: an approved minimum of one unit is met by one unit.

## Trust boundary

| Boundary | Representation and assumptions | Outside the proof |
|---|---|---|
| Source correspondence | Manual transcription of selected checks and effects. Lean's kernel checks the propositions about those definitions. | Rust-to-Lean refinement, compilers, build artifacts, deployed binaries and an independent audit. |
| Vault identity and owner | One fixed deployment and setup per run. Opening enforces role exclusions on the funding signer, agent and recovery keys (all nonzero, agent distinct from recovery, funding signer distinct from intake, vault, sleeve, recovery and agent). The setup hash stands for all committed settings, including fields that the model never inspects. Credential identity includes key, origin and relying-party binding. | Collision resistance, PDA derivation, passkey ceremony, WebAuthn parsing, secp256r1 verification, browser UI and owner intent. The signature relation is evidence supplied by the environment. |
| Solana execution | Inputs include incorrect authorities, targets, counters, expiries, proposals, snapshots and instruction order. Unknown or malformed instructions have no committed step. `runtimeOK` can reject any submission. All safety proofs quantify over it. The concrete witness sets that predicate to true for its ideal environment. | Solana runtime and rollback, instruction decoding, signer and account metas, instructions-sysvar allowlist, address lookup tables, packet size, ATA derivation, rent computation, token extensions, position/window/cap implementations, CPI success, and external swap routes. |
| Accounting | Integer balances indexed by address. Each modeled lamport movement debits one key and credits another. Every transition updates the state ledger. A `deposit` event is money sent to an account from outside the program (a lamport move from an outside source and a credit of token units); it changes no other state (`deposit_only_balances`), can occur at any time, including before opening and while a swap is open, and needs no authorization. Induction equates the final and initial sums on every duplicate-free list covering the endpoints of each move in the run. Funded transfers check available units and u64 bounds. The environment supplies initial balances and the modeled route source supplies its output. Payouts credit the destination token account (`Payee.account`, or `Sweep.dest`); the beneficiary theorems name its checked owner. A token transfer debits the source `n` and credits the destination `n` less the mint's Token-2022 transfer fee (`TransferFee`: `min(maximum, ceil(n·bps/10000))` with bps at most 10,000, so never more than `n`; none for wrapped SOL). A native withdrawal or begin moves the lamports to the destination token account as well. A closing native sweep returns the entire token account balance in lamports, including its rent, to the wallet; a native sweep without a close credits the wallet's wrapped-SOL token account. | Solvency, runtime lamport changes outside the modeled vault effects, token pricing, and exchange-rate or min-out adequacy. Derivation of the initial balances is outside the trace. Debits by a mint's permanent delegate are not modeled. |

## Rust-to-Lean extraction

The model above is a hand transcription. [`../formal-extracted`](../formal-extracted/README.md) extracts the vault account's layout, the plain-data rules of all 16 instructions (`wrap_sol` only for its sleeve index check), and the account-check decisions from the Rust (`programs/vault/core`) with Charon and Aeneas. On the same Lean version and against this folder's definitions (a Lake path dependency), it proves per-instruction refinement, whole-run simulation with real balances linked on the vault's accounts (`Proofs/Simulation.lean`, `Proofs/Ledger.lean`), the 24-hour rolling-window cap (`window_24h_cap`), and a single 23-claim certificate (`Proofs/Blueprint.lean`), including the passkey approval's byte checks (secp256r1 precompile layout, `authenticatorData`, clientDataJSON with its base64url challenge, and the signed message's header: `Proofs/WebAuthn.lean`, `Proofs/Message.lean`), which this model takes as part of the environment's signature relation. The wrappers' account reads, address derivations, the hashing and signature verification around the passkey check, and CPIs remain assumed; this folder's build stays free of Mathlib and Aeneas (only `formal-extracted` uses them). Scope and assumptions are listed in [`../formal-extracted/README.md`](../formal-extracted/README.md).

## Debit instructions and their proofs

| Tag | Source and destination | Certified result |
|---|---|---|
| 29 | Funding signer pays both rent shortfalls and agent float, then wraps the remainder | `wallet_allocations` |
| 4 and 5 | Begin debits the sleeve and hands the approved input to the executor. Finish checks the output delivered by the external route | `begin_authorized`, `swap_authorized`, `executed_proposals_unique` |
| 7 | Sleeve withdrawal to a token account owned by the confirmed wallet, less the mint's transfer fee | `withdrawal_authorized`, `payout_to_confirmed_wallet` |
| 11 and 12 | Exit sweep pays tokens, token-account rent, unwrapped SOL, sleeve SOL or vault excess to the selected wallet | `exit_target`, `payout_to_confirmed_wallet` |
| 17 and 23 | Sleeve SOL or intake SOL moves into the sleeve's wrapped account | `wrap_scope`, `sweep_in_scope` |
| 27 | Stray tokens and closed-account lamports at either authority go to the confirmed wallet | `stray_scope`, `payout_to_confirmed_wallet` |

Tags 8 and 26 set the exit target. Rust dispatches 26 to `close_to_source`, which selects the saved funding wallet (`creator_wallet`). Later sweeps check the exit address and token-account owner before the Token or System CPI. In the model, `exit_target` traces that address to its signed kind-14 opening and `payout_to_confirmed_wallet` covers the actual beneficiaries. The local test build executes this sequence in LiteSVM. The certificate has no binary hash or compiler-refinement premise. Network fees lie outside the modeled transfers.

## Source correspondence

Paths and line numbers are relative to the repository root at commit `870550c` on `main`. Each dispatcher row identifies its guard or effect. `Event.tags` gives wire tags, `after` gives control, lamport and token balance updates, and `beneficiaries` and `moves` give payout and lamport effects. The table maps the scope of the model and does not establish source equivalence.

| Check or operation | Production source | Lean specification or proof |
|---|---|---|
| Wire dispatch. The model assumes top-level execution. Rust checks stack height | `programs/vault/src/lib.rs:90` | `formal/Vault/Model.lean:207` |
| 1 · record proposal | `programs/vault/src/ix/proposal.rs:28` | `formal/Vault/Model.lean:255` |
| 2 · cancel proposal | `programs/vault/src/ix/proposal.rs:64` | `formal/Vault/Model.lean:260` |
| 3 · approve | `programs/vault/src/ix/proposal.rs:80` | `formal/Vault/Model.lean:261` |
| 4 · begin swap and require matching finish | `programs/vault/src/ix/swap.rs:69` | `formal/Vault/Model.lean:263` |
| 5 · finish swap, checked input and output deltas | `programs/vault/src/ix/swap.rs:119` | `formal/Vault/Model.lean:240` |
| 7 · withdraw | `programs/vault/src/ix/transfer.rs:26` | `formal/Vault/Model.lean:270` |
| 8 · start or switch exit | `programs/vault/src/ix/exit.rs:34` | `formal/Vault/Model.lean:272` |
| 11 · sweep tokens or close account | `programs/vault/src/ix/exit.rs:94` | `formal/Vault/Model.lean:276` |
| 12 · sweep sleeve SOL and vault excess | `programs/vault/src/ix/exit.rs:143` | `formal/Vault/Model.lean:277` |
| 13 · lock down | `programs/vault/src/ix/settings.rs:47` | `formal/Vault/Model.lean:281` |
| 17 · wrap sleeve SOL | `programs/vault/src/ix/housekeeping.rs:20` | `formal/Vault/Model.lean:282` |
| 23 · sweep intake to wrapped SOL | `programs/vault/src/ix/open.rs:94` | `formal/Vault/Model.lean:283` |
| 26 · close to source | `programs/vault/src/ix/exit.rs:69` | `formal/Vault/Model.lean:274` |
| 27 · sweep stray tokens | `programs/vault/src/ix/stray.rs:47` | `formal/Vault/Model.lean:278` |
| 28 · check and enroll a new mint | `programs/vault/src/ix/settings.rs:26`, `programs/vault/core/src/listing.rs:28` | `formal/Vault/Model.lean:253`, `formal/Vault/Safety.lean:137` |
| 29 · restore the setup from the starter mint accounts and check each mint before funding | `programs/vault/src/ix/open.rs:185`, `programs/vault/src/token.rs:36` | `formal/Vault/Model.lean:249`, `formal/Vault/Safety.lean:119` |
| Setup commitment, role exclusions and fee limits | `programs/vault/core/src/opening.rs:94`, `programs/vault/core/src/opening.rs:373`, `programs/vault/core/src/opening.rs:426`, `programs/vault/src/limits.rs:99–103` | `formal/Vault/Model.lean:220` |
| Counter and signature domain | `programs/vault/src/passkey.rs:71` | `formal/Vault/Model.lean:164` |
| Signed proposal projection. Rust also encodes kind, sleeve and to-sleeve | `programs/vault/core/src/state.rs:161` | `formal/Vault/Model.lean:88` |
| Post-open configuration and credential | `programs/vault/core/src/opening.rs:400` | `formal/Vault/Safety.lean:194` |
| Kind 14 takes the key from the precompile and the origin from clientDataJSON and checks the signed wallet and committed credential | `programs/vault/src/ix/open.rs:135`, `programs/vault/src/ix/open.rs:224`, `programs/vault/src/ix/open.rs:121`, `programs/vault/core/src/opening.rs:561` | `formal/Vault/Safety.lean:15` |
| First following vault instruction | `programs/vault/src/ix/swap.rs:37` | `formal/Vault/Model.lean:263` |
| Transfer and close beneficiaries | `programs/vault/src/ix/stray.rs:88`, `programs/vault/src/token.rs:103` | `formal/Vault/Model.lean:322` |
| Outside deposits (System transfers, token transfers or mints in, `SyncNative`) | none: other programs | `formal/Vault/Model.lean:285` |
