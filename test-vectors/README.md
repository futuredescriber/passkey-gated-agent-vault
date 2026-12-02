# Shared test cases: who sent the first transfer?

Every implementation of the first-sender rule must pass every case in
`first-sender.json`. Today there are two: `packages/kit/src/first-sender.js`
(the script helper uses it, and the setup page carries an exact copy in
`apps/approval-page/setup/kit/`) and the Internet Computer helper's Rust
version, `canisters/helper/src/first_sender.rs`. All three run these cases
in their tests. All the transactions are made up. Addresses and signatures
are placeholders with the right length (32 and 64 bytes).

## The file

- `depositAddress` and `minimum` (lamports, as a decimal string) apply to
  every case. A case can have its own `minimum`.
- Each case has a `name`, its `transactions` in no particular order, and the
  `expected` result.
- `opening`, if present, means the vault has been opened. Its `program`,
  `vault` and `setup` (the setup's bytes in hex, here a short stand-in)
  identify the opening transaction. Run step 0 first.
- Two optional fields are for tests that also read history from an RPC:
  `pageSize` (the page size to read with) and `lookedUp` (accounts that come
  from a lookup table). The rule ignores both.
- `null` in `transactions` is a transaction that could not be read.

## A transaction

| Field | Value |
|---|---|
| `signature` | its first signature, base58 |
| `slot` | whole number |
| `index` | position in its block (0 is first), or `null` if unknown |
| `version` | `"legacy"` or a number |
| `succeeded` | `true` or `false` |
| `signers` | addresses that signed it |
| `accounts` | every account, once each: the transaction's own, then writable and then read-only accounts from lookup tables |
| `instructions` | top-level instructions in order: `program`, `accounts` (addresses, in order) and `data` (lowercase hex) |
| `innerInstructions` | instructions called by programs: the same, plus `outer`, the index of the top-level instruction they ran under |
| `balanceBefore`, `balanceAfter` | the deposit address's balance before and after the transaction, in lamports, as decimal strings of at most 64 bits |

The code that reads an RPC must produce exactly this, or give `unknown`. It
must also check what a list of transactions cannot show. The RPC must keep
history from before the setup was made. Every listed transaction must be
readable and finalized. If the vault is not open, the changes in balance must
add up to the address's balance, read at the same slot. This means an empty
list is `none` only if the address is also empty. `packages/kit/src/history.js`
does all of this.

## The rule

A wrong format, a missing field or a contradiction gives `unknown`, whatever
else is there. System instructions are recognised by their number: the first
four bytes of their data.

0. **Opened vaults only.** Find the successful top-level instruction of
   `program` that has number 21 (the first byte), the vault as its second
   account, the deposit address as its third, and exactly this setup after
   byte 41. Its first account, the helper, must have signed. There must be
   exactly one. Keep only earlier transactions. In the opening's own slot,
   every position must be known and different, including the opening's. The
   last balance before the opening must be the opening's `balanceBefore`.
   Otherwise the result is `unknown`. Later transactions need no order, and
   only the format of any that are given is checked. This rule does not limit
   how many there can be, but code that reads the history can: the kit's
   check stops if the deposit address has more than 50,000 transactions,
   including later ones.
1. **Check the format** of every transaction, as in the table. Also:
   - no two transactions have the same signature;
   - each lists the deposit address, and only uses accounts it lists;
   - the balance changes only in a successful transaction, with an
     instruction that lists the address.

   Then drop the failed transactions.
2. **Refunded** means that money left the deposit address, whichever
   instruction moved it. The program no longer has a refund, and before
   opening nothing but `open` can move money from a deposit address. The
   rule still checks this, in case the data is wrong or that ever changes.
   An instruction that only lists the address proves nothing: anyone can
   list it, and some System instructions then succeed without its
   signature. Look at every System instruction, top-level and
   inner, that lists the address:
   - **Number:** if it is not in the table below, or the data is too short to
     have one, the result is `unknown`.
   - **Owner or data:** if the account in its "changes" place is the address,
     the result is `unknown`. There is one exception: `Assign` (1) to the
     System Program. The System Program already owns the address, so this
     changes nothing, and anyone can do it. The owner is bytes 4 to 35, all
     zeros. Ignore any bytes after it, because Solana accepts them.
   - **Payment:** skip this if the payer and the receiver are the same
     account. If the address is the payer, the amount decides: above 0 means
     money left, and 0 means nothing moved. If the address is the receiver,
     add the amount to the total received. If the data is too short to hold
     the amount, the result is `unknown`.

   | Number | Instruction | Payer | Receiver | Changes |
   |---|---|---|---|---|
   | 0 | CreateAccount | 1st | 2nd | 2nd |
   | 1 | Assign | | | 1st |
   | 2 | Transfer | 1st | 2nd | |
   | 3 | CreateAccountWithSeed | 1st | 2nd | 2nd |
   | 4, 6, 7, 12 | nonce: Advance, Initialize, Authorize, Upgrade | | | 1st |
   | 5 | WithdrawNonceAccount | 1st | 2nd | |
   | 8, 9, 10 | Allocate, AllocateWithSeed, AssignWithSeed | | | 1st |
   | 11 | TransferWithSeed | 1st | 3rd | |
   | 13 | CreateAccountAllowPrefund | **2nd** | 1st | 1st |

   The amount is a little-endian u64 right after the number. For
   `CreateAccountWithSeed` it comes after the number, a 32-byte key, the
   seed's length (u64) and the seed.

   Money also left if the balance fell, or rose by less than the total
   received. Check every transaction before choosing: `unknown` beats
   `refunded` in any input order. If money left in any transaction, the
   result is `refunded`. Order does not matter here.
3. **Order** by slot, then position, as numbers. Two transactions in the same
   slot need known, different positions. Otherwise the result is `unknown`.
4. **Nothing missing.** The first balance before must be 0, and each balance
   before must be the previous balance after. Otherwise the result is
   `unknown`.
5. **What qualifies.** Exactly one instruction, counting top-level and inner
   ones, lists the deposit address. It is a top-level System `Transfer` with
   exactly 12 bytes of data, and the deposit address is its second account
   and nowhere else in it. It sends at least `minimum`. The transaction
   version is `legacy` or 0. For any transfer in this form, whatever its
   amount and version, the sender must have signed, and the balance must
   have risen by exactly that amount. Otherwise the result is `unknown`.
6. **The first** that qualifies wins. The result is `found`, with its
   `creator`, `signature` and `slot`. `otherSenders` lists the other
   qualifying senders, once each, in order, without the creator. If nothing
   qualifies, the result is `none`.

## Choices the rule left open

- **Extra accounts on the transfer** are allowed, because payment links add a
  reference account. The deposit address must not be one of them.
- **Any other instruction that lists the deposit address** stops the
  transaction from qualifying, even if it moves nothing.
- **Transfer data longer than 12 bytes** does not qualify, although Solana
  accepts it. It still counts as money received in step 2.
- **Version 1 and later** do not qualify. They still count in steps 2 to 4.
- **Lamports credited by a program**, or withdrawn to the address from a
  nonce account, are neither a transfer nor a refund. The System Program owns
  the deposit address, so only a System instruction can take money out of it.
  Step 2's balance checks are there in case that ever changes.
- **A stranger's harmless instructions** never block an opening.
  `programs/vault/test/stranger.test.mjs` tries them on the real runtime. Of
  the System instructions, only `Assign` to the System Program succeeds with
  the address first and no signature from it. `CreateAccountAllowPrefund`
  accepts the address as a payer that does not sign, if the amount is 0. So a
  payer's place proves nothing without an amount. These instructions still
  disqualify a transfer in the same transaction.
- **What stays `unknown`:** changes to the address's owner or data, because
  another program could then take its money. They need the address's own
  signature, so a stranger cannot cause them. A new System instruction would
  also give `unknown`, so add it to the table first if a stranger could use it.
- **Unreadable data beats `refunded`**, but a problem with the order or with
  missing transactions does not. Both mean the vault must not be opened.
- **A transfer whose source did not sign** cannot succeed on Solana. Seeing
  one means the data is wrong, so the result is `unknown`.
- **The rule can name an address that can never be a creator**, such as the
  refund key or the agent. `open` would refuse it, so the caller must check
  for this.
  The rule never moves on to the next sender.
- **Transactions that share a slot with the opening** count if they come
  before it in the block. A transfer inside the opening transaction itself is
  left out.
