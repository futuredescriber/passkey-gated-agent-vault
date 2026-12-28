# agent-vault (Hermes plugin)

Tools that let a Hermes agent work with a passkey-gated agent vault: make the
owner's phone setup link, find the vault the owner opened from it and fund
its refund key's approval fees, prepare a setup invitation, read back the opened vault, close the setup's address
lookup table, propose trades, and carry out the trades the owner approved.
This folder is the first trading-agent adapter of the
[passkey-gated agent vault](../../../README.md) and lives in the same
repository, so one commit covers the plugin, its verifier, the program and
the proofs.

**Pre-release and not audited. Devnet and local networks only; the kit's code
refuses testnet, and mainnet unless `allow_mainnet` is on. Use throwaway keys and test funds.** It is not
listed in the Hermes catalog.

## What the agent can do, and what only the owner can do

| The agent (this plugin, with the agent key) | Only the owner |
|---|---|
| Make the owner's setup link (a recorded, 24-hour invitation) | Open the link on the phone, make the passkey, and sign the opening with their wallet |
| Show its public key for the owner's kit | Make the passkey and the settings (the kit's `setup`, which keeps the vault's refund key on the owner's computer) |
| Check the pinned release and create the setup's lookup table (paying its rent) | Check the exact opening transaction with their own kit, sign the passkey proof, and sign and fund the opening with their wallet |
| Find the vault opened from its link, and pay its refund key's approval fees (a small, fixed amount) | |
| Read back the vault | Approve each trade with their passkey on the approval page |
| Record a trade proposal | Withdraw, close the vault, lock it down, add a token |
| Carry out an approved trade, within its window, through a route it is given | |
| Deactivate and close the lookup table, recovering its rent | |

