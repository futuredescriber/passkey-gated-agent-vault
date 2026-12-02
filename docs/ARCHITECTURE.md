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

A vault does not exist until its owner sends SOL to its address. No wallet
connection is needed. Once the vault opens, its settings cannot change.
**The wallet that sent first (the source wallet) is the only wallet that
withdrawals and closing can pay**, and only after the owner's passkey confirms
it. (At opening, the agent's fee money and the helper's costs also leave,
and so do the inputs of approved trades.) There is no backup wallet and no
refund. The trading strategy stays outside this project, which is designed to
plug into any trader. **No adapter for a specific trader exists yet.**

**Not everything the program supports has a tool yet.** No tool outside the
tests can close a vault with the source wallet, move later deposits into a
vault that is still running, or suggest and carry out trades. The demo and
tests do these with test code. The sections below say where this matters.

---

## 1. What is built

### The parts

| Part | What it does | What it cannot do |
|---|---|---|
| **Vault program** (`programs/vault`) | Holds the money and checks the rules for every action | See who sent an earlier transfer |
| **Kit** (`packages/kit`) | Runs on the owner's computer. Builds the settings, saves the vault's refund key, shows the deposit address and checks the vault. `refund-key` shows that key, and `close` uses it to close a confirmed vault | Approve trades or withdraw. It cannot pay any wallet but the source wallet. Its `setup` command needs only the agent's public key |
| **Helper (script)** (`packages/helper-script`) | A local script that finds who sent first and opens the vault. It only accepts requests from its own computer, and needs the private key for the helper address built into the program | Move money once a vault is open, or make any wallet a destination. It can report the wrong sender or refuse to open a vault |
| **Helper (IC canister)** (`canisters/helper`) | A Rust Internet Computer canister that runs the same shared first-sender rule across multiple HTTPS RPCs and signs only tag-21 `open` transactions for its compiled program id with threshold Ed25519. Tested locally in PocketIC only; not deployed | Sign any instruction other than `open` for its compiled program, spend SOL contributions once locked, or run without cycles above its floor |
| **Passkey pages** (`apps/approval-page`) | The setup page makes the passkey, shows the full source address, and one passkey tap turns the vault on. The approval page shows trades, withdrawals and exits | Change the program's rules. A dishonest page can mislead the owner about what they are signing. No page asks for the refund key or connects to a wallet |
| **Agent key** | A key, not an app. Whatever uses it can suggest trades, carry out approved ones and pay small fees. No ready-made tool does this yet | Approve or withdraw. If stolen, it can take some value from approved trades (see "What must be trusted") |
| **Refund key** | A key that the kit makes for each vault. Once the vault is on, it can close it at once, which pays the source wallet | Do anything before the vault is on, choose where money goes, approve, trade or lock down |
| **Source wallet** | The wallet that sent first. Once the passkey confirms it, it is the only wallet that withdrawals and closing can pay, and it can also close the vault | Approve trades. **No tool for closing with it exists yet** |

The kit and setup page use exact copies of the same checking code.
`packages/vault-client` builds instructions and reads vault accounts.
`test-vectors` holds the first-sender rule and its shared test cases.

### Opening a vault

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
    Owner->>Solana: 3. Send the minimum from the source wallet
    Kit->>Helper: 4. Settings, once the transfer is final
    Helper->>Solana: Find the first sender, then open the vault
    Kit-->>Owner: 5. Page link containing the settings
    Owner->>Page: Open the link
    Page->>Solana: Check the vault and first sender
    Page-->>Owner: Full source address: "Is this the wallet you sent from?"
    Owner->>Page: 6. "Turn on your vault", with one passkey tap
    Page->>Solana: Send the signed confirmation
    Owner->>Kit: 7. refund-key, once the vault is on
