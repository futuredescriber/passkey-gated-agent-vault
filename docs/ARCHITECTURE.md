# Architecture

**An unaudited prototype for test networks. Do not use it with real money.**
The [status page](STATUS.md) says what has been tested, what has not, and the
known limits.

This page has three parts. Keep them separate:

1. **What is built:** what the code does today. Change it only when the code changes.
2. **Where it is meant to go:** none of it is built.
3. **Why it works this way:** the main choices and what they cost.

## In short

![Passkey-Gated Agent Vault — 1. The Big Picture](diagrams/diagram-1-big-picture.jpg)

A Solana program holds the money an AI agent trades with. The agent suggests
trades and carries out the approved ones, but it cannot approve trades or
withdraw. **The owner approves each trade with a passkey, and the program
checks that approval itself.**

A vault does not exist on-chain until the owner opens and funds it directly
(`wallet_open`, tag 29) in one transaction signed by both the funding wallet
and the owner's passkey. Each vault has one passkey, one payout wallet, a
treasury and up to three trading sleeves. Opening fixes the maximum daily limits and token-list mode. Only
an expandable vault permits later passkey-approved mint additions. An owner may
also open a sleeve without any list (below).
**The funding wallet that signs `wallet_open` is the only wallet that
withdrawals and closing can pay.** Opening pays only Solana account rent
shortfalls and the agent's starting fee balance, and wraps the remainder as
wrapped SOL. Approved trades send their inputs to the executor. There is no
backup wallet, no helper, and no per-vault protocol fee. The trading strategy
stays outside this project, which is designed to plug into any trader. The
first adapter is a Hermes plugin (`integrations/hermes/agent-vault`); it has
no strategy and no router of its own.

**Not everything the program supports has a tool yet.** Only the kit's
`agent-vault recover`, given the source wallet's key file and another key to pay the fees, can close a vault
with the source wallet (tested on local networks only); no wallet app can
yet. Mobile wallet handoff
(Android MWA and iOS Safari Universal Links) is not built yet. The kit's
`sign-opening` command connects desktop Wallet Standard browser extensions
(Phantom, Solflare, Backpack) on localhost after `check-opening` verifies the
exact message. The Hermes plugin proposes trades and carries out approved ones,
but only along a route it is given. The sections below say where this matters.

---

## 1. What is built

![Passkey-Gated Agent Vault — 2. How Setup & Trading Work](diagrams/diagram-2-user-flow.jpg)

### The parts

