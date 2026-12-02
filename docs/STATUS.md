# Status

**Last updated: 2026-12-02. An unaudited prototype. Do not use it with real
money.** Nothing is deployed on a public network and no pages are hosted.
[Architecture](ARCHITECTURE.md) explains how it works.

## What is done

| Part | State |
|---|---|
| Vault program and client | Built. An AI review found no critical or important problems. The smaller findings that had to be fixed before devnet were fixed in `707fdec`, which the whole-branch AI review below covered |
| Kit and script helper | Built. An AI review found three important problems, which were fixed and checked again. The smaller findings that had to be fixed before devnet were fixed in `707fdec`, which the whole-branch AI review below covered |
| Passkey pages | Built. An AI review found three important problems, which were fixed and checked again. The smaller findings that had to be fixed before devnet were fixed in `707fdec`, which the whole-branch AI review below covered |
| Internet Computer helper | Built locally (`canisters/helper`). An independent AI review found 3 critical, 3 important and 3 minor problems (plus 2 regressions during the first fix round), all fixed and re-reviewed clean. Not deployed on the IC |
| Fixes planned before a devnet test | Done in `707fdec`, and covered by the whole-branch AI review |
| Strict source-wallet version: no backup wallet or refund, "Turn on your vault", the refund key, `agent-vault refund-key` and `close` | Built in `ed59f96` to `ee8b635`. Each part had its own AI review. The important problems found were fixed and checked again |
| AI review of the whole branch (`5f9e1a0` to `c9ab244`: the strict version and `707fdec`) | Done. It found no critical or important problems. The smaller findings it marked for fixing before merging or before devnet were fixed in `7ee825d`. Its other smaller findings are left for later. Two of them are under "Before a devnet test" below |
| Fueler canister prototype (`canisters/fueler`): sells the tip jar's SOL for cycles and shares them | Built locally on this branch and tested only in PocketIC and LiteSVM, with mocked outside canisters. Each of its build tasks had an independent AI review, and the important problems found were fixed and checked again. The AI review of the whole branch (`1e56f6f` to `829aa2b`) was done: it found no critical problems and 2 important ones, which were fixed, with some of its smaller findings, in the commit after `829aa2b`. A scoped re-review of those fixes is still to come. Unaudited and **not deployed**. Where it is meant to go is in [Architecture](ARCHITECTURE.md#2-where-it-is-meant-to-go-not-built); its limits and what is unproven are in its [README](../canisters/fueler/README.md) |
| Devnet test | Not started |

