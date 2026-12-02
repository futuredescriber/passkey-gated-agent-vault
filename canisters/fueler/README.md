# Fueler canister

An Internet Computer canister that sells the SOL in its tip jar for cycles,
in a Dutch auction with a floor set by the Exchange Rate Canister.

**An unaudited prototype.** It has been tested only locally, in PocketIC
(the canister, with mocked outside canisters) and LiteSVM (its transaction
bytes). Nothing here is deployed, and it must not hold real money.

## What it is and isn't

- **What it is:** a separate canister that controls one Solana address, the
  tip jar. When the tip jar holds enough SOL, it offers a lot of that SOL
  for cycles, at a price that starts at the Exchange Rate Canister's fair
  price and falls slowly towards a floor. Anyone (a "keeper") can buy a lot
  by paying cycles, and names the Solana address the SOL goes to. The Fueler
  then shares the cycles it has above its reserve with other canisters (the
  passkey page and the helper, in that order) and keeps the rest.
- **What it isn't:**
  - It has no power over vaults. It signs only two kinds of System Program
    message, both from its own keys: creating its nonce account, and
    `AdvanceNonceAccount` followed by one `Transfer` from the tip jar. There
    is no general signing call.
  - It has no admin calls. Only installation and upgrade settings change
    anything.
  - It isn't a keeper. No keeper bot is built, and nothing here buys lots.
  - It isn't connected to the vault yet. How the vault's contribution
    reaches the tip jar is separate work, and undecided (see
    [Cycles](../../docs/CYCLES.md)).

## What's unproven

Every test uses mocks of the outside canisters (`tests/mocks/`). None of
these has been checked against the real thing:

- **The SOL RPC canister's real behaviour:** its request and reply types
  were written from its public interface, never called. A mismatch could
  make calls fail, or hold a payout early.
- **The Exchange Rate Canister's symbols:** the Fueler asks for `SOL`
  (cryptocurrency) against `XDR` (fiat). Whether the real canister answers
  that pair, with enough sources, is unchecked.
- **The Cycles Ledger's replies:** the mock follows the order of the public
  source (dfinity/cycles-ledger at commit `11c6deb`: duplicate check, then
  allowance, then balance, then the burn), but the Fueler has never run
  against the real ledger.
- **Keeper interest:** whether anyone buys lots at a discount of at most 4%
  (the default).
- **Costs:** no cycle or SOL costs were measured on a real network.

## Interface (`fueler.did`)

There are no admin calls. Only installation settings (`Settings`) and
upgrade settings (`opt Settings`, where `null` keeps them) change anything.
The key name can't change on upgrade.

| Method | Kind | What it does |
|---|---|---|
| `tip_jar_address()`, `nonce_address()` | query | The two threshold Ed25519 addresses (`["tip-jar"]`, `["nonce"]`) |
| `health()` | query | Cycles, the floor, the tip jar's balance, the rate, the current lot, sold lots not yet paid, `needs_checking` (held reservations and payouts), and the nonce account's setup |
| `current_lot()` | query | The open or reserved lot, its price now and in an hour, and its floor |
| `lots(from, limit)` | query | Lots by id, at most 100 at a time, with each sale's payout and its signed attempts |
| `buy(lot_id, destination, max_cycles)` | update | Pays with attached cycles: exactly the price is accepted, and the rest goes back |
| `buy_with_cycles_ledger(lot_id, destination, max_cycles)` | update | Pays with `withdraw_from` on the Cycles Ledger, after the buyer's approval |

## The price and floor

- A lot is the tip jar's balance above `sol_reserve_lamports`, from
  `min_lot_lamports` up to `max_lot_lamports`. One lot is open at a time,
  and none opens while a sold lot is unpaid.
- **Fair price:** cycles per SOL from the Exchange Rate Canister's SOL/XDR
  rate (1T cycles = 1 XDR). The rate must be at most `rate_max_age_secs`
  old and have at least `min_rate_sources` sources for each asset. An open
  lot gets a new rate every `rate_refresh_secs`.
