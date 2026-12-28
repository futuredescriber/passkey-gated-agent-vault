# Kit

The owner's command, `agent-vault`. It builds a direct wallet-opening setup
(`vault-settings-v2`), manages the setup's address lookup table, checks a
pinned release manifest and exact wallet-opening transaction before signing,
verifies finalized vaults through your own RPC, manages the vault's refund
key, closes vaults, sweeps stray tokens, and wraps later plain-SOL top-ups. It
requires Node 20.19 or later. Its one runtime dependency, `@noble/curves`
2.4.0 (pinned in `package-lock.json`; install with `npm ci`), checks the BLS
signatures of Internet Computer certificates; only the canister checks of
`verify-release` and `check-opening` load it.

Pre-release and not audited. It works only on devnet and local networks, and
refuses mainnet and testnet. Use test money only. Mainnet can be turned on
only by an explicit opt-in that is off by default
([Mainnet opt-in](#mainnet-opt-in-off-by-default)); testnet is always refused.

## Use

```bash
kit=packages/kit/bin/agent-vault.mjs
node $kit agent-key                        # where the agent runs: makes its key, prints the public key
node $kit links --page https://HOST        # where to make your passkey (#do=enrol)
node $kit setup --agent-pubkey ADDRESS --passkey-code CODE --token MINT
node $kit prepare-table --invitation invitation.json
node $kit check-opening --manifest release.json --fingerprint HEX \
  --invitation invitation.json --wallet ADDRESS --amount LAMPORTS \
  --passkey-code CODE --proof proof.json
node $kit sign-opening --manifest release.json --fingerprint HEX \
  --invitation invitation.json --wallet ADDRESS --amount LAMPORTS \
  --passkey-code CODE --proof proof.json   # opens a local Wallet Standard page (Phantom, Solflare, Backpack)
node $kit status --open-signature SIG      # after the funding wallet submits wallet_open
node $kit close-table --invitation invitation.json
node $kit sweep-in                         # wrap later plain-SOL top-ups at the deposit address
node $kit sweep-stray                      # move non-SOL tokens sent to the deposit or vault address
```

For the local demo, choose SOL pairs interactively or pass
`--starter-pairs usdc,usdt,jup` with any subset. The local approval-page
validator provides test mints at those addresses. On devnet use `--token MINT`
with the intended devnet addresses. Choose `--token-list fixed` (default) or
`--token-list expandable` at creation. To enroll another mint in an expandable
vault, open the approval page, choose **Add trade token**, and review the full
mint address before signing. `--token-list any` opens the first trading sleeve
without a list: it can trade any token that passes the program's checks, takes no
`--token`, and can never be changed. The summary says what that gives up; see
[the architecture](../../docs/ARCHITECTURE.md).

A vault has a treasury (sleeve 0), where the opening and deposits land and
withdrawals leave, and one to three trading sleeves. The treasury never
trades: the program refuses a swap there. `--sleeves sol,sol,usdc` says what
each trading sleeve trades against (wrapped SOL or USDC); without it there is
one, on SOL. The tokens and list mode above are the first trading
sleeve's. The others open with an empty expandable list. Money reaches a
trading sleeve only by a move the passkey approves, of any amount
(`docs/SLEEVES.md`).

The vault has one daily limit for SOL and one for USDC, for all sleeves together:
in any 24 hours, buys can spend at most this much more than sales bring back.
`--day-limit` and `--max-day-limit` set the SOL one, `--day-limit-usdc` and
`--max-day-limit-usdc` the USDC one. The numbers are lamports (1 SOL is
1000000000) and USDC base units (1 USDC is 1000000), so `--max-day-limit 5`
would be 5 lamports, for good; `setup` shows the amounts before you confirm.
Only the pages take dollars. The limit can be changed later with the passkey, on the approval page
(`#do=daylimit`); the maximum never. One trade and sales have no limit
([what that leaves open](../../docs/ARCHITECTURE.md#trading)).

`node $kit help` lists every option. Every command takes `--json`, except
`refund-key`, which refuses it. `status` exits with code 2 if the state is
`stop`. `close` exits with code 0 only if the vault is closed and nothing is
left, and `sweep-stray` only if nothing is left. Any error exits with code 1.

Files are kept in `~/.config/agent-vault/devnet` (or `AGENT_VAULT_HOME`),
which must be private (`0700`). Its `config.json` (`0600`) can hold
`programId`, `network` (`devnet` or a genesis hash), and `rpc`. Supply
required settings in `config.json` or on the command line. Nothing falls back
to a test key.

## Mainnet opt-in (off by default)

**This is an unaudited prototype, and mainnet means real funds.** Nothing has
been deployed or run on mainnet. Every command that uses an RPC refuses
mainnet (by genesis hash) unless you turn it on yourself, in one of two ways:

- `--allow-mainnet` on that command, or
- `AGENT_VAULT_ALLOW_MAINNET=1` in the environment (only exactly `1` counts).

Nothing else turns it on: not `config.json`, a setup or invitation file, a
release manifest, a link, or what an RPC answers. When it is on and the
network is mainnet, the command prints one warning on standard error, and
`sign-opening`'s local page shows it too. Turning it on changes nothing on
devnet or a local network, and testnet stays refused. A mainnet RPC URL must
still be `https://` (plain `http://` only on this computer). The program id
comes from your pinned release or `--program-id`; none is built in. The other
texts and defaults were written for test networks ("test SOL", the `devnet`
folder name, the default daily limits), so read them with that in mind.

In code, `requireTestNetwork(network, urls, { allowMainnet })` in `src/rpc.js`
is the check, `mainnetAllowed({ flag, env })` reads the two ways above, and
`verifyRelease`, `prepareTable`, `closeTable` and `signOpeningInBrowser` take
`allowMainnet` (default `false`) and pass it on. None of them reads the
environment.

## Commands

- **`agent-key`** creates `agent.json` (`0600`), never overwrites it, and
  prints only the public key. `setup` needs only the public key, so the agent
  can run on another computer.
- **`setup`** builds a direct wallet-opening setup (`setup` record version 3,
  settings code `vault-settings-v2.<programId>.<base64url>`). It shows every
  setting and asks for your decision at the terminal itself (`/dev/tty`), so
  an agent cannot answer through standard input. `--unattended` skips the
  prompt and is for tests only (`AGENT_VAULT_TEST=1`, `--copy`, devnet/local).
  After you type `yes`, `setup` runs in order and stops at the first failure:
  1. re-checks earlier setups;
  2. saves a new per-vault refund key in `refund-keys/` (`0600`, in a `0700`
     folder, never overwritten), reads it back, and verifies it matches;
  3. saves the setup record (version 3, `0600`, never overwritten) in two
     folders (`setups/`, and the one you name with `--copy` or when asked) and reads both copies back;
  4. reads the saved setup back and runs `checkBeforeDeposit` again.

  Only when all four steps pass does it print the `vault-settings-v2`
  invitation settings code (`invitationSettings` in `--json`). The setup holds
  only the refund key's public address; only `refund-key` ever prints the
  private key, and only at your terminal. **Withdrawals and closing pay only
  the funding wallet that signs `wallet_open`.** Use a wallet you control and
  have backed up, never an exchange or a wallet the agent can access.

  If an earlier setup is still unopened, `setup` asks you to type
  `I have not sent anything` at the terminal (or pass
  `--i-have-not-sent-anything` with `--json`) before creating another. Legacy
  setups (backup-wallet, v1, v2, or `vault-settings-v1`) are always refused
  with their file path and never modified.
- **`verify-release --manifest FILE --fingerprint HEX [--page-url URL] [--rpc URL] [--ic-url URL] [--ic-root-key HEX]`**
  checks the manifest fingerprint, on-chain program bytes against
  `programs/vault/target/deploy/vault.so` (or the manifest hash/length),
  upgrade authority, and page files (local checkout or hosted `--page-url`
  including `/` and `/setup/` navigation routes). Reads the chain fresh each
  run. When the manifest names a page canister (`canister`), it adds four
  checks, each read from Internet Computer certificates whose BLS signature
  is checked against the root key (`src/ic.js`):
  - `canister module`: the module hash at `/canister/<id>/module_hash`
    (a `read_state` request) equals the manifest's.
  - `canister controllers`: the controllers at `/canister/<id>/controllers`
    equal the manifest's list (empty once locked).
  - `canister permissions`: who holds the asset canister's own `Commit`,
    `Prepare` and `ManagePermissions` permissions, from the certified replies
    of anonymous `list_permitted` update calls. With no controllers in the
    manifest, all three lists must be empty: a principal holding one can still
    change the pages.
  - `canister pages`: the canister's `certified_tree` (a query whose reply
    carries the canister's certified data in a certificate) must hash to that
    certified data, and its `http_assets` entries must equal the manifest's
    page hashes, with only aliases of HTML files extra.

  For an IC mainnet canister (`"network": "ic"`) the root key is the mainnet
  key pinned in `src/ic.js`, the requests go to `--ic-url` (default
  `https://icp-api.io`; any gateway works, as nothing it says is trusted
  without a certificate), and the manifest's origin must be
  `https://<id>.icp0.io`. For a local replica (`"network": "local"`, only in
  `local-validator` manifests) `--ic-url` must be on this computer and
  `--ic-root-key` gives that replica's DER-encoded root key in hex; the report
  labels it as a local key. What is not covered: response headers (the asset
  canister's v2 certification), which only the HTTP gateway checks, and
  `--page-url` responses, which are hashed but not certificate-checked by the
  kit. A manifest without canister fields gets no canister checks and a note
  saying so.
- **`prepare-table --invitation FILE [--state-dir DIR] [--rpc URL]`** uses
  `agent.json` to create and extend a per-setup address lookup table holding
  the 9 non-signer fixed `wallet_open` accounts and starter mints. Add the
  printed address as `lookupTable` in the invitation JSON. An invitation that
  already names a table reuses it after checking authority, contents, and
  activation. Keep the table state directory (`tables/` in kit home by
  default) across retries and concurrent calls: it records setup hash,
  candidate address, and transaction signature before sending so retries
  resume safely.
- **`close-table (--invitation FILE | --lookup-table ADDRESS) [--state-dir DIR] [--agent-key FILE] [--rpc URL]`**
  deactivates an active setup lookup table (signed by `agent.json`), reports
  remaining cooldown slots (~513 slots) while deactivating, and closes a
  cooled-down table to reclaim its rent back to `agent.json` and remove the
  local `tables/` state files. Rerunning on an already-closed table succeeds
  idempotently.
- **`check-opening --manifest FILE --fingerprint HEX --invitation FILE --wallet ADDRESS --amount LAMPORTS --passkey-code CODE --proof FILE [--max-network-fee LAMPORTS] [--transaction BASE64] [--rpc URL]`**
  verifies the release, matches the owner's independently saved enrollment
  `--passkey-code` to the setup's committed passkey slot, resolves the lookup
  table from chain, builds (or decodes `--transaction`) the v0 `wallet_open`
  transaction, validates every instruction and account (allowing only
  `ComputeBudget` siblings: this checks the message before the wallet signs
  it, so it refuses `Lighthouse` and `SPL Memo v2`, which the program and the
  finalized receipt check still accept when a wallet adds them while
  signing), flags an
  `agentFee` above the release default, snapshots the vault, starter mints,
  payer, and wrapped-SOL account at one finalized slot, quotes the exact
  message fee against `--max-network-fee` (default 500,000 lamports), checks
  that the funding wallet covers funding plus fee and is left either empty or
  at least rent-exempt, and prints the exact unsigned v0 message for the
  wallet to sign.

  An invitation JSON has the shape
  `{"release":"<fingerprint>","settings":"vault-settings-v2.<programId>.<base64url>","lookupTable":"<address>"}`.
  The proof JSON (`proof.json` from `/setup/#do=wallet-open`) has
  `expiresAt`, `clientDataJSON`, and `secp256r1` (base64 instruction data).
- **`sign-opening` (same flags as `check-opening`, plus `[--port PORT] [--no-open]`)**
  runs the full `verify-release` and `check-opening` checks first, then starts
  an ephemeral `127.0.0.1` page authenticated by a per-session token in the URL
  fragment so a desktop Wallet Standard extension (Phantom, Solflare, Backpack)
  can sign and submit the exact verified v0 opening transaction. On devnet it
  uses `solana:signAndSendTransaction` (falling back to `solana:signTransaction`
  + kit RPC broadcast); on a local test validator it uses
  `solana:signTransaction` and broadcasts through the kit RPC. The kit's RPC URL
  is never sent to the browser. Testnet is refused, and mainnet too unless you
  opt in (above); then it uses `solana:mainnet` like devnet. Mobile wallet
  handoff (Android MWA and iOS Safari Universal Links) is not built yet.
- **`status [--setup FILE] --rpc URL [--open-signature SIG]`** checks the
  vault on-chain (`checkVault`, below). Before opening it reports `waiting`.
  Once opened, pass `--open-signature SIG` (the finalized `wallet_open`
  transaction signature); after verification, the kit caches it beside the
  setup in `.openSignature` and reports `confirmed` along with the verified
  source wallet and the deposit (`intake`) address for later plain-SOL
  top-ups.
- **`links [--page https://HOST]`** prints the enrolment link (`#do=enrol`). With `--setup`, `--rpc`,
  and `--open-signature` (or cached `.openSignature`), once verified as
  `confirmed`, it prints a `#do=check` link carrying `setup` and `openSig`
  (never your RPC URL or program ID — a page that pins no endpoint asks for one: use a
  different RPC there, so one endpoint cannot mislead both).
- **`refund-key [--setup FILE] --rpc URL [--open-signature SIG]`** shows the
  vault's refund key only at your terminal (never in stdout, refuses `--json`)
  after verifying the finalized vault and tag-29 opening receipt. Keep it off
  the agent's computer; closing can pay only the verified source wallet.
- **`close [--setup FILE] --rpc URL [--key-file FILE] [--open-signature SIG]`**
  closes a verified vault for good using the refund key. See "Closing a vault"
  below.
- **`sweep-stray [--setup FILE] --rpc URL [--key-file FILE] [--open-signature SIG]`**
  moves non-SOL tokens sent to a confirmed vault's deposit (`intake`) address
  or the vault's own address to the source wallet, closing those accounts to
  return rent there too. The refund key pays only fees and any new payout ATA
  rent. Asks you to type `sweep` at the terminal (`--confirm-sweep` is test
  only with `AGENT_VAULT_TEST=1`). Keeps no progress file; rerun safely.
- **`sweep-in [--setup FILE] --rpc URL [--key-file FILE] [--open-signature SIG]`**
  wraps later plain-SOL top-ups sitting at the vault's `intake` address into
  sleeve 0's wrapped-SOL account (`sweep_in`, tag 23). Refuses unopened,
  closed, or mismatched vaults (closed vaults use `close`), refuses the
  vault's refund key as fee payer, and uses `--key-file FILE` (`0600`) or
  `agent.json` for the 5,000-lamport network fee. In JSON,
  `observedDepositLamports` is the sampled balance before sending; zero skips
  the transaction; `swept: true` means the transaction finalized.
- **`demo [--starter-pairs usdc,usdt,jup] [--token-list fixed|expandable]`**
  runs the local browser demo on a fresh `solana-test-validator` with
  throwaway keys (about 2 minutes): virtual passkey enrolment, `wallet_open`
  setup, and an approved practice swap using the first selected mint. Never
  connects to devnet or mainnet. Requires Solana tools and Rust; installs
  Playwright/Chromium inside `apps/approval-page/` on first run.

## Release manifest generation

To generate a manifest for a local validator test build:

```bash
node scripts/release-manifest.mjs --local-validator --allow-dirty \
  --out release.json --network GENESIS_HASH --program-id ID \
  --upgrade-authority ADDRESS --origin ORIGIN
```

An ordinary release omits `--local-validator` and `--allow-dirty`, requires a
clean checkout, deployment-matched page pins, and
`programs/vault/target/deploy/vault.so`, and optionally records a
`solana-verify` build with `--verified-build <build-info.json>` (see
[programs/vault/README.md](../../programs/vault/README.md#reproducible-container-build-and-verification))
or a custom container with `--build-container` and `--build-image-digest`. Use `null` for a locked
program. Obtain the expected fingerprint from a trusted channel outside the
invitation.

`--canister-id ID --canister-controllers none|ID,ID` adds the page canister:
`canister` holds its ID, the expected module hash (the SHA-256 of the pinned
asset canister Wasm in
[`apps/approval-page/canister/asset-canister.json`](../../apps/approval-page/canister/asset-canister.json)),
the sorted controllers (`none` once locked), and where the Wasm comes from.
A release names an IC mainnet canister and needs `--origin
https://<id>.icp0.io`; a `--local-validator` manifest names a local replica's.
Without the flags, `canister` is `null`. Manifests made before this field
existed have no `canister` key; they keep their fingerprints and get no
canister checks.

## Closing a vault

`close` ends an open vault for good, without its passkey, and moves everything
it holds to its source wallet (the funding wallet that signed `wallet_open`).
It cannot pay any other wallet. In a vault with trading sleeves it sweeps
every sleeve, treasury first, each by its own index. Closing takes effect at once, cannot be
cancelled, and has no delay. The source wallet can also call
`close_to_source`: `recover --key-file FILE` accepts its key, with another key
as `--fee-payer-file`.

**`close` cannot verify off-chain who controls the source wallet.** It prints
the full address reported by its RPC. An RPC that lies could show your own
address while closing pays the funding wallet actually recorded on-chain.
**Check the full source address
with a second RPC before typing `close`.**

`status`, `refund-key`, and `close` verify the finalized vault account and the
named finalized tag-29 transaction (`--open-signature` or cached
`.openSignature`) and confirm its funding signer matches the vault's
`creator_wallet` and sole destination.

**Give each vault its own refund key,** as `setup` does. Reusing a key links
vaults publicly and lets a thief close all of them.

```bash
node $kit close [--setup FILE] [--key-file FILE] [--open-signature SIG]
```

- Uses the setup's saved refund key, or `--key-file` (`0600`) on another
  computer. Never overwrites or deletes a key file.
- Asks you to type `close` at `/dev/tty`, even with `--json`
  (`--confirm-close` is test only with `AGENT_VAULT_TEST=1`).
- The refund key needs a small amount of SOL for network fees (5,000 lamports
  per transaction) and rent for any new payout ATAs (~0.002 SOL each, which
  lands with the source wallet). Fund it only when needed; `close` leaves any
  remaining balance on the key.
- Order of steps: `close_to_source`, `sweep_in` (wrapping any intake SOL),
  wrapped SOL (unwrapped as SOL), sleeve/vault excess SOL, setup tokens, then
  all other token accounts. Each account runs in its own transaction so junk
  or frozen tokens cannot block the rest.
- Accounts that cannot be closed (withheld transfer fees) are emptied without
  closing. Unclear or lagging RPC answers stop immediately instead of
  guessing: **rerun `close` after any problem** (it keeps no progress file and
  never closes twice).

Known limits:

- Refused transactions wait until their blockhash expires before giving up.
- A non-transferable or transfer-hook token can prevent `close` from exiting 0.
- Token-2022 ATA rent is estimated at 170 bytes; larger accounts require more
  SOL on the refund key.
- Does not move confidential Token-2022 balances.
- Software controlling your terminal can read the refund key or type `close`.
- The interactive typed `close` prompt is tested with a simulated network;
  local-validator tests pass `--confirm-close`.

## Getting funds out of a phone-opened vault without the page

This is an unaudited prototype; what follows was tested against the
kit's fake network (`test/recover.test.mjs`). Against the real program, only the
recovery of a newly opened vault with the source wallet's key was, on a local
validator (`test/e2e`).

A vault opened from the phone (the setup page's open flow) has no saved kit
setup, so `agent-vault close` cannot run for it. If the page's origin is lost
or the phone's browser storage is wiped, the money is stuck, not lost:
`agent-vault recover` sends the program's `close_to_source`, then the same
sweeps as `close`, and needs only what you saved offline.

Right after opening, save offline:

- the program's address (the setup page shows it under Details after opening);
- the vault address;
- the signature of the opening transaction;
- the settings code (`vault-settings-v2....`);
- a backup of the refund key, as a key file: the text the setup page shows
  under Details after opening (base58), or a JSON list of the same 64 bytes.

Either the settings code or the opening signature is enough to find the vault.
`--program-id` is always needed, and is your own saved copy: `recover` never
takes it from the settings code or `config.json`, refuses a code that names
another program, and shows the address before it asks. `--vault ADDRESS` alone works
only if the RPC can list the vault's history back to its opening. With the
opening signature the opening transaction is checked as `close` checks it;
with the settings code alone only the vault account is checked.

```sh
agent-vault recover --dry-run --rpc URL --open-signature SIG --program-id ID \
  --key-file REFUND_KEY.json --fee-payer-file FEE_PAYER.json
agent-vault recover --rpc URL --open-signature SIG --program-id ID \
  --key-file REFUND_KEY.json --fee-payer-file FEE_PAYER.json
```

`--key-file` must be the refund key or the source wallet's key; any other key
is refused before anything is sent. `--fee-payer-file` is any key with a little
SOL for fees and rent, because a phone-held refund key usually holds none.
The source wallet's key needs one: it signs only `close_to_source`, and the
fee payer signs everything else.
The dry run simulates what it can, signing and sending nothing. It
prints `would FAIL` with the node's reason when a step would be refused; a
`BlockhashNotFound` there means the node could not test it, not that the close
would fail. Before the vault is closed only the first two steps can be
simulated; the sweeps after them are listed. The
real run asks you to type `close`. Money goes only to the source wallet read
from the vault, never to an address from an option. If it stops partway, run
it again: it reads the chain before each step. Mainnet needs `--allow-mainnet`
as elsewhere.

Do not keep the source wallet's key on the computer that runs the agent. The
refund key path is the one to prepare.

## Before opening (`readSetup` and `checkBeforeDeposit`)

`readSetup` decodes the exact bytes that are hashed and enforces every
configuration rule the program checks (refusing older backup-wallet setups,
`vault-settings-v1`, non-tag-29 mode bytes, and non-signing agent/refund
addresses). `checkBeforeDeposit` checks that:

- the RPC is on the setup's network and the program is deployed and executable;
- neither the vault nor the deposit address has been used (`processed`
  accounts and `confirmed` signatures);
- at current rent, funding `X` (0.06 SOL) leaves a positive remainder to wrap
  after vault rent, wSOL ATA rent, and `agentFee`, and `agentFee` can cover a
  new agent account's rent minimum;
- the network matches the setup.

The defaults (`DEFAULTS` in `src/setup.js`) are devnet placeholders: a daily limit and maximum of
1.25 SOL and 250 USDC, 0.01 SOL for `agentFee`, 2 minutes
execution window (`--execution-window`, 30 to 600 seconds, fixed once the vault
opens; every sale of a sale list shares it), and an empty `fixed` token list. **A fixed vault with no
listed tokens can never trade**; pass `--token`, `--token-list expandable` or `--token-list any`.

## Vault verification (`checkVault`)

`checkVault({ rpc, setup })` takes `{ network, programId, bytes, openSignature }`
and returns `state`, `creator`, `exits`, `reasons`, and `opening`:

| State | Meaning |
|---|---|
| `waiting` | Vault does not exist on-chain yet, or `openSignature` is missing / not finalized yet |
| `confirmed` | Finalized vault account (4,628 bytes) matches the setup, `opened == 1`, `creator_confirmed == 1`, sole destination is `creator_wallet`, and the finalized tag-29 receipt matches the setup, accounts, funding signer, and sibling allowlist (`ComputeBudget`, `Lighthouse`, `SPL Memo v2`). A closed vault is also `confirmed`, with its exit in `exits` |
| `stop` | Something is wrong (wrong network, program, size, setup bytes, receipt mismatch, disallowed sibling, or unexpected exit). Stop immediately |

The setup page ships exact copies of `receipts.js`, `check.js`, `reads.js`,
`setup-rules.js`, `opening-rules.js` and `v1.js` in
`apps/approval-page/setup/kit/`. After editing any of
those files, run `node apps/approval-page/scripts/page.mjs copy`, `hashes`,
and `check`.

## Tests

```bash
cd packages/kit && npm test     # needs python3 for the terminal tests
```

Covers setup rules, release manifests, the IC certificate checks
(`test/ic.test.mjs`, on certificates recorded from the IC mainnet and a local
replica in `test/fixtures`; `node test/record-ic-fixtures.mjs local|mainnet`
records them again), lookup table preparation/closing,
`check-opening` preflight, tag-29 receipt verification (including Lighthouse
and Memo v2 siblings), `close`, `sweep-in`, `sweep-stray`, and CLI terminal
flows against simulated RPCs, the mainnet opt-in at each entry point
(`test/mainnet-opt-in.test.mjs`, against fake RPCs that only say they are
mainnet), and the phone opening: the v1 transaction
format (SIMD-0385, `v1.js`) and the opening built and checked as one
(`opening-rules.js`). `programs/vault/test/kit.test.mjs` checks kit
rules against the real program in LiteSVM.

The phone opening on a local validator (needs Agave 4.5 or later, whose RPC
takes v1 transactions; `AGAVE_BIN` names its `bin` directory), Rust and Node:

```bash
AGAVE_BIN=DIR packages/kit/test/e2e/run.sh
```

It opens vaults with none and eight starter mints from v1 transactions built
by `buildOpening`, checks them with `checkVault`, and prints the compute units
used. It then closes the first with `recoverVault` and the source wallet's key,
after a dry run.

The canister checks against a running local replica are in
`apps/approval-page` (`npm run test:canister`, see its README).

Not tested: Solflare, Backpack, Android, Windows, `sweep-in` and `sweep-stray`
on devnet, and third-party public RPC providers (Phantom desktop/iOS, iOS
Safari passkeys, and the public devnet RPC were exercised in throwaway devnet
runs; see [STATUS.md](../../docs/STATUS.md)). The canister checks have not run
against a canister on the IC mainnet (none exists); only a mainnet `read_state`
certificate for another canister is checked, and the certified update call
(`list_permitted`) has run only against a local replica. Nothing has run on
Solana mainnet, with or without the opt-in. Nobody independent has audited
this code.
