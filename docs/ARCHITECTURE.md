# Architecture

**An unaudited prototype for test networks. Do not use it with real money.**
The [status page](STATUS.md) says what has been tested, what has not, and the
known limits.

This page has three parts. Keep them separate:

1. **What is built:** what the code does today. Change it only when the code changes.
2. **Where it is meant to go:** none of it is built.
3. **Why it works this way:** the main choices and what they cost.

## In short

A Solana program holds the money an AI agent trades with. The agent suggests
trades and carries out the approved ones, but it cannot approve trades or
withdraw. **The owner approves each trade with a passkey, and the program
checks that approval itself.**

A vault opens when the owner funds it. The kit and pages support an ordinary transfer and a helper receipt, and the program, client and kit also support direct wallet-signed opening (`--opening-mode wallet`, `prepare-table`, `check-opening`, and tag-29 verification in `status`, `refund-key` and `close`) that funds and activates the vault in one transaction. The phone/passkey pages still use the receipt path. Each vault has one passkey, one trading sleeve and one
payout wallet. Opening fixes the spending caps and token-list mode. Only an expandable vault permits later passkey-approved mint additions.
**The funding wallet (the qualifying deposit signer or the direct opening signer) is the only wallet that
withdrawals and closing can pay**, and only after the owner's passkey confirms
it. Both openings fund the agent and pay a contribution towards running
costs. Receipt opening also refunds the helper's network fee. Approved trades
send their inputs to the executor. There is no backup wallet and no
refund. The trading strategy stays outside this project, which is designed to
plug into any trader. **No adapter for a specific trader exists yet.**

**Not everything the program supports has a tool yet.** No tool outside the
tests can close a vault with the source wallet, or suggest and carry out
trades. The demo and tests do these with test code. The sections below say
where this matters.

---

## 1. What is built

### The parts

| Part | What it does | What it cannot do |
|---|---|---|
| **Vault program** (`programs/vault`) | Holds the money and checks the rules for every action | See who sent an earlier transfer |
| **Kit** (`packages/kit`) | Runs on the owner's computer. Builds receipt or wallet-mode (`--opening-mode wallet`) settings, saves the vault's refund key, shows the deposit address and checks the vault. `verify-release` checks a release manifest, `prepare-table` creates a setup's lookup table and `check-opening` verifies a wallet-opening transaction before signing. `refund-key` shows that key, `close` uses it to close a confirmed vault, `sweep-stray` uses it to pay the fees of moving tokens sent to the vault's addresses, and `sweep-in` wraps later SOL deposits at the deposit address into a confirmed running vault | Approve trades or withdraw. It cannot pay any wallet but the source wallet. Its `setup` command needs only the agent's public key |
| **Helper (script)** (`packages/helper-script`) | A local script that verifies the qualifying deposit and opens the vault. It only accepts requests from its own computer, and needs the private key for the helper address built into the program | Move money once a vault is open, or make any wallet a destination. It can report the wrong sender or refuse to open a vault |
| **Helper (IC canister)** (`canisters/helper`) | Verifies one finalized legacy or v0 deposit using SOL RPC v1.4.0 with a two-of-three threshold. Signs an 11-account tag-21 opening for its compiled program and recipient using threshold Ed25519. Returns both receipt signatures | Sign arbitrary transactions or redirect the contribution from the cycles recipient |
| **Fueler (IC canister prototype)** (`canisters/fueler`) | Controls a Solana "tip jar" address and sells the SOL there for cycles in a Dutch auction, then shares the cycles with other canisters. Tested locally only (PocketIC and LiteSVM, with mocked outside canisters); not deployed | Sign anything for vaults. Nothing connects vaults to it: `open` pays the cycles recipient fixed in the program's build, and whether that will be the Fueler's tip jar is undecided |
| **Passkey pages** (`apps/approval-page`) | The setup page makes the passkey, shows the full source address, and one passkey tap turns the vault on. The approval page shows trades, withdrawals and exits | Change the program's rules. A dishonest page can mislead the owner about what they are signing. No page asks for the refund key or connects to a wallet |
| **Agent key** | A key, not an app. Whatever uses it can suggest trades, carry out approved ones and pay small fees. No ready-made tool does this yet | Approve or withdraw. If stolen, it can take some value from approved trades (see "What must be trusted") |
| **Refund key** | A key that the kit makes for each vault. Once the vault is on, it can close it at once, which pays the source wallet | Do anything before the vault is on, choose where money goes, approve, trade or lock down |
| **Source wallet** | The wallet that signed the qualifying deposit or funded the direct opening. Once the passkey confirms it, it is the only wallet that withdrawals and closing can pay, and it can also close the vault | Approve trades. **No tool for closing with it exists yet** |

