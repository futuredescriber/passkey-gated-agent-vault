# Review guide

This program is meant to be locked (its upgrade authority removed) once
reviewed. It is small on purpose: **3,968 lines of Rust** (1,681 in `src/`, 2,287
in the `core/` crate: the account layout, plain-data rules, account checks, and passkey byte checks) without comments, blank lines or tests, one account type, no framework macros, zero compile-time key
configuration, and every account an instruction takes is checked in the
instruction's own handler. Please try to break it. AI reviews have been
through earlier revisions and found issues that were fixed, but they are not a
human security audit. Their attack tests are in
`test/origins-positions-stranded-sol.test.mjs`,
`test/wsol-sync-and-destinations.test.mjs`,
`test/route-program-attacks.test.mjs`, and `test/wallet-opening.test.mjs`.

Start with `src/lib.rs` (dispatch of all 22 instructions and the
top-level-only rule), then `core/src/state.rs` (the 4,628-byte vault account's
layout) and `src/state.rs` (loading it),
`src/ix/open.rs` (`wallet_open` and `sweep_in`), `src/passkey.rs` and
`src/webauthn.rs` (passkey checks), and `src/ix/swap.rs` (the swap). Hard
limits are in `src/limits.rs`, except the window's bucket size and count
(`core/src/spend_window.rs`, re-exported from `limits.rs`); error numbers in
`src/error.rs`. There are two `unsafe` blocks: the vault account cast
(`state.rs::vault_from_bytes_mut`) and the stack-height syscall (`lib.rs`).
Build profile: `opt-level = 2`, fat LTO, overflow checks on.

## How a vault is made

`ix/open.rs::wallet_open` (tag 29) is the only way to create a vault. The
funding wallet signs the transaction and funds `amount >= X`, while the
setup's passkey signs a kind-14 assertion at counter 0 binding the 32-byte
setup hash and the funding wallet's 32-byte address. The vault is created,
funded, confirmed, and activated atomically in one transaction: `Vault::opened`,
`Vault::creator_confirmed`, and `Vault::active` are all set to 1 together, and
there is no unconfirmed state.

Every vault has one passkey, one destination (the funding wallet), and one to
four sleeves ([sleeves design](../../docs/SLEEVES.md)): sleeve 0, the treasury
(wrapped-SOL reserve, never trades), and trading sleeves (wrapped-SOL or USDC
reserve), each with up to 8 listed tokens and 8 held positions. Each sleeve's creation-time
mode is `strict = 1` (its starting list is fixed), `strict = 2` (expandable: the
passkey may change the list with `add_token`, tag 28, and `remove_token`, tag
34, which sign the sleeve number) or `strict = 0` (no list: it trades any mint
that passes `read_mint`). Value moves between sleeves only by an approved move
(`record_proposal` kind 3, `execute_move` tag 30). One approval can cover a
list of up to eight sales (tags 31 to 33). The account is 4,628 bytes.
Earlier instructions (`create_vault`, settings changes, recovery exits, the
first move between sleeves (tag 6, kind 2), helper `open` tag 21, `refund` tag 22,
`confirm_creator` tag 24, `reject_creator` tag 25) and their message kinds
were removed and are never reused (`lib.rs`, `message.rs`).

