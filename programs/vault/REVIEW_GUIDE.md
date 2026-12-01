# Review guide

This program is meant to be locked (made immutable) once reviewed. It is
small on purpose: about 2,450 lines of Rust without comments or blank lines,
one account type, no framework macros, and every account an instruction
takes is checked in the instruction's own handler. Please try to break it.
Two separate AI reviews have been through the older code once, and some
problems were fixed. They are not a human security audit. Their attack tests
are in `test/review.test.mjs` and
`test/codex.test.mjs`.

Start with `src/lib.rs` (dispatch and the top-level-only rule), then
`src/state.rs` (the vault account), `src/passkey.rs` and `src/webauthn.rs`
(passkey checks), and `src/ix/swap.rs` (the swap). Hard limits are in
`src/limits.rs`, except the window's bucket size and count (`src/window.rs`,
re-exported from `limits.rs`); error numbers in `src/error.rs`. There are two
`unsafe` blocks: the vault account cast (`state.rs::Vault::from_bytes_mut`)
and the stack-height syscall (`lib.rs`). Build profile: `opt-level = 2`,
fat LTO, overflow checks on.

## Opened vaults: what is different

`ix/open.rs` adds a second way to make a vault: an ordinary SOL transfer to a
deposit address comes first, then the helper calls `open`. README.md
describes the steps. `Vault::opened` is 1 for these vaults and 0 for
`create_vault` vaults. Where an opened vault differs, this section overrides
the rest of this guide. Please attack it first: it is the newest code. It
has also had an AI review, but no human security audit. Its tests are in `test/open.test.mjs`,
with one end-to-end flow in `test/validator/`.

**Who has to be trusted.** A program cannot read earlier transactions, so it
cannot check who sent the first transfer. The helper reports it. A helper
gone wrong can name any creator the list below allows, but that wallet is
paid nothing until the setup's passkey signs the setup hash and that exact
wallet. If the owner signs for a wrong wallet, withdrawals can go there. The
helper can also refuse to open a vault. Before opening, the backup wallet can
always take the money back.

| Rule | Enforced in |
|---|---|
| Only `HELPER`, fixed at build time, can open. The build fails if it is unset or not a valid address; there is no default | `limits.rs::HELPER`, `open` |
| Each setup opens at most once. Vault accounts are never closed | `open` (`require_not_created`) |
| The deposit address holds at least `X`, something is left to wrap after the costs, and it ends at exactly 0 | `open` |
| The associated-token-account program call can charge the deposit address at most the token account's rent shortfall, and every lamport taken must land in sleeve 0's wrapped-SOL account | `open` |
| The helper gets at most `HELPER_REFUND_CAP + CYCLES_CONTRIBUTION`. It cannot also be the agent (which is paid the agent fee) or the backup | `open`, `check_setup_shape` |
| The agent gets exactly the setup's agent fee, within its range, at the setup's own agent address | `read_setup`, `open` |
| The creator cannot be zero (also the system program), the deposit address, the vault, the sleeve authority, the backup, the agent or the helper | `open` |
| The creator is not a destination until confirmed, and cannot be confirmed after a rejection, a lock down or any exit | `decide`, `confirm_creator` |
| The passkey is enrolled only by deciding about the creator: `activate` refuses | `decide`, `create.rs::activate` |
| Confirming clears a pending recovery exit. One that is already due is in effect, so confirming is refused | `confirm_creator`, `decide` (`refresh_exit` comes first) |
| The recovery key (the backup) can name only itself before confirmation, and only the creator after. This also covers switching an exit in effect | `exit.rs::start_recovery_exit` |
| No passkey can cancel the recovery exit. A passkey's own exit replaces it at once | `exit.rs::cancel_recovery_exit`, `exit` |
| `refund` works only before opening, only for the setup's backup, which must sign, and fails if there is nothing to send | `refund` |
| `sweep_in` can only move the deposit address's SOL into its own vault's sleeve 0, and never inside a swap | `sweep_in`, `swap.rs::require_finish_next` |
| The vault cannot be locked down until the creator is confirmed, by the recovery key or a passkey. Only `lock` sets `locked_down`, so this covers both instructions and every state, including after a rejection. `decide` still refuses to confirm a locked-down vault, as a backstop | `settings.rs::lock`, `decide` |
| Settings never change: every `start_change` and `apply_change` is refused, whatever the vault's state | `settings.rs` |
| `create_vault` cannot make a vault at a setup's address. A setup starts with a whole configuration, and the parser refuses the 40 bytes after it | `config.rs::apply_starting_config` (`finish`) |

