# Lean 4 specification

Lean 4.24.0 checks a hand-written model of the production sources with path-specific opening guards. The main result is that every beneficiary of a modeled withdrawal or outward sweep is the wallet named in an earlier kind-11 confirmation or the signer of an earlier kind-14 wallet opening. The helper can nominate a different creator, ask for any refund, submit executor actions, repeat requests or withhold them. To produce a payout it still needs a confirmation under the credential committed to that vault's setup. The proof says which wallet was signed for. Identifying the real-world owner and displaying the intended wallet require separate evidence.

[Blueprint.lean](Blueprint.lean) certifies **45 public theorems** against independently written proposition types. Four are shared accounting or upgrade results, 21 concern the vault, seven the helper, 12 the fueler and one their adversarial composition. The count excludes private lemmas and the aggregate theorem itself.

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

- **Vault.** `Step` checks authorization, balances and swap sequencing before applying `after`. Reachable histories start with an unopened vault and record accepted instruction steps newest first. Each setup commits to one opening mode. The receipt and wallet rules require their respective modes. Receipt opening starts with an empty destination list. Kind 11 confirms the helper-reported wallet. Wallet opening checks kind 14 under the committed credential and enrolls its funding signer as the sole destination in the same step. Induction over the history gives a matching earlier signature for every enrolled wallet. A payout proof takes the history *before* the payout. It traces the checked token-account owner or direct SOL recipient back to the one successful confirmation. Unconfirmed wrapping and intake sweeping have only internal destinations. Receipt opening pays rent and agent float, credits at most 500,000 lamports in total to the helper and exactly 3,000,000 to the distinct cycles recipient, and wraps the positive remainder.
- **Mint enrollment.** A kind-13 approval binds the mint, vault, credential, network, counter and expiry. The guard requires an active expandable vault, a free slot and a new nonzero, non-reserve mint. The step appends that mint and consumes one counter. It preserves both ledgers, the proposal slot, destinations and committed configuration. Proposing a trade checks list membership. The wallet witness funds a vault, enrolls a mint and closes to the signer, reaching counter two.
- **Authorization.** Each accepted passkey message binds the credential, network, program, vault, action kind, counter, expiry and typed payload. Approval signs the recorded proposal including its sequence. The replay proofs give duplicate-free counter and executed-sequence lists for arbitrary reachable histories. Begin saves the vault and token account identities and both token balances, debits the approved input and requires a matching tag 5 as the next vault instruction. While the snapshot is open, only finish can follow. Finish accounts for the external route delivery, checks both balance deltas against the snapshot and clears it. A trace ending at begin represents an instruction prefix within the Solana transaction. Transaction rollback belongs to the runtime.
- **Concrete execution.** The witness supplies three specific signed messages and reaches tags `21, 24, 1, 3, 4, 5, 7, 26`. The modeled swap spends 1,000 units and receives 65 against a minimum of 60. The withdrawal pays 20 output units to the confirmed wallet. The refund key then starts an exit to that wallet. The trace ends at action counter 3 and proposal sequence 1, with 45 output units in the vault and 20 at the wallet. A separate proof at the pre-withdrawal state rejects every amount above 65, including 66 and `2^64`, for every signature relation.
- **Policy 1.** A qualifying receipt has precisely one top-level signed System transfer touching the intake, no inner touch, a permissible static signer, a sub-threshold pre-balance and an exact increase of at least the threshold. Monotonicity and linkage of pre-opening balances imply that *every earlier post-balance* was below threshold. Two valid pre-opening witnesses must therefore have the same transaction position and sender. A separate client theorem excludes a deposit after opening even when a later intake sweep has returned its pre-balance to zero.
- **Fueler.** The price proof uses the integer series, reciprocal, repeated rounded whole steps, capped discount, ceiling division and saturated output. The twentieth series term vanishes even at the largest fractional input. At a whole-step boundary the reset fractional share followed by one decay cannot exceed the preceding fractional share. The proofs include elapsed time zero and tau zero. Saving reserves send number one. First broadcast uses that reservation, and resends increment the count. Every send identifies previously saved bytes with a unique attempt nonce. Reaching paid requires a finalized successful landing for that saved transaction. A subsequent attempt requires the earlier attempt to have failed. A missing finalized status holds the payout. The ledger result table distinguishes first calls from retries.
- **Upgrades.** Both pre-upgrade models accept only a stopped canister. A successful restore returns live state and overwrites stable storage with a decodable cleared payload tagged `CONSUMED_STATE_VERSION`. Rereading those overwritten bytes fails the version check even with an always-accepting payload validator. External resubmission of an archived backup is outside this result. The fueler's proposed attempt limit may equal the failed count for an unpaid lot only if that would not strand a waiting payout with no pending attempt.