| Rule | Enforced in |
|---|---|
| Top-level execution only (`stack_height() == 1`); CPI calls are rejected | `lib.rs::process_instruction`, `ix/open.rs::wallet_transaction` |
| Only `wallet_open`, its immediately preceding zero-meta `secp256r1` precompile instruction, and allowlisted siblings (`ComputeBudget`, `Lighthouse`, `SPL Memo v2`) may appear in the opening transaction | `ix/open.rs::wallet_transaction` |
| Each setup opens at most once; vault accounts are never closed | `ix/open.rs::require_not_created` |
| A setup has `fee[7] == TAG_WALLET_OPEN (29)`, nonzero salt, `agent_fee` in `[MIN_AGENT_FEE, AGENT_FEE_CAP]`, one passkey slot, zero starting destinations, one to four sleeves, each mode 0 (no list, so no starter token), 1 or 2, sleeve 0 the treasury (wrapped SOL, zero caps, mode 1, no token; `is_treasury`) and the others on wrapped SOL or USDC, one agent key (`proposer == executor != 0`), and a distinct refund key (`recovery`) | `core/src/opening.rs::read_setup`, `check_setup_shape`, `apply_starting_config` |
| Each sleeve's reserve travels as a one-byte code (0 wrapped SOL, 1 USDC, else `BadConfig`) and is written back before hashing; starter mint accounts (0..8 per sleeve, sleeve by sleeve) are non-zero, not that sleeve's reserve, deduplicated within the sleeve, and validated by `token::read_mint` before reconstructing the full setup and hashing `setup_hash` | `ix/open.rs::wallet_open`, `token.rs::read_mint` |
| Only a 4,628-byte account with the vault tag at its derived address loads as a vault; 6,300-byte, 5,593-byte, 2,272-byte and 7,062-byte accounts from earlier versions are refused | `state.rs::load_vault`, `ix/open.rs::require_not_created` |
| `amount >= X`, `amount > costs` (vault rent shortfall + wSOL ATA rent shortfall + `agent_fee`), and the ATA CPI charges the wallet at most the ATA rent shortfall with every charged lamport landing in `wsol` | `ix/open.rs::wallet_open` |
| Funding wallet (`creator_wallet`) cannot be zero (System Program), `intake`, `vault`, `sleeve`, `recovery` (refund key), or `proposer` (agent) | `core/src/opening.rs::initialize`, `check_creator` |
| Kind-14 assertion binds `setup_hash || creator_wallet` at counter 0, verifies canonical origin and `rpIdHash`, enrolls the matching passkey slot, adds `creator_wallet` as sole destination, checks way-out, and activates the vault | `core/src/opening.rs::activate`, `enrol_starting_passkey`, `passkey.rs::verify_by` |
| `close_to_source` (tag 26) works only on a confirmed vault not already exiting, only for `creator_wallet` or `recovery` (refund key), and always exits to `creator_wallet` | `ix/exit.rs::close_to_source` |
| The refund key has no other power: no other instruction accepts it as a signer | `ix/exit.rs::close_to_source` |
| `sweep_in` (tag 23) moves only the `intake` PDA's SOL into its own vault's sleeve 0 wSOL account, and never inside a swap | `ix/open.rs::sweep_in`, `core/src/sweep.rs::check_sweep_in`, `ix/swap.rs::require_finish_next` |
| `sweep_stray` (tag 27, anyone) moves the full balance of a token account owned by `intake` or `vault` only to `creator_wallet`'s ATA (and unwraps classic wSOL or closes only to `creator_wallet`); never touches sleeve accounts, vault data, or `intake` SOL | `ix/stray.rs::sweep_stray`, `core/src/sweep.rs` (`check_stray`, `check_stray_account`, `plan`), `token.rs::check_destination_account` |
| List mode, the maximum daily limits, passkey, and payout wallet stay fixed after opening; only a mode-2 sleeve accepts passkey-signed `add_token` (tag 28, kind 13, payload mint and sleeve) on an active vault with a free slot | `ix/settings.rs::add_token`, `core/src/listing.rs` |
| `remove_token` (tag 34, kind 16, payload mint and sleeve) works only under the same mode and state, only while the sleeve holds no bought units of the mint, and never under an approval to trade it there that is still in time; it clears any other proposal or sale list that trades it there, so no approval outlives its token's listing | `ix/settings.rs::remove_token`, `core/src/listing.rs::check_remove_token` |
| A move is recorded only by the agent key, between two different opened sleeves, of one mint that is wrapped SOL or USDC, minimum 0; the passkey approves its signed bytes (kind, from, to, mints, amount); `execute_move` (anyone) runs it once inside the execution window, unless locked down or exiting, from the approved sleeve's associated token account to the other's, retiring moved units from the source's positions | `core/src/proposal.rs::check_move`, `core/src/moves.rs`, `ix/transfer.rs::execute_move` |
| The treasury never trades: a swap proposal in sleeve 0 is refused when it is recorded, the only place a swap's sleeve is chosen; an opened treasury has a fixed empty list, so `add_token` and `remove_token` never apply to it | `core/src/proposal.rs::check_swap`, `core/src/opening.rs::is_treasury` |
| A move has no size limit and the daily limit does not count it; the passkey's approval of its exact terms is its only limit | `core/src/moves.rs` |
| `withdraw` pays only from the treasury (sleeve 0) | `ix/transfer.rs::withdraw` |
| A sale list is recorded only by the agent key, with one to eight entries, each a sale of a token that may be traded there out of a trading sleeve into that sleeve's reserve, with a minimum above zero; the passkey signs the count, times, base sequence number and all eight entry slots (kind 15) | `core/src/sales.rs::record`, `check_entry`, `core/src/state.rs::SaleList::signed_bytes`, `ix/sales.rs::approve_sales` |
| Each entry goes into the proposal slot at most once, approved at the list's own approval time, only inside the list's execution window, only into an empty slot, and only by the executor; it moves nothing by itself, and `begin_swap`/`finish_swap` apply every check they apply to a single proposal | `core/src/sales.rs::check_load`, `load` |
| A proposal and a list are never recorded over each other while one is live; `cancel_proposal`, `lock_down`, `exit` and `close_to_source` clear both | `core/src/proposal.rs::check_record`, `cancel`, `core/src/lock.rs`, `core/src/state.rs::Vault::begin_exit` |
| In any 24 hours, what all sleeves' buys spend in one reserve asset, less what sales bring back in it, stays within the vault's daily limit for that asset. Sales have no limit | `core/src/trade.rs`, `core/src/spend_window.rs` |
| `set_day_limit` (tag 35, kind 17, payload reserve mint, new limit and whether it is a raise) needs the passkey and an active vault that is not locked down or exiting. A limit at or below the one in force works at once, a higher one 24 hours later, none above the maximum fixed at the opening; refused if the signed direction is not the vault's own (`LimitDirection`), so a false reading cannot pass a raise off as a cut; any change replaces a raise that waits | `ix/settings.rs::set_day_limit`, `core/src/day_limit.rs` |

