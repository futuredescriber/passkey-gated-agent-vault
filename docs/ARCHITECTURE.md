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

---

## 1. What is built

### The parts

| Part | What it does | What it cannot do |
|---|---|---|
| **Vault program** (`programs/vault`) | Holds the money and checks the rules for every action | See who sent an earlier transfer |
| **Kit** (`packages/kit`) | Runs on the owner's computer. Builds the settings, shows the deposit address and checks the vault | Approve or withdraw. Its `setup` command needs only the agent's public key |
| **Helper** (`packages/helper-script`) | A local script that finds who sent first and opens the vault | Move money once a vault is open, or make any wallet a destination. It can report the wrong sender or refuse to open a vault |
| **Passkey pages** (`apps/approval-page`) | The setup page makes the passkey, shows the sender for the owner to confirm or reject, and tests the backup wallet. The approval page shows trades, withdrawals and exits | Change the program's rules. A dishonest page can mislead the owner about what they are signing |
| **Agent key** | Suggests trades, carries out approved ones and pays small fees | Approve or withdraw. If stolen, it can take some value from approved trades (see "What must be trusted") |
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
3. **The first transfer pays for setup.** It covers rent, the agent's starting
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
   **Add more money only when the kit says `confirmed` with no problems and
   the page's backup test is green.** Also compare both full wallet addresses.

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
start its own exit, which replaces it. During an exit, anyone can send the
vault's tokens to the exit wallet (a "sweep").

**Send SOL only.** Any other token sent to the deposit address gets stuck.
After opening, anyone can move SOL from the deposit address into the vault
(`sweep_in`), and only there.

### What must be trusted

- **The page.** A dishonest page could show one thing and ask the passkey to
  sign another. The passkey works only at the exact page address where it was
  made. If that address is lost, so is the passkey, and only the backup
  wallet's recovery above is left.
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
  the approved minimum, within the trade limits. If the owner also approves a
  bad proposal, such as one shown by a dishonest page, the loss can be larger,
  but still within those limits.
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

- **An Internet Computer helper.** It would replace the local script and use the
  same first-sender rule and test cases. It would be built and tested locally
  first.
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

**Still undecided:** whether the real version needs a backup wallet, whether
deposits from other wallets should be returned (today the helper only opens
vaults), whether proposals should be private, and how larger approvals could be
checked separately from the page.

**Required before real money,** besides the review and testing in the
[status page](STATUS.md): a way to recover other tokens sent to the deposit
address, and removing or disabling the older `create_vault` path.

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