**SOL sent early.** Anyone can send SOL to the vault, sleeve or token-account
address before `open`, or create the token account, which is a
predictable address. None of this blocks opening. It only lowers the rent
the deposit address pays, and never counts towards `X`. A token account that
already exists is used only if it is the sleeve's associated account, native,
initialised and not frozen, and has no delegate or close authority
(`check_wsol_account`). SOL left at the vault or sleeve address stays there:
`wrap_sol` or `sweep_sol` handles the sleeve's, and `sweep_sol` the vault
account's during an exit.

**Calls.** `open` makes the program's only call to the
associated-token-account program, with the deposit address's signature. That
program creates the token account and takes the rent from the deposit
address; `open` checks afterwards that the deposit address lost no more than
the token account's rent shortfall and that every lamport taken landed in
sleeve 0's wrapped-SOL account. All of the deposit address's other payments
are System `Transfer`s. The new instructions never change lamports directly,
because the runtime refuses such a change before a call that leaves the
account out.

**Known limits, please consider them:**

- A thief with only the backup key **before** confirmation can start the
  recovery exit to the backup wallet, which they control. Starting it uses
  one counter number, so it can make one signature already in flight fail.
  It cannot be started again while it is pending, so the owner can sign
  again. Confirming clears it, and the thief cannot block that with a lock
  down or any other power of that key. The owner must confirm before the
  recovery delay ends (at least 72 hours), and must not reject: both the
  exit in effect and a rejection pay the stolen wallet. If the creator is
  wrong as well, confirming is not safe either. Before opening, the thief
  can take the whole deposit with `refund`. After confirmation, they can
  only start a delayed exit to the creator, lock the vault down, or make
  signatures in flight fail in the same way.
- Once an exit is in effect, whether by rejection, the passkey or the backup
  wallet, the creator cannot be confirmed.
- The program cannot tell that an address was refunded. If X arrives again,
  it would let the helper open it, and it counts the balance, not a single
  transfer. The first-sender rule and refusing refunded addresses are the
  helper's job.
- A setup that keeps the shape rules can still break another configuration
  rule, such as a delay out of range or a cap above the ceiling. The client
  does not check those when it encodes a setup. `open` refuses it, and its
  deposit can only be refunded.

## What the program promises

The seven promises, verbatim from the design, with where each is enforced and
the tests that attack it. Test files are in `test/` (LiteSVM, the real
secp256r1 precompile and token programs), `unit-tests/` (host), `test/validator/`
and `test/fork/`. Test names carry tags: `[P1]`..`[P7]` the promises.

