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
connection is needed. Once the vault opens, its settings cannot change. The
trading strategy stays outside this project, which is designed to plug into
any trader. **No adapter for a specific trader exists yet.**

**Not everything the program supports has a tool yet.** No tool outside the
tests can start the backup wallet's recovery after opening, move later
deposits into a vault, or suggest and carry out trades. The demo and tests do
these with test code. The sections below say where this matters.

---

## 1. What is built

### The parts

| Part | What it does | What it cannot do |
|---|---|---|
| **Vault program** (`programs/vault`) | Holds the money and checks the rules for every action | See who sent an earlier transfer |
| **Kit** (`packages/kit`) | Runs on the owner's computer. Builds the settings, shows the deposit address and checks the vault | Approve trades or withdraw. Its only way to move money is a refund before opening, which works only with a test key file for now. Its `setup` command needs only the agent's public key |
| **Helper (script)** (`packages/helper-script`) | A local script that finds who sent first and opens the vault. It only accepts requests from its own computer, and needs the private key for the helper address built into the program | Move money once a vault is open, or make any wallet a destination. It can report the wrong sender or refuse to open a vault |
| **Helper (IC canister)** (`canisters/helper`) | A Rust Internet Computer canister that runs the same shared first-sender rule across multiple HTTPS RPCs and signs only tag-21 `open` transactions for its compiled program id with threshold Ed25519. Tested locally in PocketIC only; not deployed | Sign any instruction other than `open` for its compiled program, spend SOL contributions once locked, or run without cycles above its floor |
| **Passkey pages** (`apps/approval-page`) | The setup page makes the passkey, shows the sender for the owner to confirm or reject, and tests the backup wallet. The approval page shows trades, withdrawals and exits | Change the program's rules. A dishonest page can mislead the owner about what they are signing |
| **Agent key** | A key, not an app. Whatever uses it can suggest trades, carry out approved ones and pay small fees. No ready-made tool does this yet | Approve or withdraw. If stolen, it can take some value from approved trades (see "What must be trusted") |
| **Backup wallet** | Recovers money, as described below | Approve trades, or choose any other wallet to pay |

The kit and setup page use exact copies of the same checking code.
`packages/vault-client` builds instructions and reads vault accounts.
`test-vectors` holds the first-sender rule and its shared test cases.

### Opening a vault

```mermaid
sequenceDiagram
    actor Owner as Owner (phone + wallets)
    participant Page as Setup page
    participant Kit
    participant Helper
    participant Solana

    Owner->>Page: 1. Make a passkey
    Page-->>Owner: Public passkey code
    Owner->>Kit: 2. Passkey code, agent's public key, backup address
    Kit-->>Owner: Deposit address and minimum
    Owner->>Solana: 3. Send SOL from the main wallet
    Kit->>Helper: 4. Settings, once the transfer is final
    Helper->>Solana: Find the first sender, then open the vault
    Kit-->>Owner: 5. Page link containing the settings
    Owner->>Page: Open the link
    Page->>Solana: Check the vault and first sender
    Page-->>Owner: Full creator and backup addresses
    Owner->>Page: 6. Confirm or reject with the passkey
    Page->>Solana: Send the signed decision
    Page-->>Owner: 7. If confirmed: a random amount for the backup test
    Owner->>Solana: Send it from the backup wallet
    Page->>Solana: Check which wallet sent it first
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
   Several smaller transfers do not add up. **Use a wallet whose key only you
   hold, and not the backup wallet. Never send from an exchange:** if you
   confirmed its wallet, the vault could pay the exchange's wallet instead of
   yours. The transfer covers rent, the agent's starting
   fee money, a capped refund to the helper and a fixed contribution to the
   helper's running costs. The rest becomes the vault's first deposit, held as
   wrapped SOL. The limits are in the
   [program's README](../programs/vault/README.md).
4. **The sender is saved as the creator, but cannot be paid yet.** The program
   cannot check who sent first. The kit and the page both check it, and the
   passkey confirms or rejects that exact wallet.
   **Confirming** makes it a payout wallet and turns the vault on.
   **Rejecting** starts an exit to the backup wallet, and this is permanent.
5. **The backup test** turns green only if the first transfer of that exact
   amount comes from the saved backup wallet. The owner sends it to the
   address saved from the kit. It proves only that this wallet can send.
   **Before adding more money, make sure the kit says `confirmed` with no
   problems, the page's backup test is green, and both full wallet addresses
   are right. First read the warning below about later deposits.**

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

| When | Owner's passkey | Backup wallet |
|---|---|---|
| **Before opening** | Not used | Refunds the deposit address to itself. It needs the full settings. Never use a refunded address again |
| **Open, but the creator is not confirmed** | Confirm (turns the vault on), or reject (exit to the backup) | Starts a delayed exit to itself. Confirming before the delay ends cancels it |
| **Creator confirmed** | Withdraws to the creator or backup wallet, or starts an exit to either at once. It can also lock the vault down for good | Starts a delayed exit to the creator. It can also lock the vault down **permanently**: no more trading, but withdrawals and exits still work |

The delay is set when the vault is made, and is at least 72 hours. After
confirmation, a passkey cannot cancel the backup wallet's exit, but it can
start its own exit, which replaces it. **Once an exit takes effect, the vault
can never trade again.** Anyone can then send its tokens to the exit wallet (a
"sweep"). The trade limits do not apply to withdrawals or exits.

**The backup wallet's actions after opening have no tool yet.** The program
supports its delayed exit and permanent lock-down, but only code such as the
client library can use them. Until there is a tool, do not count on them if
the passkey or its page is lost. Refunds before opening work only with a test
key file, not a real wallet.

**Send SOL only.** Any other token sent to the deposit address gets stuck.

**Later deposits use the same address, but do not enter the vault by
themselves.** This includes the backup test. After opening, anyone can use
`sweep_in` to move SOL from there into the vault, and only there. **No owner
tool does this yet.** Until it happens, that SOL cannot be traded or
withdrawn, so do not send extra deposits except as a test.

### What must be trusted

- **The page.** A dishonest page could show one thing and ask the passkey to
  sign another. The passkey works only at the exact page address where it was
  made. If that address is lost, so is the use of the passkey. Only
  the backup wallet's recovery above would be left, and it has no tool yet.
- **The kit and the owner's computer.** They could show a false deposit
  address. The first transfer could then be lost, as could anything sent later
  to a false address. The owner must check the full creator address on the
  page. The backup test can catch a false backup address, but someone who sees
  the test transfer early could fake it by sending a copy first from a false
  saved backup wallet. **Compare the full backup address too.**
- **The helper.** It could report a wrong sender for a new vault, or refuse to
  open one. The kit and the page look for a wrong sender. An open vault does
  not need the helper.
- **The Solana connections (RPCs).** Each check relies on what its connection
  says. A dishonest one could invent history. The settings link also says how
  far back to check. A dishonest kit and a connection missing older history
  could hide an earlier sender.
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
- **Adapters for other traders.** None exist yet.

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
| **A separate backup wallet, for now** | A recovery phrase made by the page | A fake page could show a working phrase and keep a copy | The owner must look after another wallet. If its key is stolen before confirmation, the money is at risk |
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
- [First-sender rule](../test-vectors/README.md): shared by the kit, page and helper