For receipt openings the payout theorem identifies the wallet the committed passkey confirmed. Equating that wallet with the historical deposit signer also requires truthful finalized receipt evidence matching the helper's nomination. For both opening paths the allocation theorem bounds the ATA rent charge by the network rent minimum for a token account minus its modeled pre-opening lamports, floored at zero. The deployment supplies the rent minimum. The charge is an input constrained by this guard, corresponding to the program's check around the ATA invocation.

## Trust boundary

| Boundary | Representation and assumptions | Outside the proof |
|---|---|---|
| Source correspondence | Manual transcription of selected checks and effects at the frozen revision. Lean's kernel checks the propositions about those definitions. | Rust-to-Lean refinement, compilers, build artifacts, deployed binaries and an independent audit. |
| Vault identity and owner | One fixed deployment and setup per run. The recipient is nonzero and differs from the helper, and recovery is nonzero. For gross opening credits, the deployment models the helper and recipient as distinct from the vault and wrapped-token account. These last address separations are assumptions about the chosen deployment. The setup hash stands for all committed settings, including fields that the model never inspects. Credential identity includes key, origin and relying-party binding. | Collision resistance, PDA derivation, passkey ceremony, WebAuthn parsing, secp256r1 verification, browser UI and owner intent. The signature relation is evidence supplied by the environment. |
| Solana execution | Inputs include incorrect authorities, targets, counters, expiries, proposals, snapshots and instruction order. Unknown or malformed instructions have no committed step. `runtimeOK` can reject any submission. All safety proofs quantify over it. The concrete witness sets that predicate to true for its ideal environment. | Solana runtime and rollback, instruction decoding, signer and account metas, instructions-sysvar allowlist, address lookup tables, packet size, ATA derivation, rent computation, token extensions, position/window/cap implementations, CPI success, and external swap routes. |
| Accounting | Integer balances indexed by address. Each modeled lamport movement debits one key and credits another. Every transition updates the state ledger. Induction equates the final and initial sums on every duplicate-free list covering the endpoints of each move in the run. Funded transfers check available units and u64 bounds. The environment supplies initial balances and the modeled route source supplies its output. Token-account destinations can be projected to the checked beneficiary. A native withdrawal transfers wrapped SOL to the destination token account, projected to its owner. A closing native sweep returns the entire token account balance in lamports, including its rent. | Solvency, runtime lamport changes outside the modeled vault effects, token pricing, and exchange-rate or min-out adequacy. Deposits from unrelated transactions between vault instructions and derivation of the initial balances are outside the trace. |
| IC helper and receipt order | Decoded finalized legacy/v0 observations, complete metadata, correct address resolution, truthful two-of-three SOL RPC v1.4.0 results and a joint finalized account read requested with `minContextSlot = receipt.slot`. The provider must honor that minimum. Rust consumes the returned accounts, and the modeled context slot represents the slot from which the provider served them. The unopened monotonicity hypothesis excludes intervening intake debits. Same-slot indices require unique positions in the same finalized block. | Wire parser, cryptographic signatures, RPC truth/availability, consensus and the clients' block lookup. The IC helper uses pre-open admission. Post-open receipt ordering belongs to the kit and setup page. |
| Cost and upgrades | One guarded call uses its full reported cost and current balance. Stable save/restore succeeds atomically or traps. The payload projection abstracts canister-specific clearing of items, lots and keys. Helper version 3 and fueler version 2 both consume a snapshot with version `2^32 - 1`. | Future IC charges, unrelated cycle consumption, IC execution and quiescence, Candid serialization, stable-memory implementation and upgrades to different code. |
| Fueler arithmetic | Natural numbers model the exact integer operations, with explicit caps and saturation. The production rate entry point requires nine decimals. The floor and price use the mathematical specification of the five-limb ceiling division. | Refinement of the limb implementation, quality of XRC data and market behavior. |
| Payout landing | One lot, persisted attempts, signed transaction identity and saved bytes. `ChainLaws` states that a finalized failure cannot land successfully and that successful executions consuming the same durable nonce have the same landing ID. | Solana nonce processing, signature status, RPCs, IC scheduling, ledger truth and any guarantee of eventual payment. |
| Adversarial composition | Strategy controls submissions as a function of committed history and current state. The theorem uses the vault transition relation and the fixed setup signature evidence. It has no helper-honesty premise. | Availability, identifying the historical depositor when evidence is fabricated, or preventing an owner from signing the wrong wallet. |

## Debit instructions and their proofs