```

This shows the order of the steps, not every read. The owner runs the kit.
`status` checks the vault, and gives the helper the settings once a first
transfer is final. `links` then gives the page link. The kit and the page
should use different Solana connections (RPCs).

1. **Before the first transfer, nothing about the vault is on-chain.** The
   settings and a random value (the salt) are hashed together. The vault and
   deposit addresses come from that hash, so changing anything gives different
   addresses. Both are program-derived addresses, which have no private key.
2. **Only the kit shows the deposit address.** The page gets no settings until
   the vault is open, and the setup flow described here never shows that address.
   **It isn't secret from every service:** the kit's RPC sees it even before
   the first transfer, and so can the wallet app and the services it uses. The
   helper and its RPCs see it once that transfer is final, and the page's RPC
   sees it after the vault opens. Anyone who learns it could send first.
3. **The first transfer opens the vault and pays for setup.** It must be one
   ordinary transfer of at least 0.06 SOL, a test amount that can still change.
   Several smaller transfers do not add up, and there is no refund. **Send only
   the minimum until the vault is on. Withdrawals only go back to this wallet.
   Use one you control and have backed up, not an exchange or a wallet the
   agent can access.** The transfer covers rent, the agent's starting
   fee money, a capped refund to the helper and a fixed contribution to the
   helper's running costs. The rest becomes the vault's first deposit, held as
   wrapped SOL. The limits are in the
   [program's README](../programs/vault/README.md).
4. **The sender is saved as the creator, but cannot be paid yet.** Until the
   vault is on, nothing can leave it. The program cannot check who sent first.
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

Each vault has a fixed list of tokens it can trade. **With none listed, it can
never trade.** There are limits per trade and per rolling 24 hours. A vault can
sell only tokens it bought and still holds, and sells have their own limits
based on what those tokens cost. Those rules are in the
[review guide](../programs/vault/REVIEW_GUIDE.md).

### Getting money out

| When | Owner's passkey | Refund key or source wallet |
|---|---|---|
| **Before opening** | Not used | Nothing. Only `open` can move what is at the deposit address |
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

**Send SOL only.** Any other token sent to the deposit address gets stuck,
and so does any token sent to the vault's own address: no sweep and no
`close` moves it.

**Later deposits use the same address, but do not enter the vault by
themselves.** After opening, anyone can use `sweep_in` to move SOL from there
into the vault, and only there. `agent-vault close` does this when it closes
the vault, but **no owner tool does it while the vault keeps running.** Until
it happens, that SOL cannot be traded or withdrawn, so do not send extra
deposits except as a test.

### Where money can get stuck or be lost

These are accepted for test networks. This design accepts that deposits can
get stuck.

| If this happens | Result |
|---|---|
| The helper never opens the vault | The deposit is stuck until a helper that can open it works again |
| Someone sends the deposit address many transactions | The checks can stop working, and the money is stuck (see "Blocked setups" below) |
| The passkey is lost before the vault is on | Everything in the vault is stuck |
| The wrong wallet was saved as the creator (someone else sent first, an exchange was used, or an RPC gave false data) | **Do not turn on the vault.** Everything in it is stuck |
| The owner turns on the vault with the wrong wallet | That wallet can take everything, now and later |
| The source wallet is lost after the vault is on | Withdrawals and closing can only pay a wallet the owner cannot use |
| The source wallet's key is stolen after the vault is on | The thief can take everything |

The program cannot block or cap a transfer to the deposit address. That is
why setup says to send only the minimum until the vault is on.

**Blocked setups.** Without a backup wallet, nothing can take the money back
if someone blocks a setup. Anyone who sees the first transfer can find the
address. They gain nothing, but can trap someone else's money:

- **Before opening,** the checks stop after more than 5,000 transactions,
  which cost about 0.025 SOL in base fees. A large enough transaction might
  also be more than the Internet Computer helper can read in one answer.
  That is not tested.
- **Before the vault is on,** more than 50,000 transactions (about 0.25 SOL)
  stop the checks, so the page does not offer "Turn on your vault".

An attacker only needs to watch Solana, not the helper. Today the kit asks
the helper to open a vault only when `agent-vault status` runs, so an
attacker who sees the first transfer can act before then. The
[status page](STATUS.md) lists fixing both limits under "Before real money".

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
- **The Solana connections (RPCs).** Each check relies on what its connection
  says. A dishonest one could invent history. The settings link also says how
  far back to check. A dishonest kit and a connection missing older history
  could hide an earlier sender. Neither `close` nor `refund-key` can tell whose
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

### Older code

The program came from an earlier prototype, and still has its older
`create_vault` way of making vaults. **Those vaults allow settings changes,
which makes a known theft possible:** one hijacked tap can add a passkey, and
after a delay that passkey can add a payout wallet. After another delay, the
money can be sent there. Opened vaults refuse every settings change. The new
setup flow never uses `create_vault`, but **this is one reason the program must
never hold real money.**

An earlier version of opened vaults had a backup wallet. That version was
never deployed. The kit, pages and helpers refuse its setups with a warning
not to send again. This version must be deployed as a new program and a new
helper canister: upgrading a program that still holds backup-wallet vaults,
or an older helper canister, to this version is not supported.

---

## 2. Where it is meant to go (not built)

**These are goals, not promises.** Some are still undecided.

- **A deployed Internet Computer helper.** The canister (`canisters/helper`)
  is built and tested locally in PocketIC against the shared first-sender cases,
  but has not been deployed on the Internet Computer or tested with live IC
  HTTPS outcalls yet. See [Cycles](CYCLES.md).
- **Pages at a permanent address.** The hosting is not decided. The address
  matters because a passkey works only there.
- **Locked versions.** Once a version is stable, its program, helper and pages
  could be locked so nobody can change them. A change would then mean a new
  version, with people choosing whether to move their money. Until then, the
  developers stay in control.
- **Running costs paid by new vaults.** Each new vault already pays the helper
  a contribution in SOL, but the Internet Computer is paid in "cycles". There
  is no automatic way to pay for them yet. The current helper address would
  also leave a locked helper unable to spend the contributions it receives.
  **Both must be settled before locking.**
- **A Fueler canister that turns SOL into cycles.** A prototype is built in
  `canisters/fueler`, tested locally only (PocketIC and LiteSVM, with
  mocked outside canisters), unaudited and not deployed. It controls a
  Solana "tip jar" address and sells the SOL there for cycles in a Dutch
  auction with a floor from the Exchange Rate Canister, so that anyone who
  brings cycles (a keeper) earns a small discount and nobody has to run a
  converter. It then shares the cycles with the passkey page and helper
  canisters. It cannot sign anything for vaults. How the pieces would
  connect: the vault's contribution and tips go to the tip jar, and the
  Fueler sells the tip jar's SOL for cycles. Sending the contribution to a
  separate cycles recipient instead of the helper's address is separate
  work (the fee recipient branch), not part of this branch, and **the
  route from vaults to the tip jar is still undecided.** See the
  [Fueler README](../canisters/fueler/README.md).
- **Adapters for other traders.** None exist yet.
- **Formal proofs.** After the strict version works on devnet, use Lean to prove the payout and first-sender rules. Not started.
  Proofs could not show that RPC data is true, that the first sender is the
  owner, or that the helper keeps running. Those stay assumptions.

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
| **A small helper** | The owner's wallet sending the setup transaction | An ordinary transfer cannot run the program, so something else must open the vault | New vaults depend on it, but open ones do not |
| **Passkey confirms the sender** | Trusting the helper's report | A wrong wallet cannot be paid unless the owner confirms it | One more check for the owner |
| **Settings fixed after opening** | Changing settings after a delay | Removes that way to add passkeys or payout wallets | A change means a new vault and moving the money |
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
- [First-sender rule](../test-vectors/README.md): shared by the kit, page and both helpers