**SOL sent early.** Anyone can send SOL to the vault, sleeve, or wSOL ATA
address before `wallet_open`, or create the wSOL ATA beforehand. None of this
blocks opening: pre-funded lamports only reduce the rent shortfall paid by the
funding wallet, and never count toward `amount >= X`. A pre-existing wSOL ATA
is accepted only if it is sleeve 0's ATA, native, initialized, not frozen, and
has no delegate or close authority (`check_wsol_account`). SOL sent to the
`intake` address before opening is untouched by `wallet_open` and can be
wrapped afterward by `sweep_in` (or stays stuck if the vault is never opened).

**Calls and rollback.** `wallet_open` creates the vault account via System
CPI, creates the wSOL ATA via ATA CPI (bounding the lamport debit to the
rent shortfall and verifying the credit to `wsol`), then transfers `agent_fee`
and `amount - costs` via System transfers and calls `SyncNative`. If any
check or CPI fails—including insufficient wallet balance at the final
transfer—the Solana runtime rolls back every account change atomically and
only the network fee is charged (`test/wallet-opening.test.mjs`).

**Known limits, please consider them:**

- Plain SOL sent to `intake` before `wallet_open` is stuck if the vault is
  never opened.
- A thief with only the refund key can close the vault at once and for good
  (`close_to_source`), stopping trading. Funds still go only to the funding
  wallet.
- Non-SOL tokens sent to `intake` or `vault` can be moved to the funding
  wallet by `sweep_stray`, except tokens the token program refuses to move
  (transfer hook, non-transferable). An account holding withheld transfer fees
  cannot be closed (sweep with `close = 0`). As in `sweep`, the funding wallet's
  token account is checked only when tokens move: closing an empty account or
  unwrapping wSOL accepts any address in that slot and writes nothing there.
- The vault account's rent is never returned: vault accounts are never closed.
  For 4,628 bytes at mainnet's rate on 2026-12-01 that is
  (4,628 + 128) × 5,080 = 24,160,480 lamports. Rent can change.
