# Review guide

This program is meant to be locked (its upgrade authority removed) once
reviewed. It is
small on purpose: about 2,300 lines of Rust without comments or blank lines,
one account type, no framework macros, and every account an instruction
takes is checked in the instruction's own handler. Please try to break it.
Two separate AI reviews have been through the older code once, and some
problems were fixed. They are not a human security audit. Their attack tests
are in `test/origins-positions-stranded-sol.test.mjs`,
`test/wsol-sync-and-destinations.test.mjs` and
`test/route-program-attacks.test.mjs`.

Start with `src/lib.rs` (dispatch and the top-level-only rule), then
`src/state.rs` (the vault account), `src/passkey.rs` and `src/webauthn.rs`
(passkey checks), and `src/ix/swap.rs` (the swap). Hard limits are in
`src/limits.rs`, except the window's bucket size and count (`src/window.rs`,
re-exported from `limits.rs`); error numbers in `src/error.rs`. There are two
`unsafe` blocks: the vault account cast (`state.rs::Vault::from_bytes_mut`)
and the stack-height syscall (`lib.rs`). Build profile: `opt-level = 2`,
fat LTO, overflow checks on.

## How a vault is made

`ix/open.rs` is the only way to make a vault: the helper calls `open` after a qualifying transfer or the funding wallet signs `wallet_open` with a passkey proof. README.md
describes the steps. Every vault has one passkey, one sleeve (its reserve
is wrapped SOL, with up to 8 listed tokens and 8 held positions) and, once
its passkey confirms the creator, one destination: the creator. Its
creation-time mode fixes the starting list or permits passkey-authorized appends. The account is 2,272 bytes, and `Vault::opened` is
always 1. The older `create_vault` vaults, settings changes, recovery exits
and moves between sleeves were removed. Their instruction numbers and
message kinds are refused, and never used again (`lib.rs`, `message.rs`).
Please attack this first. It has had AI reviews, but no human security
audit. Its tests are in `test/open.test.mjs`, with one end-to-end flow in
`test/validator/`.

**Receipt opening.** A program cannot read earlier transactions, so it
cannot check who sent the first transfer. The helper reports it. A helper
gone wrong can name any creator the list below allows, but that wallet is
paid nothing until the setup's passkey signs the setup hash and that exact
wallet. If the owner signs for a wrong wallet, withdrawals can go there. The
helper can also refuse to open a vault. Nothing can take the money back:
until the creator is confirmed, nothing can leave the deposit address or the
vault except through `open`'s fixed and capped costs.

