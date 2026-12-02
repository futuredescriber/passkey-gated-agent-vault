# Fueler canister

An Internet Computer canister that sells the SOL in its tip jar for cycles,
in a Dutch auction with a floor set by the Exchange Rate Canister.

**Pre-release prototype, not audited. Tested locally in PocketIC only.**
Nothing here is deployed.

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

## What the timer does

Every `tick_secs` (default 60 s), in this order:

1. Expires open lots, and resends saved Cycles Ledger requests.
2. **Payouts**, one at a time, oldest sale first. They continue below the
   cycles floor, since the sale has happened.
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
     unless it landed. No lot opens before the nonce account exists;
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
    payout is then held as not found. That is safe (nothing is signed
    again), but it blocks new lots until resolved.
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
  the address isn't a nonce account. Tested in PocketIC.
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