The Solana program checks every passkey approval itself. Installing the plugin
grants no spending authority: the agent key cannot approve, withdraw, open a
vault, or choose where money goes. If the key is stolen, it can take the
difference between a fair price and the approved minimum on approved trades
([what must be trusted](../../../docs/ARCHITECTURE.md#what-must-be-trusted)).

## Install

Requirements: Hermes 0.23.3 or later, and Node.js 20.19 or later on the
`PATH`. Nothing is compiled; nothing is downloaded at load time.

The plugin is not in the catalog. Installing from a clone of this repository
(`hermes plugins install file:///PATH/TO/REPO#integrations/hermes/agent-vault`)
is the only route today, and Hermes warns that it is a local URL.

Installing asks for nothing. Hermes then shows `after-install.md`: start a
new session (`/new`) so the tools load.

**The agent key.** On first use, the first tool that needs the key and finds
none makes one (an ed25519 key from Node's `crypto`, in the bridge's internal
`new_key` command) and saves it as `AGENT_VAULT_AGENT_KEY` with Hermes's own
`hermes_cli.config.save_env_value_secure`, in the profile's `.env`. That tool's
result adds `agentKeyGenerated` with the key's public address (never the key).
Making a key runs under a lock file, `agent-key.lock` in the plugin's data
directory, so two tools called at once save one key. Under the lock the plugin
reads the key again (Hermes's `get_secret`, then the profile's `.env` through
`load_env`); if that read fails, it makes no key and the tool fails. After a
save it writes `agent-key.json` beside the lock, holding only the key's public
address. When that record exists but this session cannot see the key (a
worker whose settings were frozen before the save, for example), the tool fails
and asks for a new session (`/new`), so a second key never replaces the first.
To make a fresh key on purpose, remove both the key from Hermes's settings and
`agent-key.json`. A Hermes without `save_env_value_secure` gets a clear error
asking you to set the key yourself.
The vault's opening pays the agent key its agent fee, so a new key needs no
funding for `agent_vault_invite` (`agent_vault_prepare_invitation` pays a
lookup table's rent first, so it does).

The other settings are the plugin's own
(`plugins.entries.agent-vault.settings` in the profile's `config.yaml`, or the
plugin settings in the desktop app):

| Setting | Kind | Use |
|---|---|---|
| `AGENT_VAULT_AGENT_KEY` | secret (made on first use; optional to set) | The agent's key: a JSON list of 64 numbers (Solana's key file format). Hermes stores it in the profile's `.env`; the plugin reads it through `agent.secret_scope.get_secret` (and, under the key lock only, Hermes's `load_env`), never from a key file. Set it yourself to use a key you made |
| `rpc` | required | An `https://` devnet RPC, or a local validator at `http://127.0.0.1` |
| `page_rpc` | optional | An RPC URL that may appear in the owner's approval links. Without it, `agent_vault_propose_trade` gives the link's parts but no link |
| `refund_topup_lamports` | optional, default 2000000 | How much the agent sends to a vault's refund key for approval fees (0.002 SOL): once when `agent_vault_find_vault` matches the vault to an invitation, and as a refill in `agent_vault_propose_trade` |
| `allow_mainnet` | optional, default false | Only when exactly `true` do the tools pass the kit's mainnet opt-in to every network check; each result on mainnet then carries the kit's warning. Needs a kit copy that has the opt-in; without one the tools refuse the setting |
| `min_out_floor_bps` | optional, default 9700 | Mainnet only: the price floor of `agent_vault_propose_trade`, as a share of the output a fresh Jupiter quote expects (9000 to 10000). See "What the tool guards do" |
| `agent_max_lamports` | optional, default 50000000 | Mainnet only: `agent_vault_execute_trade` refuses while the agent key holds more than this (at least 20000000). See "What the tool guards do" |
| `JUPITER_API_KEY` | secret, optional | Jupiter's API key, used only by `agent_vault_execute_trade` with `route: "jupiter"` and by the mainnet price check of `agent_vault_propose_trade`. Read through Hermes's secret settings, passed only to the bridge's environment and sent only in Jupiter's `x-api-key` header; never read from a file, logged, or put in an error. Without it Jupiter's keyless, slower limit applies |
| `ic_url`, `ic_root_key` | optional | Where the page canister is read (default `https://icp-api.io`), and a local replica's root key (local-validator releases only) |

The canister checks need `@noble/curves` 2.4.0: run `npm ci` once in
`verifier/packages/kit` (it installs the version pinned in that folder's
`package-lock.json` from npm). Without it, a release that names a page
canister fails its canister checks and no invitation is made. No release
pinned today names one.

## The release fingerprint

The plugin trusts exactly one release: `release/manifest.json` and
`release/fingerprint`, files at the plugin's own commit. No tool takes a
fingerprint or manifest as input, and nothing downloads one. A new release
reaches users only as a new plugin commit, that is a new catalog pin, so an
owner who trusts the pin gets the fingerprint independently of the chat.
Record the plugin commit and the fingerprint as a pair. Every tool refuses
to run if `release/manifest.json` does not have the pinned fingerprint.

A maintainer pins a release with
`node integrations/hermes/scripts/pin-release.mjs --manifest FILE --fingerprint HEX`
(a `release` bundle from `scripts/release-manifest.mjs`; local-validator
bundles are refused). **Nothing is deployed yet, so no release is pinned:**
`release/fingerprint` is empty, and every tool
says so.

`verifier/` holds exact copies of `packages/kit` and `packages/vault-client`
at this commit (`node integrations/hermes/scripts/verifier.mjs check` compares
them); the bridge runs only that code.

## Tools

Each call returns JSON: `{"ok": true, "result": ...}` or `{"ok": false, "error": "..."}`.
The call that made the agent key (first use) also has `agentKeyGenerated`, the
key's public address, in its result.

- **`agent_vault_info`**: the agent's public key, the pinned release (fingerprint,
  program, network, page origin), the page where the owner makes a passkey
  (`/setup/#do=enrol`), and the kit `setup` command for the owner. No network.