- **Price:** `fair × (1 − discount(t))`, where
  `discount(t) = max_discount × (1 − e^(−t/τ))` and `t` is the time since
  the lot opened. It is worked out in whole-number maths and rounded up to
  whole cycles. It starts at the fair price and only falls.
- **Floor:** `fair × (1 − max_discount)`, from the newest saved rate. The
  price never goes below it. `max_discount_bps` defaults to 400 (4%), and
  the settings refuse more than 2,000 (20%).
- Both ways to buy refuse if the saved rate is too old, so nothing sells at
  the floor of an old rate. A lot nobody buys expires after `lot_ttl_secs`
  and is offered again at a fresh rate, under a new lot number.

## Buying

Both ways check the lot and the price, and reserve or sell the lot, before
the first `await`, so two buyers can never both get one lot. The amount
comes from the lot, never from the caller. `destination` must be an
Ed25519 curve point, and can't be the tip jar, the nonce account, or a
built-in program or sysvar address.

1. **`buy`, with cycles attached:** in one message, the Fueler checks that
   the price is no more than `max_cycles` and no more than the attached
   cycles, accepts exactly the price, and records the lot as sold to
   `destination`. The rest of the attached cycles go back. A refusal accepts
   nothing.
2. **`buy_with_cycles_ledger`,** after the buyer has approved the Fueler on
   the Cycles Ledger: the lot is reserved to the caller, and the request
   (the amount, and a `created_at_time` the Fueler sets itself) is saved
   before `withdraw_from` is called.
   - `Ok`: sold.
   - A definite error: the reservation is released.
   - A request the Fueler couldn't send (for example, too few cycles for
     the call): released on the first attempt. On a retry it counts as no
     answer, since the earlier identical request may have withdrawn.
   - No answer (for example, a lost reply): the buyer gets `Pending`, the
     lot stays reserved, and the identical request is sent again on later
     ticks, within the ledger's 24-hour window.
   - **A retry that gets `Duplicate` holds the lot** (`Stuck`). `Duplicate`
     isn't proof of payment: the real ledger records the request before it
     deposits, so a first request that was refunded after a failed deposit
     also gives `Duplicate`. So do `TooOld` and `CreatedInFuture` on a
     retry. See "Held lots" below.

## The durable nonce

Payouts use a durable nonce, so a signed payout stays valid until it is
used, and retrying it can never pay twice.

- The nonce account belongs to the `["nonce"]` key, with the tip jar as its
  authority. It is created once, when the tip jar can pay its rent.
- Every payout starts with `AdvanceNonceAccount` and uses the nonce's
  current value as its blockhash. The Fueler signs at most one payout for
  each nonce value, and saves the signed bytes before sending them.
- Only the Fueler's own transactions can advance its nonce. If the nonce
  has moved and the payout's status is a finalized failure, that attempt
  failed and used the nonce, so the next attempt is signed with the new
  value. The timer below has the details.

## What the timer does

Every `tick_secs` (default 60 s), in this order:

1. Expires open lots, and resends saved Cycles Ledger requests.
2. **Payouts**, one at a time, oldest sale first. They continue below the
   cycles floor, since the sale has happened. A step runs every tick while
   the last one worked and the Fueler is above its cycles floor; after a
   step that failed, or below the floor, the next one waits `idle_poll_secs`,
   so payout work that keeps failing or never finishes can't spend the
   reserve one tick at a time.
   - It reads the nonce account's value (finalized, 2 of 3 providers).
   - With no attempt pending, it signs an `AdvanceNonceAccount` +
     `Transfer` from that value, **saves the signed bytes, then sends them**.
   - While the nonce hasn't moved, it sends only those saved bytes again.
     Each send is counted before it's made.
   - Once the nonce has moved, it looks up the signature's status, then,
     if none is found, again with `searchTransactionHistory`.
     - Finalized success: paid.
     - Finalized failure: the next attempt is signed with the new nonce
       value.
     - Nothing found: **held**, and never signed again.
   - After `payout_attempts` (default 3) failed attempts, the payout is
     held. It is also held if one attempt was sent 30 times
     (`MAX_SENDS_PER_ATTEMPT`, one send a tick) and the nonce never moved:
     a sent transaction that never lands, or a SOL RPC canister that never
     reports the nonce moving. 30 is a judgement, not a measured number; a
     slow network could hold a payout early (see "Known limits").
   - Transactions are sent with `skipPreflight`, so one that would fail
     (for example, to a destination that refuses SOL) still lands and uses
     the nonce, and counts as a failed attempt.
3. Above the cycles floor only:
   - fetches the two keys, if missing;
   - **sets up the nonce account** once the tip jar holds its rent
     (1,447,680 lamports), two signature fees and the tip jar's own rent
     minimum (890,880). The signed setup is saved before it is sent, and
     only those bytes are sent again for 5 minutes. After that its
     blockhash has expired, so a new one is signed at the next idle poll
     unless it landed. A read of the nonce account that fails, or finds
     the address blocked, is tried again only at the next idle poll. No lot
     opens before the nonce account exists;
   - refreshes the rate of an open lot, or opens a new lot.