| Tag | Source and destination | Certified result |
|---|---|---|
| 21 | Intake pays vault and token-account rent, agent float, helper refund and cycles contribution, then wraps the remainder | `open_allocations` |
| 29 | Funding signer pays both rent shortfalls, agent float and the fixed cycles contribution, then wraps the remainder | `wallet_allocations` |
| 4 and 5 | Begin debits the sleeve and hands the approved input to the executor. Finish checks the output delivered by the external route | `begin_authorized`, `swap_authorized`, `executed_proposals_unique` |
| 7 | Sleeve withdrawal to a token account owned by the confirmed wallet | `withdrawal_authorized`, `payout_to_confirmed_wallet` |
| 11 and 12 | Exit sweep pays tokens, token-account rent, unwrapped SOL, sleeve SOL or vault excess to the selected wallet | `exit_target`, `payout_to_confirmed_wallet` |
| 17 and 23 | Sleeve SOL or intake SOL moves into the sleeve's wrapped account | `wrap_scope`, `sweep_in_scope` |
| 27 | Stray tokens and closed-account lamports at either authority go to the confirmed wallet | `stray_scope`, `payout_to_confirmed_wallet` |

Tags 8 and 26 set the exit target. Rust dispatches 26 to `close_to_source`, which selects the saved creator. Later sweeps check the exit address and token-account owner before the Token or System CPI. In the model, `exit_target` traces that address to its signed confirmation and `payout_to_confirmed_wallet` covers the actual beneficiaries. The local test build executes this sequence in LiteSVM. The certificate has no binary hash or compiler-refinement premise. Network fees lie outside the modeled transfers.

## Source correspondence at `f1d4192`

Paths and line numbers are relative to the repository root. Each dispatcher row identifies its guard or effect. `Event.tags` gives wire tags, `after` gives control, lamport and token balance updates, and `beneficiaries` and `moves` give payout and lamport effects. The table maps the scope of the model and does not establish source equivalence.