1. **Destinations.** Tokens leave a vault only in two ways: to a destination the owner's passkey enrolled, or as the input of a swap the owner's passkey approved. A new destination takes effect only after the vault's delay.
   - Enforced: the only signed token transfers are in `cpi.rs`, called from `ix/swap.rs::begin_swap` (to the enrolled executor's account, exactly the approved input), `ix/transfer.rs::withdraw` (to the associated account of an enrolled destination), `ix/transfer.rs::execute_move` (between two sleeves of the same vault), and `ix/exit.rs::sweep` / `sweep_sol` (to the exit destination). An opened vault's two destinations are the backup wallet, from its setup, and the creator, added by `confirm_creator`. Other destinations are added only by `ix/settings.rs::apply` after `start_change` and the delay (`config.rs::add_destination`).
   - Attacked: `exit.test.mjs` "[P1] withdraw…", "[I7] withdraw refuses…", "[P6] sweep checks…"; `settings.test.mjs` "[P1][P2] a new passkey or destination…"; `attack.test.mjs` "[C1][INV1] ATTACK (a)…"; `accounts.test.mjs` (every substituted destination).

2. **Approval.** Every swap was approved by an enrolled passkey, for that exact proposal, on that passkey's enrolled page address. The first passkeys are the ones the starting configuration names (by hashes of page address and key), each enrolled only by its own signature over the configuration's hash (`activate`); any later passkey takes effect only after the delay. Which keys the configuration names is whatever the setup page wrote: the owner checks that (setup procedure below), the program cannot.
   - Enforced: `passkey.rs::verify` / `check_signature` (precompile directly before, fixed layout, enrolled key, rpIdHash, UP and UV flags, clientDataJSON hash) and `webauthn.rs::check_client_data` (type, exact challenge, exact origin, `crossOrigin` false or absent, no `topOrigin`); `ix/proposal.rs::approve` signs `Proposal::signed_bytes`; `ix/create.rs::create_vault` writes the configuration unsigned and `activate` requires a signature over its hash from every starting passkey, on the page address its slot names (`config.rs::slot_commitment`; the vault is inactive until all have signed); page addresses must be canonical and the relying-party id must be the page address's host (`config.rs::check_origin`, `check_passkey`); one proposal per vault (`ix/proposal.rs::slot_free`).
   - Attacked: `webauthn.test.mjs` (all), `create.test.mjs` "[I9]…", `proposal.test.mjs` "[P2][approval-page iii]…", "[P2][BC-flag] one proposal per vault…"; `unit-tests/webauthn_tests.rs`, `unit-tests/webauthn_fuzz.rs`.

3. **Swap bounds.** A swap takes exactly the approved input and returns at least the approved minimum to the same sleeve, or the whole transaction is cancelled.
   - Enforced: `ix/swap.rs::begin_swap` (transfers exactly `amount`; checks the sleeve's associated accounts have no delegate and no close authority; requires `finish_swap` next) and `finish_swap` (input fell by exactly `amount`, output rose by at least `min_out`).
   - Attacked: `swap.test.mjs` "[P3]…" (exact input, one unit short, extra deposit into the input, output elsewhere), `attack.test.mjs` "[C1]…".

4. **No reuse.** An approval is tied to one program, one vault and one action. It cannot be replayed, moved, or used after its window closes. It is tied to one network only through the deployment contract: each network has its own program id, pinned in the client (see "Network binding" below); the program itself cannot tell networks apart.
   - Enforced: `message.rs::challenge` (domain, network label, program id, vault, kind, action counter, expiry, payload); `passkey.rs::verify` spends the counter; `check_expiry`; `ix/proposal.rs` approve-by at most 30 minutes; `ix/swap.rs` and `ix/transfer.rs::execute_move` the execution window.
   - Attacked: `proposal.test.mjs` "[P4][I5][M7]…", "[I2][INV4][BC-Q11]…"; `webauthn.test.mjs` "[P4] passkey messages expire…"; `create.test.mjs` "[P4]…"; `swap.test.mjs` "[P4][BC-P4]…"; `exit.test.mjs` replay in "[P1]…".

5. **Caps.** For each sleeve, the reserve asset spent on buys is capped per trade and per rolling 24 hours. Sells are limited to what the sleeve holds. Caps are in units of the sleeve's reserve asset.
   - Enforced: `ix/swap.rs::begin_swap` (per-trade cap; `window.rs::Window::try_spend`, 25 hourly buckets, so no 24-hour period ever exceeds the cap); `config.rs::check_caps` with `limits.rs::RESERVES` (ceilings per reserve, summed over all sleeves); raising caps or adding sleeves only after the delay (`ix/settings.rs`); a queued set-caps change applies only while the caps it was signed against are still the sleeve's caps (`ChangeStale`), so it never overwrites a later reduction. The reserve's ceiling also bounds actual spending across all sleeves in any 24 hours (`Vault::reserve_windows`, checked in `begin_swap`). **Stricter than the promise** (design flaw found in the build, see below): `position.rs` lets a sleeve sell only units it bought and still holds; one sell may take at most the per-trade cap's worth of what those units cost, and sells count (at purchase cost) in a separate rolling 24-hour sell window of the day cap's size. The bound is in purchase cost, not current value: a token that rose 10× loses 10 caps of value in one bad sell. Sells are bounded per sleeve (each sleeve's sell window), not per reserve across the vault: lowering one sleeve's cap and raising another's lets the purchase cost sold in 24 hours reach the sum of the sleeves' day caps, up to the ceiling per sleeve.
   - Attacked: `swap.test.mjs` "[P5][INV5][I3][M2]…" (midnight), "[P5] a cap lowered…", "[P5] sells are limited…"; `flaw.test.mjs`; `settings.test.mjs` "[P5]…" and "[BOTH]…"; `create.test.mjs` ceilings; `unit-tests/window_tests.rs` and `position_tests.rs` (property tests).

6. **Exit.** From the first activation on, with a working passkey and page, or the recovery key, the owner can start an exit without the proposer, the executor or the desk, and every token account that can be transferred with a plain checked transfer is sent to an enrolled destination.
   - Fine print (fix round 4). The promise begins at the first activation: funds deposited into a draft that no starting passkey ever activates cannot be moved by anyone. It also needs at least one enrolled destination the owner still controls: after lock down or once an exit is in effect, no destination can be added, so if every enrolled destination is lost, sweeps still succeed but pay wallets the owner cannot spend from. Enrol two independently controlled destinations at setup. While an exit is in effect the recovery key can schedule a switch to another enrolled destination (after the recovery delay, cancellable by a passkey enrolled before it was started); a passkey switches at once.
   - Narrowed wording (fix round 1): tokens whose transfer needs extra accounts (Token-2022 transfer hooks) are refused on entry and cannot be swept; such an account, like a frozen or paused one, fails only its own sweep and never blocks the rest.
   - Enforced: `ix/exit.rs` (`exit`, `start_recovery_exit` (also the recovery switch during an exit), `cancel_recovery_exit`, `sweep`, `sweep_sol`), `state.rs::Vault::refresh_exit`, `config.rs::check_way_out` (always a recovery key or two page addresses, and a destination).
   - Attacked: `exit.test.mjs` (desk gone; frozen, paused and hook-mint accounts fail alone; raised transfer fee; stray accounts; SOL; recovery key; all passkeys lost; dead destinations), `settings.test.mjs` "[LOCK-1]…", "[DP][BC-Q1]…".

7. **Locked.** Once the program is made final, nobody can change it. The page checks this on-chain and warns when it is not yet true.
   - Enforced by the runtime (upgrade authority `None`); the client library reads it: `packages/vault-client/src/index.js::programUpgradeState`.
   - Attacked: `test/validator/validator.test.mjs` "[P7]…" (deploys, checks not final, makes final, checks final, a redeploy fails).

### How creation works, what it proves, and the setup procedure

`create_vault` writes the starting configuration unsigned. Anyone may send
it; whoever pays is stored as `creator` ("paid by", not an owner, with no
powers). The configuration names each starting passkey only by
`slot_commitment`: SHA-256 of (SHA-256 of its page address, SHA-256 of its
wire bytes). Creation refuses a repeated slot, more than four, no
destination, one destination without the acknowledgement, and, without a
recovery key, starting passkeys that are not on at least two different page
addresses (the way-out rule, `config.rs::apply_starting_config`; the
committed page-address hashes make this checkable before any activation, and
`encodeConfig` refuses the same). Each starting passkey then signs
`activate` over the configuration's hash on its own page and is enrolled
once its page address and bytes match its slot; the program checks the page
address is canonical and the relying-party id is its host. The way-out rule
is checked again, on the enrolled passkeys, when the last one activates.
Signing a hash keeps every signed transaction small, whatever the
configuration and the browser data (sizes below).

What can happen to funds deposited early:

- **Draft, no passkey activated yet.** Nothing can move them. Withdraw and
  exit need an enrolled passkey; the recovery key cannot start a recovery
  exit until a passkey has activated, because nobody could cancel it
  (`ix/exit.rs::start_recovery_exit`, `RecoveryState`); it can only lock
  down. If no starting passkey ever activates (lost, or a key the owner does
  not hold), the deposit stays there for good.
- **Partly active (at least one, not all, activated).** Any activated
  passkey can withdraw or exit to a configured destination; the recovery key
  can start a recovery exit to a configured destination, which an activated
  passkey can cancel. Proposals and settings changes are refused until the
  last one activates. The destinations are whatever the setup page wrote.
- **Active.** As described in the rest of this guide.

What activation proves: each slot was activated by a passkey that signed
this configuration's hash on the page address the slot names. It proves
nothing about **whose** passkeys those are. Two pages comparing the
configuration hash proves only that they see the same configuration. A
dishonest setup page can put a key it holds into the slot it labels as the
owner's passkey on its own page address, or add an extra slot for itself,
and the owner's other page activates the same configuration without noticing
(`test/rereview2.test.mjs` [R2-3], [R2-4]; with the attacker's destination
too, `test/rereview.test.mjs` [RR-2]). A vault with one passkey plus a
recovery key gets no second page at all.

A planted passkey can do what any enrolled passkey does: withdraw or exit
to an enrolled destination, approve proposals the proposer records (within
the caps), cancel the owner's changes, lock the vault down for good, cancel
a recovery exit started after it was active, and start changes (which the
owner sees and can cancel during the delay). It can never pay a destination
that is not enrolled. So the owner must find it before depositing.

Required setup procedure (the page and README say the same). Before any
deposit, on a page copy the owner trusts (their own second page B: another
host, or `http://localhost` served from their machine):

1. Fetch the configuration bytes (from the creation transaction or the
   setup link), check them against the vault account
   (`configMatchesVault`), and show them decoded (`decodeConfig`).
2. Check the number of passkey slots equals the number of passkeys the
   owner made, and after activation the number of enrolled passkeys too.
3. Check that every enrolled public key is one the owner's own device
   produced: for each passkey, a trusted page copy on that passkey's page
   address asks it for an assertion and checks the signature against the
   enrolled key (an enrolled passkey may also sign `activate` again to prove
   itself). A slot whose page address the owner cannot serve a trusted copy
   of cannot be verified: prefer page addresses the owner controls.
4. Check the destinations, the recovery key, the proposer and executor, the
   delays, and every sleeve's caps and tokens. Enrol at least two
   destinations controlled independently (different keys, kept apart): after
   lock down or an exit, destinations can no longer be added, and a vault
   whose every destination is lost cannot pay the owner.
5. Deposit nothing until the vault is active and steps 1 to 4 passed. If
   anything is wrong, abandon the vault: exit to a configured destination if
   that is the owner's, and create a new one. Also check the configuration
   on a block explorer.

### Where a vault lives

A vault's address is derived from SHA-256 of its starting configuration
alone (`["vault", config_hash]`), and the configuration names every
starting passkey. A vault at a given address can therefore only ever hold
that configuration, activated by those passkeys: someone holding a stolen
creation link (and its fee key) can create a vault of their own, but at
another address. Anyone may create the owner's exact draft (it is the
owner's configuration, and only the owner's passkeys can activate it), and
SOL sent to the address beforehand does not block creation. A vault account
is never closed, so an address once created is taken for good; a page that
finds a vault account whose `configHash` equals its configuration's should
treat it as already created and go on to activate (the `creator` shown is
only who paid). Two vaults with
identical configurations are the same vault: change any setting to get
another.

### Network binding: one program id per network

Creation carries no signature, so anyone can write the same configuration
at the same address on another network where the same program id exists.
The program cannot read which network it runs on: the vault stores a label
(a genesis hash) that every passkey message includes, but a clone has the
same label. So with the same program id, configuration and action counter
on two networks, a passkey message signed for one is valid on the other.
This is **not** harmless. Funds still go only to the owner's enrolled
destinations, but an exit or a lock down signed on a test deployment would
also be valid on the matching production vault, and both end trading there
for good; any other action is replayed as signed.

What removes it: the program is deployed under a different program id on
each network, and every message names the program id. The client pins each
id to its network (`DEPLOYMENTS` in `packages/vault-client/src/index.js`,
placeholders until deployment) and `actionChallenge` refuses to build a
challenge for an id that is not pinned, or when the endpoint's genesis hash
is not the pinned one, or not the vault's label. The page and the desk use
that table. The remaining trust: a page or desk that skips the client, or a
deployment that reuses a program id across networks, reopens the replay.

### Who can cancel or end what

| Pending thing | Passkey (any enrolled) | Recovery key | Proposer | Anyone |
|---|---|---|---|---|
| Deposit before opening (opened vaults only) | no (not enrolled yet) | yes (`refund` to backup wallet) | no | helper only (`open`, once deposit `>= X`) |
| Creator decision (unconfirmed opened vault) | setup's passkey (`confirm_creator` activates and cancels pending recovery exit; `reject_creator` starts immediate exit to backup) | no (may only start delayed recovery exit to itself; lock down refused) | no | no |
| Settings change (`create_vault` only; opened vaults refuse all changes) | yes (`cancel_change`) | yes, except a change that replaces or removes the recovery key itself (`recovery_cancel_change`) | no | no |
| All settings changes and the proposal (lock down, for good; an opened vault refuses both until its creator is confirmed) | yes (`lock_down`) | yes (`recovery_lock_down`) | no | no |
| Recovery exit (`create_vault`: cannot start before a passkey activates; opened vault: before confirmation pays backup only, after confirmation pays creator only) | `create_vault`: cancel (`cancel_recovery_exit`, only passkey enrolled before it started) or replace (`exit`); opened vault: before confirmation `confirm_creator` cancels it (and `reject_creator` replaces it with an immediate exit to backup), after confirmation no passkey cancel (only replace via `exit`) | no | no | no |
| Recovery switch of an exit in effect (`start_recovery_exit` while exiting; opened vault after confirmation: only to creator) | `create_vault`: cancel or replace (`exit`); opened vault: no passkey cancel, replace via `exit` | no | no | no |
| Proposal | via lock down, and `exit` clears it | via lock down | yes (`cancel_proposal`) | it expires |
| Exit in effect | no (a passkey may switch it to another enrolled destination at once) | no (it may schedule a delayed switch, above) | no | no |
| Lock down in effect | no | no | no | no |

`exit` also clears the proposal and any pending recovery exit
(`state.rs::begin_exit`). The destination of a pending recovery exit cannot
be removed until the exit is cancelled (`RecoveryState`), so a passkey that
is too new to cancel the exit cannot end it that way either.

"Enrolled before" is an order, not a time: enrolment by a change and the
start of a recovery exit each take the next number of the action counter
(`Passkey::enrolled_seq`, `Vault::recovery_exit_seq`), so there is no
same-second edge. Both also end any passkey message signed but not yet sent
(the page signs again). A passkey added through a dishonest page cannot
cancel the owner's recovery exit started before it was enrolled, and the recovery key can cancel its
changes and lock down at once.

The recovery key cannot cancel a change that replaces or removes the
recovery key itself (so a thief holding it cannot block its own
replacement). The other side of that rule: if a hijacked passkey tap starts
"replace the recovery key", the recovery key's only answer is
`recovery_lock_down` before the delay ends, which cancels the change for
good and leaves withdraw and exit working; any of the owner's passkeys can
instead cancel it with `cancel_change` (`test/rereview2.test.mjs` [R2-9]).

### A thief holding only the recovery key

| The thief can | Effect | The owner's answer |
|---|---|---|
| refund before opening (opened vaults, if they also have `S`) | takes the entire deposit at the deposit address to the backup wallet | never reuse a compromised backup wallet; keep `S` private before opening |
| start a recovery exit before confirmation (opened vaults) | pays the backup wallet (which the thief controls) after the recovery delay; uses one action-counter number; cannot lock down | confirm the creator before the delay ends (cancels the exit); do NOT reject (rejecting also pays the backup) |
| start a recovery exit, or during an exit a switch (`create_vault`, or opened vaults after confirmation) | `create_vault`: only to an enrolled destination after the delay; opened vault after confirmation: only to the confirmed creator | `create_vault`: any passkey enrolled before it cancels it; opened vault: passkey can start/switch exit at once (cannot cancel, but it only pays the creator) |
| cancel the owner's settings changes (`create_vault` only) | blocks new passkeys, destinations, roles, caps, sleeves | the owner's replacement of the recovery key cannot be cancelled by it: it applies after the delay and the stolen key is dead |
| lock down (`create_vault`, or opened vaults after confirmation) | permanent: no trading or changes; also cancels the pending replacement of the key | exit (withdraw and exit keep working) |
| move funds anywhere else | impossible | — |

Worst case: for `create_vault` or a confirmed opened vault, a forced lock down,
after which the owner exits and creates a new vault (no funds leave except to
the owner's destinations). Before confirmation on an opened vault, a thief
holding the backup key can take the initial deposit unless the owner confirms
before the recovery delay ends (see "Known limits" above).

### Design flaw found during the build (now covered)

The design says a dishonest page plus a compromised agent lose "one trade at
the per-trade cap". Caps counted only buys, and sells were limited only by
what the sleeve holds, so one approved sell with a worthless minimum could
take any holding (100 SOL in a USDC-reserve treasury was sold for one
micro-USDC in a test). Fix: positions (`position.rs`). Reviewers: please check
that nothing else lets a sleeve's holdings leave through a swap beyond this.

## Bug classes to check deliberately

- **State a consequence depends on.** Starting an exit signs "no exit in
  effect"; switching one signs the current and the new destination; a
  set-caps change signs the current caps as well as the new ones (refused
  if they are no longer current), so "lower: at once" or "higher: after the
  delay" follows from signed bytes. The build report lists the remaining
  consequences a page reads from unsigned state.
- **Amounts in signed messages.** Every amount a passkey signs comes with
  its unit signed too: proposals carry both mints and their decimals;
  withdraw carries the mint and its decimals (checked against the mint);
  set-caps carries the sleeve's reserve mint (checked; the two reserves'
  decimals are fixed). Starting and switching an exit are different
  message kinds.
- **Signer checks.** Proposer, executor and recovery key are compared with the
  vault's stored keys *and* required to sign (`common.rs::require_signer`).
  Passkey actions have no Solana signer: their authority is the secp256r1
  instruction directly before them. Check that every passkey instruction
  calls `passkey::verify` (or `verify_by` for `activate`; creation is
  unsigned and changes nothing but the new account) before changing anything, and that every passkey message
  binds its kind and the action counter (`message.rs`; the build report has
  the table).
- **Owner and derivation checks.** `state.rs::load_vault` checks writable,
  owner, length, tag and the address re-derived from stored seeds. Sleeve
  authorities are re-derived (`common.rs::sleeve_authority`). Token accounts:
  token-program owner, layout, owner field, mint, associated-account address
  (`token.rs::read_sleeve_account`). Mints: address, owner, layout,
  extensions (`token.rs::read_mint`).
- **Account substitution.** Can any account be swapped for another vault's,
  another sleeve's, or one the attacker made with the same fields? See
  `test/accounts.test.mjs` for what is covered.
- **Instruction introspection.** `passkey.rs::check_signature` (precompile at
  `current - 1`, fixed offsets, all indexes `0xFFFF`), and
  `ix/swap.rs::require_finish_next` (the next instruction of this program is
  `finish_swap` with the same three accounts). The program refuses to run
  below the top level (`lib.rs`), so nothing of it can run inside a route.
- **Arithmetic.** Amounts, times and counters use `checked_*` where an
  overflow is possible; a few `+`/`-` that cannot overflow by context (list
  counts, `held - taken` with `taken <= held`) are plain, and
  `overflow-checks = true` makes any mistake panic (abort the transaction)
  rather than wrap. `position.rs` uses u128 for `cost * units`. `window.rs`
  and `position.rs` have property tests.
- **Wrapped SOL.** A wSOL account's balance can lag its lamports until
  someone calls SyncNative. `begin_swap` and `finish_swap` both refuse a
  sleeve wSOL input or output account that is not synced
  (`token.rs::require_synced`), so SOL already in the account cannot be
  counted as delivered and the input's balance is all it holds.
- **Token-account authorities.** The program never signs `Approve` or
  `SetAuthority`; delegate and close authority are checked at begin and
  finish. Token-2022 mints are allowed only with extensions on an allowlist.
  Outgoing transfers check the destination account's current owner field
  (a classic token account keeps its address when its owner changes).
- **Begin/finish sequencing.** The vault's `swap.open` flag is set only by
  `begin_swap` and cleared by `finish_swap`; both run once, in order, in one
  transaction, with nothing of this program between them. A move between
  them would fake a delivery: check that no instruction can credit a sleeve
  account from vault funds during a swap.
- **Replay.** The action counter in every passkey message; proposals carry a
  sequence number; every message names the vault address, and `activate`
  signs the configuration's hash, which the address is derived from. A captured passkey
  message is useless after any later passkey action, after its expiry, and on
  any other vault or program; on another network only through the
  one-program-id-per-network contract (see "Network binding").
- **Queued changes.** A queued change must not apply after the state it was
  signed against has moved: set caps re-checks its signed current caps at
  apply (`ChangeStale`); a newer set-proposer, set-executor or set-recovery
  replaces a queued one of the same kind; the other kinds are absolute or
  re-checked at apply (the build report has the table).
- **Runtime lamport rules.** `sweep_sol` moves the vault account's excess
  lamports directly, after its CPI (the runtime refuses a direct lamport
  change before a CPI that does not include the account).

## Transaction sizes and page addresses

Every transaction must fit 1,232 bytes. Creation carries no page address and
no signature: only sleeves, listed tokens, destinations and passkey hashes
count, and `instructions.createVault` throws a clear error instead of
building an oversize transaction (`test/origin-limits.mjs` prints the
table). An activation carries one passkey (a fixed 162 bytes) and its
browser data, so it fits for every allowed page address (up to 96
characters), Chrome's random extra field included.

`open`, sent by the helper as the only signer and fee payer, measured by
`test/measure.mjs` (the highest of 25 setups). The durable-nonce rows include
the advance instruction, which comes first. `open` needs no compute-budget
instruction: it stays well below the default 200,000-unit limit.

| `open` | Bytes |
|---|---|
| 1 listed token, recent blockhash | 885 |
| 1 listed token, durable nonce | 959 |
| 8 listed tokens, recent blockhash | 1,109 |
| 8 listed tokens, durable nonce | 1,183 |
| 8 listed tokens, durable nonce, compute-unit price | 1,227 |

The highest use seen in any run so far was 60,233 compute units, against
the default limit of 200,000. That is an observation, not a proven maximum:
it changes with how many bumps each derived address needs.

Eight tokens with a durable nonce have room for a compute-unit price, but
not for a compute-unit limit as well (1,235 bytes).

| Configuration | Creation |
|---|---|
| 4 sleeves, no listed tokens, 4 destinations, 4 passkeys | 980 B |
| 4 sleeves with 4 listed tokens each, 4 destinations, 4 passkeys | 1,492 B: too large, list tokens later |
| 2 sleeves with 8 listed tokens each, 4 destinations, 4 passkeys | 1,392 B: too large, list tokens later |

| Activation, 96-character page address | Bytes |
|---|---|
| without Chrome's extra field | 836 |
| with it (about one approval in five) | 945 |

Relying-party ids: the program requires a passkey's relying-party id to be
its page address's host (`localhost` for `http://localhost[:port]`). A
relying-party id that is a registrable parent domain of the host (allowed
by WebAuthn) is not supported in this version.

## The browser data the program accepts

`webauthn.rs::check_client_data` follows the WebAuthn Level 3
specification's limited verification (section 5.8.1.2), which is allowed
because conforming clients must serialise clientDataJSON in one fixed way
(section 5.8.1.1): `{"type":"webauthn.get","challenge":"…","origin":"…"`
byte for byte, then `,"crossOrigin":false` (or nothing, for clients that
predate the field), then `}` or further members ending in `}`. The further
members may not contain the key names `"type"`, `"challenge"`, `"origin"`,
`"crossOrigin"`, `"topOrigin"`, nor any `\u` escape (which could spell one of
them). The program does not parse the JSON beyond that: a conforming client
cannot produce anything else, and accepting other orders would trust
clients that already break the specification.

| Variation | Result | Why |
|---|---|---|
| Chrome, Firefox, Edge desktop; Chromium fixtures | accepted | the fixed serialisation |
| no `crossOrigin` (older WebKit, Level 1 clients) | accepted | allowed by the check |
| Chrome's random extra member after `crossOrigin` | accepted | further members are tolerated |
| `androidPackageName` with no `crossOrigin` | accepted | further members are tolerated |
| `crossOrigin` after another member (`androidPackageName`, `tokenBinding`) | rejected | not the fixed serialisation |
| any other key order (old Firefox alphabetical, extensions that build their own JSON) | rejected | not the fixed serialisation |
| whitespace, escaped slashes in the origin, a padded challenge, a trailing newline | rejected | not the fixed serialisation |
| `crossOrigin: true`, any `topOrigin` | rejected on purpose | an approval made inside a frame on another site |
| an origin with a trailing slash, `:443`, upper case, a path | cannot be enrolled | enrolment requires the browser's serialised form |

Tested: `unit-tests/review_variants.rs` (this table),
`unit-tests/webauthn_tests.rs`, `unit-tests/webauthn_fuzz.rs`. Not yet seen:
iOS Safari, Firefox and password-manager output on real devices. A client
that rejects here cannot approve on that page; the second page or the
recovery key remains.

## Out of scope

- The approval page and the desk (proposer and executor software).
- Real phone passkeys, Safari and Firefox output (only Chromium fixtures).
- Transfer-hook tokens (refused on entry; they cannot be swept, see promise 6).
- Pools whose prices are kept fresh off-chain (could not run on a fork).
- Fees, priority fees and transaction landing on mainnet.
- Reproducible build verification before making the program final.
- The economics of the hard ceilings (placeholders in `limits.rs`).

## Prompts for a reviewing agent

Use the first. If an agent's provider refuses it as a possible security
risk, use the second, which asks for the same work in the words of what it
is: a pre-deployment correctness review of this project's own program.

> You are reviewing a Solana program meant to become immutable and hold real
> funds. It is in `programs/vault/` (Rust, Pinocchio, about 2,450 lines).
> Read `programs/vault/REVIEW_GUIDE.md`, then all of `programs/vault/src/`.
> Your goal is to find any way to move funds anywhere other than an enrolled
> destination or the input of an approved swap; to approve or execute
> anything without the owner's passkey; to make an approval do something
> other than what was signed, or work twice, or on another vault, network or
> program; to exceed the caps; or to leave funds stuck with no way out for
> the owner. Consider every instruction with every account substituted
> (another vault's, a forged copy, a token account with a delegate, a
> Token-2022 account), every ordering of instructions in a transaction, calls
> from other programs, arithmetic edge cases, and clientDataJSON a browser or
> a malicious client could produce. For each finding, give the file and
> function, a concrete transaction that shows it, its impact, and a fix.
> Tests are in `programs/vault/test/` and `programs/vault/unit-tests/`; you
> may write new ones (README.md says how to run them). Do not report style.

> This is a pre-deployment correctness review of our own Solana program,
> `programs/vault/` (Rust, Pinocchio, about 2,450 lines), before we make it
> immutable. `programs/vault/REVIEW_GUIDE.md` states seven guarantees it must
> uphold (destinations, approval, swap bounds, no reuse, caps, exit,
> locked). Read the guide, then all of `programs/vault/src/`. For each
> guarantee, check that the code upholds it in every case: every instruction,
> every account it may be given (including accounts that look valid but are
> not the expected ones), every order of instructions within a transaction,
> calls made from other programs, arithmetic limits, and the browser data
> (clientDataJSON) real browsers and clients produce. Report each place where
> the code does not uphold a guarantee: the guarantee, the file and
> function, the conditions under which it fails (a concrete transaction or
> sequence), the impact on the owner's funds, and a correction. The tests in
> `programs/vault/test/` and `programs/vault/unit-tests/` show what is
> already checked, and you may add tests (README.md says how to run them).
> Leave out style comments.