4. **Shares cycles**, every `share_interval_secs` (default an hour). The
   balance above `cycles_reserve` (less 1B for the calls' costs) goes to
   each recipient in order, up to its cap. A recipient that is the Fueler
   keeps its share. Each deposit is capped again just before it's made, so
   the reserve is never shared. A failed `deposit_cycles` returns its cycles
   and is reported in `last_error`. Nothing is saved for a retry: the next
   round works out new amounts.

## Operating rules

- **Stop the canister before upgrading it:** `stop`, then `upgrade`, then
  `start`. The canister enforces this.
  - Stopping waits for every outstanding call, such as a Cycles Ledger
    `withdraw_from` or a SOL RPC call of a payout, so each reply reaches the
    code that sent it.
  - `pre_upgrade` reads the canister's own status and traps unless it is
    `Stopped`. An upgrade while it is running, or while it is stopping with
    a call still out, is refused, and the old code and state stay. A reply
    reaching the code after an upgrade without stopping could otherwise
    corrupt its memory (an ic-cdk 0.20.3 stale callback); the PocketIC
    tests saw this happen.
  - Saved reservations are still sent again after an upgrade. Since no call
    can be out then, the retry is never needed, but it is harmless.
- **Never use `skip_pre_upgrade`.** After restoring, `post_upgrade`
  overwrites the saved snapshot with a tombstone that every later restore
  refuses, so an upgrade that skips `pre_upgrade` traps and changes nothing
  (otherwise it would bring back the previous upgrade's state, and a lot
  paid since could be signed again). Tested in PocketIC.
- **Never reinstall while a lot is sold but unpaid** (`sold_waiting` in
  `health()`): a reinstall starts from empty state, so that payout and its
  saved attempts are forgotten. A reinstall keeps the same keys, so the
  tip jar and nonce account stay.
- **Held payouts:** a held payout is never signed again, and its lot stays
  sold, so its SOL stays reserved and **no new lot opens**. Everything else
  carries on: Cycles Ledger retries, cycle sharing and queries. A person
  checks the attempts in `lots()` (each has its signature and nonce value).
  No code path resolves a held payout yet: resolving one needs new code,
  delivered by an upgrade.
  - SOL RPC providers that lag can make the nonce look moved while the
    attempt's status isn't found yet, even with a history search. The
    payout is then held as not found. Nothing is signed again for it, but
    it blocks new lots until resolved.
- **Held lots:**
  - A Cycles Ledger reservation is held (`Stuck`, listed in
    `needs_checking`) when:
    - the ledger's 24-hour window passes with no answer; or
    - a retry of the same request gets `Duplicate`, `TooOld` or
      `CreatedInFuture`.
  - A retry's `Duplicate` isn't proof of payment. The first request may have
    been withdrawn and then refunded after a failed deposit. The reason
    gives `duplicate_of`.
  - A held lot's SOL is never sold again. A person checks the ledger, and
    only an upgrade resolves the lot, like other held lots.
  - Reading the ledger's blocks after `duplicate_of` to tell payment from
    refund automatically is possible later work.
  - Retries happen only after a lost reply. With upgrades allowed only
    when stopped, that means the ledger trapping mid-call, so this should
    be rare.
- **The price of a Cycles Ledger reservation is fixed when it's made.**
  - A retry sends the identical request (the same amount and
    `created_at_time`), even if the rate has moved since, so the ledger's
    duplicate check works.
  - `ledger_check_after_secs` only reports an old reservation in
    `needs_checking`. A reservation is released only by a definite answer
    from the ledger.
- **With no lot open,** the tip jar's balance is read at most every
  `idle_poll_secs` (default 600 s).
- **Below `cycles_floor`,** no new outside calls are made (rate requests,
  balance reads, new Cycles Ledger buys). Saved reservations still get their
  retries.

## Known limits

Fix these before real money:

- **The nonce address can be blocked.** The nonce account's address is
  fixed by the key. Anyone can send lamports to it before the Fueler
  creates the account; the create then fails (the account exists), and the
  address can never become the Fueler's nonce account. Fixing this needs a
  third kind of message (allocate, top up and initialize an account that
  already holds lamports), outside the two messages this prototype signs.
  Until then the Fueler never opens a lot without its nonce account, so it
  only stops selling: the SOL stays in the tip jar, and `last_error` says
  the address isn't a nonce account. While blocked, the address is read
  once per idle poll, so it costs cycles only at that rate. Tested in
  PocketIC.
- **One buyer can block new lots until an upgrade.** A destination that is
  a curve point but can't take SOL makes every payout attempt fail, so the
  payout is held and no new lot opens until an upgrade resolves it. It
  costs that buyer one lot's price.
- **A callee that never replies blocks stopping**, and so upgrades:
  stopping waits for every outstanding call.
- **A lot can be kept reserved briefly for free.** Anyone can call
  `buy_with_cycles_ledger` from new principals that have no allowance.
  Each call reserves the lot until the ledger refuses it, and the
  per-caller limit doesn't apply across principals.
- **Rent and fees are hard-coded.** The nonce account's rent (1,447,680
  lamports), the tip jar's rent minimum (890,880) and the signature fee
  (5,000) are constants in `src/state.rs`, pinned by a test against
  Solana's rent formula. They are never read from the chain; if Solana's
  rent or fees change, the code must change.
- **The 30-sends hold** (`MAX_SENDS_PER_ATTEMPT`) is a guess at how long a
  transaction may take to land.
- **Nothing was checked against the real SOL RPC canister** or a real
  Solana cluster. The request and reply types were written from its
  interface, and all tests use the mock in `tests/mocks/`; the message
  bytes are checked in LiteSVM (`vectors/`). A mismatch could make calls
  fail, or hold a payout early.

## Settings

`Settings` is the install argument; an upgrade takes `opt Settings`, where
`null` keeps the current ones. `key_name` can't change on upgrade, since the
addresses come from it. Settings that would sell below a sane floor or stall
the canister are refused (`Settings::into_config` in `src/state.rs`).