| Rule | Enforced in |
|---|---|
| Only `HELPER`, fixed at build time, can call tag 21. The build fails if it is unset or not a valid address; there is no default | `limits.rs::HELPER`, `open` |
| Each setup opens at most once. Vault accounts are never closed | `open` (`require_not_created`) |
| A setup has exactly one passkey and one strict wrapped-SOL sleeve, no destination, and a refund key (the `recovery` field), which is not the agent | `config.rs::apply_starting_config` (`ListFull` above one passkey or sleeve), `check_setup_shape` |
| Only an account of exactly 2,272 bytes, with the vault tag, at its derived address, loads as a vault. A 7,062-byte account from the earlier version is refused | `state.rs::load_vault`, `open` (`require_not_created`) |
| The deposit address holds at least `X`, something is left to wrap after the costs, and it ends at exactly 0 | `open` |
| The associated-token-account program call can charge the deposit address at most the token account's rent shortfall, and every lamport taken must land in sleeve 0's wrapped-SOL account | `open` |
| The helper gets at most `HELPER_REFUND_CAP`. It cannot also be the agent (which is paid the agent fee) or the refund key | `open`, `check_setup_shape` |
| `CYCLES_CONTRIBUTION` goes only to `CYCLES_RECIPIENT`, fixed at build time (no default; the build fails if it is unset, invalid or the helper's address). `open`'s 11th account must be exactly it, and writable. It cannot be the agent or the refund key | `limits.rs::CYCLES_RECIPIENT`, `open`, `check_setup_shape` |
| The agent gets exactly the setup's agent fee, within its range, at the setup's own agent address | `read_setup`, `open` |
| The creator cannot be zero (also the system program), the deposit address, the vault, the sleeve authority, the refund key, the agent, the helper or the cycles recipient | `open` |
| Before confirmation the vault has no destination, so nothing can leave it: `withdraw` and `exit` need a destination, sweeps need an exit, nothing can start one, and `sweep_stray` needs a confirmed creator | `confirm_creator`, `exit.rs`, `transfer.rs`, `stray.rs` |
| Confirming adds the creator as the only destination. It is refused if an exit or a lock down is somehow in effect | `confirm_creator` |
| The passkey is enrolled only by confirming the creator. The removed instructions and passkey message kinds are refused | `confirm_creator`, `lib.rs` (dispatch), `message.rs` |
| `close_to_source` works only on a confirmed vault that is not exiting, only for the creator or the refund key, which must sign, and always exits to `creator_wallet` | `exit.rs::close_to_source` |
| The refund key has no other power: no other instruction accepts it as a signer | `exit.rs::close_to_source` |
| `sweep_in` can only move the deposit address's SOL into its own vault's sleeve 0, and never inside a swap | `sweep_in`, `swap.rs::require_finish_next` |
| `sweep_stray` (tag 27, anyone) works only on a confirmed vault, also while it exits or is locked down. It moves the whole balance of one token account whose owner field is this vault's deposit address or its vault address, and only to the confirmed creator's associated token account for that mint and token program. Closing pays only the creator, and unwraps classic wrapped SOL. The token program must be the mint's owner. A sleeve's accounts, the vault's data and the deposit address's SOL are never touched | `stray.rs::sweep_stray`, `token.rs::check_destination_account` |
| The vault cannot be locked down until the creator is confirmed. Only `lock` sets `locked_down`, so this covers every state. `confirm_creator` still refuses to confirm a locked-down vault, as a backstop | `settings.rs::lock`, `confirm_creator` |
| List mode, caps, passkey and payout wallet stay fixed. Only mode 2 accepts a passkey-signed mint append, on a confirmed active vault with room in its list | `settings.rs::add_token`, `config.rs::add_token`, `settings.test.mjs` |

**SOL sent early.** Anyone can send SOL to the vault, sleeve or token-account
address before `open`, or create the token account, which is a
predictable address. None of this blocks opening. It only lowers the rent
the deposit address pays, and never counts towards `X`. A token account that
already exists is used only if it is the sleeve's associated account, native,
initialised and not frozen, and has no delegate or close authority
(`check_wsol_account`). SOL left at the vault or sleeve address stays there:
`wrap_sol` or `sweep_sol` handles the sleeve's, and `sweep_sol` the vault
account's during an exit.

**Calls.** Both openings call the associated-token program. The receipt path signs for the deposit address and the wallet path uses the wallet signer. The associated-token program creates the token account and charges its payer. Both openings check that the payer lost at most
the token account's rent shortfall and that every lamport taken landed in
sleeve 0's wrapped-SOL account. All of the deposit address's other payments
are System `Transfer`s. The new instructions never change lamports directly,
because the runtime refuses such a change before a call that leaves the
account out.

**Known limits, please consider them:**

- **Money can get stuck.** There is no refund and no way to reject a
  creator. If the helper never opens a vault, the passkey is lost before
  confirmation, or the creator is wrong, what was sent stays where it is.
- A thief with only the refund key can do nothing before confirmation.
  After it, they can close the vault at once and for good, which stops
  trading. The money still goes only to the creator.
- `wrap_sol` can still move stray SOL at the sleeve address into the
  sleeve's own wrapped-SOL account before confirmation. Nothing leaves the
  vault.
- Tokens sent to the deposit address or the vault's address stay there
  until the creator is confirmed. Then `sweep_stray` pays them to the
  creator. A token the token program will not move (a transfer hook,
  non-transferable) stays where it is, and an account holding withheld
  transfer fees cannot be closed (sweep it again without closing). As in
  `sweep`, the creator's token account is checked only when tokens move: a
  call that only closes an account, or unwraps wrapped SOL, accepts any
  address in that slot and writes nothing there.
- The program counts the deposit address's balance, not a single transfer,
  and cannot see history. The first-sender rule is the helper's job.
- A setup that keeps the shape rules can still break another configuration
  rule, such as a delay out of range or a cap above the ceiling. The client
  does not check those when it encodes a setup. `open` refuses it, and its
  deposit is stuck.
- A setup whose passkey names a page address that no browser produces can
  still open, because the setup holds only hashes. `confirm_creator` then
  always fails, so the vault can never be turned on and its money is stuck.
  Only the kit's setup rules prevent this. It is an accepted limit.
- The vault account's rent is never returned: vault accounts are never
  closed. For 2,272 bytes at mainnet's rate on 2026-12-01 that is
  (2,272 + 128) × 5,080 = 12,192,000 lamports. Rent can change.
- With one passkey, `config.rs::check_way_out` and `apply_starting_config`
  can never see two page addresses. That branch is left on purpose; the
  refund key is what meets the rule.

## What the program promises

The seven promises, verbatim from the design, with where each is enforced and
the tests that attack it. The design was written for vaults whose settings
could change. Where this version is stricter, a "This version" line says
so. Test files are in `test/` (LiteSVM, the real
secp256r1 precompile and token programs), `unit-tests/` (host), `test/validator/`
and `test/fork/`. Test names carry tags: `[P1]`..`[P7]` the promises.

1. **Destinations.** Tokens leave a vault only in two ways: to a destination the owner's passkey enrolled, or as the input of a swap the owner's passkey approved. A new destination takes effect only after the vault's delay.
   - Both `confirm_creator` and `wallet_open` enroll the creator as the sole destination. The destination set is then fixed for the life of the vault.
   - Enforced: the only signed token transfers are in `cpi.rs`, called from `ix/swap.rs::begin_swap` (to the enrolled executor's account, exactly the approved input), `ix/transfer.rs::withdraw` (to the associated account of an enrolled destination), `ix/exit.rs::sweep` / `sweep_sol` (to the exit destination) and `ix/stray.rs::sweep_stray` (from the deposit address or vault address, to the confirmed creator's associated account). Both openings reach `add_destination` through the same passkey activation checks. Starting configuration checks require zero destinations.
   - Attacked: `exit.test.mjs` "[P1] withdraw…", "[I7] withdraw refuses…", "[P6] sweep checks…"; `open.test.mjs` "confirmation adds only the source wallet", "before confirmation nothing can leave"; `route-program-attacks.test.mjs` "[C1][INV1] ATTACK (a)…"; `accounts.test.mjs` (every substituted destination); `stray.test.mjs` (sleeve accounts, other vaults' accounts, every wrong destination, before confirmation).

2. **Approval.** Every swap was approved by an enrolled passkey, for that exact proposal, on that passkey's enrolled page address. The first passkeys are the ones the starting configuration names (by hashes of page address and key), each enrolled only by its own signature over the configuration's hash (`activate`); any later passkey takes effect only after the delay. Which keys the configuration names is whatever the setup page wrote: the owner checks that (setup procedure below), the program cannot.
   - This version: the setup names one passkey. `confirm_creator` enrols it only with its own signature over the setup's hash and the creator (message kind 11). Wallet opening uses the same activation with kind 14 and the transaction signer. No passkey can be added later. What the owner must check is under "What confirmation proves" below.
   - Enforced: `passkey.rs::verify` / `verify_by` / `check_signature` (precompile directly before, fixed layout, enrolled key, rpIdHash, UP and UV flags, clientDataJSON hash) and `webauthn.rs::check_client_data` (type, exact challenge, exact origin, `crossOrigin` false or absent, no `topOrigin`); `ix/proposal.rs::approve` signs `Proposal::signed_bytes`; `ix/open.rs::confirm_creator` enrols the passkey only on the page address its slot names (`config.rs::slot_commitment`, `open.rs::enrol_starting_passkey`; the vault is inactive until then); page addresses must be canonical and the relying-party id must be the page address's host (`config.rs::check_origin`, `check_passkey`); one proposal per vault (`ix/proposal.rs::slot_free`).
   - Attacked: `webauthn.test.mjs` (all); `open.test.mjs` "confirm_creator enrols the passkey…", "a confirmation cannot be sent as another instruction…", "no passkey can be enrolled early…"; `proposal.test.mjs` "[P2][approval-page iii]…", "[P2][BC-flag] one proposal per vault…"; `unit-tests/webauthn_tests.rs`, `unit-tests/webauthn_fuzz.rs`.

3. **Swap bounds.** A swap takes exactly the approved input and returns at least the approved minimum to the same sleeve, or the whole transaction is cancelled.
   - Enforced: `ix/swap.rs::begin_swap` (transfers exactly `amount`; checks the sleeve's associated accounts have no delegate and no close authority; requires `finish_swap` next) and `finish_swap` (input fell by exactly `amount`, output rose by at least `min_out`).
   - Attacked: `swap.test.mjs` "[P3]…" (exact input, one unit short, extra deposit into the input, output elsewhere), `route-program-attacks.test.mjs` "[C1]…".

4. **No reuse.** An approval is tied to one program, one vault and one action. It cannot be replayed, moved, or used after its window closes. It is tied to one network only through the deployment contract: each network has its own program id, pinned in the client (see "Network binding" below); the program itself cannot tell networks apart.
   - Enforced: `message.rs::challenge` (domain, network label, program id, vault, kind, action counter, expiry, payload); `passkey.rs::verify` spends the counter; `check_expiry`; `ix/proposal.rs` approve-by at most 30 minutes; `ix/swap.rs` the execution window.
   - Attacked: `proposal.test.mjs` "[P4][I5][M7]…", "[I2][INV4][BC-Q11]…"; `webauthn.test.mjs` "[P4] passkey messages expire…"; `create.test.mjs` "[P4] an expired activation…" (on a confirmation); `open.test.mjs` "a captured confirmation is worthless…"; `swap.test.mjs` "[P4][BC-P4]…"; `exit.test.mjs` replay in "[P1]…".

5. **Caps.** For each sleeve, the reserve asset spent on buys is capped per trade and per rolling 24 hours. Sells are limited to what the sleeve holds. Caps are in units of the sleeve's reserve asset.
   - This version: one sleeve, and its caps never change after opening.
   - Enforced: `ix/swap.rs::begin_swap` (per-trade cap; `window.rs::Window::try_spend`, 25 hourly buckets, so no 24-hour period ever exceeds the cap); `config.rs::check_caps` with `limits.rs::RESERVES` (ceilings per reserve) when the vault opens. The reserve's ceiling also bounds actual spending in any 24 hours (`Vault::reserve_windows`, checked in `begin_swap`). **Stricter than the promise** (design flaw found in the build, see below): `position.rs` lets a sleeve sell only units it bought and still holds (at most 8 positions); one sell may take at most the per-trade cap's worth of what those units cost, and sells count (at purchase cost) in a separate rolling 24-hour sell window of the day cap's size. The bound is in purchase cost, not current value: a token that rose 10× loses 10 caps of value in one bad sell.
   - Attacked: `swap.test.mjs` "[P5][INV5][I3][M2]…" (midnight), "[P5] sells are limited…", "all 8 listed tokens can be held at once"; `sell-cost-cap.test.mjs`; `settings.test.mjs` "[BOTH]…"; `create.test.mjs` "[BC-Q2]…" (ceilings); `unit-tests/window_tests.rs` and `position_tests.rs` (property tests, and `a_full_sleeve_writes_nothing_past_its_last_position`), `position_properties.rs` (`a_ninth_position_is_refused`).

6. **Exit.** From the first activation on, with a working passkey and page, or the recovery key, the owner can start an exit without the proposer, the executor or the desk, and every token account that can be transferred with a plain checked transfer is sent to an enrolled destination.
   - This version: the promise begins when the passkey confirms the creator. From then on the passkey can `exit`, and the creator or the refund key can call `close_to_source`; each takes effect at once and pays only the creator. Funds sent before confirmation cannot be moved by anyone until it happens, and if it never does, they stay for good. If the source wallet is lost, sweeps still succeed but pay a wallet the owner cannot spend from.
   - Narrowed wording: tokens whose transfer needs extra accounts (Token-2022 transfer hooks) are refused on entry and cannot be swept; such an account, like a frozen or paused one, fails only its own sweep and never blocks the rest.
   - Enforced: `ix/exit.rs` (`exit`, `close_to_source`, `sweep`, `sweep_sol`), `state.rs::Vault::begin_exit`, `config.rs::check_way_out` (checked at confirmation: a proven passkey, a destination and a refund key).
   - Attacked: `exit.test.mjs` (desk gone; frozen, paused and hook-mint accounts fail alone; raised transfer fee; stray accounts; SOL); `open.test.mjs` "close_to_source works for both keys", "close_to_source refuses everything else", "the exit can still be switched"; `settings.test.mjs` "[BC-Q1][DP]…".

7. **Locked.** Once the program is made final, nobody can change it. The page checks this on-chain and warns when it is not yet true.
   - Enforced by the runtime (upgrade authority `None`); the client library reads it: `packages/vault-client/src/index.js::programUpgradeState`.
   - Attacked: `test/validator/validator.test.mjs` "[P7]…" (deploys, checks not final, makes final, checks final, a redeploy fails).

### Wallet opening review

Tag 29 spends from a transaction signer. The vault address commits to the
unchanged setup, and the kind-14 payload binds that hash and signer. The
dispatcher requires top-level execution. `wallet_transaction` walks every
instruction and permits only the current opening, its immediately preceding
secp256r1 verification and Compute Budget instructions. `activate` checks
the signature, starting slot and way out, then saves the sole destination.
The wallet pays the rent shortfalls and fixed allocations. The transaction
can fail after a transfer CPI. The local regression checks that all account
changes roll back and only the network fee is charged. The wallet, agent,
cycles recipient, intake, vault and wrapped account are checked independently.
See [wallet opening tests](test/wallet-opening.test.mjs).

### What confirmation proves

`open` writes the setup's configuration. The helper signs and pays, and the
wallet it names is stored as `creator_wallet`, with no powers until it is
confirmed. The configuration names its one passkey only by
`slot_commitment`: SHA-256 of (SHA-256 of its page address, SHA-256 of its
wire bytes). `confirm_creator` enrols that passkey once its page address and
bytes match, checks that the page address is canonical and that the
relying-party id is its host, and checks the way-out rule on the proven
passkey. The passkey signs the setup's hash and the creator wallet, so one
signature covers both. Signing a hash keeps the transaction small, whatever
the browser data (sizes below).

What it proves: the passkey the setup names signed this setup and this
creator, on the page address the setup names. It proves nothing about
whose passkey that is, or whose wallet the creator is. The kit builds the
setup from the enrolment code that the owner's own setup page shows, and
the page shows the whole creator address before the owner signs. A
dishonest kit or page could name its own passkey, or show a false creator;
the owner's checks are in `docs/ARCHITECTURE.md` ("What must be trusted").

### Where a vault lives

A vault's address is derived from the setup's hash (`["vault", setup
hash]`), and the setup holds the configuration, the agent fee and a random
salt. A vault at a given address can therefore only ever hold that setup.
Either opening path can create it once. A vault account is never
closed, so an address once used is taken for good.

### Network binding: one program id per network

The program cannot read which network it runs on: the vault stores the
label (a genesis hash) its setup names, and every passkey message includes
it. If the same program id and helper key were used on two networks, the
same setup could be opened on both, with the same label. With the same
action counter, a passkey message signed for one would then be valid on the
other. This is **not** harmless. Funds still go only to the creator, but
an exit or a lock down signed on a test deployment would also be valid on
the matching production vault, and both end trading there for good; any
other action is replayed as signed.

What removes it: the program is deployed under a different program id on
each network, and every message names the program id. The client pins each
id to its network (`DEPLOYMENTS` in `packages/vault-client/src/index.js`,
placeholders until deployment) and `actionChallenge` refuses to build a
challenge for an id that is not pinned, or when the endpoint's genesis hash
is not the pinned one, or not the vault's label. The page and the desk use
that table. The remaining trust: a page or desk that skips the client, or a
deployment that reuses a program id across networks, reopens the replay.

### Who can cancel or end what

| Pending thing | Passkey | Refund key | Proposer | Anyone |
|---|---|---|---|---|
| Deposit before opening | no for receipt deposits (`wallet_open`, tag 29, takes the funding wallet and passkey directly without using the deposit address) | no | no | helper only (`open`, once deposit `>= X`) |
| Unconfirmed vault | the setup's passkey (`confirm_creator` enrols it and activates the vault; there is no reject) | no | no | no |
| Confirmed vault | `exit` to the creator at once | `close_to_source` at once (the creator can too); nothing can cancel it | no | no |
| Proposal | via lock down, and `exit` clears it | via `close_to_source` | yes (`cancel_proposal`) | it expires |
| Trading (lock down, for good; refused until the creator is confirmed) | yes (`lock_down`) | no | no | no |
| Exit in effect | no (a passkey may switch it, but the creator is the only destination) | no | no | no |
| Lock down in effect | no | no | no | no |

`exit` and `close_to_source` also clear the proposal (`state.rs::begin_exit`).

### A thief holding only the refund key

Before confirmation, the refund key can do nothing. After it, it can only
call `close_to_source`: the vault closes at once and for good, which stops
trading, and the sweeps pay only the confirmed creator. Worst case: a
forced close. No funds leave except to the creator.

### Design flaw found during the build (now covered)

The design says a dishonest page plus a compromised agent lose "one trade at
the per-trade cap". Caps counted only buys, and sells were limited only by
what the sleeve holds, so one approved sell with a worthless minimum could
take any holding (100 SOL in a USDC-reserve treasury was sold for one
micro-USDC in a test). Fix: positions (`position.rs`). Reviewers: please check
that nothing else lets a sleeve's holdings leave through a swap beyond this.

## Bug classes to check deliberately

- **State a consequence depends on.** Starting an exit signs "no exit in
  effect"; switching one signs the current and the new destination. Any
  other consequence a page shows from unsigned state is only as honest as
  the page and its RPC.
- **Amounts in signed messages.** Every amount a passkey signs comes with
  its unit signed too: proposals carry both mints and their decimals;
  withdraw carries the mint and its decimals (checked against the mint).
  Starting and switching an exit are different message kinds.
- **Signer checks.** Proposer, executor, creator and refund key are compared
  with the vault's stored keys *and* required to sign
  (`common.rs::require_signer`); `open` requires the helper's signature.
  Passkey actions have no Solana signer: their authority is the secp256r1
  instruction directly before them. Check that every passkey instruction
  calls `passkey::verify` (or `verify_by` for `confirm_creator`, which
  enrols the passkey it checks) before changing anything, and that every passkey message
  binds its kind and the action counter (`message.rs`).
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
  sequence number; every message names the vault address, and
  `confirm_creator` signs the setup's hash, which the address is derived
  from. A captured passkey
  message is useless after any later passkey action, after its expiry, and on
  any other vault or program; on another network only through the
  one-program-id-per-network contract (see "Network binding").
- **Account layout.** The vault account is one `#[repr(C)]` struct
  (`state.rs`), 2,272 bytes. The client (`layout.js` `OFFSETS`), the kit and
  the Internet Computer helper read it at fixed offsets, so check that they
  agree with the struct (`unit-tests/layout_tests.rs`, and each part's
  tests). A full position list or spending window must not write into the
  next field.
- **Runtime lamport rules.** `sweep_sol` moves the vault account's excess
  lamports directly, after its CPI (the runtime refuses a direct lamport
  change before a CPI that does not include the account).

## Transaction sizes and page addresses

Every transaction must fit 1,232 bytes. `open` carries the whole setup, but
no page address and no signature: the passkey is in it only as two hashes,
so its size changes only with the number of listed tokens, and with a
durable nonce. The confirmation carries one passkey (a fixed 162 bytes) and
its browser data, so it fits for every allowed page address (up to 96
characters), Chrome's random extra field included (`test/size-by-origin-and-tokens.mjs`
and `test/size-by-origin.mjs` print the sizes).

`open`, sent by the helper as the only signer and fee payer, measured by
`test/measure.mjs` (each row is the highest of 25 setups). The
durable-nonce rows include the advance instruction, which comes first.
`open` needs no compute-budget instruction: it stays well below the default
200,000-unit limit.

| `open` | Bytes |
|---|---|
| 1 listed token, recent blockhash | 886 |
| 1 listed token, durable nonce | 960 |
| 8 listed tokens, recent blockhash | 1,110 |
| 8 listed tokens, durable nonce | 1,184 |
| 8 listed tokens, durable nonce, compute-unit price | 1,228 |

The cycles recipient, `open`'s 11th account, added 33 bytes to every row.
In six runs of `measure.mjs` on this version, the highest compute use of
any `open` row was 79,672 units, against the default limit of 200,000. That
is an observation, not a proven maximum: it changes with how many bumps
each derived address needs, in steps of 1,500 units.
`test/results/measurements.json` holds one run, and `docs/STATUS.md` has
the before-and-after table.

Eight tokens with a durable nonce leave room for a compute-unit price
(1,228 bytes) or a compute-unit limit (1,224 bytes), but not both (1,236
bytes). `open.test.mjs` checks all three. `close_to_source` is 302 bytes and
1,821 compute units with a separate fee payer.

`sweep_stray`, with a separate fee payer, is 405 bytes from the deposit
address and 373 from the vault's address (which is then the vault account
too). From the deposit address the program finds that address's bump again,
about 1,500 units for each try, so its compute use varies most: the highest
seen in six runs of 25 setups each was 22,745 units (transfer and close),
against the default limit of 200,000.

| Confirmation (`confirm_creator`) | Bytes |
|---|---|
| short page address (`https://vault.example`) | 761 |
| 82-character page address, without Chrome's extra field | 822 |
| 82-character page address, with it (about one approval in five) | 931 |
| 96-character page address, with Chrome's extra field | 945 |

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

Tested: `unit-tests/client_data_variants.rs` (this table),
`unit-tests/webauthn_tests.rs`, `unit-tests/webauthn_fuzz.rs`. Not yet seen:
iOS Safari, Firefox and password-manager output on real devices. A client
that rejects here cannot approve on that page; once the vault is on, the
refund key can still close it to the source wallet.

## Out of scope

- The approval page and the desk (proposer and executor software).
- Real phone passkeys, Safari and Firefox output (only Chromium fixtures).
- Transfer-hook tokens (refused on entry; they cannot be swept, see promise 6, or moved by `sweep_stray`).
- Pools whose prices are kept fresh off-chain (could not run on a fork).
- Fees, priority fees and transaction landing on mainnet.
- Reproducible build verification before making the program final.
- The economics of the hard ceilings (placeholders in `limits.rs`).

## Prompts for a reviewing agent

Use the first. If an agent's provider refuses it as a possible security
risk, use the second, which asks for the same work in the words of what it
is: a pre-deployment correctness review of this project's own program.

> You are reviewing a Solana program meant to be locked (no upgrade authority)
> and to hold real funds one day. It is in `programs/vault/` (Rust, Pinocchio, about 2,300 lines).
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
> `programs/vault/` (Rust, Pinocchio, about 2,300 lines), before we lock it
> (remove its upgrade authority). `programs/vault/REVIEW_GUIDE.md` states seven guarantees it must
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