| Part | What it does | What it cannot do |
|---|---|---|
| **Vault program** (`programs/vault`) | Holds the money and checks the rules for every action (`wallet_open`, trades, withdrawals, exits, top-ups, stray sweeps, mint enrollment) | See the browser screen or check prices |
| **Kit** (`packages/kit`) | Runs on the owner's computer. Builds `vault-settings-v2` wallet-opening setups, saves the vault's refund key, checks pinned releases (`verify-release`, including the IC page canister's module hash, controllers, asset permissions and page hashes from certified state), prepares and closes setup lookup tables (`prepare-table`, `close-table`), verifies a wallet-opening transaction before signing (`check-opening`), hands the verified v0 message to a desktop Wallet Standard browser extension on localhost (`sign-opening`), checks finalized vaults (`status`, `links`), shows the refund key (`refund-key`), closes a vault (`close`), wraps later plain-SOL top-ups (`sweep-in`), and sweeps stray tokens (`sweep-stray`) | Approve trades or withdraw. It cannot pay any wallet but the source wallet. Its `setup` command needs only the agent's public key |
| **Passkey pages** (`apps/approval-page`) | The setup page opens a vault on the owner's phone from the agent's link (`#do=open`: passkey, Phantom deeplinks or a Wallet Standard browser extension, a v1 `wallet_open` transaction), makes passkeys (`#do=enrol`), signs offline kind-14 wallet-opening proofs (`#do=wallet-open`), and verifies opened vaults (`#do=check`). The approval page shows a trade as one sentence and one button with every detail folded under Details, and shows withdrawals, exits, lockdowns, and mint additions. When the agent's link carries a name, both pages show it as plain text, as a label from the link that is never signed or checked: on the setup page it sits next to the agent's key in the first step, replaces "your agent" in the address row and "How you're protected", and appears in the opened sentence; on the approval page it replaces "your agent" in the done sentence; on both pages it sits next to the agent's key under Details, marked "name from the link, not checked". On the phone that opened the vault, both pages keep its refund key in the page address's browser storage; the approval page uses it only as the fee payer of passkey actions, and falls back to a pasted fee key when the phone has none. Both read through the endpoint the release pins (`PAGE_RPC`) when it pins one, and the owner can replace it under Details; a link cannot | Change the program's rules. A dishonest page can mislead the owner about what they are signing, and on the phone it holds the refund key. The only wallet a page talks to is the one that pays in the phone setup (the Phantom app, or a browser wallet extension), only to connect and sign. A pasted or linked refund key is refused |
| **Agent key** | A key, not an app. Whatever uses it can create/close the setup lookup table, suggest trades, carry out approved ones, and pay small fees. The Hermes plugin uses it | Approve or withdraw. If stolen, it can take some value from approved trades (see "What must be trusted") |
| **Hermes plugin** (`integrations/hermes/agent-vault`) | Gives a Hermes agent tools to show its public key, make the owner's phone setup link from a recorded invitation (`agent_vault_invite`), find the vault the owner opened from it in the agent's own finalized history (`agent_vault_find_vault`, also run by the other vault tools while an invitation is unused), check the release pinned at the plugin's commit and the owner's settings, create and close the setup lookup table for the kit path, read back the opened vault, record trade proposals, and carry out approved ones (`begin_swap`, a given route, `finish_swap`). For a vault found from its own invitation, the agent key sends the phone's refund key a fixed top-up once, and refills it at most once a day when it runs low. It runs exact copies of the kit's checks, with an agent key it makes on first use and saves through Hermes's secret settings (or one the user sets). It makes a key only when it can read Hermes's settings and finds none there, and no record in its data folder (which holds only the public address) says it already made one; otherwise the tool fails and asks for a new session. `agent_vault_invite` can take a short agent name (an empty one counts as none), which the plugin appends to the setup and approval links as a label. [README](../integrations/hermes/agent-vault/README.md) | Approve, withdraw, open a vault, or find a route. It never holds a refund key: the owner's phone or kit makes it. It sends nothing to a vault that did not come from its own invitation, or that a wallet other than the payout wallet named in the invitation opened |
| **Refund key** | A key that the kit makes for each vault, or that the setup page makes and keeps on the phone for a vault opened there. Once the vault is open, it can close it at once (`close_to_source`), which pays only the source wallet. On the phone it also pays the network fee of the owner's passkey actions | Choose where money goes, approve, trade, or lock down |
| **Source wallet** (funding and payout wallet) | The wallet that signed and funded `wallet_open`. It is enrolled as the sole payout wallet at opening and can also close the vault | Approve trades. **No standalone tool for closing with it exists yet** |

The vault account's layout and the program's rules that need only plain data
(positions, the payout checks, the rolling window, the sleeve index check,
and the rules of `withdraw`, `cancel_proposal`, `approve`, `lock_down`,
`exit`, `close_to_source`, `sweep`, `sweep_sol`, `sweep_stray`, `sweep_in`,
`add_token`, `remove_token`, `record_proposal`, `record_sales`, `approve_sales`, `load_sale`,
`begin_swap`, `finish_swap`, `execute_move`, `set_day_limit` and `wallet_open`) are in a separate crate,
`programs/vault/core`, with no Solana dependencies, so that Charon and
Aeneas can translate them to Lean (all 22 instructions,
[`formal-extracted`](../formal-extracted/README.md), with the assumptions
listed there; `wrap_sol`'s only such rule is the sleeve index check).
`wallet_open` reaches SHA-256, the passkey check and the sleeve address
search through a `Host` trait the program implements.

The kit and setup page share exact copies of the same checking code.
`packages/vault-client` builds instructions and reads vault accounts. The
earlier receipt/helper/Fueler prototype is preserved on the
`archive/dual-opening-with-helper` tag and removed from this branch.

![Passkey-Gated Agent Vault — 3. How Your Money Lives on Solana](diagrams/diagram-3-onchain-accounts.jpg)

The picture shows a vault with one sleeve. There can be up to four.

### Opening directly with the funding wallet

![Passkey-Gated Agent Vault — 4. Direct Wallet Opening](diagrams/diagram-4-wallet-open.jpg)

```mermaid
sequenceDiagram
    actor Owner as Owner (phone + source wallet)
    participant Page as Setup page
    participant Kit
    participant Agent as Agent key
    participant Solana

    Owner->>Page: 1. Make a passkey (#do=enrol)
    Page-->>Owner: Public passkey code
    Owner->>Kit: 2. Passkey code and agent's public key (setup)
    Kit-->>Owner: Saves refund key, prints vault-settings-v2 code
    Agent->>Solana: 3. Create setup lookup table (prepare-table)
    Owner->>Page: 4. Paste settings, wallet address, and amount (#do=wallet-open)
    Page-->>Owner: Kind-14 passkey proof (proof.json)
    Owner->>Kit: 5. Verify release, table, and exact message (check-opening)
    Kit-->>Owner: Exact unsigned v0 opening message
    Owner->>Solana: 6. Funding wallet signs and submits wallet_open (tag 29)
    Owner->>Kit: 7. Verify finalized opening (status, refund-key)
    Agent->>Solana: 8. Deactivate and close lookup table (close-table)
```

1. **Before `wallet_open`, nothing about the vault is on-chain.** The settings,
   agent fee (with opening mode byte 29), and a random 32-byte salt are hashed
   together. The vault address (`["vault", setup_hash]`) and deposit/intake
   address (`["intake", setup_hash]`) derive from that hash, so changing any
   setting changes both addresses. Both are program-derived addresses with no
   private key.
2. **One atomic transaction opens, funds, and activates the vault.** Tag 29
   (`wallet_open`) takes 10 fixed accounts (wallet signer, vault, sleeve,
   wrapped-SOL ATA, native mint, agent, System, Token, ATA program, instructions
   sysvar) plus up to 8 read-only starter mints per sleeve resolved through a per-setup
   address lookup table (ALT). The funding wallet signs the transaction, and
   the setup's passkey signs a kind-14 assertion at action counter 0 over the
   32-byte setup hash and the funding wallet's 32-byte address. The passkey
   message does not cover the funding amount: the funding wallet's own Solana
   transaction signature covers it, and `check-opening` verifies the exact
   amount and message fee before the wallet signs.
3. **Sibling instruction allowlist.** `wallet_open` walks every top-level
   instruction in the transaction via the instructions sysvar. Besides the
   opening instruction itself and its immediately preceding secp256r1
   precompile check (with zero account metas), it allows only `ComputeBudget`,
   `Lighthouse` instructions (meant for assertion guards; it can also create a small
   account at the signing wallet's cost), and `SPL Memo v2` instructions. Any other
   sibling instruction—or any CPI call below the top level—is rejected
   atomically.
4. **Exact allocations, zero protocol fee.** The funding wallet must supply at
   least `X` (0.06 SOL, a test placeholder). Only the vault account rent
   shortfall, the wrapped-SOL ATA rent shortfall, and the configured agent
   starting fee (`agent_fee`, 0.001–0.01 SOL; the kit and plugin default to 0.01) leave the funding amount. The
   entire remainder is wrapped into sleeve 0 as wrapped SOL. The funding signer
   is recorded as both `creator_wallet` and the vault's sole destination, the
   passkey is enrolled and marked proven, and the vault becomes active
   immediately. There is no unconfirmed intermediate state.
5. **Pre-signing verification.** Before the wallet signs, `agent-vault
   check-opening` verifies the pinned release manifest, resolves the lookup
   table, decodes every instruction and account, checks the owner's
   independently saved passkey code against the setup, reads the vault, starter
   mints, payer, and wrapped-SOL account together at a finalized slot, checks
   that the payer covers funding plus the quoted message fee under the owner's
   fee ceiling, and prints the exact unsigned v0 message.
6. **Post-opening verification and refund key.** After the opening finalizes,
   `status`, `links`, `refund-key`, `close`, `sweep-stray`, `sweep-in`, and the
   setup page's `#do=check` link verify the finalized vault account and the
   named finalized tag-29 transaction (`openSig`) against the setup and funding
   wallet. Once verified, `agent-vault refund-key` displays the vault's refund
   key at the owner's terminal. Keep it off the agent's computer. The agent can
   then run `agent-vault close-table` to deactivate and close the setup ALT
   after cooldown and reclaim its rent.

### Later top-ups and stray tokens

- **Plain-SOL top-ups (`intake` + `sweep_in`).** Once a vault is open, the
  owner (or anyone) can send plain SOL to the vault's deposit (`intake`)
  address. Later deposits do not enter the sleeve automatically: anyone can
  call `sweep_in` (tag 23) to wrap the intake's SOL into sleeve 0, and
  `agent-vault sweep-in` does this for a running vault using a fee key or
  `agent.json` (never the refund key). `agent-vault close` also sweeps any
  pending intake SOL during closing. Until swept in, intake SOL cannot be
  traded or withdrawn.
- **Send SOL only.** Non-SOL tokens sent to the deposit address or the vault's
  own address are not tradable. Once the vault is open, anyone can call
  `sweep_stray` (tag 27) to move them—and only to the source wallet—and
  `agent-vault sweep-stray` sweeps every such token account using the refund
  key for fees. Tokens with a transfer hook or that are non-transferable cannot
  be moved by the token program and stay where they are; an account holding
  withheld transfer fees can be emptied without closing.

### Trading

![Passkey-Gated Agent Vault — 5. The Passkey-Gated Trading Loop](diagrams/diagram-5-trading-loop.jpg)

1. The agent saves one proposed trade on-chain (`record_proposal`): the tokens,
   the exact amount going in, and the smallest amount that must come back.
2. The approval page shows it, and the owner's passkey signs that exact
   proposal (`approve`). The program checks the signature, the page address,
   the action, and its counter, so an approval cannot be reused.
3. Within a short execution window, the agent carries it out in one
   transaction: `SyncNative` (when wrapped SOL is involved), `begin_swap`, the
   external route, and `finish_swap`. The program sends the agent the exact
   approved input, the route runs, and `finish_swap` cancels the whole
   transaction unless the sleeve received at least the approved minimum.

In the Hermes plugin, the tool that proposes a trade also writes a small watch
file in its data folder and returns a watch command. Its description tells the
agent to start that command in the background before it replies with the
approval link, so that the agent is told when the owner's approval is on chain
(the command also ends when a newer proposal replaces it, it is cleared, or the
approve-by time or the execution window has passed; reads that show no vault or
an older proposal are treated as a lagging node and ignored). The watcher only
reads; carrying the trade out is still the agent's own step 3.

Each vault has one to four sleeves, fixed at opening
([sleeves design](SLEEVES.md)). Sleeve 0 is the treasury: its reserve is
wrapped SOL, and the opening, later deposits and withdrawals all use it. It
never trades: the program refuses a swap proposal that names it, and refuses
to open a vault whose treasury has a token list. The other sleeves are
trading sleeves whose reserve is wrapped SOL or USDC. Each trading
sleeve has its own list of up to 8 tokens it can trade; the daily
limit per reserve asset is shared by all sleeves. Money
moves between sleeves of one vault only by a move (`record_proposal` kind 3):
the agent records it, the passkey approves its exact terms (from, to, mint,
amount), and anyone may carry it out once with `execute_move` (tag 30) inside
the execution window. Only wrapped SOL and USDC can be moved. A move needs only
that approval: it has no size limit, does not count against the daily limit, and stays
inside the vault. The first trade therefore needs one approved move out of the
treasury first. Sleeves are numbers on chain; pages show "Treasury" and
"Sleeve 1" to "Sleeve 3", with an owner's own name beside the number only as an
unchecked label. At creation the owner chooses a permanent list mode for each
trading sleeve.
`fixed` is the default. `expandable` lets the owner approve one additional mint
at a time for that sleeve with the passkey (`add_token`, tag 28, kind 13,
which signs the sleeve number). Enrollment checks
the mint's extensions and consumes one slot while keeping the daily limit and
approval requirement in force. The passkey can also take a token off an
expandable list (`remove_token`, tag 34, kind 16), which frees its slot. That
is refused while the sleeve still holds units it bought of the token, or while
an approved trade of it there can still run; a request that waits for approval
is cancelled instead, so a request alone cannot block a removal. An agent that
never asks to sell a token the sleeve holds can: only the agent records sales.
The owner can then refuse its requests, lock down or close the vault. Lockdown and exit
disable both.

The third mode opens a sleeve with no list. It is never the default, and no link
can ask for it: the owner ticks it on the setup page, or passes
`--token-list any` to the kit and then ticks it on the page that signs. That sleeve may trade any token that passes the program's
mint checks, which refuse, for example, a mint whose tokens cannot be transferred
or whose issuer can take them back. They say nothing about what a token is
worth, and they accept a mint whose issuer can freeze accounts, which would stop a
sale. A frozen token also keeps its place among the eight positions. What is given up: with a list, a misled or hostile agent can only ask for
tokens the owner chose; without one it can ask to buy a token made to be
worthless or impossible to sell, and only the owner reading each request stops that. The passkey still
approves every trade, and the daily limit, minimums, eight positions at a time and
single payout wallet are the same. The mode can never be changed.

An empty
fixed vault can never trade. A vault can sell only tokens it bought and still holds.

**The daily limit.** Each reserve asset (wrapped SOL, USDC) has one limit for
the whole vault: in any 24 hours, what buys spend less what sales bring back
stays within it. At the opening the owner chooses it and a maximum for it. Nothing can
change the maximum. The passkey can change the limit under it
(`set_day_limit`, tag 35, kind 17): lowering works at once, raising starts 24
hours later, and until then the passkey can cancel it. The passkey signs whether the
change is a raise, and the program refuses it if the vault says otherwise, so a
false reading cannot pass a raise off as a cut. The pages take these
amounts in US dollars and convert them at the current SOL price; the passkey signs, and
the vault keeps, amounts of SOL and USDC, so a SOL limit's dollar value drifts
until the owner sets it again. The program reads no price.

What the limit does not do: it does not limit one trade, so one approved buy can use the whole
day's limit. It does not limit sales, so a sale approved with a bad minimum
can lose all the position is worth. It counts buys with a reserve asset, not everything
that leaves in that asset: a USDC sleeve that sells SOL it bought is making a sale.
The exact rules are in the [review guide](../programs/vault/REVIEW_GUIDE.md).

Several sales can share one approval. The agent records a list of up to eight
sales (`record_sales`), the passkey signs all of them at once
(`approve_sales`), and the agent carries them out one by one: `load_sale` puts
one entry in the proposal slot and the usual swap runs it, in its own
transaction, against its own minimum. A list only sells, into each sleeve's own
reserve, and its sales share one execution window. The page shows the total
minimum and then every sale ([sale lists](SLEEVES.md#sale-lists)).

### Getting money out

![Passkey-Gated Agent Vault — 6. Money In, Out & Emergency Exits](diagrams/diagram-6-exits-and-sweeps.jpg)

| When | Owner's passkey | Refund key or source wallet |
|---|---|---|
| **Before opening** | Signs the kind-14 wallet-opening proof | Funding wallet signs and submits `wallet_open` (tag 29). No vault exists on-chain yet |
| **Open (active)** | Withdraws to the source wallet (`withdraw`), closes the vault to it (`exit`), adds a mint to an expandable list or takes one off (`add_token`, `remove_token`), or locks down trading for good (`lock_down`) | Closes the vault immediately (`close_to_source`), paying only the source wallet |
| **Closed (exiting)** | No trade or move can be approved. A withdrawal to the source wallet still can; anyone can sweep remaining funds there | Anyone can sweep (`sweep`, `sweep_sol`, `sweep_in`, `sweep_stray`) to the source wallet |

Closing is an exit to the source wallet. It takes effect at once, cannot be
cancelled, and has no delay. **Once a vault is closed, it can never trade
again.** Anyone can then sweep its tokens and SOL to the source wallet.
`agent-vault close` does all of this with the refund key, and the
[kit's README](../packages/kit/README.md) has its rules and limits. Trade
limits do not apply to withdrawals or closing.

**The refund key** can only close an open vault (`close_to_source`). Give each
vault its own key: reusing a key across vaults links them publicly, and a thief
holding it can close all of them. It is also a small Solana wallet that pays
closing fees and new payout ATA rent; fund it only when needed with a small
amount of SOL.

**The source wallet can close an open vault too.** `agent-vault recover` does it
with the wallet's key file, or with the refund key, when the saved setup is
gone. It asks for the program's address, never takes it from a settings code,
and has the source wallet sign only `close_to_source`; another key pays. There is no way yet to do it from a wallet app.

### Where money can get stuck or be lost

These are accepted for test networks.

| If this happens | Result |
|---|---|
| Plain SOL is sent to the deposit (`intake`) address **before** `wallet_open` | That SOL is not used by `wallet_open`. Once the vault opens, `sweep_in` wraps it into sleeve 0; if the vault is never opened, that SOL is stuck |
| The owner signs `wallet_open` with a wallet they do not control (or an exchange) | That wallet is the sole payout destination for good |
| The passkey is lost after the vault opens | No more trades or passkey withdrawals, **but the refund key or source wallet can still close the vault and sweep everything to the source wallet** |
| The source wallet is lost after opening | Withdrawals and closing can only pay a wallet the owner cannot use |
| The source wallet's key is stolen after opening | The thief can close the vault and take everything |
| Non-SOL tokens are sent to the deposit address or the vault's address | After opening, `sweep_stray` moves them to the source wallet, except tokens the token program will not move (transfer hooks, non-transferable) |

**The vault's rent is never returned.** Opening pays rent for the 4,628-byte
vault account (room for four sleeves and a sale list, whatever is used), and vault
accounts are never closed, so closing a vault leaves that rent behind. At
mainnet's rate on 2026-12-01, that is (4,628 + 128) × 5,080 = 24,160,480
lamports (0.024160480 SOL). Rent can change.

### What must be trusted

- **The page.** A dishonest page could show one thing and ask the passkey to
  sign another, or mislead the owner during setup. The passkey works only at
  the exact page origin where it was made. If that origin is lost, the passkey
  stops working, though the refund key or source wallet can still close any
  open vault to the source wallet.
- **The kit and the owner's computer.** A compromised computer could build a
  misleading setup, pass a false address to the wallet, read the refund key
  when `refund-key` shows it, or type `close`.
- **The Solana connections (RPCs).** Each check relies on finalized accounts
  and receipts from its endpoint. A dishonest endpoint can fabricate them.
  Neither `close` nor `refund-key` can tell who controls the funding wallet: an
  RPC that lies could show the owner's own address while closing pays the
  funding wallet actually recorded on-chain. **Check the full source address
  with a second RPC before typing `close`.**
- **The agent.** If compromised, it can take the difference between a fair
  price and the approved minimum on each approved trade. If the owner also
  approves a bad proposal, the loss can be much larger. **The daily limit does
  not cap total value lost**: it counts only what buys spend beyond what sales bring back, a new
  day brings a new limit, and sales have none.
  One approval of a sale list covers up to eight sales, so a careless tap on a
  list can cost up to eight times as much as one on a single sale.
- **Whoever can update the program.** Until the upgrade authority is removed,
  they can change its rules. The pages warn when the program is not locked.

### Versions

This version's vault account is 4,628 bytes. The program, client, kit, and
pages refuse any other size, including the 6,300-byte accounts from before the
daily limit, the 5,593-byte accounts from before sale
lists, the 2,272-byte one-sleeve accounts and
the 7,062-byte accounts of earlier versions. Setup records use version 3 and settings codes use `vault-settings-v2`;
older backup-wallet setups, `vault-settings-v1` codes, and legacy receipt-mode
setups (tags 21 and 24) are refused with clear messages. There is no migration
code: deploy each incompatible version under a new program ID.

Every vault account starts with a tag that names its layout (`vault/v2`; `vault/v1`
before it). Any change to the layout needs a new tag. A test fails if a field's
place or a struct's size changes under the old tag, but not if only a number type or a
meaning does (`programs/vault/unit-tests/layout_tests.rs`). The program refuses an account with
another tag, even one of the same size.

**Close every vault before replacing a program in place,** whatever changed. A
new program with another layout refuses the old account in every
instruction, closing included, so whatever is still inside cannot leave until
the old program is deployed at that address again.

---

## 2. Where it is meant to go (not built)

**These are goals, not promises.** Some details are still undecided.

- **Static passkey pages on the Internet Computer (`*.icp0.io`).** The static
  setup and approval pages (`apps/approval-page`) will be hosted on an Internet
  Computer canister at its `*.icp0.io` origin. Using the canister origin is the
  chosen default to eliminate DNS and domain-registrar takeover risk, since
  passkeys are permanently bound to their origin.

  ![Passkey-Gated Agent Vault — 7. Passkey Pages & IC Hosting](diagrams/diagram-7-ic-passkey-pages.jpg)
- **Optional future IC Fueler / tip-jar canister.** Because direct wallet
  opening eliminates the helper canister and charges zero protocol fee in the
  vault program, the only ongoing IC hosting cost is serving the static passkey
  pages. An optional future Fueler / tip-jar canister (prototype preserved on
  `archive/dual-opening-with-helper`) could later accept voluntary SOL tips and
  sell them for IC cycles via Dutch auction with an Exchange Rate Canister
  floor, topping up the static passkey-page canister so it becomes completely
  self-sustaining without coupling the vault program or charging per-vault
  opening fees.
- **Additional mobile wallet handoff (Android MWA, other wallets) and
  source-wallet close.** Desktop Wallet Standard extensions (Phantom, Solflare,
  Backpack) are already supported by `agent-vault sign-opening` and `#do=open`,
  and iOS Phantom deeplinks are built in `#do=open`, while `#do=wallet-open`
  stays wallet-free and outputs `proof.json` for the kit. Closing outside tests
  still uses only the refund key (`agent-vault close`) or the passkey (`exit`).
  Future wallet integration will add Android Mobile Wallet Adapter (MWA),
  additional mobile wallets beyond Phantom (noting that iOS passkeys require
  real Safari rather than a wallet's in-app webview), and a way for
  the source wallet to sign, from a wallet app, `close_to_source` and sweep funds back if
  both the passkey and refund key are lost.
- **Sweeping `intake` SOL and stray tokens from the pages.** Vault accounts are
  never closed and their rent (0.024160 SOL at mainnet's 2026-12-01 rate;
  about half that on devnet) is never returned, even by `agent-vault close`.
  However, after an exit and `Send everything` on the approval page, any plain
  SOL still sitting at the deposit (`intake`) address or stray tokens on
  `intake`/`vault` remain unswept; today only the kit's `agent-vault close` and
  `agent-vault sweep-stray` sweep them, which a vault opened on a phone has no
  kit setup file for. The pages are meant to sweep those balances to the source
  wallet too, without the computer-based kit.
- **Locked versions.** Once reviewed and audited, the Solana program and the
  static IC passkey-page canister can have their upgrade authority /
  controllers removed so nobody can change them. Any future change would be a
  new deployment.
- **Reproducible build verification against a deployment.** The
  `solana-verify` build (`scripts/solana-verify-build.sh`) and the second
  container build (`Dockerfile.reproducible`) run in Docker and agree on one
  machine; a second machine and `solana-verify verify-from-repo` against a
  deployed program remain.
- **Optional token discovery.** Owners or agents could pick starter or
  expandable mints from configurable token directories or paste mints directly,
  with the setup committing to exact mint addresses.
- **More limits to choose from at the opening.** A limit per trade, per sleeve,
  or on sales or losses could be offered as options when a vault is created. The vault
  has only the daily limit today.
- **v2 standing limit orders and oracle-triggered stop-losses.** In v1, every
  trade requires a fresh passkey approval within a short execution window. A
  future v2 program (deployed under a new program ID) could allow a single
  initial passkey approval to attach standing exit rules to a trade—such as a
  take-profit limit order executable automatically whenever a route meets
  `min_out`, and an oracle-triggered stop-loss (e.g., Pyth or Switchboard)
  executable automatically if price crosses the owner's threshold—without
  requiring a second passkey tap.
- **A catalog-listed Hermes plugin and other agent adapters.** The Hermes
  plugin is built but not listed: listing needs a public repository, a pinned
  release and the owner's decision, and someone outside the project should
  reproduce its demo from the pin. Adapters for other agent platforms would
  share the invitation format and the verifier. No trade router (finding a
  route and a price) is built; whether one belongs here is undecided. See
  [Verifiable setup](VERIFIABLE-SETUP.md).
- **A fully checkable release.** Every link from a trusted release
  fingerprint to the deployed program, the page canister, and the Lean proofs
  should be checkable by an outsider at low cost, with what is proven, checked,
  and assumed stated separately. The largest open link is Rust-to-model
  correspondence beyond the extracted pure rules: the Charon/Aeneas extraction
  covers the plain-data rules of all 22 instructions, the account-check
  decisions, and the passkey approval byte checks (`webauthn.rs`, `message.rs`),
  while assuming the wrappers, syscalls (including SHA-256 and the secp256r1
  precompile), and `unsafe` byte cast. See the
  [verification roadmap](VERIFIABLE-SETUP.md#verification-roadmap).
- **Independent human security audit.** Lean 4 checks theorems about a
  hand-written model: payouts, approvals, replay, the agent key's limits, and
  leaving the vault ([every claim](../formal/CLAIMS.md)). The plain-data rules of all 22 instructions, the account-check
  decisions, and the passkey approval byte checks are extracted from the Rust
  and proven against that model; the
  wrappers' account handling, CPIs, syscalls (including SHA-256 and the
  secp256r1 precompile), and the cast from account bytes are assumed, and
  compiler/binary verification and an independent human audit remain open.
  [Model and proof scope](../formal/README.md)

Together, these let the vault operate **without any central operator or helper
service**. Even a locked deployment still relies on Solana, the Internet
Computer and its gateways, RPC endpoints, wallet apps, and passkey providers.

The [status page](STATUS.md) lists what is still undecided and what is needed
before real money.

---

## 3. Why it works this way

| Choice | Instead of | Why | Cost |
|---|---|---|---|
| **Rules enforced by a Solana program** | Hiding wallet keys from the agent on the same computer | Separate OS accounts are fragile; here the agent never holds a withdrawal key | Program bugs matter much more, and locked code cannot be fixed |
| **Passkey checked by the program** | Trusting a hosted service to approve | No server holds the owner's approval key | The owner must trust the page, and the passkey depends on its origin |
| **Direct wallet + passkey opening (`wallet_open`)** | A helper canister scanning deposit receipts | Zero helper dependency, zero protocol fee, zero compile-time keys, no stranded first-deposit race, and no unconfirmed limbo state | Opening requires a wallet signature and a per-setup lookup table (plain SOL still works for later top-ups via `intake` + `sweep_in`) |
| **Sibling allowlist (`ComputeBudget`, `Lighthouse`, `Memo v2`)** | Blocking all extra instructions or allowing arbitrary ones | Lets wallets attach priority fees, simulation guards, and memos while still blocking piggybacked transfers or CPIs | Wallets that inject unlisted programs cannot submit `wallet_open` directly |
| **Passkey, payout wallet, maximum daily limits, and list mode fixed after opening** | Changing any setting after a delay | Few settings can be attacked, and the vault stays small (4,628 bytes with room for four sleeves and a sale list) | Changing a maximum or a key means opening a new vault and moving funds |
| **One daily limit on buys less sales, for the whole vault** | Limits per trade, per sleeve and on sales | One number the owner can understand and change; money that trades back and forth is not counted twice, and no sale is ever blocked | One bad approval can use a whole day's limit, or lose a whole position in a sale |
| **Only the funding wallet can be paid** | A backup wallet or a page-generated recovery phrase | One payout wallet is simpler to verify, and a fake page cannot steal a recovery phrase | A lost or stolen funding wallet means lost money |
| **Closing at once, with no delay** | A delayed exit that can be cancelled | With one payout wallet, a delay cannot send money anywhere safer | A stolen refund key can stop trading for good, though it can pay only the source wallet |
| **Approval for every trade, for now** | Letting the agent trade autonomously within limits | Every trade requires explicit owner consent | Slower execution and no autonomous stop-losses |
| **Only vaults and approvals** | A full trading app | Any trading agent can plug in its own strategy | Needs an adapter before use with a specific trader |

## Read next

- [Status](STATUS.md): tests, known limits and what is next
- [Verifiable setup](VERIFIABLE-SETUP.md): release manifests, lookup tables, opening checks and the verification roadmap
- [Program README](../programs/vault/README.md) and
  [review guide](../programs/vault/REVIEW_GUIDE.md): the exact rules, and where
  to look for problems
- [Kit](../packages/kit/README.md) and
  [pages](../apps/approval-page/README.md): how each part works and how to
  test it
