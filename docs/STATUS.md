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
| AI review of the whole branch (`5f9e1a0` to `c9ab244`: the strict version and `707fdec`) | Done. It found no critical or important problems. The smaller findings it marked for fixing before merging or before devnet were fixed in `7ee825d`. Its other smaller findings are left for later. Three of them are under "Before a devnet test" below |
| Smaller vault: one passkey, one sleeve and one payout wallet. The older `create_vault` vaults, settings changes, recovery exits and moves between sleeves were removed, and the vault account shrank from 7,062 to 2,272 bytes | Built in `8482374` to `98058e0`, and documented in the commit that added this line. Each step had its own AI review. The one important problem found (a test guard that compared two empty byte ranges after the shrink) was fixed in `98058e0` and checked again. The whole-branch AI review (`1e56f6f` to `c434da0`) is done: it found 0 critical and 0 important problems. Its smaller findings to fix now are fixed in the commit that added this sentence, whose scoped re-review is pending |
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

All of these ran on 2026-12-02 on the files of `c434da0`, which changed only
documents and code comments after `98058e0`. The program built from it is byte
for byte the same as `98058e0`'s (its SHA-256 was compared), and the Internet
Computer helper's code is unchanged.

| Tests | Result | Commit |
|---|---|---|
| Rust unit tests | 38 passed | `c434da0` |
| All program tests in LiteSVM (a local simulator), including the kit's rules against the real program | 228 passed | `c434da0` |
| The main flows on a local validator | 3 passed | `c434da0` |
| Client, kit and script helper unit tests | 23, 370 and 32 passed | `c434da0` |
| The helper's end-to-end tests on a local validator, run alone | 24 of 24, in 31 minutes | `c434da0` |
| Page unit tests, and the check that the page's copies and hash lists are up to date | 172 of 172, and passed | `c434da0` |
| Pages in headless Chromium, with a virtual passkey and a local Solana validator (includes part 1 of the demo) | 71 of 71, on the first run | `c434da0` |
| Internet Computer helper host tests (the shared first-sender cases forward and reversed, a fixed setup vector, byte-for-byte `open` comparison with JavaScript, the same setup and vault checks as the kit, RPC checks and the Candid interface) | 8 of 8 | `c434da0` |
| Internet Computer helper in PocketIC 16.1.0 (compiled release Wasm, real local threshold Ed25519 signing, mocked HTTPS RPC outcalls) | 10 of 10 | `c434da0` |
| Full demo in one command (`agent-vault demo`) | Part 1, 1 of 1, and part 2 (all the helper's end-to-end tests), 24 of 24, in 32 minutes | `c434da0` |
| `npm run measure` (compute units and sizes), six runs | Every transaction fits in 1,232 bytes, including `open` with 8 listed tokens. See "Measurements" below | `c434da0` |

The commit with the whole-branch review's smaller fixes (the client now refuses
a vault whose passkey, destination, sleeve or unproven count is above 1) ran
these again on 2026-12-02: client 24, kit 370, page unit 172 and the page
check, LiteSVM 228, and pages in headless Chromium 71 of 71, all passed. Its
program is byte for byte the same as `c434da0`'s (SHA-256 compared).

The tests for the older `create_vault` vaults were removed with them, and
each removal is recorded with its replacement test, where one was needed.
The page test that failed about half the time (it changed one bit of a fresh
refund key, which was often still a valid key) was fixed in `53bdf48`: it
now changes the passkey's page-address hash, and passed in every run reported since.

The deploy notice listed under "Before a devnet test" was seen again on the
local validator, and the PocketIC lines listed there were seen again in the
PocketIC suite. The other warning seen was a
note that `cargo-build-sbf` came with the Solana tools. The helper's Wasm is
1,632,631 bytes with a placeholder program address ([Cycles](CYCLES.md) has
its hash).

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

### Measurements

Compute units (CU) change between runs in steps of 1,500. The cause is
probably the number of tries each derived address needs (`measure.mjs`), which
depends on each run's random keys.
So the highest value of a few runs says little on its own. "Before" is the
program at `1e56f6f` (7,062-byte vaults), measured with this version's
opened-vault measuring script as of `8482374`, which changed only tests (five
runs); "after" is this version (six runs). Each
`open` row is already the highest of 25 setups per run. The last column is
the change once the 1,500-unit steps are taken out: every run of each row
gave the same remainder.

| Instruction | Bytes | Highest CU before (5 runs) | Highest CU after (6 runs) | Change, apart from the 1,500-unit steps |
|---|---|---|---|---|
| open (1 listed token, recent blockhash) | 853 | 62,121 | 60,443 | -178 |
| open (1 listed token, durable nonce) | 927 | 63,771 | 65,093 | -178 |
| open (8 listed tokens, recent blockhash) | 1,077 | 53,940 | 53,741 | -199 |
| open (8 listed tokens, durable nonce) | 1,151 | 55,590 | 56,891 | -199 |
| open (8 listed tokens, durable nonce, compute-unit price) | 1,195 | 57,240 | 78,041 | -199 |
| sweep_in | 370 | 12,140 | 16,637 | -3 |
| confirm_creator | 761 | 5,939 | 5,894 | -45 (no steps seen) |
| close_to_source | 302 | 1,956 | 1,824 | -132 (no steps seen) |
| record_proposal | 395 | 2,351 | 2,323 | -28 (no steps seen) |
| cancel_proposal | 302 | 1,918 | 1,795 | -123 (no steps seen) |
| approve | 600 | 3,261 | 3,254 | -7 (no steps seen) |
| sync + begin_swap + one token transfer + finish_swap (buy) | 529 | 29,210 | 38,196 | -14 |
| approve + sync + begin + route + finish in one transaction | 897 | 32,376 | 41,355 | -21 |
| sync + begin_swap + one token transfer + finish_swap (sell) | 529 | 29,116 | 38,101 | -15 |
| withdraw (wrapped SOL) | 805 | 14,143 | 20,130 | -13 |
| wrap_sol | 338 | 10,562 | 16,559 | -3 |
| lock_down | 600 | 3,134 | 3,110 | -24 (no steps seen) |
| exit | 632 | 3,264 | 3,243 | -21 (no steps seen) |
| exit (switch) | 632 | 3,269 | 3,248 | -21 (no steps seen) |
| sweep (token account, transfer + close) | 405 | 12,640 | 11,001 | -139 |
| sweep (wrapped SOL, unwrap by close) | 405 | 5,075 | 4,936 | -139 (no steps seen) |
| sweep_sol | 305 | 4,916 | 4,784 | -132 (no steps seen) |