Before a SOL RPC adapter call, the helper checks that subtracting the full
`Call::get_cost()` from its cycle balance leaves at least the configured floor.
For threshold signing it subtracts `cost_sign_with_schnorr`. The threshold
public-key lookup has no full-call-cost check.

The kit and setup page use exact copies of the same checking code.
`packages/vault-client` builds instructions and reads vault accounts.
`test-vectors/` preserves the earlier first-sender rule and its test cases
for historical reference. The current checks verify the signer of the qualifying deposit.

### Opening directly with the funding wallet

The client can build one transaction containing the funding wallet's signature
and a passkey assertion for the setup hash and that wallet. The setup commits to the opening path before deriving the vault, intake and sleeve addresses. Existing receipt settings retain their addresses. It pays rent, agent
float and the fixed cycles contribution from the signer, wraps the remainder
and records the signer as the only payout wallet. The intake and helper receive
no opening funds. On a local validator, the kit checks the pinned release,
reads the agent's lookup table and checks the exact message the wallet signs. It reads the vault, starter mints, payer and wrapped-SOL account together at a finalized slot, checks that the payer can cover funding plus the quoted fee, and enforces the owner's network fee ceiling. Table preparation saves the setup, candidate address and transaction identity before submission so retries can reuse the table.
The owner supplies the enrollment code separately from the invitation and proof. After opening, the kit checks the finalized tag-29 transaction against the setup and the recorded funding wallet before reporting confirmation, showing the refund key or closing. The phone page still uses the receipt flow and cannot make this opening proof.

### Opening from a deposit receipt

```mermaid
sequenceDiagram
    actor Owner as Owner (phone + source wallet)
    participant Page as Setup page
    participant Kit
    participant Helper
    participant Solana

    Owner->>Page: 1. Make a passkey
    Page-->>Owner: Public passkey code
    Owner->>Kit: 2. Passkey code and agent's public key
    Kit-->>Owner: Saves a refund key, then shows the deposit address and minimum
    Owner->>Page: Paste the Kit settings code into the phone’s open enrolment tab
    Page-->>Owner: Check the enrolled passkey locally, review settings, display intake QR
    Owner->>Solana: 3. Send the minimum from the source wallet
    Kit->>Helper: 4. Settings, once the transfer is final
    Helper->>Solana: Verify the deposit receipt, then open the vault
    Kit-->>Owner: 5. Page link containing the settings
    Owner->>Page: Open the link
    Page->>Solana: Check the vault, opening and deposit receipts
    Page-->>Owner: Full source address: "Is this the wallet you sent from?"
    Owner->>Page: 6. "Turn on your vault", with one passkey tap
    Page->>Solana: Send the signed confirmation
    Owner->>Kit: 7. refund-key, once the vault is on
```

This shows the order of the steps, not every read. The owner runs the kit.
`status` checks the vault, and gives the helper the settings once a qualifying
deposit is final. `links` then gives the page link. The kit and the page
should use different Solana connections (RPCs).

1. **Before the first transfer, nothing about the vault is on-chain.** The
   settings and a random value (the salt) are hashed together. The vault and
   deposit addresses come from that hash, so changing anything gives different
   addresses. Both are program-derived addresses, which have no private key.