- **`agent_vault_invite`** (`payout_wallet`, `amount_sol`, `starter_mints`, `token_list`, optional `agent_name`): makes
  the one link the owner opens on their phone. `payout_wallet` is the whole address of the wallet
  the owner will open the vault from, which becomes its only payout wallet: ask the owner for it. `amount_sol` is a decimal
  string of SOL (like `"0.1"`, converted exactly to lamports, at least the
  vault's minimum opening amount); `starter_mints` are at most 8 distinct
  addresses, never wrapped SOL (a fixed list needs at least one);
  `token_list` is `fixed` or `expandable` (the link's `mode`). Only the owner can
  choose no token list, on the page; `agent_vault_find_vault` then reports
  `tokenList: "none"`. `agent_name` is
  the agent's own name as the owner knows it (1 to 24 letters, digits, spaces
  and `. - _ '`, checked by the same `checkAgentName` the pages use; anything
  else fails the tool; empty or only spaces counts as not given). It is added last to the link as `name`, only when given,
  and the pages show it as a label from the link, next to the agent's key: it is
  never signed and never checked. It runs the
  same release check as `prepare`; if any check fails there is no link and no
  file. Otherwise it writes `invitations/<id>.json` (agent, payout wallet, mints, mode,
  amount in lamports, issue and expiry times 24 hours apart, `used: false`,
  and `agentName` when one was given; public values only) and returns the link
  (`<origin>/setup/#do=open&agent=...&salt=...&amount=...&mints=...&mode=...`, then `&name=...` when named),
  the invitation (`id`, `expiresAt`), the `payoutWallet` and a `followUp`. The id is the setup's
  32-byte salt. The link carries no RPC and no limits: the owner chooses those on the page. Returns at once.

  **After sending a setup link,** schedule the finder once, as `followUp`
  says: a Hermes cron job (the `cronjob` tool; from a shell,
  `hermes cron create 'every 1m' --repeat 30 PROMPT`) that calls
  `agent_vault_find_vault` every 60 seconds for 30 minutes and tells the owner
  `Your vault is open.` when it finds one, then stops. The finder only
  checks and never waits, so it may run unattended. **While
  `pendingInvitations` is above 0, call `agent_vault_find_vault` before
  answering the owner.** If the job has ended, that call, or the pass the
  other vault tools run, still finds the vault.
- **`agent_vault_find_vault`** (no arguments): while an invitation is unused,
  reads the agent's own finalized signatures (`getSignaturesForAddress`, 50
  per request, paging back with `before`) until it reaches one in
  `seen.json` or one older than the oldest unused invitation, and each new
  transaction (`getTransaction`, legacy, v0 or v1). A transaction it could
  not read, or a vault the kit cannot confirm yet, goes into `later.json`
  and is read again on the next call. For each `wallet_open` (tag 29) to the
  pinned program it rebuilds the setup and accepts the vault only if its
  salt is one of this agent's unused invitations (also one that expired
  before the owner opened the link: the owner has funded that vault, so it
  is adopted like any other), it names this agent, its mints and mode are the invitation's, its
  agent fee is the release default (`defaults` in the pinned manifest; the daily limits are the owner's choice), its
  first passkey was made at the pinned release's page origin (a vault made on
  another page is skipped and its invitation stays unused), and
  the kit's `checkVault` says `confirmed`, with the invitation's payout wallet as the
  wallet that opened it. An opening from any other wallet is not adopted, and its
  invitation stays unused: `otherWallet` lists its signature, without the vault's
  addresses. An invitation with no payout wallet (made before it was recorded)
  adopts nothing: make a new one. Anyone can open a vault that names
  the agent's key; any other vault gets nothing. `vaults/<vault>.json`
  records the found vault's settings code, opening signature, refund key,
  last top-up time and the invitation's `agentName` (when it had one), then its invitation is marked used (with the vault), and the agent key
  sends `refund_topup_lamports` to the refund key once. Returns
  `{found: [{vault, settings, openSignature, sourceWallet, toppedUp}],
  pendingInvitations, topUpRetries, otherWallet?}` (`pendingInvitations` counts the unused,
  unexpired ones); `settings` and `openSignature` are what
  the trade tools take. A top-up that did not land is reported
  (`topUpError`) and tried again on the next call (`topUpRetries`): the signed
  transaction is saved first and sent again unchanged until it finalizes or
  expires, so it lands at most once. Only one run at a time works on the
  data folder (`vaults.lock`). `refund_topup_lamports` below the rent-exempt
  minimum for 0 bytes plus 30,000 lamports is refused.

  **The other vault tools look too.** `agent_vault_status` (when the agent
  key is set), `agent_vault_prepare_invitation`, `agent_vault_close_table`,
  `agent_vault_propose_trade`, `agent_vault_propose_move`, `agent_vault_trade_status` and
  `agent_vault_execute_trade` run the same pass after they succeed, while an
  invitation is unused and at most once a minute (`finder.json` keeps the
  time of the last pass). Its result is in their `finder` field. A held lock
  or a failed read skips the pass and never fails the tool.