These were AI reviews, not a human security audit. **Nobody independent has
audited this code.** Nothing is locked, and nothing is formally verified.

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
| Pages in headless Chromium, with a virtual passkey and a local Solana validator (includes part 1 of the demo) | 88 of 88 on the second run. The first run passed 87 (see below) | `7ee825d` |
| Page unit tests, and the check that the page's copies and hash lists are up to date | 178 of 178, and passed | `7ee825d` |
| The helper's end-to-end tests of `agent-vault close` (a lost passkey, a vault closed by its source wallet, and someone else sending first), run alone | 3 of 3 | `7ee825d` |
| Kit, script helper and client unit tests | 369, 32 and 23 passed | `7ee825d` |
| Internet Computer helper host tests (all 120 shared first-sender cases forward and reversed, a fixed setup vector, byte-for-byte `open` comparison with JavaScript, the same setup and vault checks as the kit, RPC checks and the Candid interface) | 7 of 7 | `7ee825d` |
| Full demo in one command (`agent-vault demo`) | Part 1, 1 of 1, and part 2 (all the helper's end-to-end tests), 24 of 24, in 30 minutes | `7ee825d` |
| The helper's end-to-end tests on a local validator, run alone (outside the demo) | 24 of 24, in 29 minutes | `ee8b635` |
| All program tests in LiteSVM (a local simulator), including the kit's rules against the real program | 273 passed. On `7ee825d`, only its test that reads the README files ran again, and passed | `ee8b635` |
| The main flows on a local validator | 3 passed | `ee8b635` |
| Rust unit tests | 35 passed | `ee8b635` |
| Internet Computer helper in PocketIC 16.1.0 (compiled release Wasm, real local threshold Ed25519 signing, mocked HTTPS RPC outcalls) | 10 of 10 | `ee8b635` |
| Fueler pure Rust tests (transaction bytes, price, rates, addresses, settings) | 23 of 23 | `c51027c` |
| Fueler in PocketIC 16.1.0 (compiled release Wasm, real local threshold Ed25519 signing, mock SOL RPC, Exchange Rate Canister and Cycles Ledger canisters), `--test-threads=1` | 39 of 39, in 383 s. The wasm is 2,197,902 bytes; its hash is in the README | `c51027c` |
| Fueler transaction bytes against `@solana/kit` and the System Program in LiteSVM (`canisters/fueler/vectors`) | 6 of 6 | `c51027c` |

`7ee825d` changed the kit, the pages, the shared setup cases and documents,
but not the program or the Internet Computer helper, so the program and
canister suites were not run again. They last ran on `ee8b635`, whose
program and canister code is the same. The commit that added these results
changed only this file.

The Fueler results were run on the files of the commit that recorded
them, whose canister code is that of `c51027c`: it changed only documents
and one test comment.

Tests that failed once and passed when run again, with no file changed:

- On `7ee825d`, in the first browser run, `links: the page address must be
  the passkey's, …` failed. One of its cases changes one bit of the setup's
  refund key and expects the page to refuse the link at once. The refund key
  is new in every run, and about half the time the changed key is still a
  valid key. Then the page reads the network and says that the vault is not
  open, so the test fails. The test needs fixing. The second run passed 88
  of 88.
- On `ee8b635`, in the first browser run, `[RR approval] apply screen: not
  ready; a lying clock says ready; the program refuses` (an older
  `create_vault` screen) found its button turned off. The whole suite then
  passed 88 of 88.
- On `ee8b635`, in the first demo, the end-to-end test `[pending] while a
  transfer is not final, …` timed out after 90 seconds waiting for the vault
  to open. It passed in the helper's own full run, run alone, and in the
  second demo.

The causes of the last two have not been found. Both may depend on timing.

On the local validator, one opening was final 16.0 to 16.6 seconds after the
owner sent, and the kit saw the vault open after 33.5 to 34.2 seconds. The
helper's Wasm is 1,632,632 bytes with a placeholder program address
([Cycles](CYCLES.md) has its hash). Warnings seen: a note that
`cargo-build-sbf` came with the Solana tools, and the deploy notice and
PocketIC lines listed under "Before a devnet test".

The helper's end-to-end tests cover someone else sending first, a fake deposit
address, the removed refund and rejection being refused, opening several
vaults at once, restarting the helper after it crashes, and `agent-vault
close` after a lost passkey and after the source wallet closed a vault (with
test code, because there is no tool for that). Some RPC failures are
simulated, and the test names say which. The practice swap does not use an
exchange or a real price.

GitHub's automatic checks (CI) last passed on `1479d25`, before the Internet
Computer helper and the latest fixes. They include unit
tests, page file checks and a check for private information. **They do not
run the program's LiteSVM tests, or the browser, local-validator or
end-to-end tests.**

## Not tested

- A real phone, passkey, wallet app or exchange, and any browser other than
  Chromium
- Devnet or public RPC providers. Checking a vault needs an RPC with enough
  history. The page also needs one that accepts requests from a browser.
  `close` has not been run against public RPCs, whose nodes can be at
  different slots: that is tested only with simulated RPCs
- Whether ordinary wallet apps will send SOL to a deposit address
- The complete local test suites on Linux or Node 20 (local runs used Node 26)
- The demo's first-time browser download
- The Internet Computer helper deployed on a live IC subnet, real IC HTTPS
  outcalls / subnet consensus, the IC SOL RPC canister, and real cycle spending
  (PocketIC tests ran with real local threshold Ed25519 signing and mocked HTTP
  outcalls)
- The Fueler against the real SOL RPC canister, Exchange Rate Canister
  (including its SOL and XDR symbols) or Cycles Ledger, any real cost, and
  whether keepers would buy (see its [README](../canisters/fueler/README.md))
- Real exchange routes since the new setup code was added
- The typed `close` question together with the real program. The tests
  against a real validator skip it with `--confirm-close`, and the question
  itself is tested only with a simulated network
- The first-sender rule after money has left a deposit address ("refunded").
  No real transaction can do that any more, so only unit tests and the shared
  cases cover it
- Hostile traffic that floods a deposit address (see "Known limits")
- Moving to this version from the older backup-wallet version (there is
  nothing deployed to move)
- The program's mainnet-fork tests (`test/fork`) and `npm run measure` did
  not run on the final code. The transaction sizes in the review guide were
  measured at `ed59f96`

## Known limits

[Architecture](ARCHITECTURE.md) has the table of where money can get stuck or
be lost, and the blocked setups. In short: there is no refund. Money sent
before the vault is on is stuck if the helper never opens it, the passkey is
lost, the wrong wallet was saved as the creator, or someone floods the deposit
address. Once it is on, the vault pays only the source wallet, so a lost or
stolen source wallet means lost money.

**Script helper:** if two helpers start at the same moment and find an old lock
file, both could start. A vault can still open only once, so this could waste
a network fee.

**Older setups and helper state.** A setup from the older backup-wallet
version is refused everywhere, with a warning: if anything might have been
sent to it, do not send again or move the file. Helper state saved by the
older version is not moved to this one, and a script helper will not start
with it. Anyone who kept local test state should check their old setups, then
start with a new state file. No migration code is planned. Deploy this
version as a new program and a new helper canister. Upgrading a program that
still holds backup-wallet vaults, or an older helper canister, to this
version is not supported.

**Missing tools.** The program supports these, but no tool outside the tests
does them yet:

- **Closing with the source wallet.** Only `agent-vault close`, which uses the
  refund key, is built.
- **Moving later deposits into a running vault (`sweep_in`).** Until someone
  does this, that SOL cannot be traded or withdrawn. `close` moves it when it
  closes the vault.
- **Suggesting or carrying out trades.** The demo and tests use test code.

**`agent-vault close`** has its exact rules and limits in the
[kit's README](../packages/kit/README.md). The main ones:

- It cannot tell whose wallet the creator is. Check the full source address
  with a second RPC before typing `close`, and never close a vault whose
  creator is not your wallet.
- The refund key needs a little SOL for fees and rent. Anyone who has the key
  can spend it.
- A refused transaction is given up only after it expires, so runs can be
  slow. A bad token that someone sends can stop `close` from ever finishing
  with success, and so can too many token accounts. It does not see money
  that arrives after its last check.
- If RPC nodes disagree about what is final, it stops with an unclear result
  instead of guessing. Running it again is always the next step.

**Money could be at risk if:**

- **The first transfer comes from an exchange, or a wallet the agent can
  use.** If the owner turns on the vault, it pays that wallet.
- **The owner approves a bad trade.** The limits do not cap how much value can
  be lost. Selling limits use what the tokens cost, not what they are worth
  now, so one bad sale can lose more than the limit for one trade.
- **The older `create_vault` path is used.** Its settings changes make a known
  theft possible. It must never hold real money.
- **Any other token is sent to the deposit address, or any token to the
  vault's own address.** It gets stuck.
- **The refund key is stolen after the vault is on.** The thief can close the
  vault and stop trading for good, and spend the key's SOL. The money still
  goes only to the source wallet.
- **The kit or owner's computer is hacked.** It could show a false deposit
  address. The first transfer could be lost, as could anything sent later to a
  false address. It could also read the refund key or type `close`.
- **The agent is hacked.** It can take some value from approved trades.
- **The page is dishonest.** It can mislead the owner about what they sign,
  including which wallet they turn on.

**Setup could be blocked or misled if:**

- **Someone sends many tiny transactions.** Over 5,000 before opening (about
  0.025 SOL in base fees) can stop the checks from finding the first sender,
  or fewer if an RPC cannot give block positions. **More than 50,000 in total
  (about 0.25 SOL) can block the checks even after opening.** The kit then
  gives no page links, and the setup page cannot turn on the vault. **Nothing
  can take the money back.** `close` and `refund-key` do not read the history,
  so this cannot block them once the vault is on.
- **An RPC is dishonest, or does not show a transaction.** The checks rely on
  it. If it is also missing older history, a dishonest kit could hide an
  earlier sender, so check the full creator address.
- **The helper stops or refuses.** New vaults cannot open until it works again,
  and the money waits at the deposit address. Open vaults do not need the
  helper.

**Also:**

- An RPC address typed into a page is saved in the browser's history as part
  of the page's link. Do not use one that contains a private API key.

## Before a devnet test

Still to do:

- **Final program file:** check which helper address it contains. Never deploy
  a build that uses the public test key. No file for devnet has been built yet.
- **The deploy notice:** `solana program deploy` prints a notice about
  recovering a buffer keypair in the local validator tests, even though they
  pass. Find out why. Never save a recovery phrase in a log.
- **The PocketIC warnings:** the passing upgrade test prints ic-cdk panic lines
  and a timer error ("too many concurrent calls"). They were already there
  before this version. Find out why, and check the LiteSVM and program build
  logs for warnings too.

These read-only checks were made on devnet on 2026-12-01. Nothing was
deployed or sent. Check them again before deploying:

- **Rent** for 0, 165 and 7,062 bytes was 329,600, 754,475 and 18,514,250
  lamports. It differs by network, and can change.
- **The associated-token program** uses an older loader that does not allow
  updates, so nobody can change it. The SPL Token program has no update
  authority either. Token-2022 can still be updated, but opening a vault does
  not use it.
- **RPCs:** `api.devnet.solana.com` gave what the checks need: its earliest
  block, transactions up to version 255, positions in a block and
  `confirmationStatus`. Three other public RPCs did not work without an
  account or API key. With only one, the helper cannot compare independent
  answers.

## Before real money

At least:

- an independent human security review of the code and the whole setup
- a fix for setups that many transactions can block, before and after
  opening, tested with hostile traffic
- a way to recover other tokens sent to the deposit address
- recovery and moving to a new vault, practised with the helper and page offline
- a way to check that the deployed program matches this code
- a tool that moves later deposits into a running vault
- removing or disabling the older `create_vault` path
- an fsync of the parent folder after the kit creates the `refund-keys`
  folder. The kit does not do this yet, so a crash just after setup could
  lose the new folder's entry on some file systems (the key file and its own
  folder are synced)
- a tiny, owner-only trial while updates are still possible, then locking the
  program, helper and pages, with each lock checked in public

## Still undecided

- Whether deposits from other wallets should be returned
- Whether the formal proofs must be finished before locking
- How vault creation will pay for the Internet Computer helper, and who
  receives each contribution. **Decide before locking**
- Whether the Fueler is used, and the route from vaults to its tip jar
- Whether proposals should be private
- How larger approvals could be checked separately from the page. **Decide
  before larger amounts**, and decide before locking if the program must
  support it
- Where the pages will be hosted, and the project's licence

## What is next

- the owner decides whether to merge the strict version
- then, if the owner approves, the devnet test with throwaway keys and free
  test SOL
- prepare the code and docs for the first public release (after devnet)

Publishing the code, hosting pages, creating an Internet Computer app and
spending money each need the project owner's approval.