| Setting | Default | Meaning |
|---|---|---|
| `key_name` | none (required) | The threshold Ed25519 key |
| `cluster` | none (required) | `Mainnet`, `Devnet` or `Testnet`, passed to the SOL RPC canister |
| `sol_rpc` | `tghme-zyaaa-aaaar-qarca-cai` | The SOL RPC canister |
| `xrc` | `uf6dk-hyaaa-aaaaq-qaaaq-cai` | The Exchange Rate Canister |
| `cycles_ledger` | `um5iw-rqaaa-aaaaq-qaaba-cai` | The Cycles Ledger |
| `recipients` | none (required; may be empty) | Up to 8 canisters, in order (the passkey page, the helper, then the Fueler), each with its cap for one round |

`limits` (all or none; `null` gives these defaults):

| Limit | Default | Meaning |
|---|---|---|
| `min_lot_lamports` | 500,000,000 (0.5 SOL) | Smallest lot |
| `max_lot_lamports` | 2,000,000,000 (2 SOL) | Largest lot |
| `lot_ttl_secs` | 86,400 (24 h) | An unsold lot expires after this |
| `sol_reserve_lamports` | 5,000,000 | Kept in the tip jar for its rent minimum and payout fees; must cover the rent minimum plus `payout_attempts` fees |
| `max_discount_bps` | 400 (4%) | The deepest discount; at most 2,000 (20%) |
| `tau_secs` | 21,600 (6 h) | How fast the discount grows |
| `rate_refresh_secs` | 300 | A new rate for an open lot |
| `rate_max_age_secs` | 600 | Oldest rate a sale accepts; at least `rate_refresh_secs` |
| `min_rate_sources` | 3 | Sources needed for each asset |
| `cycles_reserve` | 3T | Never shared; at least `cycles_floor` |
| `cycles_floor` | 1T | Below it, no new outside calls |
| `calls_per_minute` | 30 | Update calls for each caller |
| `ledger_check_after_secs` | 300 | A Cycles Ledger reservation older than this is reported (never released by time) |
| `payout_attempts` | 3 | Signed attempts before a payout is held |
| `tick_secs` | 60 | The timer |
| `idle_poll_secs` | 600 | Balance reads with no lot open |
| `share_interval_secs` | 3,600 | A round of cycle sharing |

Fixed in code, not settings: the 30-sends hold, the rent and fee constants,
the 1B cycles kept for each `deposit_cycles` call, and the 5-minute resend
window of the setup transaction.

## State versions

The saved state has a version (`STATE_VERSION`, now 2). Version 2 added
payouts, the nonce account's setup and cycle sharing. A canister holding an
older state can't be upgraded to this code: `post_upgrade` traps, so the
upgrade is refused and the old code and state stay. Nothing is deployed, so
such a canister is reinstalled instead.

## Installing

The wasm is over 2 MiB, the limit of one install message. `scripts/build.sh`
also writes `agent_vault_fueler_canister.wasm.gz` (about 0.45 MB), which the
IC unpacks on install, and `…wasm.sha256`, the module hash a chunked install
needs. The PocketIC tests install it both ways.

Measured on 2026-12-02 with `scripts/build.sh`, on the canister code of
the final-review fix commit that follows `829aa2b`:

| | |
|---|---|
| Release wasm | 2,203,709 bytes |
| SHA-256 | `04441330 c3e3e1f9 9c8b5e20 2533d732 d16ca4b4 b4bd9168 e1c14d47 cf9a6a0a` |
| Gzipped (`gzip -9 -n`) | 443,453 bytes |

The hash changes with any change to the code or its dependencies.

## Build and test

```
scripts/build.sh                                     # Fueler wasm (+ SHA-256) and the test-only mocks
cargo test --test pure --locked                      # pure Rust
cargo test --test pocket_ic --locked -- --test-threads=1
(cd vectors && npm test)                             # transaction bytes in LiteSVM
```

`tests/mocks/` holds test-only mock SOL RPC, Exchange Rate Canister, Cycles
Ledger and buyer canisters. The mock SOL RPC canister models the tip jar,
the nonce account and sent transactions, and can drop, fail, hide or hold
them. Never deploy them.
