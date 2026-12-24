# Status

**An unaudited prototype for test networks. Do not use it with real money.**
Nothing is released, no page is hosted, nothing is locked, and nobody
independent has audited the code. A throwaway program was deployed to devnet
for the runs listed below; it is older than this code.

This page is the state of `main` on 2026-12-24. How each result was
reached, and every older one, is in [History](HISTORY.md).
[Architecture](ARCHITECTURE.md) explains how the vault works.

## What is built

| Part | What there is |
|---|---|
| Program, `programs/vault` | 21 instructions, 3,904 lines of Rust (1,664 in `src/`, 2,240 in the rules crate `core/`; non-blank, non-comment, without tests), `vault.so` 110,616 bytes, no keys compiled in. `wallet_open` is the only way to open a vault. A 6,300-byte account holds a treasury that never trades, up to three trading sleeves, and one list of up to eight sales. A sleeve's token list is fixed, or changed only by the passkey, or, if the owner chose so at the opening, there is none |
| Client, `packages/vault-client` | Transaction builders and account decoding, no dependencies |
| Owner kit, `packages/kit` | A command line for setup, checking a release and an opening, closing and recovery. One dependency, `@noble/curves` |
| Pages, `apps/approval-page` | Static setup and approval pages: opening by phone or browser extension, trades, sale lists, moves, withdrawal, exit, adding or removing a token, lockdown |
| Hermes plugin, `integrations/hermes` | 10 tools and an approval watcher. It has no tool for sale lists and finds no trades of its own |
| Proofs, `formal` and `formal-extracted` | 55 claims about a hand-written model and 37 about the Rust rules, each [explained in plain words](../formal/CLAIMS.md) |
| Release checks, `scripts` | A reproducible build and a one-command [reviewer demo](VERIFIABLE-SETUP.md#measure-for-the-loop) |

## What has been tested

The latest run of each check. All of them ran on local networks, except the
fork tests (a local copy of mainnet state) and the devnet runs.

| Check | Result | At |
|---|---|---|
| Rust host tests | 62 and 5 passed | `96896b3` |
| Client, kit | 34 of 34, 228 of 228 | `96896b3` |
| Plugin | 90 Node, 41 Python | `96896b3` |
| Page unit tests and file hashes | 130 of 130; hashes match | `96896b3` |
| Hand-written model | 55 claims, on Lean's three standard axioms | `96896b3` |
| Extracted rules | Generated files match; 37 claims, 993 theorems, on the same axioms | `96896b3` |
| Built program (LiteSVM), and its fuzzer | 244 of 244; 50,000 longer fuzzer steps, no violation | `96896b3` |
| Pages in a browser | 80 of 81 with a virtual passkey; the failure was a new test's own setup, and its file then passed alone | `96896b3` |
| Reproducible build | Built with `solana-verify` on one computer and [recorded](../scripts/expected-build.json) | `96896b3` |
| Local validator | 6 of 6; none of them uses a sale list | `96896b3` |
| Page canister, on a local replica | The reviewer demo's checks passed | `96896b3` |
| Page canister test file | 9 of 9 | Older program, [sale lists](HISTORY.md#sale-lists-vaultsale-list) |
| Mainnet fork with Jupiter routes | 4 of 4 | Older program, `0827d9f` |
| Kit and plugin, end to end | 2 of 2 each | `96896b3` |
| Devnet, with Phantom | A first run, a Chrome rehearsal, two iPhone runs (Safari, Face ID) | Before sleeves and sale lists |

"Older program" means before a token could be removed from a list and before
sleeves without a list. CI repeats the first six on every push.

## What has not been tested

- **Devnet or a phone with the current program.** The devnet runs used an older
  one, without sleeves, moves, sale lists, token removal or sleeves without a
  list. No phone has opened the screens for those, the kit's screens, or the links that reopen a page in Safari or Chrome.
- **Mainnet.** Nothing has run there. It is not known whether mainnet RPC
  providers accept the v1 transactions that swaps and the opening use.
- **Other devices and wallets.** Android, Firefox, browsers without CSS
  `:has()`, third-party passkey managers, Solflare, Backpack and Android wallet
  handoff. Browser tests use a virtual passkey.
- **A second machine.** Nobody has repeated the reproducible build elsewhere,
  or compared it with a deployed program.
- **Internet Computer hosting.** The canister checks ran against a local
  replica only: not the mainnet, its gateway, or `*.icp0.io`. The kit does not
  check response headers, or that the pinned canister Wasm builds from source.
- **The plugin inside Hermes.** Its tools ran through a test script, not in a
  live session, from the catalog, with a real Hermes key store, with a frozen
  worker configuration, or on Windows.
- **The plugin with a real trade route.** The fork tests send v1 transactions
  and the plugin sends v0, where some routes do not fit and are refused.
- **`agent-vault recover` against the real program,** the typed `close` prompt
  against a real validator, and `sweep-stray` and `sweep-in` on devnet.
- **`host-local.mjs`** as root or with Tailscale, a mainnet-pinned page in a
  browser, and `close_to_source` signed by the source wallet on devnet.
- **A real lagging RPC node.** Old answers are simulated.
- **A Token-2022 transfer hook that runs.** `sweep_stray` is refused before any
  hook is called.
- **Full suites on Node 20.** CI uses Node 22; local runs used 22 and 26.

## Known limits

[Architecture](ARCHITECTURE.md#where-money-can-get-stuck-or-be-lost) lists where
money can get stuck and [what must be trusted](ARCHITECTURE.md#what-must-be-trusted).
Also:

**Money**

- **The vault's rent never comes back:** 0.032654 SOL at mainnet's 2026-12-01 rate.
- **SOL sent to the deposit address before the opening** is stuck unless that
  vault is opened later and `sweep_in` is called.
- **Selling limits count what a token cost, not what it is worth.** One bad
  approved sale of a token that has risen can lose more than the buy limit.
- **A token can be frozen by its issuer.** The program's mint checks accept one
  whose issuer can freeze accounts. A frozen token cannot be sold and keeps its
  place among a sleeve's eight positions; eight of them stop new buys. This is
  easier to meet in a sleeve without a token list. It also cannot be taken off a
  list while the sleeve holds some that it bought.
- **A sleeve without a token list trades whatever the agent proposes and the
  owner approves,** a worthless token included. This cannot be changed after the
  opening.
- **The agent can hold up a removal** by never asking to sell what the sleeve
  holds of that token. The owner can refuse its requests, lock down or close. One
  unit left over from a sale is enough, and may be too little to sell.
- **A cut in Solana's rent can cost a sale to SOL a little.** After a cut, the
  current token program can raise a wrapped-SOL account's recorded amount by the
  difference without any SOL arriving. A dishonest agent could then deliver that much less
  on one sale: at most about 0.002 SOL, once per account and cut. Read in the token
  program's source, not reproduced; which version runs on mainnet was not checked.
- **An approval covers exactly the terms the agent wrote.** With a minimum of
  one unit, ten approvals within an hour can lose 2.5 SOL at the program's
  largest limits. The pages warn about such a minimum.
- **A list's sales share one window,** 120 seconds unless set otherwise at
  setup. By arithmetic, a list of eight needs about 300 if each sale waits to
  be final.

**Closing and recovery**

- `close` and `sweep-stray` cannot tell who controls the source wallet. Check
  its full address with a second RPC before typing `close`.
- The refund key needs a little SOL for fees and for new token accounts. Close and recover set no priority
  fee, and `recover` does not send `sweep_stray`.
- An RPC that leaves an account out of both its listing and a direct read can make
  `close` report nothing left. The tokens stay in the vault, and a later run
  through an honest RPC can move them, only to the source wallet.
- Tokens that cannot be transferred, or that need a transfer hook, stay put.
- The pages cannot sweep SOL at the deposit address or stray tokens. That needs
  the kit, and a vault opened by phone has no kit setup file.
- A program replaced in place by a version with another account size refuses its
  own older vaults, closing included: close them first. Vaults and settings of
  the older prototypes are refused.

**The agent key and RPCs**

- The plugin's checks stop a mistaken agent that uses its tools, not someone who
  holds the agent key. They also miss tokens in the agent's other accounts, a
  difference between the simulation and what lands, and the fee of a failed swap.
- A dishonest RPC can change which accounts a lookup table loads for a route.
  The program still checks the vault's own accounts.
- Jupiter is a third party: the approved minimum is the only protection against
  its route.
- The price check reads one field of Jupiter's answer, `outAmount`; that field
  has not been confirmed against the live service.

**Pages and wallets**

- An RPC address typed into a page stays in browser history. Never use one that
  contains a private key.
- Setup started in a private Safari tab, or in another browser than the one that
  holds the refund key, cannot continue there.
- Phantom adds fee instructions to a lookup-table opening, so the fee paid can
  differ from the one `check-opening` showed. Phantom's email-login accounts
  refuse lookup tables; the phone flow uses none.

**Proofs**

- Assumed, not proved: the code around the Rust rules, compilers, Solana and the
  token programs, SHA-256 and the passkey signature check, and the cast from
  account bytes. No proof says that `vault.so` matches the source.
- Assumed about the token program: a swap's route never pays out of a sleeve's
  account for the token being bought (`RouteOutsideSleeves`). About a move: its
  two token accounts differ, and its transfer withholds no fee.
- The bytes the passkey signs for a trade or a sale list are covered by tests only.
- For a sleeve without a token list, no claim says which tokens it trades.
- The full lists are in [the claims](../formal/CLAIMS.md#limits) and
  [the extraction](../formal-extracted/README.md#trust-boundary-and-assumptions).

## Found and not fixed

- The setup page may wait at "Connect wallet" without saying that the wallet
  extension's own prompt is open.
- If the last check of `setup` fails after it has saved, no command prints the
  settings code again.
- The leak gate can take the hashes in a release manifest for addresses, so a
  pinned release cannot be committed as it is.
- The CI job for the extracted proofs has once run out of disk space, and can again.

These were seen in earlier runs and have not been reproduced since.

## Not built

- Closing with the source wallet from a wallet app. `agent-vault recover` needs
  that wallet's key file.
- Mobile wallets other than Phantom on iOS.
- Sweeping the deposit address and stray tokens from the pages.
- A trade router, or a way to cancel a proposal from the plugin.

## Before a devnet release

1. Repeat `scripts/solana-verify-build.sh` on a second machine, compare the
   hashes, and deploy only that `vault.so`.
2. With the owner's approval, deploy under a new program ID, host the pinned
   pages over HTTPS, and run the
   [real-device checklist](../apps/approval-page/REAL_DEVICE_CHECKLIST.md) with
   throwaway keys.
3. Check rent and the token programs again. On 2026-12-01 devnet's Token-2022
   and Lighthouse could still be upgraded; mainnet's Lighthouse could not.

## Before real money

At least:

- An independent human audit of the program, client, kit, pages and release process.
- The second-machine build, and `verify-from-repo` and `get-program-hash`
  against the deployed program, before it is locked.
- Real passkeys and wallets: iOS Safari, Android Chrome, Phantom, Solflare, Backpack.
- `sweep-stray`, `sweep-in`, `close` and `close-table` on devnet, with real
  token mints and public RPCs.
- A way to close with the source wallet from a wallet app, for an owner who has
  lost both the passkey and the refund key.
- `fsync` of the parent folder when the kit first creates `refund-keys/`.
- A small trial by the owner while the program can still be upgraded, then
  locking the program and the page canister and checking both locks in public
  with `verify-release`.

## Before going public

- Read every folder README and command prompt once more.
- Turn on GitHub's private vulnerability reporting, which
  [SECURITY.md](../SECURITY.md) relies on.

## Still undecided

- Whether trade proposals stay public on chain.
- What more evidence that the Rust matches the model is needed before locking.
- How larger approvals could be checked outside the browser page.
- Which wallets and versions to support first.
- Whether `lock_down` stays a separate choice on the page, since closing is
  already instant and pays only the source wallet.
- Whether to run a tip-funded canister that pays for hosting the pages (the
  earlier one is on the `archive/dual-opening-with-helper` tag).
- The sleeve design's [choices](SLEEVES.md) that the owner has not confirmed.

Publishing the code, hosting pages, creating an Internet Computer canister and
spending money each need the owner's approval. The order of the verification
work is in the [roadmap](VERIFIABLE-SETUP.md#verification-roadmap).