2. **The phone can independently derive the deposit address.** Keep the enrolment
   tab open and scan the Kit settings QR as text. Paste it there to check the
   exact setup against the phone’s enrolled credential and deployment pins.
   Review the agent, refund address and limits, then compare the destination
   in the signing wallet with the phone. The phone makes no RPC request for
   this check. Any scanner or clipboard service receiving the settings can
   derive the address, so keep the handoff private.
   **It isn't secret from every service:** the kit's RPC sees it even before
   the first transfer, and so can the wallet app and the services it uses. The
   helper and its RPCs see it once that transfer is final, and the page's RPC
   sees it after the vault opens. Anyone who learns it could send first.
3. **The qualifying deposit pays for setup. Its receipt lets the helper open the vault.** It must be one
   ordinary transfer of at least 0.06 SOL, a test amount that can still change.
   Its pre-balance must be below 0.06 SOL. Smaller transfers that cumulatively reach that threshold first strand the funds. There is no refund. **Send only
   the minimum until the vault is on. Withdrawals only go back to this wallet.
   Use one you control and have backed up, not an exchange or a wallet the
   agent can access.** The transfer covers rent, the agent's starting
   fee money, a capped refund of the helper's network fees and a fixed
   contribution towards running costs (0.003 SOL, a placeholder). The
   contribution goes to the cycles recipient, an address fixed when the
   program is built, not to the helper. The rest becomes the vault's first
   deposit, held as wrapped SOL. The limits are in the
   [program's README](../programs/vault/README.md).
4. **The sender is saved as the creator, but cannot be paid yet.** Until the
   vault is on, nothing can leave it. The program cannot check the qualifying deposit.
   The kit and the page both check it. **"Turn on your vault"** is one passkey
   tap that confirms that exact wallet, which then becomes the vault's only
   payout wallet, for good. **If it is not the wallet you sent from, stop: do
   not turn on the vault or send more. The money already sent cannot be
   recovered.** There is no way to reject a wallet.
5. **The refund key.** The kit made it during setup, and the settings hold
   only its public address. Once the vault is on, `agent-vault refund-key`
   shows it. Keep it off the agent's computer.
   **Before adding more money, make sure the kit says `confirmed` with no
   problems, and that the full source address is your own wallet. First read
   the warning below about later deposits.**

### Trading

1. The agent saves one proposed trade on-chain: the tokens, the exact amount
   going in and the smallest amount that must come back.
2. The approval page shows it, and the owner's passkey signs that exact
   proposal. The program checks the signature, the page address, the action
   and its number, so an approval cannot be reused.
3. Within a short time limit, the agent carries it out in one transaction.
   The program sends the agent the exact amount, the agent makes the swap, and
   the program checks what came back. If it is less than the approved minimum,
   the whole transaction is cancelled.

Each vault has one sleeve: its money is held as wrapped SOL, and it has a
list of up to 8 tokens it can trade. At creation the owner chooses a permanent
list mode. Fixed is the default and applies to existing vaults. Expandable lets
the confirmed owner approve one additional mint at a time with the passkey.
Enrollment checks the mint and consumes one slot. It leaves the trade caps and
approval requirement in force. Lockdown and exit disable enrollment.
An empty fixed vault can never trade. There are limits
per trade and per rolling 24 hours. A vault can
sell only tokens it bought and still holds, and sells have their own limits
based on what those tokens cost. Those rules are in the
[review guide](../programs/vault/REVIEW_GUIDE.md).

### Getting money out

| When | Owner's passkey | Refund key or source wallet |
|---|---|---|
| **Before opening** | Signs the direct wallet opening, or waits for the receipt opening | The funding wallet can sign tag 29. Only the helper's receipt opening can spend the existing intake balance |
| **Open, but not on** | Turns the vault on, which confirms the source wallet | Nothing. **Nothing can leave the vault** |
| **On (source wallet confirmed)** | Withdraws to the source wallet, or closes the vault to it. It can also lock the vault down for good: no more trading, but withdrawals and closing still work | Closes the vault, which pays only the source wallet |

Closing is an exit to the source wallet. It takes effect at once, cannot be
cancelled and has no delay. **Once a vault is closed, it can never trade
again.** Anyone can then send its tokens to the source wallet (a "sweep").
`agent-vault close` does all of this with the refund key, and the
[kit's README](../packages/kit/README.md) has its rules and limits. The trade
limits do not apply to withdrawals or closing.

**The refund key** only works once the vault is on, and can then only close
it. Give each vault its own key. A key used by several vaults links them in
public, and whoever steals it can close all of them once they are confirmed.
It is also a small Solana wallet that pays the closing fees. Keep only a
small amount of SOL on it, added when it is needed: whoever holds the key can
spend that SOL, and `close` leaves any balance on the key.

**The source wallet can close a confirmed vault too, but no tool for that is
built yet.** Only code such as the client library can do it.

**Send SOL only.** Tokens sent to the deposit address, or to the vault's
own address, stay there until the passkey confirms the source wallet. Then
anyone can call `sweep_stray`, which moves them only to the source wallet,
and `agent-vault sweep-stray` does this for each account, with the refund key
paying the fees. Some may still stay: tokens with a transfer hook, or that
cannot be transferred, never move, and an account holding withheld transfer
fees can be emptied but not closed. If the vault is never confirmed, they
stay for good.

**Later deposits use the same address, but do not enter the vault by
themselves.** After opening, anyone can use `sweep_in` to move SOL from there
into the vault, and only there. `agent-vault sweep-in` does this for a
confirmed running vault (using a fee key or `agent.json`, never the refund
key), and `agent-vault close` does it when closing the vault. Until swept in,
that SOL cannot be traded or withdrawn.

### Where money can get stuck or be lost

These are accepted for test networks. This design accepts that deposits can
get stuck.

| If this happens | Result |
|---|---|
| The helper never opens the vault | The deposit is stuck until a helper that can open it works again |
| Smaller transfers bring the intake to 0.06 SOL before a qualifying deposit | The funds are stranded. Any later transfer starts at or above the threshold |
| The passkey is lost before the vault is on | Everything in the vault is stuck |
| The setup names a passkey page address that no browser produces | The vault opens, but can never be turned on. Everything in it is stuck. Only the kit's setup rules prevent this |
| The wrong wallet was saved as the creator (someone else signed the qualifying deposit, an exchange was used, or an RPC gave false data) | **Do not turn on the vault.** Everything in it is stuck |
| The owner turns on the vault with the wrong wallet | That wallet can take everything, now and later |
| The source wallet is lost after the vault is on | Withdrawals and closing can only pay a wallet the owner cannot use |
| The source wallet's key is stolen after the vault is on | The thief can take everything |
| Tokens other than SOL are sent to the deposit address or the vault's address | They stay there until the vault is on, and for good if it never is. Then `sweep_stray` moves them to the source wallet, apart from tokens the token program will not move |

The program cannot block or cap a transfer to the deposit address. That is
why setup says to send only the minimum until the vault is on.

**The vault's rent is never returned.** Opening pays rent for the vault
account, and vault accounts are never closed, so closing a vault leaves that
rent behind. For its 2,272 bytes, at mainnet's rate on 2026-12-01, that is
(2,272 + 128) × 5,080 = 12,192,000 lamports (0.012192 SOL). Rent can change.

**Policy 1 and receipt availability.** The qualifying transfer is the only instruction touching the intake, across top-level and inner instructions. Its signed source is static, its amount equals the intake balance increase, and its pre-balance is below the threshold. Other senders are not scanned. Missing metadata or contradictory accounts block admission. The IC helper reads the intake and vault together at a finalized slot at least as recent as the deposit.

The kit can discover a candidate among 32 recent signatures before opening or accept the wallet receipt directly. After opening, both clients verify the two named finalized receipts, all tag-21 accounts and setup bytes, the creator and the finalized vault. The deposit must be in an earlier slot, or earlier in the same finalized block's signature order. An unavailable receipt or unavailable same-slot order blocks confirmation. No slot from a link can establish the time bound.

### What must be trusted

- **The page.** A dishonest page could show one thing and ask the passkey to
  sign another, or show a false creator. The passkey works only at the exact
  page address where it was made. If that address is lost, so is the use of
  the passkey. If the vault is on, the refund key can still close it.
  Before that, the money is stuck.
- **The kit and the owner's computer.** They could show a false deposit
  address. The first transfer could then be lost, as could anything sent later
  to a false address. The owner must check the full creator address on the
  page. Software that controls the owner's terminal can read the refund key
  when `refund-key` shows it, or type `close`.
- **The helper.** It could report a wrong sender for a new vault, or refuse to
  open one. The kit and the page look for a wrong sender. An open vault does
  not need the helper.
- **The Solana connections (RPCs).** Each check relies on finalized receipts and account data from its endpoint. A dishonest endpoint can fabricate them. Neither `close` nor `refund-key` can tell whose
  wallet the creator is: an RPC that lies could show the owner's own address,
  and closing would still pay the real creator. **Check the full source
  address with a second RPC before typing `close`.**
- **The agent.** If hacked, it can take the difference between a fair price and
  the approved minimum, on each approved trade. If the owner also approves a
  bad proposal, such as one shown by a dishonest page, the loss can be much
  larger. **The trade limits do not cap how much value can be lost.** Selling
  limits use what the tokens cost, not what they are worth now, so one bad
  sale of tokens that have gone up can lose more than the limit for one trade.
  Buying and selling also have separate 24-hour limits.
- **Whoever can update the program.** Until it is made final, they can change
  its rules. The pages warn when the program is not locked.

### Versions

This version's vault account is 2,272 bytes. The program, the client, the
kit and the Internet Computer helper refuse any other size, including the
7,062 bytes of the earlier version, which also had the older `create_vault`
vaults. Those were removed, with their settings changes. A bigger vault
needs a new version. There is no migration code: deploy each version as a
new program and a new helper canister, and never upgrade one that holds
vaults or saved state in place. Local test networks, vaults and helper
state from an earlier version must start again.

An earlier version of opened vaults had a backup wallet. That version was
never deployed. The kit, pages and helpers refuse its setups with a warning
not to send again.

Saved setups and helper state from before the cycles recipient are refused
with a clear message, and are not moved. An Internet Computer helper whose
saved state is from before the recipient must be reinstalled, not
upgraded.

---

## 2. Where it is meant to go (not built)

**These are goals, not promises.** Some are still undecided.

- **A deployed Internet Computer helper.** The canister (`canisters/helper`)
  is built and tested locally in PocketIC with a mock SOL RPC canister,
  but has not been deployed on the Internet Computer or tested with live IC
  SOL RPC providers yet. See [Cycles](CYCLES.md).
- **Pages at a permanent address.** The pages will be hosted on the Internet
  Computer. Whether passkeys use the canister's own address or a custom
  domain is not decided. The address matters because a passkey works only
  there.
- **Locked versions.** Once a version is stable, its program, helper and pages
  could be locked so nobody can change them. A change would then mean a new
  version, with people choosing whether to move their money. Until then, the
  developers stay in control.
- **Running costs paid by new vaults.** Each new vault already pays a
  contribution in SOL to the cycles recipient, an address fixed when the
  program is built and kept apart from the helper's signing address, so that
  a locked helper is not left holding SOL it cannot spend. The recipient is
  meant to be a separate canister's own Solana address, and the route that
  turns its SOL into cycles is still undecided. **Both must be settled before
  locking.**
- **Using the Fueler to turn SOL into cycles.** The prototype (see "The
  parts") sells its tip jar's SOL for cycles in a Dutch auction with a
  floor from the Exchange Rate Canister, so that anyone who brings cycles
  (a keeper) earns a small discount and nobody has to run a converter. It
  would share the cycles with the passkey page and helper canisters. How
  the pieces would connect: the vault's contribution and tips go to the
  tip jar, and the Fueler sells the tip jar's SOL for cycles. **Deploying
  it, whether it is used at all, and the final route from vaults to its tip
  jar are still undecided.** See the
  [Fueler README](../canisters/fueler/README.md).
- **Optional token discovery.** A helper operator could configure additional token
  directories for its picker. Owners could select sources for suggestions or paste
  a mint directly. The setup commits to the selected mint addresses. Changes in a
  directory would require fresh owner approval to add a mint to an existing vault.
  The bundled local demo choices work without any directory or market-cap feed.
- **Adapters for other traders.** None exist yet. The first planned one is a
  Hermes plugin, listed in the Hermes plugin catalog, that prepares setup
  invitations and proposes and executes approved trades.
- **Independently verifiable setup.** One-link chat invitations, a Hermes plugin
  that prepares them, wallet-signing handoff on real devices, a reproducible
  build container and an independent agent verifier (Milestones 4–5). Local
  release and opening checks are already built in the kit.
  [Proposed design and milestones](VERIFIABLE-SETUP.md)
- **Implementation verification and review.** Lean 4 checks 45 model-level
  theorems, including payout rules for both openings, token additions and
  qualifying-deposit rules. Rust-to-model
  correspondence remains unproved, and an independent human audit is still
  open. RPC accuracy, the owner's control of the deposit signer and helper
  availability remain assumptions. [Model and proof scope](../formal/README.md)

Together, these could let it run **without a central operator**. Today it
depends on whoever runs the helper, hosts the pages and controls program
updates. Even a locked version would still rely on Solana, the Internet
Computer, its gateways, RPCs and passkey providers.

The [status page](STATUS.md) lists what is still undecided and what is needed
before real money.

---

## 3. Why it works this way

| Choice | Instead of | Why | Cost |
|---|---|---|---|
| **Rules enforced by a Solana program** | Hiding wallet keys from the agent on the same computer | Separate system accounts make setup harder. Here, the agent never holds a key that can withdraw | Program bugs matter much more, and locked code cannot be fixed |
| **Passkey checked by the program** | Trusting a hosted service to approve | No server holds the owner's approval key | The owner must trust the page, and the passkey depends on its address |
| **First transfer opens the vault** | Connecting a wallet and paying a separate setup fee | Setup starts with an ordinary transfer | Someone who learns the address could send first, so the owner must check the sender |
| **A small helper** | The owner's wallet sending the setup transaction | An ordinary transfer cannot run the program, so something else must open the vault | Receipt openings depend on it |
| **Passkey confirms the sender** | Trusting the helper's report | A wrong wallet cannot be paid unless the owner confirms it | One more check for the owner |
| **Passkeys, payout wallet, caps and token-list mode fixed after opening** | Changing settings after a delay | Removes that way to add passkeys or payout wallets | A change means a new vault and moving the money |
| **Only the source wallet can be paid** | A backup wallet, or a recovery phrase made by the page | One payout wallet is simpler to check. A fake page could show a working phrase and keep a copy | Money can get stuck before the vault is on. A lost or stolen source wallet means lost money |
| **Closing at once, with no delay** | A delayed exit that can be cancelled | With one payout wallet, a delay cannot send the money anywhere better | A stolen refund key can stop trading for good, though it cannot choose where the money goes |
| **Approval for every trade, for now** | Giving the agent permission to trade alone | Each trade needs the owner's decision | It is slower, and there are no automatic stop-losses |
| **Only vaults and approvals** | A full trading app | Any trader could use its own strategy | It needs an adapter before anyone can use it with their trader |

## Read next

- [Status](STATUS.md): tests, known limits and what is next
- [Program README](../programs/vault/README.md) and
  [review guide](../programs/vault/REVIEW_GUIDE.md): the exact rules, and where
  to look for problems
- [Kit](../packages/kit/README.md),
  [helper](../packages/helper-script/README.md) and
  [pages](../apps/approval-page/README.md): how each part works and how to
  test it
- [Historical first-sender rule and test cases](../test-vectors/README.md)
