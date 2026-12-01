# Status

**Last updated: 2026-12-01. An unaudited prototype. Do not use it with real
money.** Nothing is deployed on a public network and no pages are hosted.
[Architecture](ARCHITECTURE.md) explains how it works.

## What is done

| Part | State |
|---|---|
| Vault program and client | Built. An AI review found no critical or important problems; some smaller findings are still to be fixed |
| Kit and script helper | Built. An AI review found three important problems, which were fixed and checked again; some smaller findings are still to be fixed |
| Passkey pages | Built. An AI review found three important problems, which were fixed and checked again; some smaller findings are still to be fixed |
| Internet Computer helper | Built locally (`canisters/helper`). An independent AI review found 3 critical, 3 important and 3 minor problems (plus 2 regressions during the first fix round), all fixed and re-reviewed clean. Not deployed on the IC |
| Review of everything together, then a devnet test | Not started |

These were separate AI reviews of each part, not a human security audit.
**Nobody independent has audited this code.**

The three page problems could show the wrong result, but the review found no
way for them to lose money. A slow check could replace the result, the page
could say that the owner had not decided when they had, and the exit screen
could report a completed exit as "Not done". Each now has tests that failed on
the old pages.

## What has been tested

These are the builders' own results, on local networks or in simulations. A
later commit can change them, so run the tests again before relying on them.

| Tests | Result | Commit |
|---|---|---|
| Internet Computer helper in PocketIC 16.1.0 (compiled release Wasm, real local threshold Ed25519 signing, mocked HTTPS RPC outcalls) | 9 of 9 | `2a25929` |
| Internet Computer helper pure host tests (all 117 shared first-sender cases forward & reversed, fixed client vector, byte-for-byte `open` tx comparison with JS, RPC security checks & Candid interface check) | 5 of 5 | `2a25929` |
| Kit first-sender and history tests against the updated shared cases | 243 of 243 | `2a25929` |
| Full demo: part 1 uses the real pages and a virtual passkey, from a new passkey to an approved practice swap. Part 2 is the helper's end-to-end tests | Part 1: 1 of 1. Part 2: 22 of 22 | `d31cdf6` |
| Pages in headless Chromium, with a virtual passkey and a local Solana validator (includes part 1 of the demo) | 91 of 91 | `7832bb0` |
| Page unit tests | 181 of 181 | `7832bb0` |
| Kit, helper and client unit tests | 291, 30 and 20 passed | `a32a80b` |
| The kit's rules against the real program (in LiteSVM, a local simulator) | 39 of 39 | `a32a80b` |
| All program tests in LiteSVM, and the main flows on a local validator | 273 and 3 passed | `636a312` |
| Rust unit tests | 35 passed | `6095976` |

Between `a32a80b` and `7832bb0`, only the pages, their browser tests and two
documents changed. The kit, helper, client and program code did not, so their
results still apply. The whole demo has not been run since the page fixes, but
part 1 passed again as one of the 91 browser tests. The program's code has not
changed since `6095976`.

The helper's end-to-end tests cover someone else sending first, a fake deposit
address, refunds, opening several vaults at once, and restarting the helper
after it crashes. Some RPC failures are simulated, and the test names say
which. The practice swap does not use an exchange or a real price.

GitHub's automatic checks (CI) also passed on `7832bb0`. They include unit
tests, page file checks and a check for private information. **They do not
run the program's LiteSVM tests, or the browser, local-validator or
end-to-end tests.**

## Not tested

- A real phone, passkey, wallet app or exchange, and any browser other than
  Chromium
- Devnet or public RPCs. Checking a vault and testing its backup wallet both
  need an RPC with enough history. The page also needs one that accepts
  requests from a browser
- Whether ordinary wallet apps will send SOL to a deposit address
- The complete local test suites on Linux or Node 20 (local runs used Node 26)
- The demo's first-time browser download
- The Internet Computer helper deployed on a live IC subnet, real IC HTTPS
  outcalls / subnet consensus, the IC SOL RPC canister, and real cycle spending
  (PocketIC tests ran with real local threshold Ed25519 signing and mocked HTTP
  outcalls)
- Real exchange routes since the new setup code was added

## Known limits

**Missing tools.** The program supports these, but no tool outside the tests
does them yet:

- **Recovering with the backup wallet after opening.** Its delayed exit and
  permanent lock-down need custom code. If the passkey or its page is lost,
  an owner has no ready-made way to get the money out. Refunds before opening
  work only with a test key file, not a real wallet.