- **`agent_vault_prepare_invitation`** (`settings`, optional `lookup_table`):
  1. reads the settings code the owner's kit printed, and refuses it unless it
     names this agent, the release's program and network, and a passkey made
     at the release's page origin (the setup origin check);
  2. runs the kit's release check (`verify-release`), reading the chain fresh:
     fingerprint, program bytes, upgrade authority, the page files at the
     release's hosted origin, and the page canister when the manifest names
     one. Any check that does not pass returns the report with
     `invitation: null` and `link: null`;
  3. creates and fills the setup's lookup table (the kit's `prepare-table`),
     paid by the agent key, and waits for it to finalize;
  4. returns the invitation (`{release, settings, lookupTable}`), the owner's
     link (`<origin>/setup/#do=wallet-open&setup=...`, where `setup` is only the settings code's base64url part) and the owner's next
     steps, including their own `check-opening`.

  It returns at once and never waits for the owner. The agent's check cannot
  catch a link swapped later in the chat: the owner's own kit checks the
  exact transaction before the wallet signs.
- **`agent_vault_status`** (`settings`, optional `open_signature`, `release`,
  `wait_seconds`): the kit's check of the finalized vault account and its
  `wallet_open` transaction (`waiting`, `confirmed` with the source wallet,
  or `stop`), and, once confirmed, a `#do=check` link that anyone can use to
  check again with an RPC of their own. A `release` other than the pinned one
  is refused. Needs no agent key.
- **`agent_vault_close_table`** (`settings` or `lookup_table`): deactivates the
  table, reports the cooldown (about 513 slots), and closes it after the
  cooldown, returning its rent to the agent key. Call again until `closed`.
- **`agent_vault_propose_trade`** (`settings`, `open_signature`, `input_mint`,
  `output_mint`, `amount`, `min_out`, optional `sleeve`, the trading sleeve,
  default 1, and `approve_within_seconds`, 60 to 1,800, default 600): checks the vault is confirmed and not closing, runs
  the same release check as `agent_vault_invite` (any failed check makes no
  proposal and sends nothing; it adds the page fetches, up to 20 seconds each,
  to every proposal), then records the proposal (`record_proposal`). Returns its sequence number and,
  with `page_rpc` set, the approval link (`<origin>/#do=approve&...`, ending
  `&name=...` when the vault's record has an `agentName`), and
  `pageAddress`, the page's origin, which the agent says to the owner.
  First, for a vault that `agent_vault_find_vault` matched to an invitation
  (one with a `vaults/<vault>.json` record) and only then, it refills the
  refund key with `refund_topup_lamports` when the key holds under its
  rent-exempt minimum (for 0 bytes) plus 30,000 lamports, and the last top-up
  was over 24 hours ago. `refundTopUp`
  (`{sent, lamports}`) says whether it sent, and how much; a failed refill is
  reported there and does not stop the proposal.
  With a data folder it also writes a watch file and returns
  `watch: {command, file}` (see "Carrying out an approved trade" below);
  without one, `watch` is `null` and `watchMissing` says why.
- **`agent_vault_propose_move`** (`settings`, `open_signature`, `from_sleeve`,
  `to_sleeve`, `asset`, `SOL` or `USDC`, `amount`, optional
  `approve_within_seconds`): proposes a move between two sleeves of the vault.
  The owner's money arrives in the treasury (sleeve 0), which never trades, so
  a new vault's first proposal is a move to its trading sleeve. The daily limit
  does not count moves, and a move leaves the vault's total unchanged; the owner's
  approval is its only check. It refuses an amount the sending sleeve does not hold. Checks,
  result, link and watch file are the same as `agent_vault_propose_trade`'s.
- **`agent_vault_trade_status`** (`settings`, `open_signature`, optional
  `wait_seconds`): the current proposal: `none`, `pending` (with its
  approve-by time), or `approved` (with its execute-by time).
- **`agent_vault_execute_trade`** (`settings`, `open_signature`, `route`,
  optional `slippage_bps`): carries out the approved proposal. An approved
  move takes no `route`: one transaction with `execute_move`, after creating
  the receiving sleeve's account if there is none (the agent pays its rent).
  A trade needs a `route` and is one transaction: a compute-unit limit when the route sets one, `SyncNative` for
  wrapped-SOL sleeve accounts, `begin_swap`, the route, `finish_swap`. First,
  if missing, it creates the agent's input token account and the sleeve's
  output token account (the agent pays their rent). The program cancels the
  whole transaction unless the vault receives at least the approved minimum.
  The trade's transaction is built and signed once; if it fails or expires,
  nothing new is sent. `route` has three forms; in each, at most 16
  instructions, none may call the vault program, and only the agent key can
  sign:
  - a list of instructions
    (`{programId, accounts: [{address, signer, writable}], data}` with base64
    data): a legacy transaction, as before;
  - an object `{instructions, lookupTables, computeUnitLimit}`: a v0
    transaction that loads accounts from up to 16 address lookup tables
    (given as addresses; their contents are read from the chain, and a table
    that is not an active table of the lookup-table program is refused) with
    a compute-unit limit of at most 1,400,000;
  - the string `"jupiter"`: the plugin asks Jupiter's hosted API
    (`https://api.jup.ag/swap/v2/build`) for a route for exactly the approved
    mints and amount, with the agent key as taker and the sleeve's output
    account as destination. The answer is refused unless its amount and
    mints are the approved ones, its guaranteed minimum after slippage is at
    least the approved `min_out`, its swap instruction calls Jupiter's
    aggregator program and names the sleeve's output account, and nothing in
    it calls the vault program or needs another signer, and it echoes no
    platform fee. Only Jupiter's swap instruction (and, if any, idempotent
    creates, paid by the agent, of the agent's own token accounts or of the
    sleeve's output account, each once) is sent. A route through a third
    token can need the agent's own account for it: at most two such accounts
    are allowed. The agent pays each one's rent once (about 0.00075 SOL at
    2,575 lamports a byte) and keeps the empty account. The swap is sent as
    v0 with Jupiter's lookup tables and a 1,400,000-unit limit; no
    priority fee is set. The build is asked only after any account-creation
    transaction has finalized. Anything unusual that was not refused (such
    as no swap mode) is reported in the result's `routeNotes`.

  In the list and object forms no instruction may call the compute-budget
  program; the plugin sets the budget itself.

  **Simulation before sending (every form, every network).** The exact
  signed swap is simulated first (signatures checked, blockhash kept), and
  nothing is sent unless the simulation has no error, the agent key's SOL
  falls by no more than the fee the transaction implies (5,000 lamports a
  signature plus limit × price / 1,000,000 when a price is set) plus
  2,500,000 lamports of rent for each token account it may create (at most
  three), and the agent's input token account ends with no less than it held,
  no delegate, no close authority, and the same mint and owner. When the
  simulation cannot be run or read, nothing is sent. This watches only those
  two accounts: tokens in the agent's other token accounts, and a simulation
  that differs from what lands, are not covered.

  **A swap still in flight.** Before a swap is sent, its signature, the
  proposal's number and its last valid block height are written to
  `swaps/<vault>.json` in the data folder (never a key). A later execute for the
  same proposal that finds it checks that signature: while it may still land,
  the result is `{pending: true, signature, message}` and nothing new is sent;
  once its block height has passed with no landing, or it failed, the record
  is cleared and a new swap is built.

  **The router is Jupiter's hosted API, a third party. The owner's approved
  `min_out` is the only protection against its route:** the checks above read
  what Jupiter's answer says, not what its instructions do. The agent key
  signs the route, so the programs it calls can spend the agent key's own SOL
  and the token accounts of the agent that the route names. The vault itself
  gives up exactly the approved amount and must receive at least `min_out`,
  or the whole transaction is undone. This path has unit tests of the exact
  bytes sent; see the repository's status page for what has run on a chain.

**What the tool guards do.** The tools are called by a model, which can be
wrong or misled by what it reads. When the pinned release is on mainnet and
`allow_mainnet` is on, the tool layer adds these checks:

- `agent_vault_propose_trade` first asks Jupiter's hosted API to build a
  swap of the same mints and amount (50 bps of slippage; the route is never
  used) and reads its `outAmount` (the expected output) and
  `otherAmountThreshold` (the least after slippage). It makes no proposal
  when `min_out` is below `min_out_floor_bps` of the expected output (rounded
  up; default 9700, so 97%), or above the guaranteed output, which could
  never be carried out. When no quote can be had, it makes no proposal. The
  result's `priceCheck` holds the quote used: `amount`, `expectedOut`,
  `guaranteedOut`, `slippageBps`, `floorBps`, `floor`, `minOut`, the mints'
  decimals, and `quotedPrice` and `minOutPrice` (output tokens per input
  token, rounded down to 12 decimal places), all as exact strings, for the
  agent's message to the owner. Off mainnet there is no quote.
- `agent_vault_execute_trade` accepts only `route: "jupiter"`; routes given
  as instructions are refused. Off mainnet all three forms stay.
- `agent_vault_execute_trade` refuses, before it sends anything, while the
  agent key holds more than `agent_max_lamports` (default 50,000,000, 0.05
  SOL). The agent key signs the whole swap, so a bad route can spend its
  SOL; the ceiling bounds that loss. An opening pays the agent at most 0.01
  SOL and top-ups move SOL off the key, so normal use stays under it; fee
  money above it should be moved off the key.
- On every network, `slippage_bps` for the jupiter route is 1 to 300.

The Jupiter key comes only from `JUPITER_API_KEY`, passed only to the
bridge for a proposal or a jupiter route; no other environment variable of
the Hermes process reaches the bridge. These guards stop a mistaken or
misled agent that uses these tools. They do not stop anyone who holds the
agent key and writes transactions themselves, and they read Jupiter's
answer, a third party's, not what its route will do. The owner's own check
of the approval card remains the control, and the approved `min_out` is
what the program enforces. The guards have unit tests against a simulated
network only.

**Carrying out an approved trade.** `agent_vault_propose_trade` writes
`<data_dir>/watches/<vault>-<seq>.json` (mode 0600) holding the RPC URL, the
program id, the vault, the sequence number and the approve-by time. Its
`watch.command` (`node '<watch.mjs>' '<watch file>'`) runs `watch.mjs`, which
the agent starts in the background with the terminal tool, with notify on exit.
The agent starts it before replying with the approval link. The watcher reads
the vault account and the clock in one call every 2 seconds, through one RPC
client for its whole run, and holds no key, so it cannot approve or send
anything. It prints one line and exits:

| Exit | Meaning |
| --- | --- |
| 0 | Approved: the agent calls `agent_vault_execute_trade` |
| 2 | The watch file could not be read |
| 3 | A newer proposal replaced it, or it is no longer pending (executed or cleared) |
| 4 | The approve-by time passed, the approved trade's execution window passed, or the proposal could not be confirmed on chain before the approve-by time |

Read errors are retried. A missing vault or an older proposal number is treated
as a node that has not caught up, not as a replacement: the watcher keeps
polling until the deadline. The first good read sets the deadline by the
chain's clock, and later reads can only bring it closer, so a stalled chain
clock cannot keep the watcher running. The RPC URL stays in the watch file, never in the
command or the printed line. If no watcher is running (no data folder, or it
was not started), the owner can say "approved" in the chat instead.

**Waiting for the owner.** Only `wait_seconds` (at most 600) waits, polling
every 5 seconds. It is refused, with a clear error and no network call, in
unattended runs: cron jobs, single-query runs, the messaging gateway and any
session that is not the CLI, TUI or desktop app (and whenever the plugin
cannot tell).

## Disclosures

- **Solana RPC** (the `rpc` setting): every tool but `agent_vault_info`.
  Reads (`agent_vault_invite` makes only the release check's reads: the genesis hash and the program accounts;
  `agent_vault_find_vault` reads the agent's own address history and its transactions): `getGenesisHash`, `getMultipleAccounts`, `getSignaturesForAddress`,
  `getTransaction`, `getSignatureStatuses`, `getEpochInfo`, `getSlot`,
  `getLatestBlockhash`, `getMinimumBalanceForRentExemption`,
  `getTokenAccountsByOwner`, `getFeeForMessage`, `simulateTransaction` (before
  every swap). Sends (`sendTransaction`),
  signed by the agent key: the lookup table's create, extend, deactivate and
  close; `record_proposal`; token account creation; the swap transaction;
  System Program transfers of `refund_topup_lamports` to a found vault's
  refund key (once per matched invitation, then at most one refill a day).
- **Jupiter** (`https://api.jup.ag`): `agent_vault_execute_trade` with `route: "jupiter"`, and
  the mainnet price check of `agent_vault_propose_trade`. It sees the tokens,
  the amount and the agent's address, and the API key if one is set.
- **The release's page origin** (`agent_vault_invite`, `agent_vault_prepare_invitation` and `agent_vault_propose_trade`):
  `GET` of every page file in the manifest and of `/` and `/setup/`.
- **Internet Computer** (`agent_vault_invite`, `agent_vault_prepare_invitation` and `agent_vault_propose_trade`, when the
  pinned manifest names a page canister): one `read_state` request, three
  `list_permitted` update calls and one `certified_tree` query, anonymous, to
  `ic_url` (default `https://icp-api.io`); only certificate-checked answers are
  used.
- **Subprocess:** each tool call runs `node bridge.mjs` once in this folder,
  with an environment holding only `PATH`, for tools that sign or check
  the agent `AGENT_VAULT_AGENT_KEY`, and for the two that ask Jupiter
  `JUPITER_API_KEY` if one is set. It is stopped after 300 seconds. On
  first use, one more run (`new_key`, environment `PATH` only) makes the
  agent key.
- **Stored data:** Hermes stores the agent key in the profile's `.env` (a key
  the plugin made is saved there with `save_env_value_secure`). The plugin
  keeps an empty `agent-key.lock` and, once it has made a key, `agent-key.json`
  (that key's public address only) in its Hermes data directory. The
  plugin writes `invitations/<id>.json` (public values: agent address, payout wallet, mints,
  mode, amount, times, used flag, the agent's name if given) in its Hermes data directory, one per setup
  link, kept after they expire (marked used, with the vault, once found);
  `vaults/<vault>.json` (the vault's settings code, opening signature, refund
  key, last top-up time, the agent's name if the invitation had one and, while one is in flight, the signed top-up
  transaction); `swaps/<vault>.json` (the last swap sent, while it may still land: its signature, proposal
  number and last valid block height); `watches/<vault>-<number>.json` (what the approval watcher reads,
  including the `rpc` URL with any key in it); `seen.json` (signatures the finder has read); `later.json`
  (signatures to read again); `finder.json` (when the finder last ran); and lookup-table progress files (setup hash, table address,
  transaction signature; no keys) in its Hermes data directory, under
  `tables/`, so a retried `prepare` resumes safely; closing a table removes
  its files. No telemetry.
- **Not run by the plugin:** proof replay, `solana-verify` and the reproducible
  build. They are reviewer commands in the repository at the pinned commit
  (`node scripts/reviewer-demo.mjs`, see
  [Verifiable setup](../../../docs/VERIFIABLE-SETUP.md#what-a-reviewer-can-reproduce)).
- **No self-update:** the plugin never fetches or replaces its own files.

## Not built

- **No router of its own.** Nothing here finds a route or a price. A route
  comes from the caller, or from Jupiter's hosted API with `route: "jupiter"`.
  The trade must fit one transaction (1,232 bytes). No priority fee is set.
- **The settings never come from the plugin:** for the kit path
  (`agent_vault_prepare_invitation`), the owner's kit builds them; for the
  phone path (`agent_vault_invite`), the owner's phone setup page (`#do=open`)
  builds them. Either way, the vault's refund key stays off the agent's
  computer.
- No tool cancels a proposal, and nothing hands the checked opening message to
  a wallet app (as in the kit).

## Tests

In the repository (not part of the plugin folder):

```bash
python3 -m unittest discover -s integrations/hermes/test -p 'test_*.py'
node --test integrations/hermes/test/*.test.mjs
node integrations/hermes/scripts/verifier.mjs check
AGAVE_BIN=DIR integrations/hermes/test/e2e/run.sh   # local validator, about 5 minutes; Agave 4.5+ (v1 transactions), Rust and npm ci in programs/vault/test
HERMES_HOME="$(mktemp -d)" hermes plugins validate integrations/hermes/agent-vault
```

The unit tests use a simulated network. The end-to-end run uses a local
`solana-test-validator`, throwaway keys and the program tests' virtual
passkey for the owner's side. Results are in [STATUS.md](../../../docs/STATUS.md).
