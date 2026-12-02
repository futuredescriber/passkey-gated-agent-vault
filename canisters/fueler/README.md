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
| `health()` | query | Cycles, the floor, the tip jar's balance, the rate, the current lot, sold lots waiting for payout, and `needs_checking` |
| `current_lot()` | query | The open or reserved lot, its price now and in an hour, and its floor |
| `lots(from, limit)` | query | Lots by id, at most 100 at a time |
| `buy(lot_id, destination, max_cycles)` | update | Pays with attached cycles: exactly the price is accepted, and the rest goes back |
| `buy_with_cycles_ledger(lot_id, destination, max_cycles)` | update | Pays with `withdraw_from` on the Cycles Ledger, after the buyer's approval |

## Operating rules

- **Stop the canister before upgrading it:** `stop`, then `upgrade`, then
  `start`.
  - Stopping waits for every outstanding call, such as a Cycles Ledger
    `withdraw_from`, so each reply reaches the code that sent it.
  - An upgrade without stopping is only a backstop. Saved reservations are
    sent again, but a reply to the old code is lost (ic-cdk traps in the
    stale callback), and a lot can end up held.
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
  - Retries happen only after a lost reply. Under the stop-before-upgrading
    rule, that means an upgrade done without stopping, or the ledger
    trapping mid-call, so this should be rare.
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

## Build and test

```
scripts/build.sh                                     # Fueler wasm (+ SHA-256) and the test-only mocks
cargo test --test pure --locked                      # pure Rust
cargo test --test pocket_ic --locked -- --test-threads=1
(cd vectors && npm test)                             # transaction bytes in LiteSVM
```

`tests/mocks/` holds test-only mock SOL RPC, Exchange Rate Canister, Cycles
Ledger and buyer canisters. Never deploy them.