| Check or operation | Production source | Lean specification or proof |
|---|---|---|
| Wire dispatch. The model assumes top-level execution. Rust checks stack height | `programs/vault/src/lib.rs:92` | `formal/Vault/Model.lean:175` |
| 1 · record proposal | `programs/vault/src/ix/proposal.rs:39` | `formal/Vault/Model.lean:230` |
| 2 · cancel proposal | `programs/vault/src/ix/proposal.rs:110` | `formal/Vault/Model.lean:235` |
| 3 · approve | `programs/vault/src/ix/proposal.rs:128` | `formal/Vault/Model.lean:236` |
| 4 · begin swap and require matching finish | `programs/vault/src/ix/swap.rs:68` | `formal/Vault/Model.lean:238` |
| 5 · finish swap, checked input and output deltas | `programs/vault/src/ix/swap.rs:144` | `formal/Vault/Model.lean:212` |
| 7 · withdraw | `programs/vault/src/ix/transfer.rs:27` | `formal/Vault/Model.lean:245` |
| 8 · start or switch exit | `programs/vault/src/ix/exit.rs:35` | `formal/Vault/Model.lean:247` |
| 11 · sweep tokens or close account | `programs/vault/src/ix/exit.rs:94` | `formal/Vault/Model.lean:251` |
| 12 · sweep sleeve SOL and vault excess | `programs/vault/src/ix/exit.rs:140` | `formal/Vault/Model.lean:252` |
| 13 · lock down | `programs/vault/src/ix/settings.rs:42` | `formal/Vault/Model.lean:256` |
| 17 · wrap sleeve SOL | `programs/vault/src/ix/housekeeping.rs:21` | `formal/Vault/Model.lean:257` |
| 21 · open and allocate intake | `programs/vault/src/ix/open.rs:168` | `formal/Vault/Model.lean:306` |
| 23 · sweep intake to wrapped SOL | `programs/vault/src/ix/open.rs:242` | `formal/Vault/Model.lean:258` |
| 24 · confirm creator | `programs/vault/src/ix/open.rs:274` | `formal/Vault/Model.lean:228` |
| 26 · close to source | `programs/vault/src/ix/exit.rs:66` | `formal/Vault/Model.lean:249` |
| 27 · sweep stray tokens | `programs/vault/src/ix/stray.rs:47` | `formal/Vault/Model.lean:253` |
| 28 · check and enroll a new mint | `programs/vault/src/ix/settings.rs:20`, `programs/vault/src/config.rs:154` | `formal/Vault/Model.lean:226`, `formal/Vault/Safety.lean:208` |
| 29 · restore the setup from the starter mint accounts and check each mint before funding | `programs/vault/src/ix/open.rs:347`, `programs/vault/src/token.rs:71` | `formal/Vault/Model.lean:222`, `formal/Vault/Safety.lean:190` |
| Setup commitment, role exclusions and fee limits | `programs/vault/src/ix/open.rs:64`, `programs/vault/src/config.rs:194`, `programs/vault/src/limits.rs:107–115` | `formal/Vault/Model.lean:188` |
| Counter and signature domain | `programs/vault/src/passkey.rs:71` | `formal/Vault/Model.lean:135` |
| Signed proposal projection. Rust also encodes kind, sleeve and to-sleeve | `programs/vault/src/state.rs:167` | `formal/Vault/Model.lean:59` |
| Post-open configuration and credential | `programs/vault/src/ix/open.rs:117` | `formal/Vault/Safety.lean:265` |
| Kind 14 takes the key from the precompile and the origin from clientDataJSON. Kinds 11 and 14 check the signed wallet and committed credential. | `programs/vault/src/ix/open.rs:317`, `programs/vault/src/ix/open.rs:369`, `programs/vault/src/ix/open.rs:298` | `formal/Vault/Safety.lean:6` |
| First following vault instruction | `programs/vault/src/ix/swap.rs:36` | `formal/Vault/Model.lean:238` |
| Transfer and close beneficiaries | `programs/vault/src/ix/stray.rs:88` | `formal/Vault/Model.lean:297` |
| Signed creator and starting credential under arbitrary submission | `programs/vault/src/ix/open.rs:298-299` | `formal/Composition/Helper.lean:23` |
| One decoded receipt | `canisters/helper/src/witness.rs:92` | `formal/Helper/Policy.lean:28` |
| Balance consistency and checked opening costs | `canisters/helper/src/witness.rs:234` | `formal/Helper/Policy.lean:68` |
| Finalized deposit and joint account read | `canisters/helper/src/rpc.rs:42`, `canisters/helper/src/rpc.rs:110` | `formal/Helper/Policy.lean:40` |
| SOL RPC v1.4.0 threshold configuration and consistent response | `canisters/helper/src/outside.rs:296`, `canisters/helper/src/outside.rs:330` | `formal/Helper/Policy.lean:40` |
| Client receipt order after opening | `packages/kit/src/receipts.js:142` | `formal/Helper/Policy.lean:133` |
| Setup-page receipt order | `apps/approval-page/setup/kit/receipts.js:142` | `formal/Helper/Policy.lean:140` |
| Priority fee | `canisters/helper/src/constants.rs:67` | `formal/Helper/Policy.lean:160` |
| Full call cost | `canisters/helper/src/outside.rs:272` | `formal/Helper/Policy.lean:170` |
| Helper pre-upgrade | `canisters/helper/src/lib.rs:168` | `formal/Helper/Policy.lean:178` |
| Helper restore and overwrite | `canisters/helper/src/lib.rs:178` | `formal/Helper/Policy.lean:180` |
| Helper consumed state | `canisters/helper/src/state.rs:214`, `canisters/helper/src/state.rs:239` | `formal/Core/Model.lean:48` |
| Fixed-point exponential series | `canisters/fueler/src/price.rs:49` | `formal/Fueler/Price.lean:8` |
| Fractional reciprocal and integer decay | `canisters/fueler/src/price.rs:27` | `formal/Fueler/Price.lean:73` |
| Rounded and saturated auction quote | `canisters/fueler/src/price.rs:66` | `formal/Fueler/Price.lean:119` |
| Rounded and saturated floor | `canisters/fueler/src/price.rs:82` | `formal/Fueler/Price.lean:120` |
| Five-limb division's arithmetic specification | `canisters/fueler/src/price.rs:89` | `formal/Fueler/Price.lean:116` |
| Rate acceptance and decimal conversion | `canisters/fueler/src/rate.rs:71` | `formal/Fueler/Rate.lean:14` |
| Per-lot nonce freshness | `canisters/fueler/src/state.rs:616` | `formal/Fueler/Payout.lean:28` |
| Save and count before sending | `canisters/fueler/src/state.rs:640`, `canisters/fueler/src/canister.rs:378` | `formal/Fueler/Payout.lean:42` |
| Resend count and saved bytes | `canisters/fueler/src/state.rs:649` | `formal/Fueler/Payout.lean:32` |
| Finalized-failure retry or terminal result | `canisters/fueler/src/state.rs:670–689` | `formal/Fueler/Payout.lean:38` |
| Ledger result table | `canisters/fueler/src/state.rs:269` | `formal/Fueler/Payout.lean:104` |
| Proposed settings and failed-attempt floor | `canisters/fueler/src/state.rs:538` | `formal/Fueler/Payout.lean:133` |
| Fueler pre-upgrade | `canisters/fueler/src/canister.rs:109` | `formal/Fueler/Payout.lean:142` |
| Fueler restore and overwrite | `canisters/fueler/src/canister.rs:118` | `formal/Fueler/Payout.lean:143` |
| Fueler consumed state | `canisters/fueler/src/state.rs:525`, `canisters/fueler/src/state.rs:539` | `formal/Core/Model.lean:48` |