- With one passkey, `core/src/opening.rs::check_way_out` and `apply_starting_config` can
  never see two page addresses. That branch is left on purpose; the refund key
  is what meets the rule.

## What the program promises

The seven promises, with where each is enforced and the tests that attack it.
Test files are in `test/` (LiteSVM, the real secp256r1 precompile, and real
token programs), `unit-tests/` (host), `test/validator/`, and `test/fork/`.

1. **Destinations.** Tokens leave a vault only in two ways: to the funding
   wallet enrolled at opening, or as the input of a swap the owner's passkey
   approved. An approved move goes to another sleeve of the same vault.
   - Enforced: the only signed token transfers are in `cpi.rs`, called from
     `ix/swap.rs::begin_swap` (to the enrolled executor's account, exactly the
     approved input), `ix/transfer.rs::withdraw` (to the sole destination's
     associated account), `ix/transfer.rs::execute_move` (to another sleeve's
     associated account), `ix/exit.rs::sweep` / `sweep_sol` (to the exit
     destination), and `ix/stray.rs::sweep_stray` (from `intake` or `vault` to
     the funding wallet's ATA). Starting configuration checks require zero
     destinations; `wallet_open` enrolls only the funding wallet via
     `activate` -> `add_destination`.
   - Attacked: `exit.test.mjs`, `open.test.mjs`, `wallet-opening.test.mjs`,
     `route-program-attacks.test.mjs`, `accounts.test.mjs`, `stray.test.mjs`.

2. **Approval.** Every swap, sale list, move, withdrawal, passkey exit,
   lockdown, and token addition or removal was approved by the enrolled passkey, for that exact payload, on
   that passkey's enrolled page origin.
   - Enforced: `passkey.rs::verify` / `verify_by` / `check_signature`
     (precompile directly before, fixed layout, enrolled key, `rpIdHash`, UP
     and UV flags, `clientDataJSON` hash) and `webauthn.rs::check_client_data`
     (type, exact challenge, exact origin, `crossOrigin` false or absent, no
     `topOrigin`); `ix/proposal.rs::approve` signs `Proposal::signed_bytes`;
     `ix/open.rs::wallet_open` / `activate` enrolls the passkey only when its
     canonical origin and key match `slot_commitment`; one proposal slot per
     vault (`core/src/proposal.rs::slot_free`).
   - Attacked: `webauthn.test.mjs`, `wallet-opening.test.mjs`,
     `open.test.mjs`, `proposal.test.mjs`, `unit-tests/webauthn_tests.rs`,
     `unit-tests/webauthn_fuzz.rs`.

3. **Swap bounds.** A swap takes exactly the approved input and returns at
   least the approved minimum to the same sleeve, or the whole transaction is
   cancelled.
   - Enforced: `ix/swap.rs::begin_swap` (transfers exactly `amount`; checks
     the sleeve's associated accounts have no delegate and no close authority;
     requires `finish_swap` next) and `finish_swap` (input fell by exactly
     `amount`, output rose by at least `min_out`).
   - Attacked: `swap.test.mjs`, `route-program-attacks.test.mjs`.

4. **No reuse.** An approval is tied to one program, one vault, and one
   action. It cannot be replayed, moved, or used after its window closes.
   Network binding relies on deploying a distinct program ID per network,
   pinned in the client (`DEPLOYMENTS`).
   - Enforced: `message.rs::challenge` (domain, network label, program ID,
     vault, kind, action counter, expiry, payload); `passkey.rs::verify`
     spends the counter; `check_expiry`; `ix/proposal.rs` approve-by at most
     30 minutes; `ix/swap.rs` the execution window.
   - Attacked: `proposal.test.mjs`, `webauthn.test.mjs`, `create.test.mjs`,
     `open.test.mjs`, `wallet-opening.test.mjs`, `swap.test.mjs`,
     `exit.test.mjs`.

5. **Daily limit.** For each reserve asset, buys less sale proceeds over all
   sleeves stay within one limit in any rolling 24 hours. The owner chooses the
   limit and its maximum at the opening; nothing changes the maximum, and
   only the passkey changes the limit. Sales are limited to units the sleeve
   bought and still holds (at most 8 positions), and by nothing else.
   - Enforced: `core/src/trade.rs` (a buy is charged when it begins, a sale
     credited when it finishes, never below zero) with
     `spend_window.rs`, 25 hourly buckets in `Vault::reserve_windows`;
     `core/src/day_limit.rs`; `core/src/opening.rs::read_day_limit`; and `position.rs`.
   - Left open, by the owner's decision: no limit on one trade, so one approved
     buy can use a whole day's limit; and none on sales, so a sale approved
     with a bad minimum can lose all that the position is worth.
   - The limit counts buys *with* a reserve asset, not all of it that leaves. A USDC
     sleeve can hold SOL it bought, and selling that SOL is a sale.
   - Attacked: `day-limit.test.mjs`, `swap.test.mjs`, `bought-units.test.mjs`, `settings.test.mjs`,
     `create.test.mjs`, `unit-tests/window_tests.rs`,
     `unit-tests/position_tests.rs`, `unit-tests/position_properties.rs`.

6. **Exit.** From opening onward, the passkey (`exit`), the source wallet, or
   the refund key (`close_to_source`) can start an immediate, irreversible
   exit to the source wallet without the agent, and anyone can sweep every
   transferable token account and SOL balance to the source wallet.
   - Narrowed wording: tokens whose transfer requires extra accounts
     (Token-2022 transfer hooks) are refused on entry and cannot be swept;
     frozen, paused, or hook accounts fail only their own sweep and never
     block the rest.
   - Enforced: `ix/exit.rs` (`exit`, `close_to_source`, `sweep`, `sweep_sol`),
     `core/src/exit.rs`, `core/src/sweep.rs`, `core/src/state.rs::Vault::begin_exit`, `core/src/opening.rs::check_way_out`.
   - Attacked: `exit.test.mjs`, `open.test.mjs`, `wallet-opening.test.mjs`,
     `settings.test.mjs`.

7. **Locked.** Once the program's upgrade authority is set to `None`, nobody
   can change it. The pages check this on-chain and warn when not final.
   - Enforced by the runtime; read by `packages/vault-client/src/index.js::programUpgradeState`.
   - Attacked: `test/validator/validator.test.mjs`.

### Network binding: one program ID per network

The program cannot read which network it runs on: the vault stores the genesis
hash label its setup names, and every passkey message includes it. Deploying
the same program ID on two networks would allow cross-network replay of a
passkey message if the same setup were opened on both. Deploy under a distinct
program ID per network and pin each ID to its genesis hash in `DEPLOYMENTS`
and `site/config.js`; `actionChallenge` refuses unpinned IDs or mismatched
genesis hashes.

### Who can cancel or end what

| State / pending item | Passkey | Refund key | Source wallet | Proposer | Anyone |
|---|---|---|---|---|---|
| Before opening | signs kind-14 opening proof | no | signs `wallet_open` (tag 29) | no | no |
| Active vault | `withdraw`, `exit`, `lock_down`, `add_token` and `remove_token` (mode 2), `approve` (swap or move), `approve_sales` | `close_to_source` at once | `close_to_source` at once | `record_proposal` / `record_sales` / `load_sale` / `cancel_proposal` | `sweep_in`, `wrap_sol`, `sweep_stray`, `execute_move` (approved move) |
| Proposal or sale list | via `lock_down` or `exit`; via `remove_token` one that trades the removed token and has no approval in time | via `close_to_source` | via `close_to_source` | `cancel_proposal` | expires |
| Exit in effect | `withdraw`, `exit` (switch kind 10, sole destination stays source wallet) | no | no | no | `sweep`, `sweep_sol`, `sweep_in`, `sweep_stray`, `wrap_sol` |
| Lock down in effect (permanent) | `withdraw`, `exit` | `close_to_source` still works | `close_to_source` still works | no | `sweep_in`, `sweep_stray`, `wrap_sol` |

`exit` and `close_to_source` also clear any pending proposal and sale list
(`core/src/state.rs::Vault::begin_exit`).

### Accepted: a bad sale is not limited

One approved sale with a worthless minimum can lose everything the position
is worth, and one approval of a sale list covers eight sales. Earlier versions
limited sales by purchase cost; the owner removed that, so the approved
minimum is the only protection. Reviewers: please verify that nothing lets a
sleeve's holdings leave through a swap without such an approval.

## Bug classes to check deliberately

- **State a consequence depends on.** Starting an exit signs "no exit in
  effect"; switching one signs both destinations. Unsigned UI state is only as
  honest as the page and its RPC.
- **Amounts in signed messages.** Proposals sign both mints and their
  decimals; `withdraw` signs the mint and its decimals (checked against the
  mint).
- **Signer checks.** Proposer, executor, funding wallet (`creator_wallet`), and refund
  key are compared with the vault's stored keys *and* required to sign
  (`common.rs::require_signer`). Passkey actions verify the immediately
  preceding `secp256r1` precompile via `passkey::verify` (or `verify_by` in
  `wallet_open`).
- **Owner and derivation checks.** `state.rs::load_vault` checks writable,
  owner, length (4,628), tag, and re-derived PDA. Sleeve authorities are
  re-derived (`common.rs::sleeve_authority`). Token accounts and mints are
  checked in `token.rs`.
- **Account substitution.** Can any account be swapped for another vault's,
  another sleeve's, or a forged copy? See `test/accounts.test.mjs`.
- **Instruction introspection.** `ix/open.rs::wallet_transaction` (top-level,
  precompile at `current - 1` with zero metas, all other siblings strictly
  `ComputeBudget`, `Lighthouse`, or `SPL Memo v2`),
  `passkey.rs::check_signature` (precompile at `current - 1`, fixed offsets,
  all indexes `0xFFFF`), and `ix/swap.rs::require_finish_next` (next
  instruction of this program is `finish_swap` with the same three accounts).
- **Arithmetic.** `checked_*` where overflow is possible, `u128` in
  `core/src/position.rs`, and `overflow-checks = true` in the release profile.
- **Wrapped SOL.** `begin_swap` and `finish_swap` refuse unsynced wSOL
  accounts (`token.rs::require_synced`).
- **Token-account authorities.** The program never signs `Approve` or
  `SetAuthority`; the sleeves' associated accounts are refused if they
  have a delegate or close authority, wherever they are used except in sweeps. Token-2022 mints are restricted to an
  extension allowlist. Outgoing transfers check the destination account's
  current owner field.
- **Begin/finish sequencing.** `swap.open` is set only by `begin_swap` and
  cleared by `finish_swap`, with nothing of this program allowed between them.
- **Replay.** Action counter in every passkey message; proposal sequence
  numbers; vault address and program ID in every challenge; `wallet_open`
  binds `setup_hash || wallet` at counter 0.
- **Account layout.** Single `#[repr(C)]` struct (`core/src/state.rs`), 4,628 bytes,
  matched by `packages/vault-client/src/layout.js` (`OFFSETS`) and checked by
  `unit-tests/layout_tests.rs`.
- **Runtime lamport rules.** `sweep_sol` moves vault excess lamports directly
  only after its CPI; `wallet_open` uses System CPIs exclusively.

## Transaction sizes and compute measurements

Legacy and v0 transactions must fit in 1,232 bytes, v1 transactions in 4,096
(swaps use v1, see the README). `wallet_open` uses a v0
transaction with a per-setup address lookup table holding the 9 non-signer
fixed accounts and up to 8 starter mints per sleeve. Each sleeve's header
travels in 3 bytes (its reserve as a one-byte code).

Signed `wallet_open` wire sizes, the treasury and one trading sleeve holding
the starters (`node test/measure-wallet.mjs`):

| Starter tokens | Short legacy | Short v0 + ALT | 43-byte IC origin (v0 + ALT) | IC origin + Chrome extra field + two ComputeBudget ixs |
|---:|---:|---:|---:|---:|
| 1 | 1,162 | 888 | 910 | 1,071 |
| 2 | 1,195 | 890 | 912 | 1,073 |
| 5 | 1,294 | 896 | 918 | 1,079 |
| 8 | 1,393 | 902 | 924 | 1,085 |

With a treasury and three trading sleeves holding 8 different starter mints
each (24 mints), the last column is 1,123 bytes
(`test/wallet-opening.test.mjs`). Each further sleeve adds 3 bytes and each
further distinct mint 1.

Latest `npm run measure` snapshot (`test/results/measurements.json`, 28 rows,
`vault.so` = 113,064 bytes, vault account = 4,628 bytes). The vault it measures
has a treasury and one trading sleeve unless the note says otherwise:

| Instruction | Bytes | CU (LiteSVM) | Note |
|---|---:|---:|---|
| `wallet_open` (1 listed, v0 + ALT) | 888 | 52,493 | highest of 25 setups, short origin |
| `wallet_open` (8 listed, v0 + ALT) | 902 | 57,490 | highest of 25 setups, short origin |
| `wallet_open` (8 listed, v0 + ALT, Chrome + two budgets) | 1,063 | 52,647 | short origin, precompile + `wallet_open` + 2 budgets, one setup |
| `sweep_in` | 370 | 10,642 | |
| `close_to_source` | 302 | 1,802 | separate fee payer |
| `record_proposal` / `cancel_proposal` | 395 / 302 | 2,411 / 1,778 | |
| `approve` | 600 | 5,026 | precompile + `approve` |
| `sync + begin_swap + route + finish_swap` (buy / sell) | 529 | 16,818 / 17,000 | wSOL synced first |
| the same buy, three trading sleeves | 529 | 49,818 | highest of 25 setups |
| `approve + sync + begin + route + finish` (one tx) | 897 | 21,813 | |
| `record_proposal` / `approve` (move) | 363 / 600 | 2,292 / 5,040 | highest of 25 setups, three trading sleeves |
| `execute_move` (wSOL / USDC) | 403 | 28,076 / 22,073 | highest of 25 setups, three trading sleeves |
| `approve + execute_move` (one tx) | 803 | 33,106 | highest of 25 setups, three trading sleeves |
| `withdraw` (wSOL) | 805 | 16,003 | precompile + `withdraw` |
| `wrap_sol` / `lock_down` | 338 / 600 | 10,576 / 4,886 | |
| `exit` / `exit` (switch) | 632 | 5,040 / 5,047 | |
| `sweep` (token / wSOL) | 405 | 11,134 / 5,042 | |
| `sweep_sol` | 305 | 4,764 | |
| `sweep_stray` (intake token / vault token / intake wSOL) | 405 / 373 / 405 | 13,832 / 10,832 / 10,943 | highest of 25 setups |

Compute units vary in steps of ~1,500 per PDA bump search; rows not marked
"highest of 25 setups" come from one random setup and change between runs. All measured rows
stay well below the default 200,000 CU limit.

Relying-party IDs: the program requires a passkey's relying-party ID to be its
page address's host (`localhost` for `http://localhost[:port]`). A registrable
parent domain of the host is not supported in this version.

## The browser data the program accepts

`webauthn.rs::check_client_data` follows WebAuthn Level 3 section 5.8.1.2
limited verification against the fixed serialization (section 5.8.1.1):
`{"type":"webauthn.get","challenge":"…","origin":"…"` byte for byte, then
`,"crossOrigin":false` (or omitted for older clients), then `}` or further
members ending in `}` that contain no `"type"`, `"challenge"`, `"origin"`,
`"crossOrigin"`, `"topOrigin"`, or `\u` escapes.

| Variation | Result | Why |
|---|---|---|
| Chrome, Firefox, Edge desktop; Chromium fixtures | accepted | the fixed serialisation |
| no `crossOrigin` (older WebKit, Level 1 clients) | accepted | allowed by the check |
| Chrome's random extra member after `crossOrigin` | accepted | further members are tolerated |
| `androidPackageName` with no `crossOrigin` | accepted | further members are tolerated |
| `crossOrigin` after another member (`androidPackageName`, `tokenBinding`) | rejected | not the fixed serialisation |
| any other key order (old Firefox alphabetical, extensions building their own JSON) | rejected | not the fixed serialisation |
| whitespace, escaped slashes in the origin, a padded challenge, a trailing newline | rejected | not the fixed serialisation |
| `crossOrigin: true`, any `topOrigin` | rejected on purpose | approval made inside a cross-origin frame |
| an origin with a trailing slash, `:443`, upper case, a path | cannot be enrolled | enrolment requires the browser's serialised form |

Tested: `unit-tests/client_data_variants.rs`, `unit-tests/webauthn_tests.rs`,
`unit-tests/webauthn_fuzz.rs`, plus throwaway devnet runs with iOS Safari Face ID
(recorded in `docs/HISTORY.md`). Not yet tested on Android Chrome, Firefox, or
third-party password managers.

## Out of scope

- The approval/setup pages and trading-agent adapters.
- Android, Firefox, and third-party password manager fixtures (unit fixtures use Chromium).
- Transfer-hook tokens (refused on entry; cannot be swept).
- Pools whose prices are pushed off-chain (stale on forks).
- Fees, priority fees, and transaction landing on mainnet.
- Live Docker reproducible-build verification before locking.
- What daily limit and maximum suit an owner: the program takes any.

## Prompts for a reviewing agent

Use the first. If an agent's provider refuses it as a possible security risk,
use the second.

> You are reviewing a Solana program meant to be locked (no upgrade authority)
> and to hold real funds one day. It is in `programs/vault/` (Rust, Pinocchio, 3,968 lines).
> Read `programs/vault/REVIEW_GUIDE.md`, then all of `programs/vault/src/` and `programs/vault/core/src/` (note that `formal-extracted/Proofs/Blueprint.lean` and `formal-extracted/README.md#trust-boundary-and-assumptions` document which pure rules and passkey byte checks in `core/src/` are already machine-checked in Lean, so focus especially on the unproven `src/` wrappers, CPIs, `src/passkey.rs` / `src/webauthn.rs` glue, syscalls, and `unsafe` byte casts).
> Your goal is to find any way to move funds anywhere other than the enrolled
> funding wallet or the input of an approved swap; to open, approve, or execute
> anything without the owner's passkey; to make an approval do something
> other than what was signed, or work twice, or on another vault, network, or
> program; to piggyback unauthorized instructions onto `wallet_open`; to exceed
> the daily limit; or to leave funds stuck with no way out for the owner. Consider
> every instruction with every account substituted (another vault's, a forged
> copy, a token account with a delegate, a Token-2022 account), every ordering
> of instructions in a transaction, calls from other programs, arithmetic edge
> cases, and `clientDataJSON` a browser or malicious client could produce. For
> each finding, give the file and function, a concrete transaction that shows
> it, its impact, and a fix. Tests are in `programs/vault/test/` and
> `programs/vault/unit-tests/`; you may write new ones (`README.md` says how to
> run them). Do not report style.

> This is a pre-deployment correctness review of our own Solana program,
> `programs/vault/` (Rust, Pinocchio, 3,968 lines), before we lock it (remove
> its upgrade authority). `programs/vault/REVIEW_GUIDE.md` states seven
> guarantees it must uphold (destinations, approval, swap bounds, no reuse,
> daily limit, exit, locked). Read the guide, then all of `programs/vault/src/` and `core/src/` (`formal-extracted/Proofs/Blueprint.lean` and `formal-extracted/README.md#trust-boundary-and-assumptions` show what is already checked in Lean for `core/src/` including the passkey byte checks, so pay special attention to the unproven `src/` wrappers, CPIs, `src/passkey.rs` / `src/webauthn.rs` glue, syscalls, and `unsafe` casts). For
> each guarantee, check that the code upholds it in every case: every
> instruction, every account it may be given (including accounts that look
> valid but are not the expected ones), every order of instructions within a
> transaction, calls made from other programs, arithmetic limits, and the
> browser data (`clientDataJSON`) real browsers and clients produce. Report
> each place where the code does not uphold a guarantee: the guarantee, the
> file and function, the conditions under which it fails (a concrete
> transaction or sequence), the impact on the owner's funds, and a correction.
> The tests in `programs/vault/test/` and `programs/vault/unit-tests/` show
> what is already checked, and you may add tests (`README.md` says how to run
> them). Leave out style comments.