- **Moving later deposits into the vault (`sweep_in`).** This includes the
  backup test. Until someone does this, that SOL cannot be traded or
  withdrawn.
- **Suggesting or carrying out trades.** The demo and tests use test code.

**Money could be at risk if:**

- **The first transfer comes from an exchange.** If the owner confirms its
  wallet, the vault could pay the exchange's wallet instead of theirs. Use a
  wallet whose key only you hold, and not the backup wallet.
- **The owner approves a bad trade.** The limits do not cap how much value can
  be lost. Selling limits use what the tokens cost, not what they are worth
  now, so one bad sale can lose more than the limit for one trade.
- **The older `create_vault` path is used.** Its settings changes make a known
  theft possible.
- **Any other token is sent to the deposit address.** It gets stuck.
- **The backup wallet's key is stolen before the creator is confirmed.** The
  thief can start a delayed exit to that wallet. If they also have the vault's
  settings before it opens, they can take the first transfer. If the creator
  is also wrong, neither confirming nor rejecting is safe.
- **The backup wallet's address is false.** Its owner could see the test
  transfer early and make the test turn green by sending a copy first.
  Compare the full address.
- **The kit or owner's computer is hacked.** It could show a false deposit
  address. The first transfer could be lost, as could anything sent later to a
  false address.
- **The agent is hacked.** It can take some value from approved trades.
- **The page is dishonest.** It can mislead the owner about what they sign.
- **A refunded deposit address is used again.** Never do this. The kit and
  helper refuse refunded addresses, but if someone sends the minimum again at
  just the wrong moment, the helper could still open the vault with the old
  sender as creator. The kit's check reports this as `stop`.

**Setup could be blocked or misled if:**

- **Someone sends many tiny transactions.** Over 5,000 before opening can stop
  the checks from finding the first sender, or fewer if an RPC cannot give
  block positions. **More than 50,000 in total can block the checks even after
  opening.** The kit then gives no page links, and the setup page cannot
  confirm or reject the creator. Before opening, the backup wallet can take
  the money back. After that, see "Missing tools" above.
- **An RPC is dishonest, or does not show a transaction.** The checks rely on
  it. If it is also missing older history, a dishonest kit could hide an
  earlier sender, so check the full creator address.
- **The helper stops or refuses.** New vaults cannot open until it works again.
  Before opening, the backup wallet can take the money back. Open vaults do
  not need the helper.

**Also:**

- An RPC address typed into a page is saved in the browser's history as part
  of the page's link. Do not use one that contains a private API key.
- A page does not remember a backup test after it is reloaded.

## Before a devnet test

Planned fixes:

- **Setup:** check again for a final first transfer or money at the address.
- **Recovery advice:** explain the safe choices more clearly, and say to wait
  for any transfer still on its way.
- **Connections:** require HTTPS, except on the local computer.
- **Program:** limit what the token-account program can charge the deposit
  address, and add the missing tests and review notes.
- **Pages:** put the backup address and limits above the choice, correct the
  rejected vault's message, and wait until the opening is final before
  sending the deposit address to an RPC. If a check fails, keep the button off
  until one succeeds. Do not say "Nothing was sent" when an earlier decision
  is not final yet.
- **Final program file:** check which helper address it contains. Never deploy
  a build that uses the public test key.
- **Network checks:** check current rent, the RPCs' history and transaction
  support, and who can update the token-account program.

## Before real money

At least:

- an independent human security review of the code and the whole setup
- recovery and moving to a new vault, practised with the helper and page offline
- a way to check that the deployed program matches this code
- a way to recover other tokens sent to the deposit address
- tools for an owner's real backup wallet (refunds, recovery and lock-down),
  and removing the test-only backup options
- a tool that moves later deposits into the vault
- a fix for checks that too many transactions can block after opening
- removing or disabling the older `create_vault` path
- a tiny, owner-only trial while updates are still possible, then locking the
  program, helper and pages, with each lock checked in public

## Still undecided

- Whether the real version needs a backup wallet, and whether deposits from
  other wallets should be returned
- How vault creation will pay for the Internet Computer helper, and who
  receives each contribution. **Decide before locking**
- Whether proposals should be private
- How larger approvals could be checked separately from the page. **Decide
  before larger amounts**, and decide before locking if the program must
  support it
- Where the pages will be hosted, and the project's licence

## What is next

- review the whole project together, fix what must be fixed before devnet, then
  run the devnet test with throwaway keys and free test SOL
- prepare the code and docs for the first public release (after devnet)

Publishing the code, hosting pages, creating an Internet Computer app and
spending money each need the project owner's approval.