Every transaction is the same size as before. On the 10 rows with no steps,
7–139 fewer compute units. On the others, the remainder after the 1,500-unit
steps fell by 3–199. The highest values rose for
some rows only because those runs had more steps: the highest `open` in any
run was 78,041 units (8 tokens, durable nonce and a compute-unit price),
against the default limit of 200,000. `test/results/measurements.json` holds
the sixth run. The program file shrank from 107,848 to 77,752 bytes, and the
vault account from 7,062 to 2,272 bytes. The removed instructions
(`create_vault`, `activate`, settings changes, recovery exits and
`execute_move`) have no "after".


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
- Real exchange routes since the new setup code was added
- The typed `close` question together with the real program. The tests
  against a real validator skip it with `--confirm-close`, and the question
  itself is tested only with a simulated network
- The first-sender rule after money has left a deposit address ("refunded").
  No real transaction can do that any more, so only unit tests and the shared
  cases cover it
- Hostile traffic that floods a deposit address (see "Known limits")
- Moving to this version from the older backup-wallet version, or from the
  7,062-byte version (there is nothing deployed to move, and no migration
  code)
- The program's mainnet-fork tests (`test/fork`). They read public mainnet
  data and were not run on this version, so their result is inconclusive

## Known limits

[Architecture](ARCHITECTURE.md) has the table of where money can get stuck or
be lost, and the blocked setups. In short: there is no refund. Money sent
before the vault is on is stuck if the helper never opens it, the passkey is
lost, the wrong wallet was saved as the creator, or someone floods the deposit
address. Once it is on, the vault pays only the source wallet, so a lost or
stolen source wallet means lost money.

**A passkey page address that no browser produces.** A setup whose passkey
names such an address can still open, because the setup holds only hashes.
The vault can then never be turned on, and its money is stuck. Only the
kit's setup rules prevent such a setup. This is accepted, like the other
ways a first deposit can get stuck.

**Rent is not returned.** Opening pays rent for the vault account, and
vault accounts are never closed, so closing a vault leaves that rent behind.
For 2,272 bytes at mainnet's rate on 2026-12-01 it is
(2,272 + 128) × 5,080 = 12,192,000 lamports (0.012192 SOL). Rent can change.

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

**Older vault accounts.** The program, client, kit and Internet Computer
helper refuse a vault account that is not 2,272 bytes, including the 7,062
bytes of the earlier version. A bigger vault needs a new version. Local test
networks, vaults and helper state from before this change must start again.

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
- **`close`'s error message:** when a refused transaction expires, `close`
  reports the first simulation error it saw (`packages/kit/src/transaction.js`).
  On pooled RPC nodes, that can be "Blockhash not found" from a node that is
  behind, which hides a later program error. Only the message is affected:
  not when `close` stops or what it sends. Fix it before devnet.
- **A full AI review of the final code** of the program, kit, pages and
  helpers. The reviews so far each covered one change, not all of the older
  code, and none has covered this smaller vault as a whole.

These read-only checks were made on devnet on 2026-12-01. Nothing was
deployed or sent. Check them again before deploying:

- **Rent** for 0, 165 and 7,062 bytes was 329,600, 754,475 and 18,514,250
  lamports, which is (bytes + 128) × 2,575. At that rate the 2,272-byte vault
  would need 6,180,000 (calculated, not read from devnet). Rent differs by
  network, and can change.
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
- a test that pastes a refund key into a closed vault's overview link
- an fsync of the parent folder after the kit creates the `refund-keys`
  folder. The kit does not do this yet, so a crash just after setup could
  lose the new folder's entry on some file systems (the key file and its own
  folder are synced)
- a tiny, owner-only trial while updates are still possible, then locking the
  program, helper and pages, with each lock checked in public

## Before going public

- `agent-vault refund-key` says "The vault can only ever pay this wallet".
  That leaves out fees and the inputs of approved trades, so reword it.

## Still undecided

- Whether deposits from other wallets should be returned
- Whether the formal proofs must be finished before locking
- How vault creation will pay for the Internet Computer helper, and who
  receives each contribution. **Decide before locking**
- Whether proposals should be private
- How larger approvals could be checked separately from the page. **Decide
  before larger amounts**, and decide before locking if the program must
  support it
- Where the pages will be hosted, and the project's licence

## What is next

- an independent AI review of this smaller vault as a whole
- the owner decides whether to merge the strict version and this smaller
  vault
- the full AI review of the final code, before devnet
- then, if the owner approves, the devnet test with throwaway keys and free
  test SOL
- prepare the code and docs for the first public release (after devnet)

Publishing the code, hosting pages, creating an Internet Computer app and
spending money each need the project owner's approval.
