# History

**This is a record, not the current state.** [Status](STATUS.md) says what is
true now. Each entry below was written when its work ended: its numbers, names,
branches and "not run" lists are those of that day, and many have been
overtaken since. Nothing here is edited to match later code.

- [Recorded test runs](#recorded-test-runs), newest first
- [Building the sleeves, stage by stage](#building-the-sleeves-stage-by-stage),
  with the old and new texts of every claim that changed

## Recorded test runs

### One daily limit in place of the caps (`daily-limit`)

**Not deployed.** The per-trade cap, each sleeve's 24-hour caps, the cap on sales and the
program's own ceilings are gone. A vault has one daily limit for SOL and one for USDC, for all
its sleeves together, on what buys spend less what sales bring back in any 24 hours.

- **Opening.** The owner chooses a limit and a maximum for each. Nothing can change the maximum.
- **Changing it.** The new `set_day_limit` (tag 35, message kind 17) needs the passkey. Lowering
  works at once; raising starts 24 hours later, and the passkey can cancel it until then.
- **Sales have no limit.** An approved sale with a bad minimum can lose what the position is worth,
  and one approved buy can use the whole daily limit. The pages and guides say so.
- **Dollars.** The pages take US dollars and show the exact SOL or USDC the passkey signs. They
  read the SOL price from Pyth's public account; the owner can type another. The program knows no price.
- **Account.** 4,628 bytes instead of 6,300. The unused `settings_delay` field is gone. Vaults and
  settings of the older layout are refused.
- **Proofs.** The claims about the old caps are replaced: net buys stay within the limit and the
  maximum in any 24 hours, a raise waits a day, and only the passkey changes a limit.
- **Signed direction.** The passkey signs whether a change is a raise, and the program refuses a
  change whose signed direction is not the vault's own (`LimitDirection`).
- **Recovery.** `agent-vault recover` always needs `--program-id`, shows it, and has the source
  wallet sign only `close_to_source`. Another key pays the fees.
- **Invitations.** The plugin's setup link is made for one payout wallet, and the plugin adopts
  only a vault which that wallet opened.
- **Clocks.** The pages refuse an endpoint whose clock is more than five minutes ahead of the
  device's, say "expired" only if both clocks agree, and always print the date.
- **Release.** `release-manifest.mjs` refuses pages that pin no endpoint, except for a local network.
- **Layout.** The vault account's tag is `vault/v2`, and a test ties each layout to its own tag.
  The client refuses a token-list mode it does not know.
- **Sweeps and withdrawals.** Classic wrapped SOL always arrives as SOL after a close. A withdrawal needs
  an account with no delegate and no close authority.
- **Buying.** `begin_swap` takes only a receiving account with no extension but `ImmutableOwner`.
- **Finished screen.** It shows the program's address and asks the owner to save it.
- **Tests.** New ones cover the program of the passkey instruction and a move's receiving sleeve.
  Seven single checks were removed from copies of the program, one at a time, and a test failed each time.
- **Reading.** Separate AI readers read it at four stages. This is not an audit. None found a way past the
  daily limit or a way to lose funds, and the points they raised are
  corrected or listed as limits in [Status](STATUS.md).

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cargo test --workspace` in `programs/vault` | 76 and 5 passed |
| Built program (LiteSVM) | `node --test` in `programs/vault/test` | 250/250; `vault.so` 113,064 bytes |
| Fuzzer | `fuzz.mjs`, seed 20261227, 50,000 steps | 0 violations; 398 limits raised; all 22 instructions both accepted and refused |
| Client, kit, page | `npm test` in each | 36/36, 233/233, 139/139 |
| Hermes plugin | Node and Python tests | 92 and 41 passed |
| Browser suite | `test/e2e/run.sh` in `apps/approval-page` | 84/84; the phone page test 1/1 |
| Local validator | `npm run test:validator` in `programs/vault/test` | 6/6 |
| Kit and plugin, end to end | `test/e2e/run.sh` in each; the kit on Agave 4.5.0-alpha.4 | 2/2 each |
| Page canister test file | `npm run test:canister` in `apps/approval-page` | 9/9 |
| Mainnet fork | `npm run test:fork` in `programs/vault/test` | 4/4 with fresh Jupiter routes on Agave 4.5.0-alpha.4, one of them buying and selling a Token-2022 token; that case needed a second route after a stale one also failed without the vault |
| Reviewer demo | `node scripts/reviewer-demo.mjs --record-build --ic-local` | 7 passed, 0 failed, 7 not checked (nothing is deployed or released). It rebuilt and recorded the program, checked the 55 model claims, and ran the extraction and proof check in its container: 37 claims, 1,005 theorems, on the three standard axioms |

All at `a239dbe`, except the mainnet fork, which ran just before the last changes to comments and page
wording, on a build with the same recorded program hash. Not run: Clippy (not installed there), a phone, devnet, Miri, a second computer,
and a read of Pyth's account through a real endpoint.

### A reading of the whole stack (`review/proof-wording`)

**Not deployed.** Separate AI readers went over the Rust, both sets of proofs, and the
client, kit, pages and plugin, and one tried to break the removal of a token with
its own tests. This is not an audit. None found a way to take funds, to trade without
the owner's approval, or to trade a removed token.

What they found, now fixed:

- **Kit (serious).** Once a vault had recorded a sale list, even a cancelled one, the kit's
  check refused the vault account for good, because it expected the list's bytes to be
  zero. `close`, `recover` and `sweep-stray` then stopped before sending anything, the
  setup page's check and the plugin refused the vault too, and the agent key alone could cause it.
  An exit with the passkey on the approval page does not use that check. The
  check now leaves the list's bytes out; tests cover the bytes, all three commands, and the built program.
- **Pages.** A withdrawal or an approval that had landed could be shown as "Not done"
  when the agent was quick or a second read was late. The page now asks for the
  transaction's own status, and says when it cannot tell. On the setup page, a link could
  choose the endpoint of `#do=check` even when the release pins one.
  A second reading of these fixes found that a timeout or an error page from the endpoint
  still counted as a refusal; corrected in `3e710e9`, with a few smaller page problems.
- **Plugin.** The record of a swap in flight was kept only for vaults the plugin had found
  itself, and a refund top-up could overwrite it. It now has its own file.
- **Proofs.** Four claims say more: where a sleeve's SOL and tokens can go, what leaves the
  treasury, and that an opening pays exactly the vault rent still missing. A lemma nobody used is
  gone. Two assumptions are now written down: a fixed set of tracked
  accounts, and that Solana's rent does not fall between two steps.
- **Rust.** A module used only by tests and two unused constants are gone, and
  several comments were wrong. No rule changed.
- **CI and words.** The leak gate also reads the history of the pushed commit. Several
  descriptions were out of date.

One limit was not written down before, and stays: after a cut in Solana's rent, a
sale to SOL can bring in a little less than its minimum ([Status](STATUS.md#known-limits)).

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cargo test --workspace` in `programs/vault` | 62 and 5 passed |
| Built program (LiteSVM) | `node --test --test-concurrency=1` in `programs/vault/test`, in two halves | 244/244; `vault.so` 110,616 bytes |
| Fuzzer | `fuzz.mjs`, seeds 41 and 42, 25,000 steps each | 0 violations; 33 tokens taken off a list; all 21 instructions both accepted and refused |
| Client, kit, page | `npm test` in each | 34/34, 230/230 (at `034dcfd`), 132/132 (at `3e710e9`) |
| Hermes plugin | Node and Python tests | 90 and 41 passed |
| Browser suite | `test/e2e/run.sh` in `apps/approval-page` | At `3e710e9`, 80 of 81 on a busy machine: one test that waits for a transaction to expire ran out of time. Its file then passed alone (17/17). Two earlier full runs also ended at 80 of 81, each for a fault in a test, now corrected |
| Hand-written model | `lake build`, `AxiomsCheck.lean` in `formal`, on a Mac | 55 claims, on the three standard axioms |
| Extracted rules | `extract.sh --check`, `lake build`, `AxiomsCheck.lean` on a Mac, then `scripts/check-extracted.sh` in its container, run by the reviewer demo below | Generated files match; 37 claims, 993 theorems, on the same axioms |
| Local validator | `npm run test:validator` in `programs/vault/test` | 6/6 |
| Kit and plugin, end to end | `test/e2e/run.sh` in each, on Agave 4.5.0-alpha.4 | 2/2 each |
| Reviewer demo | `node scripts/reviewer-demo.mjs --record-build --ic-local` | 7 passed, 0 failed, 7 not checked; the new build is recorded |

At `96896b3` unless a row says otherwise. Not run: Clippy, the page canister's own test file, the mainnet fork
tests, a phone, devnet, Miri, a second computer.

### Second reading of both token list changes (`feat/remove-token`)

**Not deployed**. Three separate AI readers went
over the removal and the sleeve without a list: the Rust, the proofs, and the
client, kit, pages and plugin. This is not an audit. None found a way to trade or
keep a token that the rules forbid, or a removal that strands a holding or a sale.
What they found, now fixed:

- **Pages.** The card of a buy in a sleeve without a list now says that the owner
  never chose the token. Asking to add or remove a token there no longer
  answers "fixed token list". Removing a token stops before the passkey while an
  approved trade of it can still run. The setup check shows the list on Solana,
  not the setup's.
- **Kit.** Closing also looks for tokens that were taken off a list, even if the
  RPC's account listing leaves them out. The client refuses a setup that does not
  say whether a sleeve has a list.
- **Proofs.** `no_list_reachable` now states that the sleeve has no list, which its
  description already said. No other claim changed.
- **Tests.** The fuzzer checks after every step that whatever waits or stands
  approved trades only what its sleeve may trade. Two new tests: a removal
  against an approved sale list and after adding the token again, and a sleeve
  without a list with eight tokens, sales by a list and a ninth token.
- **Words.** Several counts, comments and descriptions were out of date or said too
  much.

Two limits were not written down before, and stay:

- An agent that never asks to sell a token the sleeve holds can hold up its
  removal. The owner can refuse its requests, lock down or close.
- The mint checks accept a token whose issuer can freeze accounts. A frozen token
  cannot be sold and keeps its place among the eight positions; eight such tokens
  stop new buys. This was already possible with a list, and is easier to reach
  without one.

An RPC that leaves out an account in both its listing and a direct read can still
make `close` report nothing left. The tokens stay in the vault, and a later run
through an honest RPC can move them, only to the source wallet.

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cargo test --release --locked --workspace` in `programs/vault` | 62 and 5 passed |
| Built program (LiteSVM) | `node --test --test-concurrency=1 *.test.mjs` in `programs/vault/test` | 244/244; `vault.so` 110,640 bytes, as before |
| Fuzzer | `fuzz.mjs`, seeds 41 and 42, 25,000 steps each | 0 violations; 33 tokens taken off a list; all 21 instructions both accepted and refused |
| Client, kit, page | `npm test` in each | 34/34, 227/227, 129/129 |
| Hermes plugin | Node and Python tests | 90 and 41 passed |
| Browser suite | `npm run test:e2e` in `apps/approval-page` | 79 of 80 in the full run, while other builds kept the machine busy; the file that failed (`demo.test.mjs`) then passed alone (1/1). The cause of the failure was not looked into |
| Hand-written model | `lake build`, `AxiomsCheck.lean` in `formal`, on a Mac | 55 claims, on the three standard axioms |
| Extracted proofs | the same in `formal-extracted` | 37 claims, all **993** theorems on the same axioms |
| Extraction | `extract.sh` with a local Charon and Aeneas | generated files unchanged |

Not run: `scripts/check-extracted.sh` (Docker was not running), the local
validator suite, the canister suite, the kit's and plugin's end-to-end runs,
`clippy`, a phone, and devnet.

### A sleeve without a token list (`feat/remove-token`)

**Not deployed**, on top of the removal below
and in commits of its own, except for the fixes above, which touch both.

- New: the owner can open a vault whose first trading sleeve has no token list
  (`strict` 0): a box in step 1 of the setup page, or `--token-list any` in the
  kit. A setup link that asks for it is refused, and settings made by the kit
  need the same box ticked on the page before the passkey is asked. The
  fixed list stays the kit's default. Such a sleeve trades any token that passes
  the program's mint checks. The treasury cannot be opened this way, a sleeve
  without a list names no starting token, and none can be added or removed.
- The passkey approval of each trade, the caps, the minimums, the eight positions
  and the single payout wallet are unchanged.
- The setup page and the kit's summary say what is given up, before anything is
  signed.
- Closing a vault also sweeps what such a sleeve bought, even if the RPC's
  account listing leaves it out.
- Proved about the model: `swap_trades_listed` now holds for sleeves that have a
  list, and `no_list_reachable` is a run in which a buy in a sleeve without one is
  recorded and approved (it stops before the swap).

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cargo test --release --locked --workspace` in `programs/vault` | 67 passed |
| Built program (LiteSVM) | `node --test --test-concurrency=1 *.test.mjs` in `programs/vault/test` | 242/242 |
| Fuzzer | `fuzz.mjs`, seeds 31 and 32, 25,000 steps each, some sleeves without a list | 0 violations; all 21 instructions both accepted and refused |
| Client, kit, page | `npm test` in each | 34/34, 226/226, 128/128 |
| Hermes plugin | Node and Python tests | 90 and 41 passed |
| Browser suite | `npm run test:e2e` in `apps/approval-page` | 78 of 79 in the last full run; the file with the failure then passed whole (2/2). Earlier runs had more failures: the local validator ran several times slower than normal while the machine was busy, and the tests gave up after 15 to 30 seconds. They now wait up to three minutes |
| Hand-written model | `lake build`, `AxiomsCheck.lean` in `formal`, on a Mac | 55 claims, on the three standard axioms |
| Extracted proofs | the same in `formal-extracted` | 37 claims, all **993** theorems on the same axioms |
| Extraction | `extract.sh --check` with a local Charon and Aeneas | generated files match |

Not run: `scripts/check-extracted.sh` (Docker was not running), the local
validator suite, the canister suite, `clippy`, a phone, and devnet.

### Taking a token off a list (`feat/remove-token`)

**Not deployed**, at `053f72d`. An expandable list holds eight
tokens, and until now a token could only be added.

- New: `remove_token` (tag 34, kind 16). The passkey takes one token off a
  sleeve's expandable list. It is refused while the sleeve holds units it bought
  of that token, or while an approved trade of it there is still in time. A
  request that only waits for approval is cancelled, so a request alone
  cannot block a removal. A fixed list still never changes.
- The approval page has a `removetoken` screen, and the owner kit accepts a list
  that shrank as well as one that grew.
- Proved: `removal_leaves_nothing`, `swap_trades_listed`,
  `remove_token_reachable` about the model, and `program_removal_holds_none`
  about the Rust rules.

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cargo test --release --locked --workspace` in `programs/vault` | 66 passed |
| Built program (LiteSVM) | `node --test --test-concurrency=1 *.test.mjs` in `programs/vault/test` | 241/241 |
| Fuzzer | `fuzz.mjs`, seeds 21 and 22, 25,000 steps each | 0 violations; 29 tokens taken off a list; all 21 instructions both accepted and refused |
| Client, kit, page | `npm test` in each | 34/34, 223/223, 127/127 |
| Hermes plugin | Node and Python tests | 89 and 41 passed |
| Browser suite | `npm run test:e2e` in `apps/approval-page` | All 78 passed, but not in one run: 69 in the full run, and the two files with the 9 failures passed whole (34/34) on their second rerun. The first rerun had 20 failures. Each failing run stopped on a transaction the test validator did not return, while the machine was busy with other builds (the cause, a slow validator, was found later: see above) |
| Hand-written model | `lake build`, `AxiomsCheck.lean` in `formal`, on a Mac | 54 claims, on the three standard axioms |
| Extracted proofs | the same in `formal-extracted` | 37 claims, all **992** theorems on the same axioms |
| Extraction | `extract.sh --check` with a local Charon and Aeneas | generated files match |

Not run: `scripts/check-extracted.sh` (Docker was not running), the local
validator suite, the canister suite, `clippy`, a phone, and devnet.

### The 24-hour limits over a vault's life (`claude/project-thread-r7pe7z`)

**Merged into `main` on 2026-12-23.** At `71de317`. No Rust changed.

- New: `sells_within_day_cap` and `reserve_buys_within_ceiling`, beside
  `buys_within_day_cap`, and `caps_never_change`. The first three follow every trade a vault starts, from its opening
  on. One assumption was added: a new account's sell windows and reserve windows
  are zero (`Zeroed`), because `wallet_open` does not write them itself.
- The sweep of leftover SOL now holds for whatever rent minimum the network asks
  for at the time. The assumption that it never changes is gone.
- `sale_list_reachable` is now a run in which the sleeve buys the tokens it then
  sells. The old one sold tokens from an outside deposit, which the program
  refuses.
- Six more AI readers, in three rounds, compared the claims and the two proof
  guides with the Lean, four of them with its comments removed. No theorem was found false. Descriptions that said too much
  were corrected, and limit 10 (a mint's permanent delegate) was added.

| Check | Command | Result |
|---|---|---|
| Hand-written model | `lake build`, `AxiomsCheck.lean` in `formal`, on a Mac | 28 jobs, 51 claims, on `[propext, Classical.choice, Quot.sound]` |
| Extracted proofs | `lake build`, `AxiomsCheck.lean` in `formal-extracted`, on a Mac | 3,690 jobs, 36 claims, all **970** theorems on the same three axioms |

`scripts/check-extracted.sh` was not run on this machine; CI runs the same steps.

### Six changes to the claims (`claude/project-thread-r7pe7z`)

**Merged into `main` on 2026-12-23.** At `c374d93`. No Rust changed. The model and the claims did:

- The model now pays the vault account's extra SOL only when sleeve 0 is swept,
  and moves SOL with Token-2022's own wrapped SOL, as the program does. The
  extraction's proofs follow. One new assumption comes with it: which address
  that mint has (`Keys.wsol2022`). What was left of the two gaps
  is closed by the entry above.
- `passkey_events_signed` states exactly what is signed for each action, and that
  the signature was in time at the step's own clock reading. The withdrawal and
  add-token claims use that reading too. New for the Rust:
  `program_passkey_events_signed`.
- New for the Rust: `program_sleeve_token_debit_classified`, every way a sleeve's
  tokens can leave.
- `program_withdrawal_authorized` also says that the account paid is the opening
  wallet's own associated token account.
- New: `buys_within_day_cap`, the 24-hour buying cap over a vault's whole life.
- Dropped, because other claims already say it: `passkey_events_need_signature`,
  `moves_once`, `program_moves_once`, `tokens_leave_only_approved`,
  `agent_cannot_move`, and `program_reach` as a claim (it stays a lemma).

Renamed, here and in the `program_` versions. Older entries in this file and
the stage record below keep the old names:

| Old | New |
|---|---|
| `treasury_debit_classified` | `sleeve_token_debit_classified` |
| `treasury_spent_by_owner` | `treasury_debits_to_owner_or_sleeve` |
| `final_flags` | `lock_and_exit_final` |
| `unopened_no_outflow` | `nothing_before_opening` |
| `swap_authorized` | `finish_authorized` |
| `enrolled_origin` | `destination_is_opening_wallet` |
| `wallet_enrollment_reachable` | `add_token_reachable` |

| Check | Command | Result |
|---|---|---|
| Hand-written model | `lake build`, `AxiomsCheck.lean` in `formal`, on a Mac | 28 jobs, 51 claims, on `[propext, Classical.choice, Quot.sound]` |
| Extracted proofs | `lake build`, `AxiomsCheck.lean` in `formal-extracted`, on a Mac | 3,690 jobs, 33 claims, all **956** theorems on the same three axioms |
| Claim index | `node scripts/check-claims.mjs` | 51 and 33 claims listed, 197 code references found, counts agree |
| CI | all 10 jobs | **All passed**; in the pinned container "Generated files match.", and all 956 extracted theorems rest on the same three axioms |

`scripts/check-extracted.sh` was not run on this machine; CI runs the same steps.
The program's own tests, the pages, the plugin's end-to-end runs and the reviewer
demo were not run again, beyond what CI runs.

### Every claim explained (`claude/project-thread-r7pe7z`)

**Merged into `main` on 2026-12-23.** At `7ac7218`. [CLAIMS.md](../formal/CLAIMS.md) is new, 18 model
theorems gained explanations, and the shorter proofs of the commits before it
are included. No statement or definition changed, and no Rust.

| Check | Command | Result |
|---|---|---|
| Statements against `main` at `2455f1e` | every theorem statement and definition of `formal`, printed by Lean at both commits by a script not in this repository | **936 and 936, identical** |
| Hand-written model | `lake build`, `AxiomsCheck.lean` in `formal`, on a Mac | 28 jobs, 55 claims, on `[propext, Classical.choice, Quot.sound]` |
| Claim index | `node scripts/check-claims.mjs` | 55 and 32 claims listed, 199 code references found, counts agree |
| CI | all 10 jobs | **All passed**; in the pinned container "Generated files match.", and all 930 extracted theorems rest on the same three axioms |
| Descriptions against the Lean and the Rust | three rounds of separate AI readers, the first with the Lean's comments removed | Descriptions that said too much were corrected, and two gaps between the proofs and the program were found and written down (one closed since, by the entry above). This is not an audit |

The last round's corrections, to documents and one comment, came after `7ac7218`.
The program's own tests, the pages, the plugin's end-to-end runs and the whole
reviewer demo were not run again, beyond what CI runs.

### Sale lists (`vault/sale-list`)

**Unaudited prototype, merged at `2455f1e`.** Program and page at `8e18c59`, hand model
at `5309619`, extraction and its proofs at `9394a08`. One passkey approval can
cover up to eight sales, each from a trading sleeve into its own reserve
([SLEEVES.md](SLEEVES.md#sale-lists)). Three instructions (tags 31 to 33) and
one message kind (15) are new, the vault account grows to 6,300 bytes, and a
sleeve's 24-hour sell limit is the larger of its cap and eight per-trade caps.
Four claims are new in `formal` and three in `formal-extracted`, none was
removed and no assumption was added. `ApprovedBy` and the claims that count
approvals are wider: old and new texts are under [Building the sleeves](#building-the-sleeves-stage-by-stage), Stage 8.

These ran on Linux x86_64 with the tool versions this repository pins,
installed on the host and not in the proof container.

| Check | Command | Result |
|---|---|---|
| Rust | `cargo test --release --locked --workspace` in `programs/vault` | **55 and 5 passed** |
| LiteSVM and fuzzer | `npm test` in `programs/vault/test` | **240/240**. The fuzzer now records, approves and loads lists and checks that every loaded sale was signed and is loaded once |
| Longer fuzzer runs | `FUZZ_STEPS=25000`, seeds 11 to 14 | **100,000 steps, no violation**, 366 listed sales loaded, 296 carried out; all 20 instructions both accepted and refused |
| Local validator | `npm run test:validator` in `programs/vault/test` | **6/6** (it opens, trades and closes vaults of the new size; it has no list) |
| Client, kit | `npm test` in each | **34/34**, **222/222** |
| Hermes plugin | the two commands of the CI job, and `verifier.mjs check` | Node **89 passed, 1 skipped** (one file run as a user other than root, which one of its tests needs); Python **41/41**; verifier copy matches |
| Pages | `npm test`, `page.mjs check` and `npm run test:canister` in `apps/approval-page` | **126/126**, passed, **9/9** |
| Hand-written model | `lake build Blueprint`, `AxiomsCheck.lean` in `formal` | 55 claims, on `[propext, Classical.choice, Quot.sound]` |
| Extraction and proofs | `formal-extracted/extract.sh --check`, `formal-extracted/check.sh` | "Generated files match.", 3,652 jobs, 32 claims, all **930** theorems on the same three axioms |
| SBF target check | `formal-extracted/extract-target.sh` | **Passed**: `Generated files match for sbpfv3-solana-solana.` |
| Mutations of the Rust | drop or change one check, `extract.sh`, `lake build Proofs` | **9 of 9 caught**: an entry used before, marking it used, recording over a live list, a sale that does not pay the reserve, lock down leaving the list, the execution window, a list not approved, a busy proposal slot, and a larger sell limit |
| Verified build | the `solana-verify build` command of `scripts/solana-verify-build.sh`, by hand, with this machine's proxy certificate given to cargo | `vault.so` 106,848 bytes, SHA-256 `2c3b6414...`, the same twice and the same as the host build the tests ran; recorded in `scripts/expected-build.json`. The same command at `43a33cf` gave the hashes recorded for it before |
| The trading suite's own list code | a scratch script on a local validator (Agave 4.5.0-alpha.4), a token transfer as the route | A list of 8: refused before the tap, 7 sales carried out as v1 transactions on one approval, the one under its minimum refused before signing, no entry run twice, the rest cancelled |
| Compute (LiteSVM) | `sales.test.mjs`, eight entries | `record_sales` 655 bytes, 8,122 CU; `approve_sales` with the passkey check 600 bytes, 5,528 CU; each sale with its `load_sale` 19,000 to 25,000 CU |

Then on a Mac at `0827d9f` (at `0770da2` for the reviewer demo; no program,
proof or page file differs between them): `scripts/check-extracted.sh` in the
pinned container, the page phone suite and the screenshot run, the kit's and
the plugin's end-to-end runs (2 of 2 each), `npm run test:fork` (4 of 4) and
`reviewer-demo.mjs --skip-extracted`, whose rebuild equals the recorded one,
all passed. The page browser suite passed 76 of 77: the new sale list test
stopped while buying tokens to sell, because it signed the approval with
`H.approvedSwap`, which signs for the LiteSVM harness's made-up network. No
screenshot covered the sale list screen either.

Since then the test signs for the validator's network (`buyTokens` in
`apps/approval-page/test/e2e/env.mjs`; what it asserts is unchanged), a second
test opens a full list of eight at 375 pixels, and `test/phone/screens.test.mjs`
takes that screen's pictures. On the Mac at `23546dd` the whole browser suite
passed, 78 of 78, and the pictures (light and dark, 8 in all) showed the total,
the eight numbered sales with their minimums, the warnings and the button,
with nothing cut off. A real phone has not opened that screen.

Nothing has run on devnet or mainnet. The byte encoding the passkey signs for
a list is covered by tests and not by the proofs, as for a single proposal.

The list's sales share one execution window, which `setup` now takes as
`--execution-window` (30 to 600 seconds, still 120 unless given). An agent
that waits for each sale to be final before the next fits about six or seven
in 120 seconds if finality takes 13 seconds; a full list needs about 300. That
is arithmetic, not a measurement on a public network.

### The treasury never trades (`feat/treasury-sleeves`)

**Unaudited prototype.** Program, clients and kit at `b184065`, proofs at
`b843dc9`, pages at `43a33cf`. The owner decided that the treasury (sleeve 0)
only holds and moves money, that moves stay uncapped and need only the
passkey, and that sleeves keep default names an owner can change
([SLEEVES.md](SLEEVES.md)). `check_swap` refuses a swap in sleeve 0, the
opening refuses a treasury with caps, a token list or an expandable list, and
`withdraw` no longer touches positions. Five claims are new, six claim
statements changed (one tightened, five for their example); old and new texts
are under [Building the sleeves](#building-the-sleeves-stage-by-stage).

These ran on Linux x86_64 with the tool versions this repository pins (Agave
4.4.2, Node 22, Lean 4.36.0, the pinned Charon, Aeneas and Mathlib),
installed on the host and not in the proof container.

| Check | Command | Result |
|---|---|---|
| Rust | `cargo test --release --locked --workspace` in `programs/vault` | **46 and 5 passed** |
| LiteSVM and fuzzer | `npm test` in `programs/vault/test` | **232/232**; 10,000 steps with no violation, now also checking that no swap is ever recorded in sleeve 0 and that the treasury holds only wrapped SOL and USDC |
| Local validator | `npm run test:validator` in `programs/vault/test` | **6/6** |
| Client, kit | `npm test` in each | **31/31**, **222/222** |
| Hermes plugin | the two commands of the CI job, and `verifier.mjs check` | Node **88 passed, 1 skipped**; Python **41/41**; verifier copy matches (34 files). One test needs a user other than root: it was run as one |
| Pages | `npm test` and `page.mjs check` in `apps/approval-page` | **123/123**, passed |
| Page canister suite | `npm run test:canister` in `apps/approval-page` | **9/9**, its first run on this branch. The upload had to be split into batches (one call was over the replica's limit) and one expected message updated; both faults are also on `main` |
| Hand-written model | `lake build Blueprint`, `AxiomsCheck.lean` in `formal` | **26 jobs**, 51 claims, on `[propext, Classical.choice, Quot.sound]` |
| Extraction and proofs | `formal-extracted/extract.sh --check`, `formal-extracted/check.sh` | "Generated files match.", 3,648 jobs, 29 claims, all **860** theorems on the same three axioms |
| SBF target check | `formal-extracted/extract-target.sh` | **Passed**: `Generated files match for sbpfv3-solana-solana.` |
| Mutations of the model | change one guard or effect in `formal/Vault/Model.lean`, `lake build`, restore | **14 of 14 stop the build**: treasury swap, treasury list and mode, approval, counter, sequence, move source, destination and mint, exit target and others. One (adding a token to one sleeve changes every list) is stopped only by the unused-variable check |
| Mutations of the Rust | drop one check, `extract.sh`, `lake build <module>` | **6 of 6 caught**: the treasury refusal, the treasury's reserve, cap, mode and list, and the payout account's owner |
| Verified build | `node scripts/reviewer-demo.mjs --record-build --skip-extracted` | 4 passed, 0 failed; `vault.so` 96,824 bytes, recorded in `scripts/expected-build.json` |
| Leak gate | `scripts/leak-gate.sh`, and `--history` over every published branch and this one | no findings |
| Compute (LiteSVM) | `npm run measure` | `execute_move` 17,577 (SOL) and 23,574 (USDC); table in the [review guide](../programs/vault/REVIEW_GUIDE.md#transaction-sizes-and-compute-measurements) |

Not run for this change: `scripts/check-extracted.sh` (the pinned container
could not be built where these ran: its package snapshot server was out of
reach), the pages' Playwright and phone suites and the kit's and plugin's
end-to-end runs (they need a browser; their tests were edited and only parsed),
the mainnet-fork tests, `--from-source`.

#### Those checks on a Mac at `ee20572`, and a fix to route choice (2026-12-21)

| Check | Result |
|---|---|
| `scripts/check-extracted.sh` (pinned container) | **Passed**: generated files match, 860 theorems on the three standard axioms, 29 claims |
| `npm run test:e2e`, `npm run test:phone` in `apps/approval-page` | **76/76**; **1 pass, 1 skipped** (by design) |
| Kit e2e, plugin e2e | **2/2**, **2/2** |
| `npm run test:fork` in `programs/vault/test` | **2 of 4**: `multi-hop` and `refused-extension` passed. In `classic-buy-sell` the opening, the move and the buy worked and the sell's route was refused; in `token2022-buy-sell` the buy's was |

The kit refused both routes, before anything was signed: they needed the agent
to open an account for a token between the two traded. The vault program was
not involved. The Hermes plugin uses the same check, before a proposal and
again after the approval, so a real trade through it could have been refused
too.

The owner chose to allow it. `routeFromJupiterBuild` now accepts up to two
setup instructions that open the executor's own associated token account for a
third token, paid by the executor; everything else in setup is still refused.
The plugin's simulation guard is unchanged: the agent's SOL may fall by the fee
and at most 2,500,000 lamports for each account opened, three at most. `4a5f718`
asked Jupiter for a smaller route instead; that code is gone. The fork test
also clones the third token's mint and leaves room for the two programs that
opening its account names.

| Check (Linux, Node 22, Python 3.13) | Result |
|---|---|
| `packages/kit` `npm test` | **222/222** |
| `node --test integrations/hermes/test/*.test.mjs`, not as root | **89 pass, 1 skipped** |
| Plugin Python tests | **41/41** |
| `verifier.mjs check`, `page.mjs check` | pass |

Then on a Mac at `b0c87aa`: `npm run test:fork` **4 of 4** (`classic-buy-sell`,
`token2022-buy-sell`, `multi-hop`, `refused-extension`), kit e2e **2/2**, plugin
e2e **2/2**. The program, both proof layers and the pages are the same files as at
`ee20572`, so their checks above still stand.

**Not covered:** a real third-token route through the plugin. The fork tests
send v1 transactions; the plugin still sends v0, where opening such an account
adds about 80 bytes toward the 1,232-byte limit (measured on made-up routes). A
swap over the limit is refused before it is sent.

The CI job `formal-extracted` passed at `ee20572` and failed at `b0c87aa` with
"No space left on device" on GitHub's runner (about 17 GB free before the
container is built), not on a proof: the files it checks did not change. It can
fail the same way again.

### Rust-to-Lean extraction redone for sleeves and moves (`feat/treasury-sleeves`)

**Unaudited prototype.** Proofs at `cd0debd`; no Rust changed.
`formal-extracted/extract.sh` now also extracts `moves::check_execute` and
`moves::execute`. The proofs no longer assume one sleeve: the account
invariant is 1 to 4 sleeves, sleeve 0 the wrapped-SOL treasury, and every
sleeve below the count well formed with a wrapped-SOL or USDC reserve.
`Proofs/Move.lean` adds `execute_move`'s specs and refinement; `Exec`,
`Step` and the ledger (`move_ledger`) cover the move. Three claims are new
(`program_move_authorized`, `program_move_effect`, `program_moves_once`);
`program_wrap_scope` now names the sleeve `i` a `wrap_sol` moves from, as
the model's `wrap_scope` does. `Keys` adds the USDC mint, and `Exec.executeMove`
takes the two sleeve token accounts to be different accounts.

| Check | Command | Result |
|---|---|---|
| Extraction and proofs (pinned container) | `scripts/check-extracted.sh` | **Passed**: `Generated files match.`, build completed (3,648 jobs), `'Proofs.Blueprint.certified'` and all **851** theorems depend only on `[propext, Classical.choice, Quot.sound]`; 26 claims |
| Hand-written model (host) | `lake build` in `formal` | **Build completed** (26 jobs) |
| Suppressions | `rg -n 'set_option' formal/ formal-extracted/Proofs/ formal-extracted/AxiomsCheck.lean` | **0 matches** |

Not run for this change: `--from-source` and `cargo test` (no Rust changed).

#### Second round at `38859b6` (no Rust or Lean changed)

| Check | Command | Result |
|---|---|---|
| Extraction and proofs again | `scripts/check-extracted.sh` | **Passed**, same counts (26 claims, 851 theorems) |
| SBF target check | `extract-target.sh` in a throwaway container (network on only to add `rust-src` inside it) | **Passed**: `Generated files match for sbpfv3-solana-solana.` |
| Mutation checks (throwaway container, never committed) | drop one check, `extract.sh`, `lake build <module>`, restore | **All 14 caught**: `account.rs` 4 (owner, signer, sleeve key, delegate), `moves.rs` 4 (same sleeve, approved state, sleeve count, open swap), `proposal.rs` 6 (reserve mint, same sleeve, `min_out`, two mints, stored `to_sleeve`, `to_sleeve` range); restored tree passed `extract.sh --check` and `check.sh` |
| Local validator (Agave 4.4.2) | `npm run test:validator -- --preload` in `programs/vault/test` | **6/6** (358 s), including a new run: treasury plus a SOL and a USDC sleeve, three passkey-approved moves (SOL and USDC), refusals before approval and on replay, withdrawals from the treasury, a withdrawal from a trading sleeve refused |
| LiteSVM | `npm test` in `programs/vault/test` | **224/224** |
| Compute (LiteSVM, highest of 25) | `npm run measure` | `execute_move` 19,077 (SOL), 31,074 (USDC); approve and execute in one transaction 24,108; on the validator 10,077 to 17,574; the earlier swap "rise" is address-dependent bump search, seen on `main` too (20,210 to 26,210 over six runs) |
| Page browser suite (Agave 4.5.0-alpha.4) | `npm run test:e2e` in `apps/approval-page` | **75/75** (302 s) |
| Page phone suite | `npm run test:phone` | **1 pass, 1 skipped** (screenshots only); its mainnet-refusal loop had turned the test's own page into a mainnet build, also on `main`, now fixed |
| Page unit, kit, kit e2e, plugin e2e | `npm test`; `npm test`; `packages/kit/test/e2e/run.sh`; `integrations/hermes/test/e2e/run.sh` | **122/122**, **222/222**, **2/2**, **2/2** |

Not run: the page canister suite (would download the 0.48 MB asset canister
Wasm), the mainnet-fork tests and the trading suite on a fork (both read
mainnet and Jupiter's API), `--from-source`, Lean-model mutations. The
browser suite has no case that drives a move or several sleeves.

`treasury_debit_classified` could not be tightened to "a swap debits only
its own sleeve's account": the model's `finishSwap` takes tokens from its
route source and checks only that the source is not the swap's output
account, so a route naming another sleeve's account is allowed. The program
has no check of its own here either; other sleeves are protected by the
token program (a transfer needs the account owner's signature, and only the
vault signs for a sleeve, never through a delegate or `Approve`). Nothing
was loosened or changed.

#### Route-source assumption (`dfa92fa`)

The owner chose to add one assumption. **It is assumed, not proved:** a
finished swap's route source is never the account where a sleeve (any
index) holds the swap's output mint. In the model it is the finish guard's
`RouteOutsideSleeves` (`formal/Vault/Model.lean`); in `formal-extracted` it
is `Exec.finishSwap`'s hypothesis `hsleeves`, passed to
`finish_swap_refines_model`. The program does not check it; the token
program debits an account only with its owner's signature, and only the
vault program signs for a sleeve. The vault account, intake and sleeve
authorities are not excluded as route sources (`swap_output_from_custody`
still holds as stated).

With it, `treasury_debit_classified` has no `finishSwap` case (a finish
never lowers a sleeve's balance), and `custody_lamport_debit_classified`
splits the finish from `wrap`/`sweepIn`: its lamport moves end at its own
sleeve's wrapped account and it debits no sleeve's wrapped account. Both
are strengthenings; no other claim statement changed, and every
reachability witness keeps its statement (texts under [Building the sleeves](#building-the-sleeves-stage-by-stage)).

| Check | Command | Result |
|---|---|---|
| Lean model | `cd formal && lake build`; `lake env lean -DwarningAsError=true AxiomsCheck.lean` | **26 jobs**, 49 claims; `Blueprint.certified` depends on `[propext, Classical.choice, Quot.sound]` |
| Extraction and proofs | `scripts/check-extracted.sh` | exit 0, "Generated files match.", 3,648 jobs, 26 claims, all 851 theorems on `[propext, Classical.choice, Quot.sound]` (4 min) |
| Placeholders | `rg -n 'sorry\|admit\|native_decide\|^axiom\|set_option' formal/ formal-extracted/Proofs formal-extracted/AxiomsCheck.lean` | two matches, both prose (a comment in `formal-extracted/AxiomsCheck.lean`, the scan command in `formal/README.md`); none in Lean proofs, same as before |
| Reviewer demo | `node scripts/reviewer-demo.mjs --skip-rebuild --skip-extracted` | 5 passed, 0 failed, 3 skipped; "The cited theorem" passed (49 public theorems) |

Not run: the Rust, LiteSVM, page and validator suites (no Rust or page
file changed), `--from-source`.

### Mainnet opt-in, v0 and Jupiter route, local page hosting (`feat/mainnet-small-size`)

**Unaudited prototype. Nothing here has run on mainnet, on a mainnet fork or
with Tailscale; on macOS only the checks at the end of this section.** Merged into `main` on 2026-12-20; before that
`main` refused mainnet everywhere. This branch adds, all off by default:

- **Kit:** mainnet only with `--allow-mainnet` or `AGENT_VAULT_ALLOW_MAINNET=1`
  (`requireTestNetwork(network, urls, { allowMainnet })`); testnet always
  refused. `buildV0Transaction` and `getLookupTables`
  (`packages/kit/src/transaction.js`), and `packages/kit/src/jupiter.js`,
  which refuses a Jupiter build whose mints, amount, guaranteed minimum,
  destination, program or signers differ from the approved terms.
- **Plugin:** the `allow_mainnet` setting, and `agent_vault_execute_trade`
  with `route: "jupiter"` or instructions with lookup tables and a compute
  limit. Jupiter is a third party; the approved `min_out` is the only
  protection against its route.
- **Pages:** a mainnet build only by the pinned genesis hash
  (`tools/pin.mjs --allow-mainnet`), with one fixed warning.
- **Local hosting:** `apps/approval-page/tools/host-local.mjs` and
  [HOSTING-LOCAL.md](../apps/approval-page/HOSTING-LOCAL.md).
- **Lean:** 13 theorems on what the agent key can do alone
  (`formal/Vault/AgentBounds.lean`), certified in `Blueprint.certified`.
- **Program tests:** `mainnet-route-agent-key.test.mjs`, four tests of the
  swap path read as a malicious agent key. The program is unchanged.
- **Second round, after a read-only audit and a review of the new code:**
  `agent-vault recover` closes a vault that has no saved kit setup, with the
  recovery key or the funding wallet's key and an optional separate fee
  payer (`packages/kit/src/recover.js`); the approval card shows the full
  token address, units, the worst-case price and a warning when the minimum
  protects nothing; on mainnet the plugin accepts only `route: "jupiter"`,
  refuses a proposal whose `min_out` is under a floor against a fresh
  Jupiter quote (`min_out_floor_bps`, default 9700), and refuses to execute
  while the agent key holds more than `agent_max_lamports`; every swap is
  simulated before it is sent and refused if the agent key would lose more
  than its fee and token-account rent or its input account would be left
  with a delegate; a swap in flight is recorded so a second call sends
  nothing new; eight Lean theorems on lock, exit and close
  (`formal/Vault/Lockdown.lean`, 43 certified in all). These guards stop a
  mistaken or prompt-injected agent that uses the tools. They do not stop
  whoever holds the agent key and writes transactions directly.

Run on the branch head on Linux (Node 22, Lean 4.36.0, Agave 4.3.0 tools):

| Check | Result |
|---|---|
| `packages/kit` `npm test` | 216 of 216 |
| `packages/vault-client` `npm test` | 27 of 27 |
| `node --test integrations/hermes/test/*.test.mjs` | 87 tests: 85 pass, 1 skipped, 1 fails when run as root (it relies on a read-only folder; the same on `main`) |
| Plugin Python tests | 41 of 41 |
| `apps/approval-page` unit tests, `page.mjs check`, verifier copy check | 120 of 120; both checks pass |
| `programs/vault/test` `npm test` (LiteSVM) | 199 of 199 |
| `formal`: `lake build`, `AxiomsCheck.lean`, placeholder scan | pass |

The kit's v0 builder (`buildV0Transaction`, `getLookupTables`) has executed a
full swap in LiteSVM with one lookup table and with none, cross-checked
against `@solana/kit`'s decoder and compiler
(`programs/vault/test/v0-kit-builder.test.mjs`). The route there is the test
relay program with one token transfer, not a Jupiter route.

Not run: the mainnet-fork test (`programs/vault/test/fork/fork.mjs`, rewritten
to use the new kit modules and only syntax-checked); the real Jupiter API (the
`outAmount` field the price floor reads is assumed, not confirmed);
`simulateTransaction` on a real RPC (the simulation guard has only met the
tests' simulated network); a real Jupiter route, several lookup tables or
mainnet limits; `agent-vault recover` against the program (simulated network
only, 7 tests) or from a terminal; the plugin's local-validator end-to-end;
Playwright, so the new approval card has not been seen in a browser; a
mainnet-pinned page in a browser or with a wallet; `host-local.mjs` as root,
on macOS or with Tailscale.

After a read-only review of the ways out: `tools/pin.mjs --page-rpc` pins the
pages' endpoint (without it the exit, withdraw and lockdown links stop unless
each carries `rpc`); the page's sentence for a browser that keeps no fee key
now says a separate funded key can be pasted and that the refund key is
refused; `agent-vault recover --dry-run` simulates at `confirmed`, where its
blockhash was read (at `finalized` a node answers BlockhashNotFound). None of
the three was run on a real node or in a browser. `recover` does not send
`sweep_stray`, and close and recover set no priority fee.

Still open for the agent key after these guards: tokens in its other token
accounts, any difference between the simulation and what lands, and the fee
of a failed swap. A lying RPC can change which accounts a lookup table loads
for the route; the program still checks the vault's own accounts.

Shown by the new tests and worth knowing before any real money: an approval
covers exactly the terms the agent wrote. With a minimum of one unit, ten
approvals inside one hour take 2.5 SOL at the program's largest wrapped-SOL
caps (the 24-hour buy cap plus the same again in purchase cost through
sells). Nothing moves without an approval.

At `2d163eb` the approval page says "this vault" and "Treasury" where it said
"sleeve" (wording only). Run on it, on macOS 15 (Node 26), with test funds on
a local validator only:

| Check | Result |
|---|---|
| `apps/approval-page/test/e2e/run.sh` (Playwright, headless Chromium, local validator) | 75 of 75; this is the first browser run of the new approval card |
| `apps/approval-page` unit tests, `page.mjs check` | 120 of 120; pass |
| `packages/kit` `npm test` (on `cbcf590`; the kit is unchanged since) | 216 of 216 |

The rest of "Not run" above still stands: no mainnet, no fork, no Tailscale,
no real phone or wallet, and `host-local.mjs` not run as root.

#### Vault swaps as v1 transactions (2026-12-19)

**Not yet run on a fork or a validator.** A vault swap through Jupiter needed
1,312 bytes as a v0 transaction against the 1,232-byte limit, while the same
route fit from a plain wallet. The kit now builds swaps as v1 transactions
(SIMD-0385: no lookup tables, at most 64 addresses, up to 4,096 bytes):

- **Client:** the v1 encoder and decoder moved from `packages/kit/src/v1.js`
  to `packages/vault-client/src/v1.js` unchanged (only its import, and
  `MAX_V1_ADDRESSES` is now exported), so every copy of the client has it.
  `packages/kit/src/v1.js` re-exports it, and the opening still uses it.
- **Kit:** `buildV1Transaction` (the compute-unit limit, the account-data
  limit and an optional total priority fee go in the message; ComputeBudget
  instructions are refused; v1 gives 0 units and 0 bytes of account data
  when a limit is left out, so the fork test sets 1,400,000 and 64 MiB) and
  `v1RouteAccountBudget` (Jupiter's `maxAccounts`: 64 less the addresses only
  the vault's own instructions name) in `packages/kit/src/transaction.js`.
- **Fork test:** `fork.mjs` sends each swap with `buildV1Transaction`, asks
  Jupiter for each leg with that `maxAccounts`, reads transactions with
  `maxSupportedTransactionVersion: 1`, and reports each swap's bytes and
  addresses. It now needs a validator that takes v1 transactions (Agave 4.5;
  4.4.2's RPC refuses them).
- **Pages and plugin:** the pages' client copies and `setup/kit/v1.js`
  re-copied, both `PAGE_HASHES` refreshed; the plugin's verifier copy
  re-copied. The plugin's own route objects (`bridge.mjs`) still send v0.

Run on Linux (Node 22):

| Check | Result |
|---|---|
| `packages/kit` `node --test test/*.test.mjs`, without `npm ci` | 216 of 220; the 4 IC certificate tests need `@noble/curves`, which was not installed. New: `transaction-v1.test.mjs`, 4 of 4 |
| `packages/vault-client` `npm test` | 27 of 27 |
| `apps/approval-page` `page.mjs check`, unit tests | pass; 120 of 120 (the shipped-file test now allows digits in client file names, for `v1.js`) |
| `verifier.mjs check` | pass (33 files) |
| `node --test integrations/hermes/test/*.test.mjs` | 85 pass, 1 skipped, 1 fails when run as root (as before) |
| Plugin Python tests | 41 of 41 |

Then at `4ad7245`, on macOS with Agave 4.5.0-alpha.4, local fork only:

| Check | Result |
|---|---|
| `node fork/fork.mjs classic-buy-sell` | PASS on the second attempt. The first was INCONCLUSIVE: the vault swap failed with custom error 507 and the plain-wallet baseline with 6024, so the fork state was stale |
| Buy (wrapped SOL to JUP), one v1 transaction | 3 hops, 1,786 bytes, 47 addresses |
| Sell (JUP to wrapped SOL), one v1 transaction | 4 hops, 2,078 bytes, 56 addresses |

So `begin_swap`, a Jupiter route and `finish_swap` ran in one v1 transaction
on a fork of mainnet. Not run: the other fork cases, the LiteSVM suite, and
any v1 swap on devnet or mainnet. Whether mainnet RPC providers accept v1
transactions is not known.

### Extraction for the SBF target description (`sbf-target-extraction`)

2026-12-14, pinned `linux/amd64` container, at `4201f73`. Charon had compiled
`vault-core` for the host only. `formal-extracted/extract-target.sh` (opt-in)
repeats the extraction for platform-tools v1.57's `sbpfv3-solana-solana`
target description, adapted where the pinned nightly cannot load it: a proxy
for the SBF compiler, not the compiler itself
([Target check](../formal-extracted/README.md#target-check)). No Rust rule,
generated Lean or proof changed.

| Check | Command | Result |
|---|---|---|
| Extraction for the SBF description | the command in [Target check](../formal-extracted/README.md#target-check) | **Generated files match**: `Types.lean` and `Funs.lean` byte-identical to the committed files |
| Raw LLBC, x86-64 Linux host vs SBF description | one-off comparison of the two JSON files, before the commit | **35** differing values: 9 in the recorded target description (among them `i128`/`u128` alignment 16 vs 8), 26 target names on type layouts; nothing else |
| Planted target dependence (two Solana-only early returns, tried separately) | `extract.sh --check`, then `extract-target.sh`, before the commit | Both missed by the host check and **caught** by the target check |
| Proofs on the target's output | `formal-extracted/check.sh` with that output as `VaultCore/`, before the commit | **Passed**: 23 claims, 796 theorems |
| Default extraction check and proofs | `scripts/check-extracted.sh` | **Passed** |

Not run: Charon with platform-tools' own `rustc` (not possible with the pinned
Charon), the script on a macOS host or in CI, and the program, client, kit,
page and plugin suites (nothing they use changed).

### Pre-publish audit cleanup (`main`)

2026-12-09, macOS host (on top of `fd33c63`). No program (`programs/vault/src` or
`core/`), client/kit runtime, page runtime, or `formal*` proof code changed.

- **Clutter removed:** deleted internal planning/spec docs under
  `docs/superpowers/` and stale `2026-11-30` mainnet-fork snapshots under
  `programs/vault/test/fork/results/`; refreshed
  `programs/vault/test/results/measurements.json` against the current
  92,088-byte `vault.so`.
- **Docs aligned:** fixed the vault-rent contradiction in `docs/ARCHITECTURE.md`
  and `docs/STATUS.md` (vault accounts are never closed and their rent is never
  returned, even by `agent-vault close`; the gap on phone-opened vaults is
  sweeping `intake` SOL / stray tokens without a kit setup file); moved the
  current-state summary to the top of `docs/STATUS.md` and updated "What is
  built", "Known limits", and "What is next"; updated stale wallet-handoff,
  passkey-extraction, devnet-run, LOC (`3,320` at `870550c`), and line-number
  references across `README.md`, `docs/ARCHITECTURE.md`,
  `docs/VERIFIABLE-SETUP.md`, `programs/vault/README.md`,
  `programs/vault/REVIEW_GUIDE.md`, `apps/approval-page/README.md`,
  `apps/approval-page/REAL_DEVICE_SETUP.md`,
  `apps/approval-page/REAL_DEVICE_CHECKLIST.md`, `packages/kit/README.md`,
  `integrations/hermes/agent-vault/README.md`, and `formal/README.md`.
- **Metadata & hygiene:** deduplicated three repeated allowlist entries in
  `scripts/leak-patterns.txt`, updated `packages/kit/package.json` (synced to
  `integrations/hermes/agent-vault/verifier/`) and
  `apps/approval-page/package.json` descriptions, and added `.DS_Store` to
  `.gitignore`.

| Check | Command | Result |
|---|---|---|
| `packages/vault-client` | `npm --prefix packages/vault-client test` | **27 passed**, 0 failed |
| `packages/kit` | `npm --prefix packages/kit test` | **172 passed**, 0 failed |
| Approval page files & unit tests | `node scripts/page.mjs check` and `npm --prefix apps/approval-page test` | **Passed**; **90 passed**, 0 failed |
| Hermes verifier copy & unit tests | `node integrations/hermes/scripts/verifier.mjs check`, `node --test integrations/hermes/test/*.test.mjs`, `python3 -m unittest discover -s integrations/hermes/test -p 'test_*.py'` | **Passed** (30 files); **59 passed** Node; **32 OK** Python |
| Instruction measurements | `npm --prefix programs/vault/test run measure` | Refreshed `results/measurements.json` (22 rows, `vault.so` 92,088 B) |
| Expected-build inputs | `node scripts/reviewer-demo.mjs --check-build-inputs` | **Passed** (matches `870550c`) |
| Leak gate self-tests & scan | `bash scripts/test-leak-gate.sh`; `bash scripts/leak-gate.sh` | **210/210 passed**; working tree **Passed** |
| Markdown links & `formal/README.md` lines | Relative file/anchor scan across all 17 `.md` files and line-ref check | **0 broken links/anchors**; all line refs valid |

Not run in this pass: Rust host tests, LiteSVM/fuzzer, local validator,
Playwright E2E, Hermes E2E, and Lean / `scripts/check-extracted.sh` (no Rust,
Lean, or runtime code changed).

### Pre-publish cleanup (`main`)

Committed in `c424386` (on top of `d5c672f`), 2026-12-09, macOS host. No program
(`programs/`), client/kit runtime, page, or `formal*` code changed.

- **`packages/vault-client/test/open.test.mjs`:** updated the program-source
  constant and removed-kind checks to read `programs/vault/core/src/message.rs`
  (where `KIND_WALLET_OPEN` moved in `870550c`) and assert that
  `programs/vault/src/message.rs` re-exports `pub use vault_core::message::*;`.
- **`scripts/test-leak-gate.sh`:** updated the self-test fixtures after
  `84a23de` removed the chat app's name from `scripts/leak-patterns.txt` so the
  suite tests still-banned generic patterns (`t.me/` links and `*.ts.net`
  hostnames) and private patterns glued to base58 placeholders without changing
  `scripts/leak-patterns.txt` or `scripts/leak-gate.sh`.
- **`packages/kit` investigation:** the 4 Internet Computer certificate test
  failures recorded on `launch-demo` (`33f844d` / base `dad3067`) occurred
  because that worktree had no `packages/kit/node_modules` (`@noble/curves`
  missing). With `@noble/curves` installed in this checkout, the entire
  `packages/kit` suite passes (**172 passed, 0 failed**, including all 8
  `ic.test.mjs` certificate tests).
- **Public docs aligned:** reconciled `README.md`, `SECURITY.md`, `AGENTS.md`,
  and `docs/STATUS.md` ("Not tested") with the recorded throwaway devnet runs,
  corrected the agent-name description in `docs/ARCHITECTURE.md` and
  `docs/STATUS.md` (on the approval page the name replaces "your agent" only in
  the done sentence), and updated three stale `formal-extracted/README.md`
  section anchors below.

| Check | Command | Result |
|---|---|---|
| `packages/vault-client` | `npm --prefix packages/vault-client test` | **27 passed**, 0 failed |
| Rust host tests | `cargo test --release --locked --workspace` in `programs/vault` | **39 passed** (program); **6 passed** (`core/`) |
| Verifier copy | `node integrations/hermes/scripts/verifier.mjs check` | **Passed** (30 files) |
| Plugin Node tests | `node --test integrations/hermes/test/*.test.mjs` | **56 passed**, 0 failed |
| Plugin Python tests | `python3 -m unittest discover -s integrations/hermes/test -p 'test_*.py'` | **32 OK** |
| Page files and hashes | `node scripts/page.mjs check` in `apps/approval-page` | **Passed** |
| Approval page unit tests | `npm --prefix apps/approval-page test` | **90 passed**, 0 failed |
| `packages/kit` unit tests | `npm --prefix packages/kit test` | **172 passed**, 0 failed |
| Expected-build inputs | `node scripts/reviewer-demo.mjs --check-build-inputs` | **Passed** (matches `870550c`) |
| Leak gate self-tests | `bash scripts/test-leak-gate.sh` | **210/210 passed** |
| Leak gate | `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history` across all remote refs (`origin/main`, `origin/docs/overview`, `origin/feat/devnet-build`, `origin/feat/solana-verify`, `archive/dual-opening-with-helper`) with the private pattern file loaded | Working tree **Passed**; remote-ref `--history` **Passed** (0 hits) |

Not run in this pass: LiteSVM, Playwright E2E, Hermes E2E, local validator, and
Lean / `scripts/check-extracted.sh` (nothing in `programs/`, `formal*`, or
runtime JS/Python code changed).

### Approval watcher for the Hermes plugin (`approval-watch`)

Recorded 2026-12-09 on the `approval-watch` branch, macOS host. Commits
`e6b915a` (the watcher, `watch.mjs`, and a `watch` result from
`agent_vault_propose_trade`), `3bc1f9d` (the watcher always ends; a proposal
whose watch file fails to write is kept), `6617873` (the end-to-end check), and
`95c7e28` (the fixes from the whole-branch review: lagging reads, the tool
description, the deadline margin). Nothing in `programs/` or `formal*` changed.

- **The watcher** reads the vault and the chain clock in one call every 2
  seconds, through one RPC client for its whole run (so the kit's stale-read
  guard applies). It exits 0 when the proposal is approved; 3 when a newer
  proposal replaced it or it is no longer pending (executed or cleared); 4 when
  the chain clock passes the approve-by time, when the approved trade's
  execution window has passed, or when the proposal never showed up on chain
  by the approve-by time; and 2 on a bad file or URL. A missing vault or an
  older proposal number is treated as a node that has not caught up and does
  not end it. A local deadline still ends it if reads keep failing or the
  chain clock stops moving: approve-by plus 60 seconds, by local time until
  the first good read and then by the chain's clock as that read saw it;
  later reads can only bring it closer. The RPC URL stays in a mode 0600 watch file, never in the command.
- **End to end:** the test starts the watch command after the proposal, checks
  it still runs before the approval, checks it exits 0 with `APPROVED` after the
  owner's approval, and, after the trade is carried out, that the same command
  exits 3.

| Check | Command | Result |
|---|---|---|
| Plugin node tests | `node --test integrations/hermes/test/*.test.mjs` (at `95c7e28`) | **56 passed**, 0 failed |
| Plugin Python tests | `python3 -m unittest discover -s integrations/hermes/test -p 'test_*.py'` (at `95c7e28`) | **32 OK** |
| Verifier copy | `node integrations/hermes/scripts/verifier.mjs check` (at `95c7e28`) | **Passed** |
| Hermes plugin end-to-end | `integrations/hermes/test/e2e/run.sh` (at `95c7e28`) | **2 passed**, 0 failed |
| Leak gate | `scripts/leak-gate.sh` (at `95c7e28`) | Working tree **Passed** |

The unit tests cover a stale read with an older proposal number, a missing
vault on the first reads, a confirmed replacement, the deadline, and an
approved trade whose execution window has passed. Not tested: a real lagging
node behind a load balancer (the stale reads are simulated).

A follow-up commit (`ecfab6f`, merged in `fd33c63`) stops a stalled chain
clock from holding off the local deadline: before it, each good read set the
deadline afresh, so a clock that stopped moving while reads kept succeeding
kept the watcher running. It also widens the margin after a good read from 10
to 60 seconds, so a chain clock running slower than wall time does not end the
watcher while the proposal can still be approved. At that commit: plugin node tests **59 passed**, 0
failed (three new tests: a stalled clock with a pending proposal, a missing
vault, and an older proposal number, each ending with 4; all three failed
without the fix); plugin Python tests **32 OK**; verifier copy **Passed**;
leak gate on the working tree **Passed**. The end-to-end test was not re-run
for this change.

Not tested: the watcher started by Hermes's own terminal tool (background run
with a notification) in a live Hermes session. The end-to-end test starts it
with `sh -c` instead.

### Plugin makes its own key, names its agent, and a higher default fee (`launch-demo`)

The changes below, in eight commits on top of `dad3067` (`074b240`,
`4f947f9`, `21db593`, `c2b4413`, `a0ad0ad`, `4e1bebf`, `1131206`, `33f844d`),
plus the commit that records the `33f844d` checks here. Nothing in `programs/`
or `formal*` changed.

- **Default agent fee 0.01 SOL, refund-key top-up 0.002 SOL** (`074b240`, and
  `4f947f9` for the Hermes end-to-end test's expected balance). The fee is the
  program's cap (`AGENT_FEE_CAP`); the program is unchanged.
- **The plugin makes its own agent key** (`21db593`). Install no longer asks
  for a pasted key. On first use the plugin makes one (a bridge `new_key`
  command), saves it through Hermes's `save_env_value_secure` under a lock file
  in its data folder, and never returns, prints or stores it elsewhere. A
  Hermes without that function gets a plain "set `AGENT_VAULT_AGENT_KEY`
  yourself" message. Install asks the user to start a new session.
- **The key check fails closed** (`33f844d`). Under the lock, a failed re-read
  of Hermes's settings fails the tool instead of making a key. After a save the
  plugin writes `agent-key.json` (the public address only) in its data folder;
  when that record exists but the session cannot see the key, the tool fails
  and asks for a new session, so a second key never replaces the first. A
  failed save gives a fixed message. The Windows lock fallback retries only on
  lock contention.
- **An optional agent name in the links** (`c2b4413`). `agent_vault_invite` takes
  `agent_name`; the setup link, and later the approval link, end with `&name=`.
  An empty or blank `agent_name` counts as none (`33f844d`).
  `checkAgentName` (1-24 letters, marks, digits, space and `.-_'`; no double
  space) is in `packages/vault-client` and its copies.
- **The setup page shows the name** (`a0ad0ad`, `4e1bebf`) and **the approval page
  shows it** (`1131206`). The name is a label from the link: it is never
  signed or trusted, is shown only as text, sits next to the key in the setup
  page's first step, replaces "your agent" in the setup page's address row and
  "How you're protected" (and appears in its opened sentence), replaces "your
  agent" only in the approval page's done sentence, and sits next to the key
  under Details on both pages ("name from the link, not checked"). A link whose
  name holds markup, control or bidi characters, or is too long, is refused. A
  link without a name reads exactly as before.

Recorded 2026-12-09 on the `launch-demo` branch, macOS host.

| Check | Command | Result |
|---|---|---|
| Plugin node tests | `node --test integrations/hermes/test/*.test.mjs` (at `33f844d`) | **34 passed**, 0 failed |
| Plugin Python tests | `python3 -m unittest discover -s integrations/hermes/test -p 'test_*.py'` (at `33f844d`) | **31 OK** |
| Verifier copy | `node integrations/hermes/scripts/verifier.mjs check` (at `33f844d`) | **Passed** (30 files) |
| `packages/vault-client` | `npm test` (at `c2b4413`) | **26 passed**, 1 failed (see below) |
| `packages/kit` | `npm test` (at `33f844d`; `packages/` is unchanged since `c2b4413`) | **168 passed**, 4 failed (see below) |
| Approval page unit tests | `npm test` in `apps/approval-page` (at `1131206`) | **90 passed**, 0 failed |
| Page files and hashes | `node scripts/page.mjs hashes`, then `check` (at `1131206`); `check` again at `33f844d` | **Passed** |
| Approval page end-to-end | `test/e2e/run.sh` in `apps/approval-page` (at `1131206`) | **75 passed**, 0 failed (the approval-page `run.sh`, which includes the new named-link case) |
| Hermes plugin end-to-end | `integrations/hermes/test/e2e/run.sh` (at `21db593`, again at `33f844d`) | **2 passed**, 0 failed, with a preset key, both times |
| LiteSVM | `cd programs/vault/test && npm test` (at `074b240`) | **192 passed**, 0 failed |
| Plugin validation | `hermes plugins validate integrations/hermes/agent-vault` (at `21db593`) | **Validation passed** |
| Leak gate | `scripts/leak-gate.sh` (with the private pattern file), at `33f844d` and on the commit that adds this row | Working tree **Passed**. `--history` over the branch's own commits (`launch-demo --not --remotes`) **Passed**; the full `--history` still reports older blobs this work did not touch. |

Known failures that are not from this work (the same on the base `dad3067`):
one `packages/vault-client` test, "constants match the program's source" (a
`KIND_WALLET_OPEN` pattern), and four `packages/kit` Internet Computer
certificate tests.

Tests added: the key made once (also with four calls at once), never in a
result, error or data file, and a clear error without Hermes's secure save;
no second key when a later call (in this worker or another) cannot see the
saved one; no key when the re-read fails; the record holding only the public
address; a fixed message for a failed save; the Windows lock retrying only on
contention (with a stand-in `msvcrt`); an empty or blank `agent_name` giving
no name, and the schema's `maxLength`;
the name in the invite, the setup link and the approval link; refusals of a
name with markup, control or bidi characters, or 200 characters, or an empty
`name` in a link, on both pages; an old link without a name unchanged on both pages;
the done sentence and the Details row on the approval page.

Not run: a real phone with a named link; a Hermes gateway session calling the
tools with the real `save_env_value_secure` (the tests use stand-in modules);
the Windows lock fallback on Windows (only a stand-in `msvcrt` on macOS); a
real Hermes worker with a frozen config (the record path is tested with fake
secret routes); the Lean, Rust host, extraction and Miri checks and
`scripts/check-extracted.sh` (nothing in `programs/` or `formal*` changed); the
LiteSVM suite after `074b240`; the `packages/vault-client` tests and the
approval page tests after the commits named above; the extension, canister and phone
test folders other than the end-to-end run above.

### Passkey checks in `core/`, extracted and proved (`main`)

- **Pure passkey byte checks in `programs/vault/core`.** `core/src/webauthn.rs`
  (precompile layout, signed message, clientDataJSON origin and tail,
  base64url challenge) and `core/src/message.rs` (the 129-byte signed message
  header) are `no_std`, with no `unsafe`. `src/webauthn.rs` and `src/message.rs`
  are now thin wrappers (`src/message.rs` hashes with `sol_sha256`,
  `src/passkey.rs` hashes `clientDataJSON`, and both map `core::Error` to
  `VaultError`). Four
  `core::Error` variants were appended and map to the same `VaultError` codes.
  A differential run (not committed) compared the old and new functions on
  2,000,000 random and mutated inputs. Every result and every error matched.
- **Extraction and proofs.** `formal-extracted/extract.sh` now also extracts the
  six entry points. `Proofs/WebAuthn.lean` and `Proofs/Message.lean` give exact
  total-correctness specs. Three new Blueprint claims rest on them:
  `passkey_assertion_accepted`, `client_data_binds_challenge` and
  `message_header_binds`, for 23 claims in all. `scripts/reviewer-demo.mjs`
  `CLAIMS` gained the same three entries.
- **Miri on the `unsafe` cast.** `layout_tests::vault_cast_reads_and_writes_the_account_bytes`
  casts at eight alignments, refuses four wrong lengths, and checks that two
  field writes change exactly their 16 bytes. No CI step was added, because
  Miri needs a nightly toolchain and its own sysroot build.
- **Binary size.** The host SBF build (`programs/vault/test/build.sh`) went
  from 89,840 to 92,088 bytes, +2,248 B (+2.5%). The verified rebuild has the
  same length.

Recorded on 2026-12-08, x86_64 macOS host.

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cargo test --release --locked --workspace` in `programs/vault` | **39 passed** (program); **6 passed** (`core/`) |
| Miri, Stacked Borrows | `cargo +nightly-2026-11-25 miri test --locked -p vault -- layout_tests position_tests::a_full_sleeve` | **4 passed** (11.3 s wall) |
| Miri, Tree Borrows | `MIRIFLAGS=-Zmiri-tree-borrows` with the same command | **4 passed** (13.6 s wall) |
| Miri, broad | `cargo +nightly-2026-11-25 miri test --locked -p vault -- --skip webauthn_fuzz --skip position_properties --skip property_ --skip client_data_tails --skip client_data_variants` | **29 passed**, 10 filtered out (1:04 wall) |
| LiteSVM + fuzzer | `programs/vault/test/build.sh`; `cd programs/vault/test && npm test` | vault.so **92,088 bytes**; **192 passed**, 0 failed, including the fuzzer (55 s) |
| Extracted proofs (host) | `lake build`; `lake env lean -DwarningAsError=true AxiomsCheck.lean` in `formal-extracted` | **Build completed** (3,676 jobs); `'Proofs.Blueprint.certified'` and all **796** theorems depend only on `[propext, Classical.choice, Quot.sound]` |
| One command (pinned container) | `scripts/check-extracted.sh` | **Passed** (3m38s): `Generated files match.`, build completed (3,640 jobs), all **796** theorems on the three standard axioms |
| Suppressions | `rg -n 'set_option' formal/ formal-extracted/Proofs/ formal-extracted/AxiomsCheck.lean` | **0 matches** |
| Verified rebuild and reviewer demo | in a throwaway clone with a scratch commit of this working tree: `node scripts/reviewer-demo.mjs --record-build`, then `--check-build-inputs`, then `node scripts/reviewer-demo.mjs` | Recorded vault.so **92,088 bytes**, SHA-256 `1eb3ad22…c8d1b695`; inputs check **passed**; full run **7 passed**, 0 failed, 1 skipped, 6 not checked in **3.6 min**, with the rebuild equal to the record and both Blueprint ↔ README ↔ `CLAIMS` checks passing |
| Leak gate | `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history origin/main..HEAD` (with the private pattern file) | Working tree **Passed**; `origin/main..HEAD` **Passed**. The full `--history` still fails on older blobs this work did not touch. |

Committed in `870550c`; `scripts/expected-build.json` was refreshed for that
commit in `7dd864e`.

Not run: the local validator suite, Playwright, the Hermes E2E, the kit and
page unit tests (none of those areas changed), and a second machine's rebuild.

### Phone owner flow, Tasks 9–12 and a second phone run (`phone-run-2`)

Task 9 restyled the owner pages from the owner's screen reviews (Walnut
colours, no card and a pinned main button on phones, an address row with "How
you're protected", shorter copy, the refund-key restore only on the setup start
screen). Task 10 made the agent refuse a vault whose passkey was made at
another page address, re-check the page release before every approval link,
and name the page address in its results. Task 11 sends the owner from a chat
app's in-app browser (no WebAuthn) to Safari (`x-safari-https:`) or, on
Android, to the default browser (`intent:`). Task 12 makes Phantom's return
link reopen the browser the flow runs in on iOS (Safari, Chrome or Edge).
Results at `b122f94` unless noted.

| Check | Result |
|---|---|
| `npm test` in `apps/approval-page` | Passed: 84 |
| Page e2e (all files) | Passed: 72 |
| `node --test integrations/hermes/test/*.test.mjs` | Passed: 27 (on `c66ed0f`; the plugin did not change after it) |
| Plugin Python tests | Passed: 16 (on `c66ed0f`) |
| Plugin e2e on a local validator | Passed: 2 (on `216e1ad`; `c66ed0f` changed only the README, one test and one internal call) |
| `page.mjs check`, `scripts/leak-gate.sh` | Passed |

The second phone run, on 2026-12-08: the owner's iPhone on Solana devnet,
with the same throwaway program and serving setup as `phone-run-1` (local
branch `phone-run-2`, pages from `b122f94` plus the same pin; the release pin
names the owner's private network address and was not committed). Links were
opened from a Telegram chat.

| Step | Result |
|---|---|
| `agent_vault_invite` | **Passed**: fingerprint, program bytes, authority and the hosted page files |
| Setup link tapped in Telegram | **Passed**: the page jumped from Telegram's in-app browser to Safari |
| Setup in Safari with the Phantom app | **Passed**: both Phantom returns (connect, sign) came back to Safari through the `x-safari-https:` return link; the page said the vault was open |
| `agent_vault_find_vault` | **Passed**: vault found, refund key topped up |
| `agent_vault_propose_trade` | **Passed**: the release check ran before the proposal; the result named the page address |
| Approval link tapped in Telegram, Face ID | **Passed** |
| `agent_vault_execute_trade` (stand-in route) | **Passed**: 1,000,000 lamports of wrapped SOL in, 1,500 test-token units out |
| Exit and `Send everything` in Safari | **Passed**: the SOL and test tokens reached the Phantom account; 6,180,000 lamports stayed in the vault account |

Found on the phone:
- With Safari in Private Browsing, the jump from Telegram lands in a private
  tab, whose storage is separate, and the setup cannot continue there. In a
  normal tab the whole flow worked.
- A link opened from another app went to Chrome (the phone's default browser),
  which cannot see the refund key kept in Safari's storage, so the exit
  button stayed disabled and the page's sentence was misleading. Task 14
  fixes the sentence and adds an "Open in Safari" or "Open in Chrome" link
  on iOS; not yet tried on a phone.
- Earlier in the run, before Task 12, Phantom's plain https return opened
  Chrome instead of Safari, and the page stopped as designed.

Not run: Android; Chrome or Edge as the starting browser; a browser without
CSS `:has()`; the page's rendering as the iPhone's toolbars come and go was
looked at only by the owner, not recorded; tap counts; a Hermes agent session;
sweeping `intake` SOL / stray tokens from the phone; mainnet.

Later on the branch: Task 13 brought the same look to the computer kit's
screens (`#do=enrol`, `#do=wallet-open`, `#do=check`, the start page), and
Task 14 is the fix above. At `a91ba1e`: `npm test` in `apps/approval-page`
passed 86, the page e2e passed 73, `page.mjs check` and the leak gate passed.
Not run on a phone: the kit screens and the Task 14 links.

### Verification chain follow-up (`main`)

One audit pass over the chain from release manifest to `#do=check`. No Rust,
Lean, `packages/kit/src` or approval page file changed.

- **Fingerprint on stdout only (`scripts/release-manifest.mjs`).** Since
  `a322146`, the `page.mjs check` and `verifier.mjs check` run by the script
  printed to stdout ahead of the fingerprint, so every caller that captures the
  fingerprint (the Hermes E2E, `programs/vault/test/validator`, the
  approval-page demo) got a multi-line value. Their output now goes to stderr.
  `packages/kit/test/release.test.mjs` now copies the verifier into its fixture
  and asserts stdout is exactly the fingerprint (it fails without the fix).
- **Pinned manifest bound to the pinned fingerprint
  (`integrations/hermes/agent-vault/bridge.mjs`).** `pinnedRelease` now refuses
  a `release/manifest.json` whose fingerprint differs from `release/fingerprint`.
  Before, only `prepare` checked this (through `verifyRelease`), and `info`,
  `status`, `propose`, `trade-status` and `execute` used the manifest's program,
  network and origin without checking them. The bridge unit tests and the E2E now
  expect the earlier refusal (the new assertions fail without the fix).

Recorded on 2026-12-08, x86_64 macOS host (working tree on top of `a322146`).

| Check | Command | Result |
|---|---|---|
| Kit unit tests | `npm --prefix packages/kit test`; `node --test packages/kit/test/ic.test.mjs` | **160 passed**; **8 passed** |
| Client and approval page | `npm --prefix packages/vault-client test`; `node apps/approval-page/scripts/page.mjs check`; `npm --prefix apps/approval-page test` | **25 passed**; **Passed**; **53 passed** |
| Hermes plugin | `node integrations/hermes/scripts/verifier.mjs check`; `node --test integrations/hermes/test/*.test.mjs`; `python3 -m unittest discover -s integrations/hermes/test -p 'test_*.py'` | **27 files match**; **8 passed**; **12 passed** |
| Hermes E2E (local validator) | `integrations/hermes/test/e2e/run.sh` | **1 passed** (failed at `a322146` on the multi-line fingerprint) |
| Program validator test | `programs/vault/test/validator/run.sh` | **5 passed** |
| Leak gate | `scripts/leak-gate.sh` (with private pattern file) | **Passed** |

Not run: approval-page Playwright demo (`apps/approval-page/test/e2e`, which
also captures the fingerprint), live PocketIC canister test, Rust/LiteSVM, Lean.

### End-to-end verification chain tightening (`main`)

Tightened five stage-to-stage handoffs across the kit, IC verifier, Hermes
plugin, release manifest, and reproducible-build verification scripts; no Rust
or Lean changed.

- **Signed transaction message check (`packages/kit/src/wallet-handoff.js`).**
  `parseSignedV0Transaction` now verifies that the signed v0 message bytes
  (`bytes.subarray(65)`) match the verified `unsignedMessage` byte-for-byte
  before broadcasting via `sendBytes`.
- **Release & IC checks (`packages/kit/src/release.js`, `packages/kit/src/ic.js`).**
  `verifyRelease` now refuses `bundle: "release"` manifests with `dirty: true`
  and supports `requireCanister: true` (failing all four canister checks if
  `manifest.canister` is missing/null). `checkCanister` now fails
  `canister permissions` when any principal *outside* `canister.controllers`
  holds `Commit`, `Prepare`, or `ManagePermissions`.
- **Manifest creation, plugin pinning, and build check
  (`scripts/release-manifest.mjs`, `integrations/hermes/scripts/pin-release.mjs`,
  `scripts/verify-program-build.sh`).** `release-manifest.mjs` now requires
  `--verified-build` or `--build-container` for release bundles (unless
  `--allow-unverified-build`), runs `integrations/hermes/scripts/verifier.mjs
  check`, and links `claims` to `formal/Blueprint.lean` and
  `formal-extracted/Proofs/Blueprint.lean`. `pin-release.mjs` now rejects
  dirty manifests, missing `verifiedBuild` (unless `--allow-unverified-build`),
  missing IC mainnet canister (unless `--allow-no-canister`), revision mismatch
  against `HEAD` (unless `--allow-other-revision`), or stale verifier copies.
  `verify-program-build.sh` now fails on build-image digest mismatch unless
  `--allow-different-image` is passed.
- **Hermes `#do=wallet-open` link & next-step command
  (`integrations/hermes/agent-vault/bridge.mjs`).** Fixed `prepare()` to encode
  the `setup` fragment parameter as raw base64url bytes (`V.base64urlEncode(s.bytes)`)
  as `apps/approval-page/setup/text.js` requires, and added `--page-url` to
  `ownerNextSteps`. Synced `integrations/hermes/agent-vault/verifier/`.

Recorded on 2026-12-08, x86_64 macOS host (working tree on top of `ae56318`).

| Check | Command | Result |
|---|---|---|
| Kit unit tests | `npm --prefix packages/kit test` + `node --test packages/kit/test/ic.test.mjs` | **160 passed**, 0 failed (including mutated `signedTransaction` refusal, dirty release refusal, `requireCanister`, and all 8 `ic.test.mjs` tests) |
| Client and approval page | `npm --prefix packages/vault-client test`; `node apps/approval-page/scripts/page.mjs check`; `npm --prefix apps/approval-page test` | **25 passed**; **Passed**; **53 passed** |
| Hermes plugin | `node integrations/hermes/scripts/verifier.mjs check`; `node --test integrations/hermes/test/*.test.mjs`; `python3 -m unittest discover -s integrations/hermes/test -p 'test_*.py'` | **27 files match**; **8 passed**; **12 passed** |
| Leak gate | `scripts/leak-gate.sh` (with private pattern file) | **Passed** |

Not run: live PocketIC canister test (`npm run test:canister`), local validator
E2E (`integrations/hermes/test/e2e/run.sh`), Playwright, Rust/LiteSVM, and Lean
checks (none of those areas changed).

### Lean proof-surface tightening (`main`)

Proofs and docs only: no Rust (`programs/vault/`), generated Lean (`VaultCore/`),
or model definitions changed.

- **Minimal `Exec` (`formal-extracted/Proofs/Simulation.lean`).** Pruned
  redundant and disconnected hypotheses from `Exec`: `withdraw` now takes
  `td`'s fields and `dec.val` directly from `WithdrawAccounts` and drops its
  duplicate `sleeve_bump` and `hmk`; `sweepSol` drops its duplicate
  `sleeve_bump` and separate `wallet`/`hwk`; `finishSwap` drops `hroute`
  (implied by `vout` and `hsource`) and unused `sleeve_bump`; `beginSwap` and
  `finishSwap` now state all balance reads on real balances `W`/`W'` instead
  of assuming `s.tokens`, deriving the model-ledger equalities from
  `VaultLinked` in `exec_sim`.
- **Reviewer entry point (`formal-extracted/Proofs/Blueprint.lean`).** Added a
  single certificate (`Proofs.Blueprint.certified`, mirroring
  `formal/Blueprint.lean`) fixing the exact proposition types of 20 end-to-end
  extracted claims: all whole-run `program_*` safety, opening-allocation
  (`program_wallet_allocations`), and real-balance ledger theorems,
  `Op.spec_satisfiable`, `program_trace_inhabited`, `window_24h_cap`, and
  `opening_transaction_allowed`. Registered in `Proofs.lean`, `AxiomsCheck.lean`
  (trimmed to print only `Proofs.Blueprint.certified` and the full-namespace
  sweep summary instead of ~140 individual lines), and
  `scripts/reviewer-demo.mjs`.
- **Non-vacuity witness (`formal-extracted/Proofs/Simulation.lean`).** Proved
  `program_trace_inhabited`: a concrete 1-step `wallet_open` run on a zeroed
  vault inhabiting `Keys addr env.deployment ∧ ProgramTrace env C addr VS hist v s W`
  (certified in `Proofs.Blueprint.Claims`), confirming the whole-run extracted
  theorems are not vacuously true.
- **Machine-readable verification index (`scripts/reviewer-demo.mjs`).** Added
  a declarative `claims` array to the JSON report mapping the 8 headline
  security claims to their `formal/Blueprint.lean` and
  `formal-extracted/Proofs/Blueprint.lean` theorem names, LiteSVM test files,
  and top-level Lean assumption predicates.
- **24-hour rolling-window cap (`formal-extracted/Proofs/Window.lean`).**
  Proved `window_24h_cap`: along any sequence of accepted `trade::spend` calls
  from a fresh window with non-decreasing hours (`WindowTrace`), the total
  spent in any 24-hour interval `[t0, t0 + 86400]` is at most `cap`, closing
  the previously open caveat in `formal-extracted/README.md`.
- **Zero linter suppressions (`formal-extracted/Proofs/Ledger.lean`).**
  Removed the only three `set_option linter.* false` overrides in the
  repository (`unusedSimpArgs`, `unnecessarySeqFocus`, `unusedTactic`) and
  cleaned up lines 1094 and 1113 so all Lean files compile under
  `-DwarningAsError=true` with no linter suppressions.
- **Docs refreshed and deduplicated.** Updated the source-correspondence line
  table in `formal/README.md` from `ec77c97` to `8ae5d2c`, and deduplicated
  `formal-extracted/README.md` from 311 lines / 75,425 bytes to 125 lines /
  21,221 bytes by merging the two overlapping assumption sections into one
  `## Trust boundary and assumptions` section while preserving every assumption
  and caveat.

Recorded on 2026-12-08, x86_64 macOS host (working tree on top of `8ae5d2c`).

| Check | Command | Result |
|---|---|---|
| Lean 4 formal specification | `cd formal && lake clean && lake build`, placeholder scan, `AxiomsCheck.lean` | **Build completed** (20 jobs); scan found nothing; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]` |
| Extracted proofs (host) | `formal-extracted/check.sh` | **Build completed** (3,672 jobs); scan found nothing; `'Proofs.Blueprint.certified'` and all **719** theorems in `Proofs` depend only on `[propext, Classical.choice, Quot.sound]` |
| One command (pinned container) | `scripts/check-extracted.sh` (`--network none`) | **Passed** (2m55s): `Generated files match.`, build completed (3,636 jobs), `'Proofs.Blueprint.certified'` and all **719** theorems depend only on `[propext, Classical.choice, Quot.sound]` |
| Reviewer demo | `node scripts/reviewer-demo.mjs --skip-rebuild` | **6 passed**, 0 failed, 2 skipped, 6 not checked, in **4.1 min** (LiteSVM 3 tests, kit 19 tests, `formal/` 22 public theorems, `scripts/check-extracted.sh` 20 certified claims / 719 theorems, and both Blueprint ↔ README ↔ `CLAIMS` self-checks) |
| Linter suppressions | `rg -n 'set_option' formal/ formal-extracted/Proofs/ formal-extracted/AxiomsCheck.lean` | **0 matches** |
| Expected-build inputs | `node scripts/reviewer-demo.mjs --check-build-inputs` | **Passed** (`programs/vault` build inputs unchanged) |
| Leak gate | `scripts/leak-gate.sh` (with private pattern file) | **Passed** |

Not run: verified rebuild (`--skip-rebuild`), full LiteSVM/fuzzer, Rust host
tests, and local validator / Playwright / IC replica suites (no Rust, kit,
page, or canister code changed).

### Phone owner flow on a phone (`phone-run-1`)

The owner's own phone, once, on Solana devnet: Safari, the Phantom app with a
devnet account, and a real passkey with Face ID. The pages and plugin ran from
`phone-owner-flow` at `cc4684a`; the local branch `phone-run-1` (`c5421ea`, not
pushed) only pins the page config to the throwaway devnet program of the first
devnet run and to the public devnet endpoint. Pages were served from this
computer and reached from the phone over the owner's private network address;
the release pin names that origin and was not committed. Tools ran through
`integrations/hermes/test/call_tool.py`. This computer could not reach its own
private network address, so for the agent's origin check only, a test shim sent
those requests to the local server behind it (the same files). Recorded on
2026-12-08.

| Step | Result |
|---|---|
| `agent_vault_invite` (0.1 SOL, one test mint, fixed) | **Passed**: fingerprint, program bytes, authority and 47 hosted page files; one link sent to the owner |
| Setup page on the phone, Phantom app by deeplink | **Passed**: the owner went through the five steps and the page said the vault was open. The opening is one **v1 transaction of 1,223 bytes**, fee 10,000 lamports, 42,345 compute units |
| `agent_vault_find_vault` | **Passed**: vault found with the owner's Phantom account as source wallet; refund key topped up |
| `agent_vault_propose_trade`, then the approval link on the phone | **Passed**: approved with one Face ID tap; the fee was paid by the refund key the page keeps |
| `agent_vault_execute_trade` (stand-in route: the agent's own test tokens) | **Passed**: 1,000,000 lamports of wrapped SOL in, 1,500 test-token units out |
| Exit with the passkey and `Send everything` on the phone | **Passed**: exit to the Phantom account; the SOL and 1,500 test-token units reached it. 6,180,000 lamports stayed in the vault account |

Note: the 6,180,000 lamports left in the vault account are devnet's permanent
rent-exempt minimum for the 2,272-byte vault account (vault accounts are never
closed by either the pages or `agent-vault close`). What `Send everything` on
the approval page still leaves to `agent-vault close` is plain SOL at `intake`
and stray tokens, which a phone-opened vault has no kit setup file for.

Not run: tap and app-switch counts were not recorded; a Hermes agent session;
a real router; sweeping `intake` SOL / stray tokens from the phone; Android;
and any mainnet step.

### Chrome rehearsal (`rehearsal-1`)

The phone owner flow on Solana devnet, once, in a desktop Chrome, with a CDP
virtual authenticator in place of the owner's passkey. The pages and plugin ran
from `phone-owner-flow` at `0c3cd83`; the local branch `rehearsal-1` (`bb7d520`,
not pushed) only pins the page config to the devnet program of the first devnet
run and to the public devnet endpoint (program unchanged since `8857d98`; on-chain
bytes matched that build). The release pin was not committed (leak gate, as
before). Pages served at `http://localhost:48980`; tools run through
`integrations/hermes/test/call_tool.py`. Recorded on 2026-12-08, x86_64 macOS host,
Chrome 158, Node 26.

| Step | Result |
|---|---|
| `agent_vault_invite` (0.1 SOL, one test mint, fixed) | **Passed**: release check (fingerprint, program bytes, authority, 47 hosted page files); one link |
| Setup page with the Phantom **extension** (Phantom in Testnet Mode, Solana devnet) | **Passed** on the second attempt: `Create passkey`, `Connect wallet` (Phantom asked `Connect` for the page's origin), `Confirm with Face ID`, `Approve the transaction in your wallet.` (Phantom showed `Confirm Transaction`, -0.1 SOL, network fee 0.00001 SOL; Auto-Confirm on localhost did not sign it without a click), `Vault open. You can go back to the chat.` Phantom returned the **v1 opening of 1,195 bytes** with its message byte for byte unchanged (the page's check passed); fee 10,000 lamports. A first attempt stopped at Phantom's connect prompt, as nobody could tap |
| `agent_vault_find_vault` (Phantom vault) | **Passed**: vault found with the Phantom account as source wallet; refund key topped up with 5,000,000 lamports |
| Exit and `Send everything` (Phantom vault) | **Passed**: 88,820,000 lamports back to the Phantom account; 6,180,000 stayed in the vault account |
| Setup page with a **stand-in** Wallet Standard wallet (first attempt, while Phantom could not be tapped) (throwaway devnet key, injected into the tab) | **Passed**: `Create passkey`, `Connect wallet`, `Confirm with Face ID`, `Vault open. You can go back to the chat.` The opening was one **v1 transaction of 1,195 bytes**, no lookup table, fee 10,000 lamports; the wallet returned it unchanged and the bytes on chain were the bytes checked |
| `agent_vault_find_vault` | **Passed**: vault found with the stand-in as source wallet; refund key topped up with 5,000,000 lamports |
| `agent_vault_propose_trade`, approval page, virtual passkey | **Passed**: one sentence and `Approve with Face ID`, one tap; fee paid by the refund key the page keeps (no fee key asked) |
| `agent_vault_execute_trade` (stand-in route: the agent's own test tokens) | **Passed**: sleeve received 1,500 units; wrapped SOL fell by 1,000,000 lamports |
| Exit with the passkey and `Send everything` on the approval page | **Passed**: exit in effect; wrapped SOL, test tokens and loose SOL reached the source wallet, paid by the kept refund key. 6,180,000 lamports stayed in the vault account |

Found, not fixed:

- **Sweeping `intake` SOL / stray tokens from a phone-opened vault:** the
  6,180,000 lamports remaining in the vault account are devnet's permanent
  rent-exempt minimum (vault accounts are never closed by either the pages or
  `agent-vault close`), but the approval page's `Send everything` note points
  to `agent-vault close` for plain SOL still at the deposit (`intake`) address,
  which needs a kit-saved setup the phone flow never makes.
- **The extension path waits silently** at `Connect wallet` while the wallet's own
  connect prompt is open.
- **Phantom's Auto-Confirm on localhost** did not sign the opening by itself: both
  the connect and the transaction needed a click in Phantom.

Not run: the Phantom app deeplinks, the trade and approval with the Phantom-opened vault (run with the stand-in's vault), Safari, a
phone, real Face ID, a Hermes agent session, a real router, `agent-vault close`,
`close_to_source` with the source wallet, and any mainnet step.
### Phone owner flow, Tasks 1–7 (`phone-owner-flow`)

The v1 opening (`packages/kit`), the plugin's `agent_vault_invite` and
`agent_vault_find_vault` with the refund-key top-up and refill, the setup
page's five-step `#do=open` flow (Phantom deeplinks, and a Wallet Standard
extension path for desktop tests), and the one-tap approval page with the
kept refund key. Results at `c552ab5` unless noted, x86_64 macOS host. The
local-validator suites used Agave 4.5.0-alpha.4, the first local build that
accepts v1 transactions.

| Check | Result |
|---|---|
| `npm test` in `packages/kit` | Passed: 171 |
| `npm test` in `packages/vault-client` | Passed: 25 |
| `npm test` in `apps/approval-page` | Passed: 73 |
| `node --test integrations/hermes/test/*.test.mjs` | Passed: 25 |
| Plugin Python tests (`unittest discover`) | Passed: 15 |
| `page.mjs check`, `verifier.mjs check` | Passed |
| `scripts/leak-gate.sh` | Passed |
| Page e2e on a local validator: `open-phone`, `open-extension`, `flow` | Passed: 34 (on `19c4946`; later changes were one code comment and one plugin test) |
| Plugin e2e on a local validator, including the finder | Passed: 2 |
| Chrome rehearsal on devnet | Recorded on `main` ("Chrome rehearsal (`rehearsal-1`)") |

Not run: the Phantom app deeplinks on a phone, Safari, real Face ID, a
Hermes agent session, and mainnet. `scripts/leak-gate.sh --history` fails
on this branch and on `main` alike, on older blobs this branch did not touch.

### Phantom phone spike (2026-12-07, no repository code)

A throwaway test page (not committed) served over the owner's private
network at an HTTPS address, opened in Safari on the owner's iPhone, devnet
only. It tested the phone owner flow's assumptions:

| Check | Result |
|---|---|
| Passkey created and used on the tailnet HTTPS address | works |
| Phantom app deeplink connect, return to the page | works; returns to the same browser in a new tab, page storage intact |
| v0 transaction with a lookup table, social-login Phantom account | refused (`-32603 Unexpected error`); Phantom's signing server refuses table transactions for these accounts |
| Legacy and v0 transfers without a table, same account | signed and landed (Phantom added two compute-budget instructions; fee 80,000 lamports) |
| v1 transfers (SIMD-0385), 228 and 1,464 bytes, same account | signed unchanged and landed (fee 5,000 lamports) |
| Local `solana-test-validator` 4.4.2 with a v1 transaction | refused by its RPC (devnet runs 4.5.0-rc.1) |

Nothing from the repository's code was run in the spike.

### First devnet run with Phantom and the Hermes plugin (`devnet-test-1`)

The whole owner and agent flow on Solana devnet, once, with throwaway keys and
devnet SOL. The program was built from `8857d98` and deployed with a throwaway
upgrade authority; the on-chain bytes matched the build. The local test branch
`devnet-test-1` (`ba635d3`, not pushed) only pins the page config to that
program and devnet; the pages were served at `http://localhost:48970`. The
plugin's tools ran through `integrations/hermes/test/call_tool.py` (its Python
handlers and Node bridge), not inside a Hermes agent session. Recorded on
2026-12-07, x86_64 macOS host, Chrome 158, Phantom 26.45.0 in testnet mode
(Solana Devnet), Node 26.

| Step | Result |
|---|---|
| `verify-release` on devnet | **Passed**: fingerprint, program bytes, upgrade authority, 37 hosted page files |
| `agent_vault_prepare_invitation` | **Passed**: same four checks; lookup table made and paid by the agent key |
| Passkey enrolment and the kind-14 wallet-opening proof | **Done** by the owner with a real platform passkey on the setup page |
| `sign-opening` with a Phantom **embedded** (server-held key) account | **Failed** every time: Phantom's signing service answered `Loaded accounts are not provided, but lookup table is used in the transaction`. Signing test transactions narrowed it down: the same account signed a transfer with and without a secp256r1 instruction, and failed on any transaction that loads one account through a lookup table. Nothing was sent |
| `sign-opening` with a Phantom account imported from a private key | **Passed**: Phantom signed and submitted (`submittedBy: wallet`). Phantom added two ComputeBudget instructions; the program accepted them; the network fee was 85,000 lamports against the 10,000 that `check-opening` quoted |
| `agent_vault_status` | **Confirmed**, with the Phantom account as source wallet |
| `agent_vault_propose_trade`, approval page, owner's passkey | **Passed**: 0.001 SOL for at least 1,000 units of a devnet test mint; approved within the window |
| `agent_vault_execute_trade` (stand-in route: the agent's own test tokens) | **Passed**: sleeve received 1,500 units; wrapped SOL fell by exactly 1,000,000 lamports |
| `close` (refund key) | **Passed** after one rerun (public RPC rate limit mid-run; the rerun carried on as documented): SOL and the test tokens reached the Phantom account; nothing left |
| `agent_vault_close_table` | **Closed** after the cooldown; rent returned to the agent key |

Found, not fixed:

- **Embedded Phantom accounts cannot open a vault** while the opening needs a
  lookup table. Without the table the opening is about 60 bytes over the
  1,232-byte limit (plus about 52 bytes if a wallet adds ComputeBudget
  instructions).
- **The plugin's `#do=wallet-open` link** puts the whole `vault-settings-v2`
  code in `setup=`; the setup page accepts only its base64url part and refuses
  the link. The end-to-end test compares the link text but never opens it.
- **Wallets change the message.** `check-opening` verifies the exact message,
  but Phantom adds ComputeBudget instructions before signing, so the fee paid
  was not the one checked.
- **`setup` gives no way back to the settings code** when its last check
  fails (here a public RPC rate limit) after saving: `status` does not print it.
- **The approval page needs a pasted fee key**, and the owner flow needs many
  steps and copies between pages, kit and chat. The owner asked for far fewer.
- **The leak gate flags the release manifest's hex hashes** as base58
  addresses, so a pinned release cannot be committed as is.

Not run: a Hermes agent session calling the tools, Solflare and Backpack, a
real router, `close_to_source` with the source wallet, and any mainnet step.

### Local Wallet Standard signing handoff (`main`)

Desktop Wallet Standard handoff for `wallet_open`, tested locally with simulated
HTTP/RPC calls; not yet tested live against a real browser wallet extension.
`7fdbe33` adds:

- **`packages/kit/src/wallet-handoff.js`** (`signOpeningInBrowser`): starts an
  ephemeral `127.0.0.1` server authenticated with a 256-bit per-session token
  in the URL fragment (`X-Session-Token` header), `Host` check, strict CSP
  (`default-src 'none'; script-src 'self'; connect-src 'self'`), and no RPC URL
  exposed to the browser. Discovers desktop wallets via Wallet Standard
  (`wallet-standard:register-wallet` / `wallet-standard:app-ready`), checks the
  connected account matches `payoutWallet`, wraps the verified `unsignedMessage`
  into an unsigned v0 wire transaction, and submits via
  `solana:signAndSendTransaction` on devnet (falling back to
  `solana:signTransaction` + kit RPC broadcast) or `solana:signTransaction` +
  kit RPC broadcast on local networks. Refuses mainnet and testnet.
- **`agent-vault sign-opening`** in `packages/kit/bin/agent-vault.mjs`: runs
  `verify-release` and `check-opening` first, then opens the local handoff page
  and returns `openSignature` and `submittedBy`.
- **`integrations/hermes/agent-vault/verifier/`** synced with `packages/kit`
  (`verifier.mjs copy` and `check`). `apps/approval-page` stays offline and
  wallet-free.

Recorded on 2026-12-07, x86_64 macOS host, Node 26, at `7fdbe33`.

| Check | Command | Result |
|---|---|---|
| Wallet handoff unit tests | `node --test packages/kit/test/wallet-handoff.test.mjs` | **4 passed**, 0 failed: mainnet/testnet and non-v0 refusal; strict CSP, host, and session-token enforcement; devnet `signature` path; localnet `signedTransaction` + kit RPC retry/broadcast path; browser cancel and timeout |
| Kit, client, page, Hermes bridge | `npm test` in `packages/vault-client`; `node apps/approval-page/scripts/page.mjs check` and `npm test` in `apps/approval-page`; `node integrations/hermes/scripts/verifier.mjs check` and `node --test integrations/hermes/test/*.test.mjs` | **25 passed**; **Passed**, **53 passed**; **27 files match**, **8 passed** |
| Leak gate | `scripts/leak-gate.sh` (with private pattern file) | **Passed** |

Not run: live signing with a real Phantom/Solflare/Backpack extension on devnet
or localnet, `packages/kit/test/ic.test.mjs` (`@noble/curves` not installed in
this checkout's `packages/kit/node_modules`), local validator E2E, Playwright,
Rust/LiteSVM, and Lean checks (none of those areas changed). Mobile wallet
handoff (Android MWA, iOS Safari Universal Links) and standalone source-wallet
`close_to_source` remain unbuilt.

### Hermes plugin (`main`)

Roadmap step 6 (link 1), built and tested locally; not in the Hermes catalog
and no release pinned. `9fe9316` adds `integrations/hermes`:

- **`agent-vault/`**, the plugin: `plugin.yaml`, `__init__.py` and
  `tools.py` register seven tools, which run `bridge.mjs` with Node, one
  process per call. The bridge runs `verifier/`, exact copies of
  `packages/kit` and `packages/vault-client`
  (`scripts/verifier.mjs check`, in CI). Tools: `agent_vault_info`,
  `agent_vault_prepare_invitation` (settings name this agent, the release's
  program, network and page origin; `verify-release` with the pages fetched
  from the release's origin; `prepare-table`; returns the invitation and the
  `#do=wallet-open` link, or the failed check and no link),
  `agent_vault_status` (`checkVault`), `agent_vault_close_table`,
  `agent_vault_propose_trade` (`record_proposal`),
  `agent_vault_trade_status` and `agent_vault_execute_trade` (`SyncNative`,
  `begin_swap`, a route given by the caller, `finish_swap`). The
  [README](../integrations/hermes/agent-vault/README.md) has the
  disclosures.
- **Agent key:** the `AGENT_VAULT_AGENT_KEY` secret, read with `get_secret` and
  passed to the bridge in its environment. When it is missing, the plugin
  makes one on first use and saves it through Hermes (no `requires_env`; set
  the secret yourself to use a key you made). This text records the plugin
  as first recorded; see the `launch-demo` section above for the change.
- **Release:** read only from `agent-vault/release/` at the plugin's commit;
  `scripts/pin-release.mjs` writes it from a release bundle. Nothing is
  deployed, so it is empty and every tool says no release is pinned.
- **Waiting for the owner** (`wait_seconds`, status tools only) is refused in
  cron, single-query, gateway and other non-CLI/TUI/desktop runs.
- **Defaults taken:** the plugin lives in this repository; the owner's kit
  builds the settings (the plugin checks them), since building them needs the
  refund key.

Recorded on 2026-12-07, x86_64 macOS host, Node 26, Python 3.15, at
`9fe9316`.

| Check | Command | Result |
|---|---|---|
| Hermes validate | `HERMES_HOME=<empty temp dir> hermes plugins validate integrations/hermes/agent-vault` (Hermes 0.23.3), on the committed tree | **Validation passed** (security scan safe; 7 declared tools match the registrations) |
| Hermes doctor | `hermes plugins doctor agent-vault --ci`, same temporary home | **OK**: discovery, manifest, import and registration; 7 tools |
| Install | `hermes plugins install file://<checkout>#integrations/hermes/agent-vault`, same temporary home, no key given | Installed (not enabled); the installed bridge loads its `verifier/` copy and reports no pinned release |
| Python side | `python3 -m unittest discover -s integrations/hermes/test -p 'test_*.py'` | **12 passed**: registration matches `provides_tools`; the key reaches only the bridge's environment; missing key refused before any process; waiting refused in unattended runs and bounded otherwise; handler never raises; the real bridge's `info` and an unpinned release |
| Bridge | `node --test integrations/hermes/test/*.test.mjs` (the kit's simulated network) | **8 passed**: wrong fingerprint and a failed program check give no invitation; settings for another agent, page, program or network refused; status confirmed and waiting; trades refused before confirmation and approval, and for a closing vault; route signers other than the agent and routes calling the vault refused |
| End to end | `integrations/hermes/test/e2e/run.sh` (local `solana-test-validator` 4.4.2, throwaway keys, pages served on `localhost`) | **1 passed** (436 s; 476 s with the build and validator start): no pinned release, missing key, wrong fingerprint and a release whose upgrade authority differs give no invitation, and nothing was spent; settings for another page or agent refused; invitation made and its table paid by the agent; status `waiting`; waiting refused when unattended; another release refused. The owner's kit `check-opening` passed, the virtual passkey signed the proof and the wallet the opening; status `confirmed` with that wallet. A proposal, refused execution before approval, passkey approval, execution with a stand-in route (1,000,000 lamports of wrapped SOL out, 1,500 units in); the table deactivated, closed after its cooldown and its rent returned |
| Kit, client, page | `npm test` in `packages/kit` and `packages/vault-client`; `node scripts/page.mjs check` | **155 passed**, **25 passed**; passed (no changes there) |

Not run: devnet, a running Hermes agent session calling the tools, the
catalog's own CI (`scripts/ci/catalog_validate_pinned_entries.py`), Linux,
and a release with a page canister. Not built: a trade router (routes that
need lookup tables do not fit the plugin's legacy transaction), cancelling a
proposal, and step 6's outside reproduction.

### IC page canister checks in `verify-release` (`main`)

Roadmap step 2 (link 5), checked against a local replica only: no
canister exists on the Internet Computer. `cfedd75`:

- **`packages/kit/src/ic.js`** reads the canister through the IC's HTTP
  API and trusts only what a certificate covers. Each certificate's BLS
  signature is checked against the root key, through the subnet's
  delegation (whose canister ranges must include the canister), and its
  time must be within 5 minutes. The module hash and controllers come from
  an anonymous `read_state` request; the asset canister's `Commit`,
  `Prepare` and `ManagePermissions` lists from the certified replies of
  anonymous `list_permitted` update calls; the page hashes from the
  `certified_tree` query, whose tree must hash to the canister's certified
  data. The mainnet root key is pinned in the file; a local replica's is
  given with `--ic-root-key` and the report labels it local.
- **`verify-release`** adds four checks when the manifest names a canister:
  `canister module`, `canister controllers`, `canister permissions` (all
  three lists empty when the manifest lists no controllers) and
  `canister pages` (every page file certified with its `PAGE_HASHES` hash;
  other certified paths only aliases of the HTML files). A manifest without
  canister fields keeps its fingerprint and gets a note instead.
- **Manifest.** `release-manifest.mjs --canister-id ID
  --canister-controllers none|ID,...` adds `canister` (network, ID,
  expected module hash, sorted controllers, Wasm source); a release needs
  the origin `https://<id>.icp0.io`.
- **Pinned build.** `apps/approval-page/canister/asset-canister.json` pins
  `assetstorage.wasm.gz` from the dfx 0.33.1 release by SHA-256
  (`aa4d4bf3...4d06edb0`), and PocketIC 16.1.0 for each platform. A
  canister running that file reports its SHA-256 as the module hash, so the
  expected module hash is the file's hash. The Wasm is not rebuilt from
  source here. The certified page hashes equal `PAGE_HASHES` because each
  file is uploaded unencoded.
- **Locking needs two steps.** The asset canister grants its installer its
  own `Commit` permission. With only the controllers removed, the former
  controller still changed a page on the local replica. Locking revokes
  that permission, then removes the controllers; `canister permissions`
  fails on the first state and passes on the second.
- **Dependency.** `@noble/curves` 2.4.0 (with `@noble/hashes` 2.4.0; 0.6 MB
  download, 2.4 MB installed), pinned in the new
  `packages/kit/package-lock.json`, checks the BLS12-381 signatures; the
  rest is in `ic.js` (CBOR, hash trees, principals, a small Candid
  decoder). Only the canister checks load it. 2.4.0 rather than 2.5.0,
  which was released the same day. CI's `kit` job now runs `npm ci`.

Recorded on 2026-12-07, x86_64 macOS host, Node 26, at `cfedd75`.

| Check | Command | Result |
|---|---|---|
| Kit | `npm test` in `packages/kit` | **155 passed** (8 new in `test/ic.test.mjs`) |
| Certificates, offline | `test/ic.test.mjs` on certificates recorded from the IC mainnet (the Internet Identity canister, through its subnet's delegation) and from a local replica | Pass with the pinned mainnet key; **refused**: another root key, a time 6 minutes off either way, a canister outside the delegation's ranges, a flipped signature bit, a changed module hash in the tree, a removed delegation, a changed asset tree, a reply for another request id |
| Local replica | `npm run test:canister` in `apps/approval-page` (PocketIC 16.1.0, NNS and application subnets) | **9 passed**: all four checks pass when everything matches; **failed** as expected for: controllers present but none in the manifest, and none present but one in the manifest; the mainnet root key; a tampered signature; a changed page file (and passed again once restored); an extra file; another module; `Commit` still held after the controllers were removed. After revoking it, an upload was refused |
| CLI | `agent-vault verify-release ... --ic-url URL --ic-root-key HEX` against a locked local canister | The four canister checks passed (the Solana checks failed: no validator ran) |
| Reviewer demo | `node scripts/reviewer-demo.mjs --skip-rebuild --skip-extracted --ic-local` | **6 passed**, 0 failed, 2 skipped, 6 not checked, 17.0 s; the local canister row 4.3 s warm (deploy 3.1 s, checks 1.2 s); 15.3 s with PocketIC and the Wasm downloaded (an earlier run on the same code) |
| Page, client | `node scripts/page.mjs check` and `npm test` in `apps/approval-page`; `npm test` in `packages/vault-client` | **Passed**, **53 passed**; **25 passed** |

Not run: any canister on the IC mainnet (none exists; creating one needs
the owner's approval), the certified `list_permitted` call against the
mainnet (it has run only on the local replica), the IC HTTP gateway and
`*.icp0.io` serving the pages, the full LiteSVM suite, the local validator
and Playwright suites, Linux and arm64. Not checked by the kit: the
response headers (the asset canister's v2 certification, checked only by
the gateway), and whether the pinned Wasm builds from the dfx sources.

### Lean model: deposits, transfer fees and token-account payees (`main`)

`49581cc` adds a CI job, `expected-build`, that fails when
`scripts/expected-build.json` was recorded from other build inputs than
HEAD's (`node scripts/reviewer-demo.mjs --check-build-inputs`, no Docker).
`6dfc4be` changes the Lean model and the ledger link for three differences
the ledger link found; no Rust changed.

- **Deposits.** The model has a `deposit` event: money sent into an
  account from outside the program (a lamport move from an outside source
  and a credit of token units), allowed at any time, including before
  opening and while a swap is open, and changing no other state. In
  `formal-extracted`, `ProgramTrace.deposit` (with `DepositSpec`: one
  account of `VS` gains lamports and units, nothing else in `VS` changes)
  replaces the `Untouched` frame, and `deposit_ledger` proves the ledgers
  stay linked. `wrap_unsynced` treats SOL sent straight to the wrapped-SOL
  account as a deposit before `wrap_sol` or `sweep_in`. Still assumed: no
  debit by a Token-2022 permanent delegate (possible only for an unlisted
  mint's units in a stray account).
- **Transfer fees.** `TransferFee` (`min(maximum, ceil(n·bps/10000))`, bps
  at most 10,000, so never more than `n`; none for wrapped SOL): a token
  transfer debits `n` and credits `n` less the fee. `TokenTransferSpec`
  states it, `Op.apply_spec` still shows it satisfiable, and
  `token_fee_example` checks one case. The Rust still accepts fee mints in
  `withdraw` and the sweeps.
- **Token accounts credited.** Payouts credit the destination token account
  (`Payee`, `Sweep.dest`; wrapped SOL without a close credits the wrapped-SOL
  token account), and the safety theorems name its owner.

Theorem names and `Blueprint.certified` are kept. Statements whose meaning
changed: `unopened_no_outflow` (also excludes deposits);
`withdrawal_authorized` (the payee's owner is the wallet);
`begin_authorized` and `overdraw_rejected` (any payee);
`positive_reachability` (the 20 units are at the wallet's token account);
`payout_to_confirmed_wallet` (beneficiaries are the owners of the credited
accounts); `lamports_conserved` (same text; a deposit is a move from its
source); the model's `Step` allows deposits while a swap is open.

Recorded on 2026-12-07, x86_64 macOS host, at `6dfc4be`.

| Check | Command | Result |
|---|---|---|
| Lean 4 formal specification | `cd formal && lake clean && lake build`, placeholder scan, `AxiomsCheck.lean` | **Build completed** (20 jobs); scan found nothing; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]` |
| Proofs (host) | `formal-extracted/check.sh` | **Build completed** (3,670 jobs); all **690** theorems in `Proofs` depend only on `[propext, Classical.choice, Quot.sound]` |
| Reviewer demo, including `scripts/check-extracted.sh` | `node scripts/reviewer-demo.mjs --skip-rebuild` (binary from `programs/vault/test/build.sh`, 89,840 bytes) | **6 passed**, 0 failed, 1 skipped (rebuild), 6 not checked, 2.4 min; extraction: generated files match, 690 theorems |
| Rust host tests | `cargo test --release --locked` in `programs/vault` and `programs/vault/core` | **38 passed** + **5 passed**, 0 failed |
| Mutation checks | Mutate the Lean model, `lake build`, restore | Each **failed** as expected: a fee one unit above the formula → `TransferFee.on_le`; a deposit that clears `locked` → `Safety.lean` (`final_flags`); a withdrawal credited to the owner, not the token account → `withdraw_ledger`, `begin_ledger`; a deposit that sets `locked` → `formal-extracted` `swap_clean_reach` (the `formal/` build alone **passed** this one) |
| Expected-build check | `node scripts/reviewer-demo.mjs --check-build-inputs`; with `programs/vault/src` altered | Passed; altered: exit 1 with the refresh message |
| CI | `checks` on `main` at `49581cc` | **Passed** (run 47927061669, every job including `expected-build`) |

Not run: `extract.sh --check` on the host (run inside the container by
`check-extracted.sh`), the verified rebuild, the LiteSVM suite and fuzzer,
the local validator and Playwright suites, and the kit and client tests
(not touched). Not proven: that the other programs behave as the named
specifications say, no permanent-delegate debit, the backing invariant
`wrap_unsynced` takes, and the rest of the
[list](../formal-extracted/README.md#trust-boundary-and-assumptions).

### One-command reviewer check with measured cost (`main`)

Roadmap step 3. `d707447` extends `scripts/reviewer-demo.mjs`: it rebuilds
the program with `scripts/solana-verify-build.sh` in the pinned image and
compares the result with `scripts/expected-build.json` (new: the hashes of
the last recorded rebuild, keyed by the git ids of `programs/vault`'s
`Cargo.toml`, `Cargo.lock`, `src` and `core`; `b09a5a4`), runs the three
LiteSVM rows on that rebuilt binary (`VAULT_SO` in the test harness), the
kit row, the `formal/` row and `scripts/check-extracted.sh`, checks a
release manifest offline (fingerprint, program and `verifiedBuild` against
the rebuild, page files; the kit's `checkPages` is now exported), and lists
links 1, 3, 5, 11 and the second-machine rebuild as not checked. Each row
records wall time, what was cached or downloaded, a cold estimate with its
source, tools and expertise. `8c36c42` recounts the program's Rust by the
method under [What is built](STATUS.md#what-is-built): **3,296** lines at
`bf29c20` (1,630 in `src/`, 1,666 in `core/`); the same count gives the
recorded 3,090 at `ec77c97` and 2,361 at `77d88f8`; the row under What is
built still cites `ec77c97`.

Recorded on 2026-12-07, x86_64 macOS host (Docker Desktop 29.10.1, Node 26).

| Check | Command | Result |
|---|---|---|
| One command, end to end, warm | `node scripts/reviewer-demo.mjs --manifest M --fingerprint F` at `b09a5a4`, `M` from `release-manifest.mjs --local-validator --verified-build` at the same commit | **8 passed**, 0 failed, 0 skipped, 5 not checked, in **2.8 min**: rebuild 6.4 s, equal to `expected-build.json` (`vault.so` 89,840 bytes, SHA-256 `31a8d463...`, `solana-verify` hash `23181edc...`); LiteSVM 3 tests 1.1 s on the rebuilt binary; kit 19 tests 6.5 s; `formal/` 16.2 s; `check-extracted.sh` 2.2 min, 680 theorems; manifest fingerprint, program, `verifiedBuild` and 37 page files passed |
| Same, first run | same, at `d707447` | 7 passed, rebuild **not checked** (the expected build was then keyed on the whole `programs/vault` tree, which the harness change had changed; fixed in `b09a5a4`); `formal/` 25.2 s (first build), `check-extracted.sh` 2.6 min; 3.3 min in all |
| Rebuild repeatability | `scripts/solana-verify-build.sh` in every run of this work, at `bf29c20`, `8c36c42`, `d707447` and `b09a5a4` | Byte-identical each time, on this one machine |
| Refusals | Changed `programHash` in `expected-build.json`; `--fingerprint 00` | Rebuild row **failed** (exit 1); manifest row **failed** on the fingerprint |
| Cold costs | `npm ci` with an empty cache; `elan toolchain install` into an empty home; `cargo install solana-verify --version 0.6.1 --locked` into an empty Cargo home; `docker manifest inspect -v` of the pinned image | 4 s, 10 MB; 43 s, 648 MB (3.3 GB installed); 5.3 min, 427 crates, 44 MB; 1.27 GB compressed. Image pull and the extracted image's cold build not re-measured (the images were kept); the extracted figure is carried over from `f68e4ad` |
| Report | The JSON written by `--out` | No absolute paths or host names; not committed |
| Kit, client, page | `npm test` in `packages/kit` and `packages/vault-client`; `node scripts/page.mjs check` | **147 passed**; **25 passed**; **Passed** |

The baseline table is in
[VERIFIABLE-SETUP.md](VERIFIABLE-SETUP.md#measure-for-the-loop). Not run:
the full LiteSVM suite and fuzzer, the Rust host tests, the local
validator and Playwright suites, `Dockerfile.reproducible`, the command on
a second machine, on Linux or on arm64, and anything against a network.
`scripts/expected-build.json` and the comparison against it were made on
the same machine, so they show repeatability here, not independent
reproduction.

### Rust-to-Lean extraction: the ledgers linked to real balances (`main`)

`e67b45c` moves `sweep_sol`'s vault excess into `vault-core`
(`sweep::vault_excess`, the lamports above the rent minimum, as the
saturating subtraction it replaces); the SBF binary is byte-identical, so
size and compute units are unchanged. `7e5f151` adds
`formal-extracted/Proofs/Ledger.lean`: the system and token programs'
effects on balances as named assumptions (`SystemTransferSpec`,
`TokenTransferSpec` for mints without a transfer fee, `CloseAccountSpec`,
`SyncNativeSpec`), shown satisfiable by a concrete implementation
(`Op.apply_spec`), and per instruction that the model's ledgers stay the
real balances of the vault's accounts (`VaultLinked`). In
`Simulation.lean`, `Exec` lists each wrapper's calls, `ProgramStep`'s
`funds` hypothesis is replaced by `outside` (the model's balance
conditions at the payout accounts), `ProgramTrace` carries the balances
with a frame between steps (`Untouched`: no deposits), and
`program_trace_sim` proves the ledgers linked along a run. The model's
`lamports_conserved`, `wrap_scope`, `sweep_in_scope` and `stray_scope` are
stated for real balances (`program_lamports_conserved`,
`program_wrap_scope`, `program_stray_scope`, `program_step_balances`).
`15dc8cf` documents it, with the differences found between the model and
the real effects
([`formal-extracted/README.md`](../formal-extracted/README.md#whole-run-simulation-and-real-balance-ledger-simulationlean-ledgerlean-blueprintlean));
none was changed.

Recorded on 2026-12-07, x86_64 macOS host, at `15dc8cf`.

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cd programs/vault && cargo test --release --locked`; `cd programs/vault/core && cargo test --locked` | **38 passed** (program) + **5 passed** (`vault-core`, one new), 0 failed |
| SBF build | `programs/vault/test/build.sh` | `vault.so` **89,840 bytes**, byte-identical (same SHA-256) to the build with the old `saturating_sub` |
| LiteSVM suite and fuzzer | `cd programs/vault/test && npm test` (after `cd test/evil && cargo build-sbf`) | **192 passed**, 0 failed |
| Client and kit | `npm test` in `packages/vault-client` and `packages/kit` | **25 passed**; **147 passed** |
| Approval page | `cd apps/approval-page && node scripts/page.mjs check` | **Passed** |
| Lean 4 formal specification | `cd formal && lake build`, `AxiomsCheck.lean` | **Build completed** (20 jobs), sources unchanged; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]` |
| Extraction reproducible | `formal-extracted/extract.sh --check` (in the pinned container) | **Generated files match** |
| Proofs (host) | `formal-extracted/check.sh` | **Build completed** (3,670 jobs), 0 placeholders; all **680** theorems in `Proofs` depend only on `[propext, Classical.choice, Quot.sound]`; 590 at `4360f04` |
| Mutation checks | Mutate, `extract.sh`, `lake build Proofs`, restore | Each **failed** as expected: `withdraw` pays half the amount → `withdraw_spec`; `withdraw` names the mint as beneficiary → `withdraw_spec`; `plan` transfers one unit less → `plan_spec`; `plan` drops `close` → `plan_spec`; `vault_excess` one lamport less → `vault_excess_spec`; in Lean, `sweepSolOps` pays the excess plus one → `sweep_sol_ledger`. After restoring: `extract.sh --check` and `check.sh` passed |
| One command | `scripts/check-extracted.sh`, on the tree of `15dc8cf` | **Generated files match**; **Build completed** (3,634 jobs); all 680 theorems' axioms as above |
| CI | `checks` on `main` at `15dc8cf` | **Passed** (run 47910462808, every job including `formal-extracted`) |
| Leak gate | `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history origin/main..HEAD` (with the private pattern file) | Working tree **Passed**; `origin/main..HEAD` **Passed** |

Not run: the reviewer demo, the local validator suite, the Playwright E2E
suite, the long property tests, a compute-unit measurement (the binary is
unchanged). Not proven: that the other programs behave as the named
specifications say, that each wrapper makes the calls `Exec` lists, that
no one deposits into the vault's accounts between instructions, the
model's balance conditions at the payout accounts (`Outside`), the ledgers
after `wallet_open` (`linked`), `Derived` (the opening's checks do not
determine the treasury and wrapped-SOL accounts), the model's
`runtimeOK` (undefined in the model), and the rest of the
[list](../formal-extracted/README.md#trust-boundary-and-assumptions).

### Rust-to-Lean extraction: the account checks (`main`)

`700d999` moves the wrappers' account checks into `vault-core`
(`programs/vault/core/src/account.rs`): signer and writable flags, program
accounts, the vault account's owner, tag and derived address, the sleeve
authority, the deposit address, mint accounts with the Token-2022
extension allowlist, token accounts parsed from their bytes (associated
address, holder, mint, state, delegate, close authority) and the
wrapped-SOL sync. The wrappers keep the account reads, the address
derivations and the CPIs. Error codes and order are unchanged; the
associated address of a sleeve or destination token account is now
derived before its owner check (the derivation cannot fail). `fcbf689`
proves each check's exact result (`Proofs/Account.lean`) and, per
instruction, that accepted accounts are the right ones
(`Proofs/Accounts.lean`, `*_accounts`), and replaces the address
hypotheses of `begin_swap`, `sweep`, `sweep_stray`, `wrap_sol` and
`sweep_in` in `Simulation.lean`'s `Exec` by those checks, with `Derived`
(the model's addresses are the ones derived from the opened account's
seeds) assumed at the opening and kept by every step. `edcdc7c` documents
it ([`formal-extracted/README.md`](../formal-extracted/README.md#state-invariants-and-account-checks-statelean-invariantslean-accountlean-accountslean)).
No wrapper was found to be missing a check.

Recorded on 2026-12-07, x86_64 macOS host, at `edcdc7c`.

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cd programs/vault && cargo test --release --locked`; `cd programs/vault/core && cargo test --locked` | **38 passed** (program) + **4 passed** (`vault-core`), 0 failed |
| SBF build | `programs/vault/test/build.sh` (cargo-build-sbf 4.5.0) | `vault.so` **89,840 bytes**, 136 more than at `10d9f47` (89,704) |
| LiteSVM suite and fuzzer | `cd programs/vault/test && npm test` (after `cd test/evil && cargo build-sbf`) | **192 passed**, 0 failed |
| Compute units | `node test/measure.mjs`, three runs each with the `10d9f47` and the new binary; `measurements.json` not updated | Excluding the 1,500-CU steps of the address searches, which vary with the random keys: `close_to_source`, `record_proposal`, `cancel_proposal`, `approve`, `lock_down`, `exit`, `sweep_sol` **−20**; `sweep_in` +5, `sweep` +9 to +19, `sweep_stray` +2 to +13, `wrap_sol` +15, `wallet_open` +24 to +38, `withdraw` +64, `begin_swap` + `finish_swap` +48 to +68 |
| Client and kit | `npm test` in `packages/vault-client` and `packages/kit` | **25 passed**; **147 passed** |
| Approval page | `cd apps/approval-page && node scripts/page.mjs check` | **Passed** (no shared code changed) |
| Lean 4 formal specification | `cd formal && lake build`, `AxiomsCheck.lean` | **Build completed** (20 jobs), sources unchanged; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]` |
| Extraction reproducible (host tools) | `formal-extracted/extract.sh --check` | **Generated files match** |
| Proofs (host) | `formal-extracted/check.sh` | **Build completed** (3,668 jobs), 0 placeholders; all **590** theorems in `Proofs` depend only on `[propext, Classical.choice, Quot.sound]`; 383 at `10d9f47` |
| Mutation checks | In `account.rs`, drop one check, `extract.sh`, `lake build Proofs.Account`, restore | Each **failed** as expected: vault owner (`check_vault_owner` accepts another owner) → `check_vault_owner_eq`; signer (`require_signer` accepts a non-signer) → `require_signer_eq`; sleeve authority (`check_sleeve_key` accepts any address) → `check_sleeve_key_eq`; associated token address (`check_token_address` accepts any address) → `check_token_address_eq`; mint (`check_mint_account` accepts another mint) → `check_mint_account_eq`; extension allowlist (type 24 accepted) → `extension_allowed_eq`; deposit address (`check_setup_key` accepts any address) → `check_setup_key_eq`; delegate (`check_sleeve_fields` accepts a delegate) → `check_sleeve_fields_eq`. After restoring: `extract.sh --check` and `check.sh` passed |
| One command | `scripts/check-extracted.sh`, on the tree of `edcdc7c` | **Generated files match**; **Build completed** (3,632 jobs); all 590 theorems' axioms as above |
| Leak gate | `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history origin/main..HEAD` (with the private pattern file) | Working tree **Passed**; `origin/main..HEAD` **Passed** |

Not run: the reviewer demo, the local validator suite, the Playwright E2E
suite, the long property tests. Not proven: that the wrappers read each
account and pass what they read to these checks (`Acct`), that the address
derivations return `Chain`'s functions, `Derived` for the opened account
(the opening's checks are not yet linked to it), each mint account's owner
as `Chain.mintOwner` (`begin_swap`), and the rest of the
[list](../formal-extracted/README.md#trust-boundary-and-assumptions).

### Rust-to-Lean extraction: a run of the program as a run of the model (`main`)

Proofs and docs only: no Rust, generated Lean or model definition changed.
`da01ef8` adds `formal-extracted/Proofs/Simulation.lean`. `Exec` lists each
instruction's core calls in the wrapper's order with the wrapper facts the
refinements name; `ProgramStep` adds three hypotheses that joining steps
needs (the model's `runtimeOK`, the model's `balancesOK` on its own
ledgers, and `finish_swap` as the instruction while a swap is open);
`ProgramTrace` is `wallet_open` on a zeroed account followed by any
sequence of `ProgramStep`s. `program_trace_sim` proves that such a run is a
run of the model (`Vault.Reach`) with every account linked (counter
included) and `Reachable`, discharging `SwapClean` by `swap_clean_reach`.
The `program_*` corollaries state `enrolled_origin`, `exit_target`,
`payout_to_confirmed_wallet`, `action_counters_unique`,
`executed_proposals_unique`, `withdrawal_authorized`, `begin_authorized`,
`swap_authorized`, `final_flags` and `settings_fixed` for the accounts such
a run reaches. Every instruction maps to exactly one model event; none is
excluded. No disagreement between the model and the extracted rules was
found. `9a5d477` documents the theorems and their hypotheses
([`formal-extracted/README.md`](../formal-extracted/README.md#whole-run-simulation-and-real-balance-ledger-simulationlean-ledgerlean-blueprintlean)).

Recorded on 2026-12-07, x86_64 macOS host, at `9a5d477` (the Lean is that
of `da01ef8`).

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cd programs/vault && cargo test --release --locked`; `cd programs/vault/core && cargo test --locked` | **38 passed** (program) + **4 passed** (`vault-core`), 0 failed |
| Lean 4 formal specification | `cd formal && lake build`, `AxiomsCheck.lean` | **Build completed** (20 jobs), sources unchanged; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]` |
| Extraction reproducible (host tools) | `formal-extracted/extract.sh --check` | **Generated files match** |
| Proofs (host) | `formal-extracted/check.sh` | **Build completed**, 0 placeholders; all **383** theorems in `Proofs` (generated equation lemmas included) depend only on `[propext, Classical.choice, Quot.sound]`; 357 at `f742bf5` |
| Mutation checks | In `Simulation.lean`, drop one hypothesis, check the file, restore | Each **failed** as expected: `lock_down` without the passkey hypothesis → `exec_sim`, `lock` case (the model's `verify`); `ProgramStep` without `sequence` → `program_step_sim` (the model's sequence condition); `withdraw` without the counter step → `exec_sim`, `withdraw` case (`CounterLinked`). After restoring: `check.sh` passed |
| One command | `scripts/check-extracted.sh`, on the tree of `9a5d477` | **Generated files match**; **Build completed** (3,628 jobs); all 383 theorems' axioms as above |
| Leak gate | `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history origin/main..HEAD` (with the private pattern file) | Working tree **Passed**; `origin/main..HEAD` **Passed** |

Not run (nothing outside `formal-extracted` and the docs changed): the SBF
build, the LiteSVM suite and fuzzer, the client, kit and approval-page
checks, the reviewer demo, the local validator suite, the Playwright E2E
suite, the long property tests. No mutation of the Rust was made for this
change: any change to a core guard fails in that instruction's spec or
refinement theorem first (the earlier sections' mutation checks). Not
proven: the wrappers in `programs/vault/src/ix/` (including the call order
`Exec` lists and the `sequence` hypothesis), SHA-256 and secp256r1, the
model's ledgers against the accounts (the `funds` hypothesis), and that no
24-hour period exceeds a window's cap. No concrete `ProgramTrace` is
constructed in Lean.

### Rust-to-Lean extraction: review follow-up (`main`)

Follow-up to an outside review of the extraction. One Rust change, with no
effect on any account `wallet_open` and the later steps can produce:
`ec77c97` makes `finish_swap` read the sleeve bump through
`Vault::sleeve_bump`, which returns `InvalidInstruction` for a sleeve index
the vault does not have, instead of indexing `v.sleeves` before any check
(which would panic for an index of 1 or more). On reachable accounts the
proposal's sleeve is 0 and `sleeve_count` is 1 (`record_sleeve0`, `Inv`),
so the result is the same; on other accounts the error now comes before
the token-account reads. No error code changed, and no test changed.
`a87fc0b` updates stale docs and the extraction scripts (`check.sh` scans
hidden files and fails if `rg` errors; `extract.sh` also refuses
`TypesExternal_Template.lean` and any file besides `Types.lean` and
`Funs.lean`; `reviewer-demo.mjs` reads the source-correspondence revision
again; `formal/README.md`'s line numbers moved to the current tree).
`b1db567` strengthens the proofs, with no generated Lean or model change:
`try_spend_spec` and `spend_spec` give the window afterwards exactly (on
false it is the rolled window, not the window passed in); `charge_spec`
states that a buy changes exactly sleeve 0's window and the reserve
ceiling's window and a sell exactly the sell window; `day_total_spec` and
`check_caps_spec` give exact results instead of `True`;
`withdraw_refines_model` links the account with the returned positions in
sleeve 0 to the model's state after the withdrawal;
`opening_transaction_allowed` keeps that the secp256r1 instruction has no
accounts; `wallet_open_refines_model` adds one sleeve, the wallet as the
only destination, `ListedOK`, agent = proposer and the one proven passkey;
`find_spec` and `free_slot_spec` return the first matching slot; and `Inv`
adds `sleeve_count` = 1, `destinationsOf v = [creator_wallet]` and
`ListedOK (sleeve0 v)`, which every `Step` keeps. No invariant was found
that a step breaks. `f742bf5` re-enables the unused simp argument linter,
removes the dead arguments, and builds the generated code with warnings as
errors. Not done here (owner's decisions): a trace-level link between a
run of the program and a run of the model, the order of
`apply_starting_config`'s errors, and the other Rust changes the review
raised.

Recorded on 2026-12-07, x86_64 macOS host, at the commit each row names. The checks ran
before these commits were rebased onto `6710214` (the container's
`--from-source` option); the trees they ran on differ from the commits
named only by that commit's changes to `formal-extracted/Dockerfile`,
`scripts/check-extracted.sh` and one line of `formal-extracted/README.md`.

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cd programs/vault && cargo test --release --locked`; `cd programs/vault/core && cargo test --locked` | **38 passed** (program) + **4 passed** (`vault-core`), 0 failed, at `ec77c97` |
| SBF build | `programs/vault/test/build.sh` (Agave CLI's cargo-build-sbf, macOS host) | **89,704 bytes** at `ec77c97` (89,688 at `f3c4bc4`, +16). Not rebuilt with `solana-verify` |
| LiteSVM instruction suite + stateful fuzzer | `npm test --prefix programs/vault/test` (after building `test/evil`) | **192 passed**, 0 failed, at `ec77c97` |
| Vault client and kit tests | `npm test --prefix packages/vault-client`; `npm test --prefix packages/kit` | **25 passed**; **147 passed**; 0 failed, at `a87fc0b` |
| Reviewer demo | `node scripts/reviewer-demo.mjs --json` (live Lean) | **5 of 5 passed** at `f742bf5`; source-correspondence revision read as `ec77c97` |
| Lean 4 formal specification | `cd formal && lake build`, `AxiomsCheck.lean` | **Build completed** (20 jobs), sources unchanged; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]`, at `f742bf5` |
| Extraction reproducible (host tools) | `formal-extracted/extract.sh --check` | **Generated files match**, at `f742bf5` |
| Proofs (host) | `formal-extracted/check.sh` | **Build completed**, 0 placeholders; all **357** theorems in `Proofs` (generated equation lemmas included) depend only on `[propext, Classical.choice, Quot.sound]`, at `f742bf5`; 348 at `829bd9c` |
| Mutation checks | In `vault-core`, change one line, `extract.sh`, `lake build` of the module, restore | `try_spend` writing the bucket of `hour / 2 % 25` → **failed** in `try_spend_spec` (`Window.lean:338`, the bucket index). `charge` also copying the window into the sell window on a buy → **failed** in `charge_spec`; with the frame witness changed to the mutant's sleeve, the new "exactly sleeve 0's window" part **failed** (`BeginSwap.lean:280`, `:300`). `check_caps` refusing `per_trade >= day_cap` → **failed** in `check_caps_spec` (`OpenSetup.lean:595`, `:637`; the old statement was `True`). After restoring: `extract.sh --check` matched and `check.sh` passed |
| Leak gate | `scripts/test-leak-gate.sh`; `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history origin/main..HEAD` (with the private pattern file) | **210 of 210**; working tree **Passed**; `origin/main..HEAD` **Passed** |

Not run: `scripts/check-extracted.sh` (the pinned container; Docker was in
use for another check), the approval-page check (nothing it copies
changed), the local validator suite, the Playwright E2E suite, the long
property tests, a `solana-verify` build, compute-unit measurements. Not
proven: the wrappers in `programs/vault/src/ix/`, SHA-256 and secp256r1,
the model's ledgers, a run of the model, and that no 24-hour period
exceeds a window's cap.

### Rust-to-Lean extraction: the account invariants (`main`)

Proofs only: no Rust, generated Lean or model definition changed. Merged
to `main` from `feat/aeneas-invariants`: `336c432` proves that every core
function that writes the vault account (`cancel`, `approve`, `lock`,
`begin_exit`, `close_to_source`, `withdraw` and `take` on sleeve 0's
positions, `add_token`, `record`, `charge`, `open`, `finish`), and the
passkey check's write to the counter and passkeys, keeps `Opened`, `Setup`,
`OneSleeve` and `WellFormed` when it returns `Ok` (`step_inv`); that the
account `wallet_open` writes satisfies them (`wallet_open_inv`); and so
that they hold for every account written by `wallet_open` from a zeroed
account and then any sequence of those steps (`reachable_inv`). The
refinements that assumed them have `*_reach` forms that take `Reachable v`
instead. `charge_spec` now also states that sleeve 0's reserve mint is
unchanged. No instruction was found that breaks an invariant. Still
assumed: that the wrappers write the account only through those functions
and the passkey check (checked by reading). The order of
`apply_starting_config`'s errors is still not stated.

Recorded on 2026-12-07, x86_64 macOS host, at `336c432`.

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cd programs/vault && cargo test --release --locked`; `cd programs/vault/core && cargo test --locked` | **38 passed** (program) + **4 passed** (`vault-core`), 0 failed |
| Lean 4 formal specification | `cd formal && lake build`, `AxiomsCheck.lean` | **Build completed** (20 jobs), sources unchanged; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]` |
| Extraction reproducible (host tools) | `formal-extracted/extract.sh --check` | **Generated files match** (unchanged) |
| Proofs (host) | `formal-extracted/check.sh` | **Build completed**, 0 placeholders; all **348** theorems in `Proofs` (generated equation lemmas included) depend only on `[propext, Classical.choice, Quot.sound]`; 319 at `1108376` |
| Mutation checks | In `vault-core`, add one write, `extract.sh`, `lake build`, restore | `charge` also setting sleeve 0's reserve mint to zero on a sell → **failed** in `charge_spec` (`BeginSwap.lean:346`, the sleeve written); with that proof's witness changed to the mutant's sleeve, the token list and mode part still held and the new reserve part **failed** (`BeginSwap.lean:347`). `cancel` also setting `sleeve_count` to 2 → **failed** in `cancel_spec` (`Proposal.lean:56`); with `cancel_spec` restated to describe the mutant, `cancel_spec` and `cancel_refines_model` built and `step_inv` **failed** (`Invariants.lean:145`, `sleeve_count`). After restoring: `extract.sh --check` matched and `check.sh` passed |
| One command | `scripts/check-extracted.sh`, on the tree of `336c432` | **Generated files match**; **Build completed** (3,622 jobs); all 348 theorems' axioms as above. 2 min 13 s, image cached |
| Leak gate | `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history origin/main..HEAD` (with the private pattern file) | Working tree **Passed**; `origin/main..HEAD` **Passed** |

Not run for this merge (nothing outside `formal-extracted` and the docs
changed): the SBF build, the LiteSVM suite and fuzzer, the client, kit and
approval-page checks, the local validator suite, the Playwright E2E suite,
the long property tests. Not proven: the wrappers in `programs/vault/src/ix/`
(including that they write the account only as `Step` lists), SHA-256 and
secp256r1, the model's ledgers, a run of the model (only one step is
refined at a time), and that no 24-hour period exceeds a window's cap.

### Rust-to-Lean extraction: `wallet_open` (`main`)

Roadmap step 4, done in this sense: each of the 16 instructions' plain-data
rules is extracted and proven, with the listed assumptions
([`formal-extracted/README.md`](../formal-extracted/README.md#trust-boundary-and-assumptions)).
The wrappers' account handling, transfers and CPIs, the syscalls (SHA-256,
secp256r1, address derivation), the passkey check and the cast from account
bytes stay assumed, as does that the other instructions keep the account
invariants `wallet_open` establishes. Merged to `main` from
`feat/aeneas-batch6`: `39518a9` moves the rules into `vault-core`
(`opening.rs`, the setup `Reader` in `bytes.rs`, the syscalls behind a
`Host` trait); `f3c4bc4` proves them (`read_setup_spec`,
`apply_starting_config_spec`, `check_setup_shape_spec`, `initialize_spec`,
`check_creator_spec`, `enrol_starting_passkey_spec`, `activate_spec`,
`check_precompile_spec`, `is_opening_pair_spec`, `check_sibling_spec`,
`opening_transaction_allowed`, `wallet_open_refines_model`). No error code
changed and the error order is the same. `wallet_open_refines_model` proves
that the account `wallet_open` writes is `Opened`, `Setup`, `OneSleeve` and
`WellFormed`, which the other refinements assume; that the other
instructions keep them is not proven. The order of
`apply_starting_config`'s errors is not stated, only that it never fails and
what `Ok` leaves.

Recorded on 2026-12-07, x86_64 macOS host, at `f3c4bc4` unless the row says
otherwise.

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cd programs/vault && cargo test --release --locked`; `cd programs/vault/core && cargo test --locked` | **38 passed** (program) + **4 passed** (`vault-core`), 0 failed |
| SBF build | `programs/vault/test/build.sh` (Agave 4.4.2 CLI, cargo-build-sbf 4.5.0, macOS host) | **89,688 bytes** (89,904 at `de466a7`, −216). Not rebuilt with `solana-verify` |
| LiteSVM instruction suite + stateful fuzzer | `npm test --prefix programs/vault/test` | **192 passed**, 0 failed, no test changed |
| Compute units | `node measure.mjs` in `programs/vault/test`, 4 runs each with the `de466a7` binary and this one, and 120 openings each (1 and 8 listed); `measurements.json` not updated | Fixed part (apart from the 1,500-CU steps of PDA bump searches): `wallet_open` −85 (1 listed) and −267 (8 listed, with and without Chrome and budgets); the other rows the same |
| Vault client and kit tests | `npm test --prefix packages/vault-client`; `npm test --prefix packages/kit` | **25 passed**; **147 passed**; 0 failed |
| Approval-page copy & hash check | `node scripts/page.mjs check` in `apps/approval-page` | **Passed** (nothing it copies changed) |
| Lean 4 formal specification | `cd formal && lake build`, `AxiomsCheck.lean` | **Build completed** (20 jobs), sources unchanged; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]` |
| Extraction reproducible (host tools) | `formal-extracted/extract.sh --check` | **Generated files match** |
| Proofs (host) | `formal-extracted/check.sh` | **Build completed**, 0 placeholders; all **319** theorems in `Proofs` (generated equation lemmas included) depend only on `[propext, Classical.choice, Quot.sound]`; 192 at `de466a7` |
| Mutation checks | In `vault-core`, weaken one check, `extract.sh`, `lake build`, restore | Each **failed** as expected: `check_sibling` also accepting secp256r1 → `check_sibling_spec` (`Open.lean:449`); `check_setup_shape` refusing a proposer equal to the recovery key only when it is also the network → `check_setup_shape_spec` (`Open.lean:51`); `check_creator` without the recovery key among the forbidden wallets → `check_creator_spec` (`Open.lean:110`); `apply_starting_config` with the execution window's lower bound 0 instead of 30 → `apply_starting_config_spec` (`OpenSetup.lean:863`, and `:920`, which names the constant no longer extracted). After restoring: `extract.sh --check` matched and `check.sh` passed |
| One command, image cached (the container's inputs did not change) | `scripts/check-extracted.sh`, on the tree of `f3c4bc4` | **Generated files match**; **Build completed** (3,620 jobs); all 319 theorems' axioms as above. About 2 minutes |
| Leak gate | `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history origin/main..HEAD` (with the private pattern file) | Working tree **Passed**; `origin/main..HEAD` **Passed** |

Not run for this merge: the local validator suite, the Playwright E2E
suite, the long property tests, a `solana-verify` build of the changed
program, the container with a rebuilt image or on a second machine. Not
proven: the wrappers in `programs/vault/src/ix/` (account reads, address
derivations, the passkey check, the instructions-sysvar decoding, account
creation, transfers, CPIs), SHA-256 and secp256r1, that the instructions
other than `wallet_open` keep `WellFormed`, `Opened`, `OneSleeve` and
`Setup`, the model's ledgers, and that no 24-hour period exceeds a window's
cap.

### Rust-to-Lean extraction: `finish_swap` (`main`)

Roadmap step 4, not done: the rules of 15 of the 16 instructions are now
extracted and proven (`finish_swap` added here); `wallet_open` is not
covered. Scope, theorems and assumptions are in
[`formal-extracted/README.md`](../formal-extracted/README.md). Merged to
`main` from `feat/aeneas-batch5`: `089e80c` moves the rules into
`vault-core` (`trade::check_finish` and `trade::finish`); `1b8826c` proves
them (`check_finish_spec`, `record_buy_spec`, `finish_spec`,
`swap_clean_reach`, `finish_swap_refines_model`). No error code changed
and the error order is the same. The refinement assumes `OneSleeve`,
`SwapClean` for the model state (the Rust does not check locked down or
exiting at `finish_swap`, the model does; `swap_clean_reach` proves
`SwapClean` for every reachable model state), and the wrapper's balance
reads. The model has no positions, so the position updates are covered by
spec theorems only.

Recorded on 2026-12-07, x86_64 macOS host, at `1b8826c` unless the row says
otherwise.

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cd programs/vault && cargo test --release --locked`; `cd programs/vault/core && cargo test --locked` | **38 passed** (program) + **4 passed** (`vault-core`), 0 failed |
| SBF build | `programs/vault/test/build.sh` (Agave 4.4.2 CLI, cargo-build-sbf 4.5.0, macOS host) | **89,904 bytes** (89,856 at `b689cb5`, +48). Not rebuilt with `solana-verify` |
| LiteSVM instruction suite + stateful fuzzer | `npm test --prefix programs/vault/test` | **192 passed**, 0 failed, no test changed |
| Compute units | `node measure.mjs` in `programs/vault/test`, 3 runs each with the `b689cb5` binary and this one; `measurements.json` not updated | Fixed part (apart from the 1,500-CU steps of PDA bump searches): the buy swap +8, the sell swap +9, approve and swap in one transaction +8; the other rows the same |
| Vault client and kit tests | `npm test --prefix packages/vault-client`; `npm test --prefix packages/kit` | **25 passed**; **147 passed**; 0 failed |
| Lean 4 formal specification | `cd formal && lake build`, `AxiomsCheck.lean` | **Build completed** (20 jobs), sources unchanged; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]` |
| Extraction reproducible (host tools) | `formal-extracted/extract.sh --check` | **Generated files match** |
| Proofs (host) | `formal-extracted/check.sh` | **Build completed**, 0 placeholders; all **192** theorems in `Proofs` (generated equation lemmas included) depend only on `[propext, Classical.choice, Quot.sound]`; 182 at `b689cb5` |
| Mutation checks | In `vault-core`, remove or weaken one check, `extract.sh`, `lake build`, restore | Each **failed** as expected: `finish` without the minimum-out check → `finish_spec` (`FinishSwap.lean:262`); `check_finish` without the output-account check (the snapshot comparison) → `check_finish_spec` (`FinishSwap.lean:179`); `finish` testing `spent > amount` instead of `spent != amount` → `finish_spec` (`FinishSwap.lean:281`, `:309`). After restoring: `extract.sh --check` matched and `check.sh` passed |
| One command, image cached (the container's inputs did not change) | `scripts/check-extracted.sh`, on the tree of `1b8826c` | **Generated files match**; **Build completed** (3,616 jobs); all 192 theorems' axioms as above. Not timed |
| Leak gate | `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history origin/main..HEAD` (with the private pattern file) | `scripts/test-leak-gate.sh` **210 of 210 passed**; working tree **Passed**; `origin/main..HEAD` **Passed** |

Not run for this merge: the approval-page check (nothing it copies
changed), the local validator suite, the Playwright E2E suite, the long
property tests, a `solana-verify` build of the changed program, the
container with a rebuilt image or on a second machine. Not proven: the
wrappers in `programs/vault/src/ix/` (account reads, address derivations,
passkey checks, the instructions-sysvar check, CPIs), the account invariants
the refinements assume (`WellFormed`, `Opened`, `OneSleeve`, `Setup`), the
model's ledgers, that no 24-hour period exceeds a window's cap, and
`wallet_open`.

### Rust-to-Lean extraction: `add_token`, `record_proposal` and `begin_swap` (`main`)

Roadmap step 4, not done: the rules of 14 of the 16 instructions are now
extracted and proven (`add_token`, `record_proposal` and `begin_swap` added
here, with the rolling window); `finish_swap` and `wallet_open` are not
covered. Scope, theorems and assumptions are in
[`formal-extracted/README.md`](../formal-extracted/README.md). Merged to
`main` from `feat/aeneas-batch4`: `5ba6c68` moves the rules into
`vault-core` (`listing.rs`, `trade.rs`, more of `proposal.rs`, and loop
rewrites in `spend_window.rs` and `position.rs`) and links `cfg.window`,
`cfg.expandable`, `listed` and `swap` to the account; `c48b343` proves
`add_token` and `record_proposal`; `5e957b9` proves the window and
`begin_swap`. No error code changed and the error order is the same. The
refinements assume `Setup` (the setup rules `wallet_open` checks: sleeve 0's
reserve is wrapped SOL, the executor is the proposer, `strict` is 1 or 2,
the window is not negative), `Opened` (`add_token`, `record_proposal`),
`OneSleeve` (`record_proposal`, `begin_swap`), an injective map from keys to
model addresses, and, for `begin_swap`, the wrapper's next-instruction,
associated-token-account and balance reads.

Recorded on 2026-12-07, x86_64 macOS host, at `5e957b9` unless the row says
otherwise.

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cd programs/vault && cargo test --release --locked`; `cd programs/vault/core && cargo test --locked` | **38 passed** (program) + **4 passed** (`vault-core`), 0 failed |
| SBF build | `programs/vault/test/build.sh` (Agave 4.4.2 CLI, cargo-build-sbf 4.5.0, macOS host) | **89,856 bytes** (88,616 at `c2f82d2`, +1,240). Not rebuilt with `solana-verify` |
| LiteSVM instruction suite + stateful fuzzer | `npm test --prefix programs/vault/test` | **192 passed**, 0 failed, no test changed |
| Compute units | `node measure.mjs` in `programs/vault/test`, 3 runs each with the `c2f82d2` binary and this one; `measurements.json` not updated | Fixed part (apart from the 1,500-CU steps of PDA bump searches): `record_proposal` +39; the buy swap −60, the sell swap −20, approve and swap in one transaction −52; `wallet_open` −3 (1 listed) and −24 (8 listed, with and without Chrome and budgets); the other rows the same |
| Vault client and kit tests | `npm test --prefix packages/vault-client`; `npm test --prefix packages/kit` | **25 passed**; **147 passed**; 0 failed |
| Lean 4 formal specification | `cd formal && lake build`, `AxiomsCheck.lean` | **Build completed** (20 jobs), sources unchanged; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]` |
| Extraction reproducible (host tools) | `formal-extracted/extract.sh --check` | **Generated files match** |
| Proofs (host) | `formal-extracted/check.sh` | **Build completed**, 0 placeholders; all **182** theorems in `Proofs` (generated equation lemmas included) depend only on `[propext, Classical.choice, Quot.sound]`; 151 at `c48b343` |
| Mutation checks, one per instruction | In `vault-core`, weaken one check, `extract.sh`, `lake build`, restore | Each **failed** as expected, in that function's spec: `add_token`'s duplicate check testing the reserve instead of the listed tokens → `add_token_spec` (`AddToken.lean:111`, `:116`); `check_swap` (`record_proposal`) testing whether the input mint is listed instead of the other mint → `check_swap_spec` (`Record.lean:430`, `:451`); `check_begin` (`begin_swap`) accepting an approved proposal *or* a swap kind instead of both → `check_begin_spec` (`BeginSwap.lean:96`, `:97`). After restoring: `extract.sh --check` matched and `check.sh` passed |
| One command, image cached (the container's inputs did not change) | `scripts/check-extracted.sh`, on the tree of `5e957b9` | **Generated files match**; **Build completed** (3,614 jobs); all 182 theorems' axioms as above. Not timed |
| Leak gate | `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history origin/main..HEAD` (with the private pattern file) | `scripts/test-leak-gate.sh` **210 of 210 passed**; working tree **Passed**; `origin/main..HEAD` **Passed** |

Not run for this merge: the approval-page check (nothing it copies
changed), the local validator suite, the Playwright E2E suite, the long
property tests, a `solana-verify` build of the changed program, the
container with a rebuilt image or on a second machine. Not proven: the
wrappers in `programs/vault/src/ix/` (account reads, address derivations,
passkey checks, the instructions-sysvar check, CPIs), the account invariants
the refinements assume (`WellFormed`, `Opened`, `OneSleeve`, `Setup`), the
model's ledgers, that no 24-hour period exceeds a window's cap, and
`finish_swap` and `wallet_open`.

### Rust-to-Lean extraction: the sweeps, `wrap_sol` and `sweep_in` (`main`)

Roadmap step 4, not done: the rules of 11 of the 16 instructions are now
extracted and proven (`sweep`, `sweep_sol`, `sweep_stray`, `wrap_sol` and
`sweep_in` added here; for `wrap_sol` only its sleeve index check, its one
vault-data rule). Scope, theorems and assumptions are in
[`formal-extracted/README.md`](../formal-extracted/README.md). Merged to
`main` from `feat/aeneas-batch3`: `44c3648` moves the sleeve index check
into `vault-core` (`Vault::sleeve_bump`, used by every `sleeve_authority`
call) and proves it; `bd734be` adds `core/src/sweep.rs` and
`Proofs/Sweep.lean`. No error code changed and the error order is the same
(`sweep` borrows the sleeve's positions just before its owner check instead
of just after; that call cannot fail there). Refinements that need an
address the wrappers derive (sleeve 0, deposit or vault address, the
wrapped-SOL account, the native mint) take it as a named hypothesis;
`wrap_sol`'s assumes `opened = 1`, which the Rust does not check and the
model requires; `sweep` and `wrap_sol` assume `OneSleeve` (`sleeve_count` at
most 1).

Recorded on 2026-12-07, x86_64 macOS host, at `bd734be` unless the row says
otherwise.

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cd programs/vault && cargo test --release --locked`; `cd programs/vault/core && cargo test --release` | **38 passed** (program) + **4 passed** (`vault-core`, 2 new for `sweep.rs`), 0 failed; at `44c3648` 38 + 2 |
| SBF build | `programs/vault/test/build.sh` (Agave 4.4.2 CLI, cargo-build-sbf 4.5.0, macOS host) | **88,616 bytes** (87,368 at `77d88f8`). Not rebuilt with `solana-verify` |
| LiteSVM instruction suite + stateful fuzzer | `npm test --prefix programs/vault/test` | **192 passed**, 0 failed, no test changed. Fuzzer seed 388818: 10,000 steps, 22,743 vault checks, 0 violations |
| Compute units | `node measure.mjs` in `programs/vault/test`, 3 runs each with the `77d88f8` binary and this one; `measurements.json` not updated | Fixed part (apart from the 1,500-CU steps of PDA bump searches): `sweep` +91 (transfer and close) and +90 (unwrap); `sweep_stray` +71 (deposit address and vault address, transfer and close) and +69 (unwrap); `sweep_sol`, `sweep_in`, `wrap_sol`, `withdraw`, the swaps and `wallet_open` the same; the other rows the same |
| Vault client and kit tests | `npm test --prefix packages/vault-client`; `npm test --prefix packages/kit` | **25 passed**; **147 passed**; 0 failed |
| Approval-page copy and hash check | `node scripts/page.mjs check` in `apps/approval-page` | **Passed** (nothing it copies changed) |
| Lean 4 formal specification | `cd formal && lake clean && lake build`, placeholder scan, `AxiomsCheck.lean` | **Build completed** (20 jobs), sources unchanged; 0 placeholders; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]` |
| Extraction reproducible (host tools) | `formal-extracted/extract.sh --check` | **Generated files match**; also at `44c3648` |
| Proofs (host) | `formal-extracted/check.sh` | **Build completed** (3,642 jobs), 0 placeholders; all **100** theorems in `Proofs` (generated equation lemmas included) depend only on `[propext, Classical.choice, Quot.sound]`; 76 at `44c3648` |
| Mutation checks, one per instruction | In `vault-core`, change one check, `extract.sh`, `lake build`, restore | Each **failed** as expected, in that function's spec: `take` without the owner check (`sweep`) → `take_spec` (`Sweep.lean:149`); `check_sweep_sol` without the exit check → `check_sweep_sol_spec` (`Sweep.lean:116`, `:121`); `check_stray` without the opening-wallet check (`sweep_stray`) → `check_stray_spec` (`Sweep.lean:245`); `sleeve_bump` with `>` for `>=` (`wrap_sol`, every sleeve check) → `sleeve_bump_spec` (`State.lean:162`); `check_sweep_in` testing `opened == 7` → `check_sweep_in_spec` (`Sweep.lean:371`). After restoring: `extract.sh --check` matched and `lake build` passed |
| One command, image cached (the container's inputs did not change) | `scripts/check-extracted.sh`, on the tree of `bd734be` | **Generated files match**; **Build completed** (3,606 jobs); all 100 theorems' axioms as above. **69 s** |
| Leak gate | `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history origin/main..HEAD` (with the private pattern file) | `scripts/test-leak-gate.sh` **210 of 210 passed**; working tree **Passed**; `origin/main..HEAD` **Passed** (run before the docs commit and again on the merged commits) |

Not run for this merge: the local validator suite, the Playwright E2E suite,
the long property tests, a `solana-verify` build of the changed program, the
container with a rebuilt image or on a second machine. Not proven: the
wrappers in `programs/vault/src/ix/` (account reads, address derivations,
passkey checks, CPIs, carrying out the returned sweep plan), the account
invariants the refinements assume (`WellFormed`, `Opened`, `opened = 1` for
`wrap_sol`, `OneSleeve`), the model's ledgers (the amounts in the sweep
events) and the parts of `State` not linked yet, and the other 5
instructions (`record_proposal`, `begin_swap`, `finish_swap`, `add_token`,
`wallet_open`).

### Rust-to-Lean extraction: account state link and five more instructions (`main`)

Roadmap step 4, not done: the rules of 6 of the 16 instructions are now
extracted and proven (`withdraw` before; `cancel_proposal`, `approve`,
`lock_down`, `exit` and `close_to_source` here), with the vault account's
fields linked to the model's `State`. Scope, theorems and assumptions are in
[`formal-extracted/README.md`](../formal-extracted/README.md). Merged to
`main` from `feat/aeneas-batch2`: `41104fa` moves the account layout into
`programs/vault/core` and adds the state link (`Proofs/State.lean`) and
`withdraw_refines_model`; `5711aae` adds `cancel_proposal` and `approve`;
`6e37bd5` adds `lock_down`; `9dfb7fe` adds `exit` and `close_to_source`.
No error code changed, and the five new instructions keep their error order.

Recorded on 2026-12-07, x86_64 macOS host, at `9dfb7fe` unless the row says
otherwise.

| Check | Command | Result |
|---|---|---|
| Rust host tests | `cd programs/vault && cargo test --release --locked` | **38 passed** (program, layout test unchanged) + **2 passed** (`vault-core`), 0 failed; also run at each of the four commits |
| SBF build | `programs/vault/test/build.sh` (Agave 4.4.2 CLI, cargo-build-sbf 4.5.0, macOS host) | **87,368 bytes** (86,784 at `c63a2b7`). Not rebuilt with `solana-verify` |
| LiteSVM instruction suite + stateful fuzzer | `npm test --prefix programs/vault/test` | **192 passed**, 0 failed, no test changed. Fuzzer seed 388818: 10,000 steps, 22,743 vault checks, 0 violations |
| Compute units | `node measure.mjs` in `programs/vault/test`, 3 runs each with the `c63a2b7` binary and this one; `measurements.json` not updated | `cancel_proposal` 1,797 (same); `approve` 3,250 (−2); `lock_down` 3,109 (−2); `close_to_source` 1,820 (−2); `exit` 3,255 (+24); `exit` (switch) 3,267 (+31); `wallet_open` +4 in its fixed part; all other rows the same apart from the 1,500-CU steps of PDA bump searches |
| Vault client and kit tests | `npm test --prefix packages/vault-client`; `npm test --prefix packages/kit` | **25 passed**; **147 passed**; 0 failed (the kit compares `limits.rs` with its own limits; `limits.rs` keeps its literal sizes, checked equal to `vault-core`'s at compile time) |
| Approval-page copy and hash check | `node apps/approval-page/scripts/page.mjs check` | **Passed** |
| Lean 4 formal specification | `cd formal && lake clean && lake build`, placeholder scan, `AxiomsCheck.lean` | **Build completed** (20 jobs), sources unchanged; 0 placeholders; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]` |
| Extraction reproducible (host tools) | `formal-extracted/extract.sh --check` | **Generated files match**; also at each of the four commits |
| Proofs (host) | `formal-extracted/check.sh` | **Build completed** (3,640 jobs), 0 placeholders; all **73** theorems in `Proofs` (generated equation lemmas included) depend only on `[propext, Classical.choice, Quot.sound]`; at the earlier commits 43, 59 and 64 |
| Mutation checks, one per instruction and one for the state link | In `vault-core`, remove one check, `extract.sh`, `lake build`, restore | Each **failed** as expected, in that function's spec: `cancel` without the empty-slot check → `cancel_spec` (`Proposal.lean:56`); `check_approve` without the approve-by check → `check_approve_spec` (`Proposal.lean:119`, `:129`); `check_lock_down` without the already-locked check → `check_lock_down_spec` (`LockDown.lean:25`); `check_exit` without the enrolled-destination check → `check_exit_spec` (`Exit.lean:45`); `close_to_source` accepting only the opening wallet (refund key dropped) → `close_to_source_spec` (`Exit.lean:134`); `Vault::destinations` without the `MAX_DESTINATIONS` clamp → `destinations_spec` (`State.lean:41`, `:46`). After restoring: `extract.sh --check` matched and `check.sh` passed. (A first try that removed `cancel`'s proposer check failed only in the shared `bytes_ne_spec`, because the array `!=` instance then disappears from the generated code, so the empty-slot check was used instead) |
| One command, image rebuilt from the Lean step (the `lakefile.lean` change invalidates it; the layers below were cached) | `scripts/check-extracted.sh`, on the tree of this merge's last commit | **Generated files match**; **Build completed** (3,604 jobs); all 73 theorems' axioms as above. **8 min 48 s** in all: 355 s for the Lean step (Mathlib cache and compiling Aeneas's library), 126 s for Docker Desktop to export the layers. Image 8.07 GB, as before |
| One command, warm (image cached) | `scripts/check-extracted.sh` | Passed in **30 s** |
| Leak gate | `scripts/test-leak-gate.sh`; `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history` (with the private pattern file) | **210 of 210 passed**; **Passed**; **Passed** for `origin/main..HEAD` and for `origin/main`. With no range (every ref) it reports 32+ character base58 strings in old blobs reachable only from the `archive/converter-proof` and `archive/converter-testnet` tags, not from `main` or this branch |

Not run for this merge: the local validator suite, the Playwright E2E suite,
the long property tests, a `solana-verify` build of the changed program, and
the container on a second machine or on arm64. Not proven: the wrappers in
`programs/vault/src/ix/` (account reads, the `unsafe` cast from account
bytes, passkey checks, CPIs), the account invariants that the `cancel_proposal`,
`approve` and `lock_down` refinements assume (`WellFormed`, `Opened`), the
model's ledgers and the parts of `State` not linked yet, and the other 10
instructions.

### Rust-to-Lean pilot on `withdraw` (`main`)

Roadmap step 4 as a pilot, not done: one instruction's rules out of 16.
Scope, assumptions and tool versions are in
[`formal-extracted/README.md`](../formal-extracted/README.md). Merged to
`main` from `feat/aeneas-withdraw-pilot`: `3c31107` moves the plain-data rules
into `programs/vault/core`; `1c5fd40` adds the extraction and the proofs;
`27f4f0a` moves `formal/` to Lean 4.36.0 and makes it a Lake path dependency
of `formal-extracted` (one Lean version, no copied sources); `69bb5c4` removes
the wrapper's duplicated amount and destination checks, so only the extracted
rules make them; `f68e4ad` adds the pinned container,
`scripts/check-extracted.sh` and the `formal-extracted` CI job.

Recorded on 2026-12-07, x86_64 macOS host (Docker Desktop 29.10.1,
linux/amd64), unless the row says CI.

| Check | Commit | Command | Result |
|---|---|---|---|
| Rust host tests | `69bb5c4` | `cd programs/vault && cargo test --release --locked` | **38 passed** (program) + **2 passed** (`vault-core`), 0 failed |
| SBF build | `69bb5c4` | `programs/vault/test/build.sh` (Agave 4.4.2 CLI, cargo-build-sbf 4.5.0, macOS host) | 86,784 bytes (86,944 with the duplicated checks). Not rebuilt with `solana-verify`; the recorded release hashes below are for `b1c4b84` |
| LiteSVM instruction suite + stateful fuzzer | `69bb5c4` | `npm test --prefix programs/vault/test` | **192 passed**, 0 failed, with no test changed: no test depended on the old error order |
| `withdraw` compute units | `69bb5c4` vs `1c5fd40` | `npm run measure` in `programs/vault/test`, 6 runs each | Without the duplicated checks: 9,733 to 14,233 CU; with them: 11,250 to 14,250. Runs vary in steps of 1,500 (PDA bump searches); the fixed part is **17 CU lower** (…733 vs …750). The `measurements.json` snapshot was not updated |
| Vault client and kit tests | `69bb5c4` | `npm test --prefix packages/vault-client`; `npm test --prefix packages/kit` | **25 passed**; **147 passed**; 0 failed |
| Approval-page copy and hash check | `69bb5c4` | `node apps/approval-page/scripts/page.mjs check` | **Passed** (nothing it copies changed) |
| Lean 4 formal specification on Lean 4.36.0 | `27f4f0a` | `cd formal && lake clean && lake build`, placeholder scan, `AxiomsCheck.lean` | **Build completed** (20 jobs) with `-DwarningAsError=true`, unchanged sources; 0 placeholders; `Blueprint.certified` axioms `[propext, Classical.choice, Quot.sound]` |
| Extraction reproducible (host tools) | `69bb5c4` | `formal-extracted/extract.sh --check` | **Generated files match** |
| Pilot proofs (host, `../formal` as a path dependency) | `69bb5c4` | `formal-extracted/check.sh` | **Build completed** (3,628 jobs), 0 placeholders in `formal-extracted` and `formal`; `withdraw_spec`, `withdraw_ok_iff`, `withdraw_refines_model_guard`, `remove_spec` depend on `[propext, Classical.choice, Quot.sound]` only |
| Mutation check, re-run | `69bb5c4` | Removed `&account.owner == wallet` from `check_destination_fields` in `vault-core`, `extract.sh`, `lake build` | **Failed** as expected in `check_destination_fields_spec` (`WithdrawPilot.lean:115`, unsolved goals); source restored, `extract.sh --check` matched and `check.sh` passed again |
| One command, cold (`docker build --no-cache`; only the 30 MB Debian base was already pulled) | `f68e4ad` | `docker build --no-cache ...` then `scripts/check-extracted.sh` | **Generated files match**; **Build completed** (3,592 jobs); the four theorems' axioms as above. Image build **651 s** (329 s for the Lean step: Mathlib cache and compiling Aeneas's library; 245 s for Docker Desktop to export the layers), then the check **39 s**: about **11.5 minutes** in all |
| One command, warm (image cached) | `f68e4ad` | `scripts/check-extracted.sh`; `scripts/check-extracted.sh --proofs` | Passed in **39 s**; proofs only **20 s** |
| Same command in CI | `f68e4ad` | `formal-extracted` job (GitHub `ubuntu-latest`, 15 GB free disk) | **Passed** in 11 min 20 s, with the other six jobs unchanged and passing (run 47750710010, branch push) |
| Leak gate | `f68e4ad` | `scripts/test-leak-gate.sh`; `scripts/leak-gate.sh`; `scripts/leak-gate.sh --history origin/main..HEAD` | **210 of 210 passed**; **Passed**; **Passed** |

**Outsider cost of the one command** (measured above; needs only Docker and
an x86_64 host or emulation):

- **Image size:** 8.07 GB as Docker reports it. Largest folders: Lean
  3.1 GB, Mathlib's compiled files for the modules Aeneas needs 1.2 GB, the
  Rust nightly (minimal profile) 0.6 GB, Aeneas's compiled library 0.4 GB.
- **Downloads:** about 1.1 GB: Lean tarball 608 MB, Aeneas release 160 MB,
  Rust nightly 127 MB (rustc, rust-std, cargo), Mathlib cache 103 MB
  (1,501 of Mathlib's 9,117 files), Debian base and packages 69 MB, shallow
  Lean package clones 37 MB, rustup-init 21 MB, Cargo crates about 15 MB.
  A first version that fetched all of Mathlib's cache and the full Rust
  components made a 17.7 GB image.
- **Time:** about 11.5 minutes cold on this host, 39 s once the image is built.
- **Expertise:** none to run it; reading the proofs and the trust list in
  `formal-extracted/README.md` needs Lean.

Not run for this merge: the local validator suite, the Playwright E2E suite,
the long property tests, a `solana-verify` build of the changed program, the
container on a second machine or on arm64, and building the Mathlib modules
from source instead of Mathlib's cache. Not proven: the wrapper in
`ix/transfer.rs` (account reads, `unsafe` vault cast, passkey check, CPI),
the correspondence between the program's vault account and the model's
`State`, and the other 15 instructions.

### Reproducible build with `solana-verify`

Recorded on 2026-12-06 (merged to `main` from `feat/solana-verify`), x86_64 macOS host with
Docker Desktop (server 29.10.1, linux/x86_64). Program source is the same in
every row (`programs/vault/src` and `Cargo.lock` unchanged since `2368047`).
`solana-verify` 0.6.1 was installed with `cargo install solana-verify
--version 0.6.1 --locked`.

| Check | Commit | Command | Result |
|---|---|---|---|
| `solana-verify` build, run 1 | `b1c4b84` | `scripts/solana-verify-build.sh` | SHA-256 `ddf9acae5ea9019fad2deb6e31afc0b00a050994f3df2e3558f4b95ce13cb8a5`, 85,792 bytes; `solana-verify` hash `530d85bb1c5da2c829a9fab9b500bc007faa4e99d2edbe627c725e7ad8ada407` |
| `solana-verify` build, run 2 (fresh `git archive` export) | `b1c4b84` | same | Byte-identical to run 1 |
| `solana-verify` build without the wrapper, image picked from `Cargo.toml` metadata | `b1c4b84` | `solana-verify build --library-name vault --arch v3` | Same `solana-verify` hash `530d85bb...` |
| Same, without `--arch v3` | `b1c4b84` | `solana-verify build --library-name vault` | Different program (SBPFv0, ELF flags 0): `solana-verify` hash `719f8c42...`. Shows `--arch v3` is required |
| Custom container (`Dockerfile.reproducible`: Debian, Rust 1.100.1, Agave 4.4.2 = cargo-build-sbf 4.5.0, platform-tools v1.57) | `b1c4b84` + the installer fix committed as `dec5096` | `scripts/reproducible-build.sh` | Byte-identical to the `solana-verify` build (`ddf9acae...`). First run failed at the Agave installer step (fixed in `dec5096`); the Debian and rustup layers of the passing run were cached from that run |
| Full release chain in a fresh clone | `dec5096` | `scripts/solana-verify-build.sh`, then `node scripts/release-manifest.mjs --local-validator ... --verified-build ...`, then `scripts/verify-program-build.sh --fingerprint ... --solana-verify-build` and `... --build` | Manifest recorded `verifiedBuild`; both rebuilds **PASS** program hash, length and `solana-verify` hash (`--build` used cached Docker layers) |
| macOS host build, for comparison | `2368047` | `cargo-build-sbf -- --locked` (Agave 4.4.2 CLI, cargo-build-sbf 4.5.0) in two folders | Identical to each other, but SHA-256 `940f9f0d...`: same length and sections, `.text` functions in a different order. Host builds are not the reference |
| cargo-build-sbf 4.3.0 vs 4.5.0 on the macOS host | `2368047` | `cargo-build-sbf --arch v3` (4.3.0) vs default (4.5.0) | Identical (`940f9f0d...`); 4.3.0 without `--arch` gives SBPFv0 |
| Rust host tests (Cargo.toml changed) | `b1c4b84` | `cd programs/vault && cargo test --release --locked` | **38 passed**, 0 failed |
| Kit unit tests (release code changed) | `b1c4b84` | `npm test --prefix packages/kit` | **147 passed**, 0 failed |
| Vault client tests, page check | `b1c4b84` | `npm test --prefix packages/vault-client`; `node apps/approval-page/scripts/page.mjs check` | **25 passed**, 0 failed; **Passed** |
| Leak gate | `b1c4b84` | `scripts/test-leak-gate.sh`; `scripts/leak-gate.sh` | **210 of 210 passed**; **Passed** |

Not run: `solana-verify get-program-hash` and `verify-from-repo` against a
deployment (nothing is deployed), the OtterSec remote verifier (needs a public
repository and an on-chain upload), a build on a second, independent machine,
and an uncached `Dockerfile.reproducible` build from scratch.

### Direct-wallet-only verification sweep (`main`)

Recorded on 2026-12-07 at commit `a56b9a1` on `main` (following a 4-stage
independent AI review across program, client, kit, pages, formal model, and
scripts; Node v26 / Rust 1.100.1 / Agave 4.4.2 / Lean 4.24.0):

| Suite / check | Command | Result |
|---|---|---|
| Rust host unit tests | `cd programs/vault && cargo test --release --locked` | **38 passed**, 0 failed |
| Vault client unit tests | `npm test --prefix packages/vault-client` | **25 passed**, 0 failed |
| Kit unit + native TTY CLI tests | `npm test --prefix packages/kit` | **146 passed**, 0 failed |
| Approval-page copy & hash check | `node apps/approval-page/scripts/page.mjs check` | **Passed** |
| Approval-page unit tests | `npm test --prefix apps/approval-page` | **53 passed**, 0 failed |
| Approval-page offline phone test | `npm run test:phone --prefix apps/approval-page` | **1 passed**, 0 failed (Chromium virtual passkey, offline `#do=wallet-open`, refuses v1/wrong-key/mainnet) |
| LiteSVM instruction suite + stateful fuzzer | `npm test --prefix programs/vault/test` | **192 passed**, 0 failed. Fuzzer seed `388818`: 10,000 steps in 29.2 s, 22,743 vault checks, **0 violations** (231 vaults created, 210 opened/confirmed, 73 locked down, 209 exiting, 129 `close_to_source`; all 16 instructions accepted and refused) |
| Local validator (preloaded) | `npm run test:validator --prefix programs/vault/test -- --preload` | **5 passed**, 0 failed (8-starter `wallet_open` v0 + ALT: 1,105 bytes, 42,148 CU; swap: 529 bytes, 20,206 CU; kit release/opening check + close to funding wallet; `sweep_in`; program lock check) |
| Playwright E2E (Chromium + local validator) | `apps/approval-page/test/e2e/run.sh` | **40 passed**, 0 failed in the previous run on this working tree; not re-run for this sweep because no `apps/approval-page` code changed since (covers `demo.test.mjs`, `wallet-open.test.mjs`, `flow.test.mjs`, `errors.test.mjs`, `safety.test.mjs`, `states.test.mjs`, `links.test.mjs`) |
| One-command reviewer demo (live Lean 4) | `node scripts/reviewer-demo.mjs` | **5 of 5 rows passed**, 0 failed, 0 skipped (live `lake build` + axiom check) |
| Lean 4 formal specification | `cd formal && lake clean && lake build`, placeholder scan, `AxiomsCheck.lean` | **11 jobs passed** with `-DwarningAsError=true`, 22 public theorems in `Blueprint.certified`, 0 placeholders, axioms `[propext, Classical.choice, Quot.sound]` only |
| Leak gate self-tests | `bash scripts/test-leak-gate.sh` | **210 of 210 passed** |
| Working-tree leak gate | `scripts/leak-gate.sh` | **Passed** (verified after all doc edits) |
| Markdown relative links | All tracked and untracked `*.md` files | **45 links, 0 broken** |

#### Measurements (`main`)

- **Rust program size:** 2,123 non-blank/non-comment lines of Rust across
  `programs/vault/src/**/*.rs`; compiled `target/deploy/vault.so` = **85,792
  bytes**; vault account = **2,272 bytes**.
- **Signed `wallet_open` wire sizes** (`node programs/vault/test/measure-wallet.mjs`,
  10 fixed accounts + 1..8 starter mints in one ALT; Solana packet limit is
  1,232 bytes):

| Starter tokens | Short legacy | Short v0 + ALT | 43-byte IC origin (v0 + ALT) | IC origin + Chrome extra field + two ComputeBudget ixs |
|---:|---:|---:|---:|---:|
| 1 | 1,182 | 908 | 930 | 1,091 |
| 2 | 1,215 | 910 | 932 | 1,093 |
| 3 | 1,248 | 912 | 934 | 1,095 |
| 4 | 1,281 | 914 | 936 | 1,097 |
| 5 | 1,314 | 916 | 938 | 1,099 |
| 6 | 1,347 | 918 | 940 | 1,101 |
| 7 | 1,380 | 920 | 942 | 1,103 |
| 8 | 1,413 | 922 | 944 | 1,105 |

- **LiteSVM instruction snapshot** (`programs/vault/test/results/measurements.json`,
  22 rows; rows marked "highest of 25 setups" are the highest of 25 random
  setups):

| Instruction | Bytes | CU | Note |
|---|---:|---:|---|
| `wallet_open` (1 listed, v0 + ALT) | 908 | 52,956 | highest of 25 setups, short origin, no budget ix |
| `wallet_open` (8 listed, v0 + ALT) | 922 | 53,650 | highest of 25 setups, short origin, no budget ix |
| `wallet_open` (8 listed, v0 + ALT, Chrome + two budgets) | 1,083 | 39,618 | short origin, precompile + `wallet_open` + 2 budgets, one setup |
| `sweep_in` | 370 | 15,136 | |
| `close_to_source` | 302 | 1,822 | separate fee payer |
| `record_proposal` / `cancel_proposal` | 395 / 302 | 2,325 / 1,797 | |
| `approve` | 600 | 3,252 | precompile + `approve` |
| `sync + begin_swap + route + finish_swap` (buy / sell) | 529 / 529 | 35,206 / 35,111 | wSOL synced first |
| `approve + sync + begin + route + finish` (one tx) | 897 | 38,363 | |
| `withdraw` (wSOL) | 805 | 14,140 | precompile + `withdraw` |
| `wrap_sol` | 338 | 10,558 | |
| `lock_down` | 600 | 3,111 | |
| `exit` / `exit` (switch) | 632 / 632 | 3,242 / 3,247 | |
| `sweep` (token / wSOL) | 405 / 405 | 8,014 / 4,940 | |
| `sweep_sol` | 305 | 4,783 | |
| `sweep_stray` (intake token / vault token / intake wSOL) | 405 / 373 / 405 | 18,244 / 16,725 / 10,874 | highest of 25 setups |

Compute units vary in steps of ~1,500 depending on PDA bump searches. Rows not
marked "highest of 25 setups" come from one random setup and change between
runs. Snapshot taken 2026-12-07 (UTC) against the 85,792-byte `vault.so`.

## Building the sleeves, stage by stage

A record of how this was built, stage by stage; it is now on `main`, and
[Status](STATUS.md) is current. Design:
[SLEEVES.md](SLEEVES.md).
Seven claims have been renamed and some dropped since; this file keeps the
names of the time, and [the log above](#six-changes-to-the-claims-claudeproject-thread-r7pe7z)
lists both.

| Stage | State |
|---|---|
| 1. Design note | Done |
| 2. Program, program tests, fuzzer | Done |
| 3. Hand-written Lean model (`formal/`) | Done |
| 4. Extraction and its proofs (`formal-extracted/`) | Done (`cd0debd`) |
| 5. Approval page and kit | Done |
| 6. Suite side (`solana-trading-suite`, its own branch) | Done, tested against fakes only |
| 7. The owner's three decisions: the treasury never trades, moves uncapped, default names | Done (`b184065`, `b843dc9`, `43a33cf`) |

### Baseline before any change (`main` at `e46517e`)

- `formal`: `lake build` passes in about 20 s.

### Decisions taken (5, 6 and 10 decided by the owner, the others to confirm)

See "Choices taken" in [SLEEVES.md](SLEEVES.md). In short:

1. The opening carries a token list per sleeve; each sleeve fixed or expandable.
2. Per-reserve hard ceilings unchanged and shared across all sleeves.
3. The account always has room for four sleeves: 5,593 bytes.
4. Anyone may carry out an approved move.
5. The treasury never trades: the program refuses it (was: it trades like any
   sleeve if given caps and tokens).
6. Moves retire source positions, arrive unpositioned, need only the passkey
   and are not capped.
7. `add_token` keeps kind 13; its payload gains the sleeve byte.
8. The opening sends each sleeve's reserve as a one-byte code (found in stage
   2: four sleeves otherwise exceed 1,232 bytes).

### Stage 2: what passed

- `programs/vault`: `cargo test --release --locked` 45 + 6 (6 new move,
  token-list and opening-shape tests); SBF build `vault.so` 97,176 bytes.
- `programs/vault/test` `npm test` (LiteSVM): 224 of 224, including
  `move.test.mjs` (12 new), two new four-sleeve opening tests, and the kit
  cross-checks with several sleeves. The fuzzer (10,000 steps, default seed)
  now opens vaults with one to four sleeves (one on USDC), records, approves
  and carries out moves (and refused variants), swaps in every sleeve, and
  checks (g): a move runs once, as approved, and changes only its two sleeve
  balances. Extra seeds 1–5 at 5,000 steps: no violation.
- A deliberate bug (the proposal not cleared after a move) was caught by
  `move.test.mjs` (5 failures) and by the fuzzer; then reverted.
- `packages/vault-client` 30/30; `packages/kit` 220/220; Hermes JS 86 pass,
  1 skipped; Hermes Python 41/41; approval page 120/120 with `page.mjs check`
  passing (page copies and hashes refreshed); verifier copy check passes.

### Stage 3: what passed

`formal/`: `lake clean && lake build` passes; the placeholder scan finds no
`sorry`, `admit` or `sorryAx`; `AxiomsCheck.lean` reports only `propext`,
`Classical.choice` and `Quot.sound`. `Blueprint.certified` now holds **49**
theorems (43 before, none removed).

How the model changed: the setup lists one to four sleeves (reserve,
expandable, starter tokens); sleeve `i` has its own authority, wrapped-SOL
account and token accounts (`holding d i m`); listed tokens are per sleeve;
a trade stays in one sleeve with that sleeve's reserve on one side; exit
sweeps and SOL sweeps name their sleeve; `wrap` works for any sleeve;
proposals carry `sleeve`, `toSleeve` and `isMove`; `executeMove` (tag 30) is
new. Withdraw still pays from the treasury (sleeve 0) only.

Re-proved with the move as one more case, statements unchanged:
`enrolled_origin`, `exit_target`, `payout_to_confirmed_wallet`,
`unopened_no_outflow`, `withdrawal_authorized`, `settings_fixed`,
`final_flags`, `deposit_only_balances`, `lamports_conserved`, `stray_scope`,
`sweep_in_scope`, `wallet_allocations`, `swap_authorized`,
`action_counters_unique`, `executed_proposals_unique` (now also counts
moves), `positive_reachability`, `overdraw_rejected`, `swap_round_trip`,
`begun_proposals_unique`, `begins_bounded_by_approvals`,
`begin_within_window`, the passkey and routing claims, both model-limit
traces, and the eight lock, exit and close claims.

Restated per sleeve (each a strengthening or the one-sleeve claim with the
sleeve as a parameter):

- `enrollment_no_spend`: names the sleeve, and other sleeves' lists stay.
- `wrap_scope`: the move is from some sleeve's authority to that sleeve's
  wrapped account.
- `wallet_enrollment_reachable`: enrolls into sleeve 0.
- `begin_authorized`: also says the proposal is not a move and the snapshot
  accounts are the proposal's sleeve's accounts.
- `exit_sweeps_unsigned`: sweeps from any sleeve of the vault.
- `agent_only_segment`: also covers moves (only the one already approved).
- `treasury_debit_classified`: for every sleeve `i`; adds two cases that
  only exist with several sleeves: an approved move out of the sleeve, and a
  finish of an approved swap whose route source is that sleeve's account
  (a model limit; see below).
- `custody_lamport_debit_classified`: custody now covers every sleeve's
  authority and wrapped account; adds the approved-move case; internal moves
  end at some sleeve's wrapped account.

New (in `formal/Vault/Moves.lean`): `move_authorized` (a move carries out
exactly the proposal an earlier passkey signature approved, whole),
`moves_once`, `move_effect` (two balances inside the vault, sum unchanged,
nothing else but the slot, no beneficiary), `tokens_leave_only_approved`,
`agent_cannot_move` (no signatures, no move, ever), and `move_reachable` (a
concrete two-sleeve trace, so none of the move theorems is vacuous).

Not proved, or proved with a caveat:

- Case 4 of `treasury_debit_classified`: the model's `finishSwap` keeps the
  route source apart only from the output account, so a swap in one sleeve
  can name another sleeve's token account as the route source. The program
  cannot do that (only the vault signs for sleeve accounts), but the model
  has no notion of who signs for an account. It is listed as a case rather
  than hidden; the same gap was already recorded for lamports
  (`swap_output_from_custody`). Later removed (`dfa92fa`): the owner chose
  to add the route-source assumption, see "Claim statements changed since
  `main`".
- The phrase "wrapped SOL is one side of every trade" was a guard, not a
  named theorem; the guard now says "the sleeve's reserve".
- Positions, caps and windows are still not in this model (they were not
  before either), so "moves retire source positions" is tested in Rust and
  LiteSVM only.

### Stage 5: what passed

- Approval page: a move proposal (kind 3) reads as one sentence ("Move
  exactly 10.00 USDC from Treasury to Sleeve 2, inside this vault."), banner
  `MOVE BETWEEN SLEEVES`, no typed word (a move pays no one). `addtoken`
  takes `sleeve` (0 to 3) and the passkey signs the 33-byte mint|sleeve
  payload. The overview and exit sweeps already went over every sleeve.
- Setup page: the open link takes optional `sleeves=sol,sol,usdc`; the
  summary and the opened-vault page name each sleeve, its reserve and caps.
  Same bytes as the kit's `buildSetup` for the same input (tested).
- Kit: `buildSetup({ sleeves })` and `setup --sleeves`; `close` sweeps every
  sleeve by its own index; the `recover` dry run lists every sleeve.
- `npm test` in `apps/approval-page`: 122/122. `page.mjs check` passed
  (hashes pinned again). Kit: 222/222. Client: 30/30. Verifier copy check
  passed. Hermes: 86 passed, 1 skipped; Python 41 OK. Leak gate passed.
- Not run: the page's Playwright, phone and canister suites, and the kit's
  local-validator runs (`scripts/reviewer-demo.mjs`).

Decision 9: trading sleeves made by the setup page or `--sleeves` open with
an empty expandable list and default caps: 0.01/0.05 SOL for a SOL sleeve,
5/25 USDC for a USDC sleeve (four sleeves stay within the shared ceilings).
Decision 10: sleeves are shown as "Treasury" and "Sleeve N". An owner can give
trading sleeves names of their own; those are labels in an approval link or in
the suite's settings, never on chain (stage 7).

### Stage 4: what passed (`cd0debd`)

- No Rust changed. `extract.sh` also extracts `moves::check_execute` and
  `moves::execute`; the generated Lean was refreshed in the pinned
  container.
- `scripts/check-extracted.sh`: exit 0, `Generated files match.`, build
  completed (3,648 jobs), `Proofs.Blueprint.certified` and all 851 theorems
  (796 before) on `[propext, Classical.choice, Quot.sound]`; 26 certified
  claims (23 before). `lake build` in `formal` passes; `formal/` unchanged.
- The one-sleeve assumption (`OneSleeve`, `sleeve0`, `sleeve_count = 1`) is
  gone: the account invariant is 1 to 4 sleeves, sleeve 0 the wrapped-SOL
  treasury, every sleeve below the count well formed with a wrapped-SOL or
  USDC reserve. Every per-instruction refinement was re-proved per sleeve.
- New: `Proofs/Move.lean` (`check_execute_spec`, `execute_spec`,
  `execute_move_refines_model`), `move_ledger`, `Exec.executeMove`,
  `Step.move`, and claims `program_move_authorized`, `program_move_effect`,
  `program_moves_once`.
- Claim statements: only `program_wrap_scope` changed, to name the sleeve
  `i` a `wrap_sol` moves from (`sleeveAt i` to `wrappedAt i`, `i` below the
  count), as the model's `wrap_scope` now does. The other 22 read as before.
- Not run: the opt-in SBF target check, `--from-source`, mutation checks.

### Stage 6: what passed (suite repository, local branch `feat/treasury-sleeves`)

Commits there: `abc0f33` (client copy), `b4c2dc3` (one vault shared by desks,
moves through the worker), `48cc873` (`desk_vault_propose_move` tool, moves
in the pending list). Not pushed; `main` untouched.

- Vaults file version 2: one vault, a sleeve number (1 to 3) per desk;
  version 1 unchanged.
- One proposal slot per vault, shared by its desks: protective exits, then
  take-profits, then moves, then buys.
- A move: the assistant asks through the control method, the worker records
  it (kind 3), the owner taps the link, the worker sends `execute_move`.
- The status view lists the treasury and each sleeve for a version 2 file.
- Trader: build and type checks clean; vitest 1,958/1,958 (141 files;
  1,936 before); `npm run sim` and `sim:perps` 65 PASS, 0 FAIL. Plugin
  pytest 669 passed (659 before). Client 30/30. Leak gate exit 0.
- Not exercised: any run against the real program (validator or devnet);
  the sims' stand-in vault has no moves or version 2 layout. Risk and
  balance readers unchanged: a USDC desk in a shared vault is untested
  there. `scripts/test-demo.sh` and `scripts/suite/test-run-vault-suite.sh`
  not run.

Suite choices for the owner: moves only with a version 2 file; one move
waiting at a time; a lapsed move is not put to the owner again by itself;
the treasury's own balance is not read in the status view.

### Claim statements changed since `main`

This section compares `main` with `1ef13db`; stage 7's changes are listed in
its own section at the end. Every other claim in `formal/Blueprint.lean` (49,
was 43) and `formal-extracted/Proofs/Blueprint.lean` (26, was 23) has the
same text as on `main`, though the model definitions they use (`Step`, `Config`,
`Deployment`, `holding`) now cover several sleeves. New claims: the six move
claims in `formal/Vault/Moves.lean` and `program_move_authorized`,
`program_move_effect`, `program_moves_once` in `formal-extracted`.

Since `dfa92fa` the model's finish guard carries one assumption about the
token program, `RouteOutsideSleeves` (`formal/Vault/Model.lean`): a finished
swap's route source is never the account where a sleeve holds the swap's
output mint. It is assumed, not proved (the program does not check the
route's source; the token program debits an account only with its owner's
signature, and only the vault program signs for a sleeve). In
`formal-extracted` it is `Exec.finishSwap`'s hypothesis `hsleeves`, passed
to `finish_swap_refines_model`. With it, `treasury_debit_classified` has no
`finishSwap` case (on the branch before `dfa92fa` it allowed a finish whose
route source was that sleeve account), and `custody_lamport_debit_classified`
names the finish's own sleeve.

#### `enrollment_no_spend` (`formal/Blueprint.lean`)

Old:
```lean
    ∀ {env : Vault.Env} {s : Vault.State} {m : Spec.Address} {t : Vault.Ticket} {z : Vault.State},
      Vault.Step env s (.enroll m t) z →
      ∃ now, Vault.Active s ∧ s.cfg.expandable = true ∧ Vault.verify env.deployment env.signed s now 13 t (.addMint m) ∧
        z.listed = s.listed ++ [m] ∧ z.lamports = s.lamports ∧ z.tokens = s.tokens ∧
        z.slot = s.slot ∧ z.destinations = s.destinations ∧ z.cfg = s.cfg
```
New:
```lean
    ∀ {env : Vault.Env} {s : Vault.State} {i : Nat} {m : Spec.Address} {t : Vault.Ticket} {z : Vault.State},
      Vault.Step env s (.enroll i m t) z →
      ∃ now, Vault.Active s ∧ i < s.cfg.count ∧ (s.cfg.sleeve i).expandable = true ∧
        Vault.verify env.deployment env.signed s now 13 t (.addMint m i) ∧
        z.listed i = s.listed i ++ [m] ∧ (∀ j, j ≠ i → z.listed j = s.listed j) ∧
        z.lamports = s.lamports ∧ z.tokens = s.tokens ∧
        z.slot = s.slot ∧ z.destinations = s.destinations ∧ z.cfg = s.cfg
```

#### `begin_authorized` (`formal/Blueprint.lean`)

Old:
```lean
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {signer : Spec.Address}
      {p : Vault.Proposal} {a : Vault.SwapAccounts} {following : Option (Nat × Vault.SwapAccounts)}
      {to : Vault.Payee} {z : Vault.State},
      Vault.Reach env hist s →
        Vault.Step env s (Vault.Event.beginSwap signer p a following to) z →
          Vault.ApprovedBy env s.cfg p hist ∧
            signer = s.cfg.agent ∧
            s.locked = false ∧ s.exitTo = none ∧ following = some (5, a) ∧ z.swap = some (Vault.snapshot s p a)
```
New:
```lean
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {signer : Spec.Address}
      {p : Vault.Proposal} {a : Vault.SwapAccounts} {following : Option (Nat × Vault.SwapAccounts)}
      {to : Vault.Payee} {z : Vault.State},
      Vault.Reach env hist s →
        Vault.Step env s (Vault.Event.beginSwap signer p a following to) z →
          Vault.ApprovedBy env s.cfg p hist ∧
            signer = s.cfg.agent ∧
            s.locked = false ∧ s.exitTo = none ∧ following = some (5, a) ∧ z.swap = some (Vault.snapshot s p a) ∧
            p.isMove = false ∧ a.input = Vault.holding env.deployment p.sleeve p.input ∧
            a.output = Vault.holding env.deployment p.sleeve p.output
```

#### `wrap_scope` (`formal/Blueprint.lean`)

Old:
```lean
    ∀ {env : Vault.Env} {s : Vault.State} {a b n : Nat} {z : Vault.State},
      Vault.Step env s (.wrap a b n) z →
      s.opened ∧ Vault.moves env.deployment (.wrap a b n) = [⟨env.deployment.sleeve, env.deployment.wrapped, n⟩]
```
New:
```lean
    ∀ {env : Vault.Env} {s : Vault.State} {a b n : Nat} {z : Vault.State},
      Vault.Step env s (.wrap a b n) z →
      s.opened ∧ ∃ i, i < s.cfg.count ∧
        Vault.moves env.deployment (.wrap a b n) = [⟨env.deployment.sleeveAt i, env.deployment.wrappedAt i, n⟩]
```

#### `wallet_enrollment_reachable` (`formal/Blueprint.lean`)

Old:
```lean
    ∃ (world : Vault.Env) (o : Vault.Opening) (z : Vault.State),
      Vault.Reach world [.close o.signer, .enroll 13 Vault.Example.t1, .walletOpen o Vault.Example.t0] z ∧
      z.destinations = [o.signer] ∧ z.exitTo = some o.signer ∧ z.listed = [12,13] ∧ z.counter = 2
```
New:
```lean
    ∃ (world : Vault.Env) (o : Vault.Opening) (z : Vault.State),
      Vault.Reach world [.close o.signer, .enroll 0 13 Vault.Example.t1, .walletOpen o Vault.Example.t0] z ∧
      z.destinations = [o.signer] ∧ z.exitTo = some o.signer ∧ z.listed 0 = [12,13] ∧ z.counter = 2
```

#### `treasury_debit_classified` (`formal/Vault/AgentBounds.lean`)

Old:
```lean
def treasury_debit_classified : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address},
    Reach env hist s → Step env s e z →
    z.tokens m (treasury env.deployment m) < s.tokens m (treasury env.deployment m) →
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧ p.input = m ∧
        signer = s.cfg.agent ∧ ApprovedBy env s.cfg p hist ∧
        z.tokens m (treasury env.deployment m) =
          s.tokens m (treasury env.deployment m) - p.amount) ∨
      (∃ w to t, e = .withdraw w to t ∧ w.mint = m ∧ to.owner = s.creator ∧
        ConfirmedBy env s.cfg s.creator hist ∧
        z.tokens m (treasury env.deployment m) =
          s.tokens m (treasury env.deployment m) - w.amount) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        beneficiaries env.deployment e ≠ [] ∧
        (∀ b ∈ beneficiaries env.deployment e, b = s.creator) ∧
        ConfirmedBy env s.cfg s.creator hist)
```
New:
```lean
def treasury_debit_classified : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address} {i : Nat},
    Reach env hist s → Step env s e z →
    z.tokens m (holding env.deployment i m) < s.tokens m (holding env.deployment i m) →
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧ p.input = m ∧
        holding env.deployment p.sleeve m = holding env.deployment i m ∧
        signer = s.cfg.agent ∧ ApprovedBy env s.cfg p hist ∧
        z.tokens m (holding env.deployment i m) =
          s.tokens m (holding env.deployment i m) - p.amount) ∨
      (∃ w to t, e = .withdraw w to t ∧ w.mint = m ∧
        treasury env.deployment m = holding env.deployment i m ∧ to.owner = s.creator ∧
        ConfirmedBy env s.cfg s.creator hist ∧
        z.tokens m (holding env.deployment i m) =
          s.tokens m (holding env.deployment i m) - w.amount) ∨
      (∃ p, e = .executeMove p ∧ p.isMove = true ∧ p.input = m ∧
        holding env.deployment p.sleeve m = holding env.deployment i m ∧
        p.sleeve < s.cfg.count ∧ p.toSleeve < s.cfg.count ∧ ApprovedBy env s.cfg p hist ∧
        z.tokens m (holding env.deployment i m) =
          s.tokens m (holding env.deployment i m) - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        beneficiaries env.deployment e ≠ [] ∧
        (∀ b ∈ beneficiaries env.deployment e, b = s.creator) ∧
        ConfirmedBy env s.cfg s.creator hist)
```
Branch before `dfa92fa` (`177aa83`): as New, with one more case before the
sweep case:
```lean
      (∃ p a n, e = .finishSwap p a (holding env.deployment i m) n ∧ p.output = m ∧
        a.output ≠ holding env.deployment i m ∧ ApprovedBy env s.cfg p hist) ∨
```

#### `custody_lamport_debit_classified` (`formal/Vault/AgentBounds.lean`)

Old:
```lean
def custody_lamport_debit_classified : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {k : Address},
    Reach env hist s → Step env s e z →
    k ∈ custodyLamports env.deployment → OutsideFunded env.deployment e →
    z.lamports k < s.lamports k →
      (e.passkeySigned = true ∧
        ((∃ o t, e = .walletOpen o t ∧ k = o.signer) ∨
         (∃ w to t, e = .withdraw w to t ∧ to.owner = s.creator ∧
           ConfirmedBy env s.cfg s.creator hist))) ∨
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧
        signer = s.cfg.agent ∧ ApprovedBy env s.cfg p hist ∧
        p.input = env.deployment.nativeMint ∧ k = env.deployment.wrapped ∧
        z.lamports k = s.lamports k - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ (∃ kind w, e = .stray kind w) ∨ ∃ w a b, e = .sweepSol w a b) ∧
        beneficiaries env.deployment e ≠ [] ∧
        (∀ b ∈ beneficiaries env.deployment e, b = s.creator) ∧
        ConfirmedBy env s.cfg s.creator hist) ∨
      (((∃ p a route n, e = .finishSwap p a route n) ∨ (∃ a b n, e = .wrap a b n) ∨
          ∃ a b n, e = .sweepIn a b n) ∧
        ∀ mv ∈ moves env.deployment e, mv.dst = env.deployment.wrapped)
```
New:
```lean
def custody_lamport_debit_classified : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {k : Address},
    Reach env hist s → Step env s e z →
    k ∈ custodyLamports env.deployment s.cfg.count → OutsideFunded env.deployment s.cfg.count e →
    z.lamports k < s.lamports k →
      (e.passkeySigned = true ∧
        ((∃ o t, e = .walletOpen o t ∧ k = o.signer) ∨
         (∃ w to t, e = .withdraw w to t ∧ to.owner = s.creator ∧
           ConfirmedBy env s.cfg s.creator hist))) ∨
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧
        signer = s.cfg.agent ∧ ApprovedBy env s.cfg p hist ∧
        p.input = env.deployment.nativeMint ∧ k = env.deployment.wrappedAt p.sleeve ∧
        z.lamports k = s.lamports k - p.amount) ∨
      (∃ p, e = .executeMove p ∧ p.isMove = true ∧ ApprovedBy env s.cfg p hist ∧
        p.input = env.deployment.nativeMint ∧ k = env.deployment.wrappedAt p.sleeve ∧
        p.toSleeve < s.cfg.count ∧ z.lamports k = s.lamports k - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ (∃ kind w, e = .stray kind w) ∨ ∃ w a b i, e = .sweepSol w a b i) ∧
        beneficiaries env.deployment e ≠ [] ∧
        (∀ b ∈ beneficiaries env.deployment e, b = s.creator) ∧
        ConfirmedBy env s.cfg s.creator hist) ∨
      (∃ p a route n, e = .finishSwap p a route n ∧ ApprovedBy env s.cfg p hist ∧
        p.sleeve < s.cfg.count ∧ (∀ j, k ≠ env.deployment.wrappedAt j) ∧
        ∀ mv ∈ moves env.deployment e, mv.dst = env.deployment.wrappedAt p.sleeve) ∨
      (((∃ a b n, e = .wrap a b n) ∨ ∃ a b n, e = .sweepIn a b n) ∧
        ∀ mv ∈ moves env.deployment e, ∃ j, j < s.cfg.count ∧ mv.dst = env.deployment.wrappedAt j)
```
Branch before `dfa92fa` (`177aa83`): as New, with the last two cases as one:
```lean
      (((∃ p a route n, e = .finishSwap p a route n) ∨ (∃ a b n, e = .wrap a b n) ∨
          ∃ a b n, e = .sweepIn a b n) ∧
        ∀ mv ∈ moves env.deployment e, ∃ j, j < s.cfg.count ∧ mv.dst = env.deployment.wrappedAt j)
```

#### `agent_only_segment` (`formal/Vault/AgentBounds.lean`)

Old:
```lean
def agent_only_segment : Prop :=
  ∀ {env : Env} {hist seg : List Event} {s₀ z : State},
    Reach env hist s₀ → Run (Step env) s₀ seg z →
    (∀ e ∈ seg, e.agentOrAnyone = true) →
      (z.cfg = s₀.cfg ∧ z.creator = s₀.creator ∧ z.destinations = s₀.destinations ∧
        z.listed = s₀.listed ∧ z.counter = s₀.counter ∧ z.opened = s₀.opened ∧
        z.confirmed = s₀.confirmed ∧ z.locked = s₀.locked ∧ z.exitTo = s₀.exitTo) ∧
      (∀ signer p a following to, Event.beginSwap signer p a following to ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p a route n, Event.finishSwap p a route n ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (seg.filterMap Event.begun).length ≤ 1 ∧
      (seg.filterMap Event.executed).length ≤ 1 ∧
      (s₀.exitTo = none → ∀ e ∈ seg, beneficiaries env.deployment e ≠ [] →
        ∃ kind w, e = .stray kind w)
```
New:
```lean
def agent_only_segment : Prop :=
  ∀ {env : Env} {hist seg : List Event} {s₀ z : State},
    Reach env hist s₀ → Run (Step env) s₀ seg z →
    (∀ e ∈ seg, e.agentOrAnyone = true) →
      (z.cfg = s₀.cfg ∧ z.creator = s₀.creator ∧ z.destinations = s₀.destinations ∧
        z.listed = s₀.listed ∧ z.counter = s₀.counter ∧ z.opened = s₀.opened ∧
        z.confirmed = s₀.confirmed ∧ z.locked = s₀.locked ∧ z.exitTo = s₀.exitTo) ∧
      (∀ signer p a following to, Event.beginSwap signer p a following to ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p a route n, Event.finishSwap p a route n ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p, Event.executeMove p ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (seg.filterMap Event.begun).length ≤ 1 ∧
      (seg.filterMap Event.executed).length ≤ 1 ∧
      (s₀.exitTo = none → ∀ e ∈ seg, beneficiaries env.deployment e ≠ [] →
        ∃ kind w, e = .stray kind w)
```

#### `exit_sweeps_unsigned` (`formal/Vault/Lockdown.lean`)

Old:
```lean
def exit_sweeps_unsigned : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {x : Address} (now : Int),
    Reach env hist s → s.exitTo = some x →
    (∀ w : Sweep, w.wallet = x → w.authority = env.deployment.sleeve →
      w.owner = env.deployment.sleeve → tokenTarget env.deployment w →
      balancesOK env.deployment s (.sweep w) → env.runtimeOK now s (.sweep w) →
      Step env.unsignedWorld s (.sweep w) (after env.deployment now s (.sweep w))) ∧
    (∀ held excess : Nat, balancesOK env.deployment s (.sweepSol x held excess) →
      env.runtimeOK now s (.sweepSol x held excess) →
      Step env.unsignedWorld s (.sweepSol x held excess)
        (after env.deployment now s (.sweepSol x held excess)))
```
New:
```lean
def exit_sweeps_unsigned : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {x : Address} (now : Int),
    Reach env hist s → s.exitTo = some x →
    (∀ w : Sweep, w.wallet = x → w.sleeve < s.cfg.count →
      w.authority = env.deployment.sleeveAt w.sleeve →
      w.owner = env.deployment.sleeveAt w.sleeve → tokenTarget env.deployment w →
      balancesOK env.deployment s (.sweep w) → env.runtimeOK now s (.sweep w) →
      Step env.unsignedWorld s (.sweep w) (after env.deployment now s (.sweep w))) ∧
    (∀ held excess i : Nat, i < s.cfg.count →
      balancesOK env.deployment s (.sweepSol x held excess i) →
      env.runtimeOK now s (.sweepSol x held excess i) →
      Step env.unsignedWorld s (.sweepSol x held excess i)
        (after env.deployment now s (.sweepSol x held excess i)))
```

#### `program_wrap_scope` (`formal-extracted/Proofs/Blueprint.lean`)

Old:
```lean
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {e : Vault.Event} {a b : Spec.Address} {n : Nat},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s e v' W W1 →
            (e = .wrap a b n ∨ e = .sweepIn a b n) →
              s.opened ∧ ∀ k, VS k → (W1.lam k : Int) = W.lam k + Spec.net (· == addr k)
                [⟨if e = .wrap a b n then env.deployment.sleeve else env.deployment.intake,
                  env.deployment.wrapped, n⟩]
```
New:
```lean
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {e : Vault.Event} {a b : Spec.Address} {n : Nat},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s e v' W W1 →
            (e = .wrap a b n ∨ e = .sweepIn a b n) →
              s.opened ∧ ∃ i, i < s.cfg.count ∧ ∀ k, VS k → (W1.lam k : Int) = W.lam k +
                Spec.net (· == addr k)
                [⟨if e = .wrap a b n then env.deployment.sleeveAt i else env.deployment.intake,
                  env.deployment.wrappedAt i, n⟩]
```

### Second round (owner's go-ahead after the six stages)

Results and commands are above ("Second round at `38859b6`").

- `treasury_debit_classified` not tightened: not provable as stated, nothing
  loosened. Missing: a fact that a finished swap's route source is never a
  vault sleeve account. The program does not check it (`finish_swap`,
  `src/ix/swap.rs`, never sees the route's source; `trade::check_finish`
  and `trade::finish` check only the two snapshot accounts and their
  balances); the token program's owner-signature rule is what protects the
  other sleeves. Making it provable means adding that fact to the model's
  finish guard as an assumption about the token program, and a matching
  assumption in `formal-extracted`: an owner decision, not taken then
  (the owner later chose to add it, `dfa92fa`).
- SBF target check and 14 mutation checks passed; local validator run with
  moves and treasury withdrawals added and passing; `execute_move` measured;
  page browser and phone suites passing (phone test fixed, the fault was
  also on `main`).
- Not run: canister suite (download), suite fork run (mainnet and Jupiter).

### Decided after the second round

- Whether to add "a swap route's source is not a vault account" to the
  model as a token-program assumption: the owner chose to add it
  (`dfa92fa`). It is stated as `RouteOutsideSleeves` (the route's source is
  no sleeve's account for the swap's output mint) in the model's finish
  guard and as `Exec.finishSwap`'s `hsleeves` in `formal-extracted`; it is
  assumed, not proved. The vault account, intake and sleeve authorities are
  not excluded (excluding them would falsify `swap_output_from_custody`).
  Results above ("Route-source assumption").

### Open

- Stage 4 assumptions for the owner: `Keys` now also maps the program's USDC
  mint to the model's; `Exec.executeMove` assumes its two sleeve token
  accounts are different accounts (`Chain` is not assumed injective) and
  that the move's transfer withholds no fee (reserve assets only).
- `scripts/expected-build.json` refreshed at `2313096` with
  `node scripts/reviewer-demo.mjs --record-build --skip-extracted`: verified
  build, `vault.so` 97,176 bytes; the demo's opening, closing, changed
  invitation and cited-theorem rows passed (the extraction row was run
  separately: `scripts/check-extracted.sh` exit 0, 26 claims, 851 theorems).

### Stage 7: the owner's decisions

What the owner decided: the treasury never trades, blocked in the program and
not only in the tools; moves between sleeves stay uncapped and each needs the
passkey; sleeves come with default names that the owner can change.

- **Program (`b184065`).** `check_swap` refuses a swap whose sleeve is 0
  (`InvalidInstruction`). It is the only place a swap's sleeve is chosen, so
  nothing in the treasury can be approved, begun or finished either. The
  opening refuses a treasury with caps, tokens or an expandable list
  (`is_treasury`, `BadConfig`). What only a trading treasury needed is gone:
  `withdraw` no longer touches positions. `vault.so` 96,824 bytes (97,176
  before); same account layout, same wire formats.
- **Consequences.** Opening money lands in the treasury, so a first trade needs
  one approved move first. A token bought in a trading sleeve leaves it only by
  a sale or by closing the vault.
- **Names (`43a33cf`).** A name is a label in an approval link
  (`names=1:Meme`), never on chain. The approval page shows the default and the
  number first and the name after it in quotes, says that names are not
  checked, leaves names out of the sentence the passkey signs, and refuses a
  name that starts with "Treasury" or "Sleeve", repeats another, or holds
  anything but letters, digits, single spaces, `-` and `_`.
- **Client, kit, plugin (`b184065`).** The kit's token and cap options
  describe the first trading sleeve; a setup has one unless asked for more. The
  Hermes plugin has a tool for proposing a move and trades in the sleeve asked
  for, 1 by default.
- **Proofs (`b843dc9`).** `formal` certifies 51 claims (49 before),
  `formal-extracted` 29 (26 before) over 860 theorems (851 before). No claim
  was removed. Every changed statement is below; none is weaker, and the five
  that only changed their example did so because the old examples traded, or
  listed tokens, in the treasury.

Checks, and what was not run, are above ("The treasury never
trades").

#### Claim statements changed in stage 7 (`1ef13db` to `b843dc9`)

##### `tokens_leave_only_approved` (`formal/Vault/Moves.lean`)

Stronger. The swap case is now one event, an approved begin, and says that the
swap is not in the treasury; a finish is no longer listed because it never
lowers a sleeve's balance.

Old:
```lean
def tokens_leave_only_approved : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address} {i : Nat},
    Reach env hist s → Step env s e z →
    z.tokens m (holding env.deployment i m) < s.tokens m (holding env.deployment i m) →
      (∃ p, e = .executeMove p ∧ ApprovedBy env s.cfg p hist ∧ p.input = m ∧
        p.toSleeve < s.cfg.count ∧
        z.tokens m (holding env.deployment p.toSleeve m) =
          s.tokens m (holding env.deployment p.toSleeve m) + p.amount) ∨
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧ p.sleeve ≠ 0 ∧
        ApprovedBy env s.cfg p hist) ∨
      (∃ w to t, e = .withdraw w to t ∧ e.passkeySigned = true ∧
        treasury env.deployment m = holding env.deployment i m ∧
        to.owner = s.creator ∧ ConfirmedBy env s.cfg s.creator hist) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        ∀ b ∈ beneficiaries env.deployment e, b = s.creator)
```

New:
```lean
def tokens_leave_only_approved : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address} {i : Nat},
    Reach env hist s → Step env s e z →
    z.tokens m (holding env.deployment i m) < s.tokens m (holding env.deployment i m) →
      (∃ p, e = .executeMove p ∧ ApprovedBy env s.cfg p hist ∧ p.input = m ∧
        p.toSleeve < s.cfg.count ∧
        z.tokens m (holding env.deployment p.toSleeve m) =
          s.tokens m (holding env.deployment p.toSleeve m) + p.amount) ∨
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧ p.sleeve ≠ 0 ∧
        ApprovedBy env s.cfg p hist) ∨
      (∃ w to t, e = .withdraw w to t ∧ e.passkeySigned = true ∧
        treasury env.deployment m = holding env.deployment i m ∧
        to.owner = s.creator ∧ ConfirmedBy env s.cfg s.creator hist) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        ∀ b ∈ beneficiaries env.deployment e, b = s.creator)
```

##### `positive_reachability` (`formal/Blueprint.lean`)

A concrete trace. The old one traded in the treasury, which can no longer
happen; the new one moves money to sleeve 1, trades there and withdraws
wrapped SOL from the treasury.

Old:
```lean
  positive_reachability :
    ∃ z,
      Vault.Reach Vault.Example.env Vault.Example.events.reverse z ∧
        List.flatMap Vault.Event.tags Vault.Example.events = [29, 1, 3, 30, 1, 3, 4, 5, 7, 26] ∧
          z.confirmed = true ∧
            z.exitTo = some 11 ∧
            z.counter = 4 ∧
            z.seq = 2 ∧
            z.tokens 8 5 = 51199980 ∧ z.tokens 8 201 = 999000 ∧
            z.tokens 12 322 = 65 ∧ z.tokens 8 15 = 20 ∧ z.lamports 11 = 0 ∧ z.lamports 5 = 51999980
```

New:
```lean
  positive_reachability :
    ∃ z,
      Vault.Reach Vault.Example.env Vault.Example.events.reverse z ∧
        List.flatMap Vault.Event.tags Vault.Example.events = [29, 1, 3, 30, 1, 3, 4, 5, 7, 26] ∧
          z.confirmed = true ∧
            z.exitTo = some 11 ∧
            z.counter = 4 ∧
            z.seq = 2 ∧
            z.tokens 8 5 = 51199980 ∧ z.tokens 8 201 = 999000 ∧
            z.tokens 12 322 = 65 ∧ z.tokens 8 15 = 20 ∧ z.lamports 11 = 0 ∧ z.lamports 5 = 51999980
```

##### `overdraw_rejected` (`formal/Blueprint.lean`)

The same rule on the new trace: the bound is the treasury's balance just
before the withdrawal, now wrapped SOL.

Old:
```lean
  overdraw_rejected :
    ∀ (amount : Nat),
      51200000 < amount →
        ∀ (sig : Vault.Signatures) (to : Vault.Payee) (t : Vault.Ticket) (z : Vault.State),
          ¬Vault.Step
            { Vault.Example.env with signed := sig }
            Vault.Example.settled
            (Vault.Event.withdraw
            { Vault.Example.request with amount }
            to t)
            z
  -- What the agent key can do alone, and two traces that mark the model's limits.
  -- Each proposition is the `Vault.Claim` definition of the same name in Vault/AgentBounds.lean.
  passkey_events_signed : Vault.Claim.passkey_events_signed
  passkey_events_need_signature : Vault.Claim.passkey_events_need_signature
  unsigned_step_keeps_routing : Vault.Claim.unsigned_step_keeps_routing
  agent_key_distinct : Vault.Claim.agent_key_distinct
  begun_proposals_unique : Vault.Claim.begun_proposals_unique
  begins_bounded_by_approvals : Vault.Claim.begins_bounded_by_approvals
  begin_within_window : Vault.Claim.begin_within_window
  swap_round_trip : Vault.Claim.swap_round_trip
  treasury_debit_classified : Vault.Claim.treasury_debit_classified
  custody_lamport_debit_classified : Vault.Claim.custody_lamport_debit_classified
  agent_only_segment : Vault.Claim.agent_only_segment
  deposit_source_unchecked : Vault.Claim.deposit_source_unchecked
  swap_output_from_custody : Vault.Claim.swap_output_from_custody
  -- Each proposition is the `Vault.Claim` definition of the same name in Vault/Lockdown.lean.
  lock_effective : Vault.Claim.lock_effective
  lock_permanent : Vault.Claim.lock_permanent
  lock_keeps_exits_open : Vault.Claim.lock_keeps_exits_open
  exit_effective : Vault.Claim.exit_effective
  exit_pays_target : Vault.Claim.exit_pays_target
  close_always_available : Vault.Claim.close_always_available
  close_waits_for_open_swap : Vault.Claim.close_waits_for_open_swap
  exit_sweeps_unsigned : Vault.Claim.exit_sweeps_unsigned
  -- Moves between sleeves. Each proposition is the `Vault.Claim` definition of the
  -- same name in Vault/Moves.lean.
  move_authorized : Vault.Claim.move_authorized
  moves_once : Vault.Claim.moves_once
  move_effect : Vault.Claim.move_effect
  tokens_leave_only_approved : Vault.Claim.tokens_leave_only_approved
  treasury_never_trades : Vault.Claim.treasury_never_trades
  treasury_spent_by_owner : Vault.Claim.treasury_spent_by_owner
  agent_cannot_move : Vault.Claim.agent_cannot_move
  move_reachable : Vault.Claim.move_reachable
```

New:
```lean
  overdraw_rejected :
    ∀ (amount : Nat),
      51200000 < amount →
        ∀ (sig : Vault.Signatures) (to : Vault.Payee) (t : Vault.Ticket) (z : Vault.State),
          ¬Vault.Step
            { Vault.Example.env with signed := sig }
            Vault.Example.settled
            (Vault.Event.withdraw
            { Vault.Example.request with amount }
            to t)
            z
  -- What the agent key can do alone, and two traces that mark the model's limits.
  -- Each proposition is the `Vault.Claim` definition of the same name in Vault/AgentBounds.lean.
  passkey_events_signed : Vault.Claim.passkey_events_signed
  passkey_events_need_signature : Vault.Claim.passkey_events_need_signature
  unsigned_step_keeps_routing : Vault.Claim.unsigned_step_keeps_routing
  agent_key_distinct : Vault.Claim.agent_key_distinct
  begun_proposals_unique : Vault.Claim.begun_proposals_unique
  begins_bounded_by_approvals : Vault.Claim.begins_bounded_by_approvals
  begin_within_window : Vault.Claim.begin_within_window
  swap_round_trip : Vault.Claim.swap_round_trip
  treasury_debit_classified : Vault.Claim.treasury_debit_classified
  custody_lamport_debit_classified : Vault.Claim.custody_lamport_debit_classified
  agent_only_segment : Vault.Claim.agent_only_segment
  deposit_source_unchecked : Vault.Claim.deposit_source_unchecked
  swap_output_from_custody : Vault.Claim.swap_output_from_custody
  -- Each proposition is the `Vault.Claim` definition of the same name in Vault/Lockdown.lean.
  lock_effective : Vault.Claim.lock_effective
  lock_permanent : Vault.Claim.lock_permanent
  lock_keeps_exits_open : Vault.Claim.lock_keeps_exits_open
  exit_effective : Vault.Claim.exit_effective
  exit_pays_target : Vault.Claim.exit_pays_target
  close_always_available : Vault.Claim.close_always_available
  close_waits_for_open_swap : Vault.Claim.close_waits_for_open_swap
  exit_sweeps_unsigned : Vault.Claim.exit_sweeps_unsigned
  -- Moves between sleeves. Each proposition is the `Vault.Claim` definition of the
  -- same name in Vault/Moves.lean.
  move_authorized : Vault.Claim.move_authorized
  moves_once : Vault.Claim.moves_once
  move_effect : Vault.Claim.move_effect
  tokens_leave_only_approved : Vault.Claim.tokens_leave_only_approved
  treasury_never_trades : Vault.Claim.treasury_never_trades
  treasury_spent_by_owner : Vault.Claim.treasury_spent_by_owner
  agent_cannot_move : Vault.Claim.agent_cannot_move
  move_reachable : Vault.Claim.move_reachable
```

##### `wallet_enrollment_reachable` (`formal/Blueprint.lean`)

The token is added to sleeve 1, since the treasury has no list; it also says
that the treasury's list stays empty.

Old:
```lean
  wallet_enrollment_reachable :
    ∃ (world : Vault.Env) (o : Vault.Opening) (z : Vault.State),
      Vault.Reach world [.close o.signer, .enroll 1 13 Vault.Example.t1, .walletOpen o Vault.Example.t0] z ∧
      z.destinations = [o.signer] ∧ z.exitTo = some o.signer ∧ z.listed 0 = [] ∧ z.listed 1 = [12,13] ∧ z.counter = 2
```

New:
```lean
  wallet_enrollment_reachable :
    ∃ (world : Vault.Env) (o : Vault.Opening) (z : Vault.State),
      Vault.Reach world [.close o.signer, .enroll 1 13 Vault.Example.t1, .walletOpen o Vault.Example.t0] z ∧
      z.destinations = [o.signer] ∧ z.exitTo = some o.signer ∧ z.listed 0 = [] ∧ z.listed 1 = [12,13] ∧ z.counter = 2
```

##### `swap_output_from_custody` (`formal/Vault/AgentBounds.lean`)

A model limit shown by a trace. The same trace in sleeve 1.

Old:
```lean
def swap_output_from_custody : Prop :=
  ∃ z, Reach SelfFunded.world
      [.finishSwap SelfFunded.sale ⟨2, 322, 201⟩ 101 1000,
       .beginSwap 9 SelfFunded.sale ⟨2, 322, 201⟩ (some (5, ⟨2, 322, 201⟩)) ⟨16, 9, {}⟩,
       .approve SelfFunded.sale Example.t1, .record 9 SelfFunded.sale,
       .deposit 99 101 1000 8 1000, .deposit 99 322 0 12 50,
       .walletOpen Example.opening Example.t0] z ∧
    Example.deployment.sleeveAt 1 = 101 ∧ Example.deployment.wrappedAt 1 = 201 ∧
    z.tokens 12 322 = 0 ∧ z.tokens 12 16 = 50 ∧
    z.lamports 101 = 0 ∧ z.lamports 201 = 1000 ∧ z.tokens 8 201 = 1000
```

New:
```lean
def swap_output_from_custody : Prop :=
  ∃ z, Reach SelfFunded.world
      [.finishSwap SelfFunded.sale ⟨2, 322, 201⟩ 101 1000,
       .beginSwap 9 SelfFunded.sale ⟨2, 322, 201⟩ (some (5, ⟨2, 322, 201⟩)) ⟨16, 9, {}⟩,
       .approve SelfFunded.sale Example.t1, .record 9 SelfFunded.sale,
       .deposit 99 101 1000 8 1000, .deposit 99 322 0 12 50,
       .walletOpen Example.opening Example.t0] z ∧
    Example.deployment.sleeveAt 1 = 101 ∧ Example.deployment.wrappedAt 1 = 201 ∧
    z.tokens 12 322 = 0 ∧ z.tokens 12 16 = 50 ∧
    z.lamports 101 = 0 ∧ z.lamports 201 = 1000 ∧ z.tokens 8 201 = 1000
```

##### `move_reachable` (`formal/Vault/Moves.lean`)

The same trace and numbers, read from the shared example instead of a
separate two-sleeve one.

Old:
```lean
def move_reachable : Prop :=
  ∃ z, Reach Example.env
      [.executeMove Example.move, .approve Example.move Example.t1,
       .record 9 Example.move, .walletOpen Example.opening Example.t0] z ∧
    Example.deployment.wrappedAt 0 = 5 ∧ Example.deployment.wrappedAt 1 = 201 ∧
    z.tokens 8 5 = 51200000 ∧ z.tokens 8 201 = 1000000 ∧
    z.lamports 5 = 52000000 ∧ z.lamports 201 = 1000000 ∧ z.slot = .empty
```

New:
```lean
def move_reachable : Prop :=
  ∃ z, Reach Example.env
      [.executeMove Example.move, .approve Example.move Example.t1,
       .record 9 Example.move, .walletOpen Example.opening Example.t0] z ∧
    Example.deployment.wrappedAt 0 = 5 ∧ Example.deployment.wrappedAt 1 = 201 ∧
    z.tokens 8 5 = 51200000 ∧ z.tokens 8 201 = 1000000 ∧
    z.lamports 5 = 52000000 ∧ z.lamports 201 = 1000000 ∧ z.slot = .empty
```

#### New claims in stage 7

##### `treasury_never_trades` (`formal/Vault/Moves.lean`)

```lean
def treasury_never_trades : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s →
    s.listed 0 = [] ∧
    (∀ m t, Event.enroll 0 m t ∉ hist) ∧
    (∀ p, (s.slot = .pending p ∨ ∃ tm, s.slot = .approved p tm) → p.isMove = false → p.sleeve ≠ 0) ∧
    (∀ signer p, Event.record signer p ∈ hist → p.isMove = false → p.sleeve ≠ 0) ∧
    (∀ p t, Event.approve p t ∈ hist → p.isMove = false → p.sleeve ≠ 0) ∧
    (∀ signer p a following to, Event.beginSwap signer p a following to ∈ hist → p.sleeve ≠ 0) ∧
    (∀ p a route n, Event.finishSwap p a route n ∈ hist → p.sleeve ≠ 0)
```

##### `treasury_spent_by_owner` (`formal/Vault/Moves.lean`)

```lean
def treasury_spent_by_owner : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address},
    Reach env hist s → Step env s e z →
    (∀ j, j ≠ 0 → holding env.deployment j m ≠ treasury env.deployment m) →
    z.tokens m (treasury env.deployment m) < s.tokens m (treasury env.deployment m) →
      (∃ w to t, e = .withdraw w to t ∧ e.passkeySigned = true ∧ w.mint = m ∧ to.owner = s.creator ∧
        z.tokens m (treasury env.deployment m) = s.tokens m (treasury env.deployment m) - w.amount) ∨
      (∃ p, e = .executeMove p ∧ p.sleeve = 0 ∧ p.input = m ∧ p.toSleeve < s.cfg.count ∧
        ApprovedBy env s.cfg p hist ∧
        z.tokens m (treasury env.deployment m) = s.tokens m (treasury env.deployment m) - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        ∀ b ∈ beneficiaries env.deployment e, b = s.creator)
```

##### `record_refuses_treasury_swap` (`formal-extracted/Proofs/Blueprint.lean`)

```lean
  record_refuses_treasury_swap :
    ∀ (v : state.Vault) (now : I64) (t : proposal.Terms),
      t.sleeve = 0#u8 → t.kind ≠ 3#u8 →
        proposal.record v now t = ok (.Err .InvalidInstruction, v)
```

##### `program_treasury_never_trades` (`formal-extracted/Proofs/Blueprint.lean`)

```lean
  program_treasury_never_trades :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W : Bal} {hist : List Vault.Event} {v : state.Vault} {s : Vault.State},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          listedOf v 0 = [] ∧
            (v.proposal.state = 1#u8 ∨ v.proposal.state = 2#u8 → v.proposal.kind ≠ 3#u8 →
              v.proposal.sleeve ≠ 0#u8) ∧
            (∀ m t, Vault.Event.enroll 0 m t ∉ hist) ∧
            (∀ signer p, Vault.Event.record signer p ∈ hist → p.isMove = false → p.sleeve ≠ 0) ∧
            (∀ p t, Vault.Event.approve p t ∈ hist → p.isMove = false → p.sleeve ≠ 0) ∧
            (∀ signer p a following payee,
              Vault.Event.beginSwap signer p a following payee ∈ hist → p.sleeve ≠ 0) ∧
            (∀ p a route n, Vault.Event.finishSwap p a route n ∈ hist → p.sleeve ≠ 0)
```

##### `program_treasury_spent_by_owner` (`formal-extracted/Proofs/Blueprint.lean`)

```lean
  program_treasury_spent_by_owner :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {e : Vault.Event} {m : Spec.Address},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s e v' W W1 →
            let treasury := Vault.treasury env.deployment m
            let z := Vault.after env.deployment now s e
            (∀ j, j ≠ 0 → Vault.holding env.deployment j m ≠ treasury) →
              z.tokens m treasury < s.tokens m treasury →
                (∃ w payee t, e = .withdraw w payee t ∧ e.passkeySigned = true ∧ w.mint = m ∧
                  payee.owner = addr v.creator_wallet ∧
                  z.tokens m treasury = s.tokens m treasury - w.amount) ∨
                (∃ p, e = .executeMove p ∧ p.sleeve = 0 ∧ p.input = m ∧
                  p.toSleeve < v.sleeve_count.val ∧ Vault.ApprovedBy env s.cfg p hist ∧
                  z.tokens m treasury = s.tokens m treasury - p.amount) ∨
                (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
                  ∀ b ∈ Vault.beneficiaries env.deployment e, b = addr v.creator_wallet)
```

### Stage 8: sale lists (`vault/sale-list`, not merged)

One passkey approval can cover up to eight sales. Design and reasons:
[SLEEVES.md](SLEEVES.md#sale-lists). The branch sits on top of the
treasury branch and nothing in that branch depends on it.

- **Program.** Three instructions (`record_sales` 31, `approve_sales` 32,
  `load_sale` 33) and one message kind (15). `core/src/sales.rs` has the rules,
  `src/ix/sales.rs` the handlers. The account grows from 5,593 to 6,300 bytes,
  so accounts of the size before are refused. A sleeve's 24-hour sell limit is
  now the larger of its 24-hour cap and eight per-trade caps. Everything that
  moves money is unchanged: a listed sale runs through the same `begin_swap`
  and `finish_swap`.
- **Page, client, kit.** The approval page shows a list's total minimum first,
  then every sale. The Hermes plugin here has no tool for lists.
- **Proofs.** `formal` certifies 55 claims (51 before), `formal-extracted` 32
  (29 before) over 930 theorems (860 before). No assumption was added, no claim
  was removed. New in `formal`: `sales_only_sell`, `loaded_sale_authorized`,
  `sales_loaded_once`, `sale_list_reachable`; in `formal-extracted`:
  `program_sales_only_sell`, `program_loaded_sale_authorized`,
  `program_sales_loaded_once`.

Checks, and what was not run, are above ("Sale lists").

#### Claim statements changed in stage 8

`ApprovedBy`, which many claims use, now means "the passkey signed this
proposal, with exactly its terms, alone or as one entry of a signed list".
That widens these without changing their text: `begin_authorized`,
`swap_authorized`, `treasury_debit_classified`,
`custody_lamport_debit_classified`, `tokens_leave_only_approved`,
`treasury_spent_by_owner` and their extracted counterparts. Old and new
meaning:

```lean
-- old
def ApprovedBy (env : Env) (cfg : Config) (p : Proposal) (hist : List Event) :=
  ∃ t, Event.approve p t ∈ hist ∧ env.signed cfg.credential
    ⟨cfg.network, env.deployment.program, env.deployment.vault, 2, t, .approve p⟩
-- new
def ApprovedAlone (env : Env) (cfg : Config) (p : Proposal) (t : Ticket) (hist : List Event) : Prop :=
  Event.approve p t ∈ hist ∧ env.signed cfg.credential
    ⟨cfg.network, env.deployment.program, env.deployment.vault, 2, t, .approve p⟩
def ApprovedInList (env : Env) (cfg : Config) (p : Proposal) (t : Ticket) (hist : List Event) : Prop :=
  ∃ ps, p ∈ ps ∧ Event.approveSales ps t ∈ hist ∧ env.signed cfg.credential
    ⟨cfg.network, env.deployment.program, env.deployment.vault, 15, t, .approveSales ps⟩
def ApprovedBy (env : Env) (cfg : Config) (p : Proposal) (hist : List Event) : Prop :=
  ∃ t, ApprovedAlone env cfg p t hist ∨ ApprovedInList env cfg p t hist
```

`program_move_authorized` changed as `move_authorized` below. The events of a
list count as trades (`Trades`), so `final_flags` also says that none of them
happens on a locked or closing vault.

##### `begins_bounded_by_approvals` (`formal/Vault/AgentBounds.lean`)

Reworded, because one signature can now approve several swaps. `Event.approvals` lists the sequence numbers an event approves: one for a signed proposal, up to eight for a signed list.

Old:
```lean
def begins_bounded_by_approvals : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s →
    (hist.filterMap Event.begun).length ≤ (hist.filterMap Event.approval).length
```

New:
```lean
def begins_bounded_by_approvals : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s →
    (hist.filterMap Event.begun).length ≤ (hist.flatMap Event.approvals).length
```

##### `begin_within_window` (`formal/Vault/AgentBounds.lean`)

The approval may be of the proposal alone or of a list that holds it. The time bound is unchanged, and a listed sale is held to the time its list was approved.

Old:
```lean
def begin_within_window : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {signer : Address} {p : Proposal}
    {a : SwapAccounts} {following : Option (Nat × SwapAccounts)} {to : Payee} {z : State},
    Reach env hist s → Step env s (.beginSwap signer p a following to) z →
      ∃ now t, env.runtimeOK now s (.beginSwap signer p a following to) ∧
        Event.approve p t ∈ hist ∧
        env.signed s.cfg.credential
          ⟨s.cfg.network, env.deployment.program, env.deployment.vault, 2, t, .approve p⟩ ∧
        now ≤ p.approveBy + s.cfg.window ∧ now ≤ t.expires + s.cfg.window
```

New:
```lean
def begin_within_window : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {signer : Address} {p : Proposal}
    {a : SwapAccounts} {following : Option (Nat × SwapAccounts)} {to : Payee} {z : State},
    Reach env hist s → Step env s (.beginSwap signer p a following to) z →
      ∃ now t, env.runtimeOK now s (.beginSwap signer p a following to) ∧
        (ApprovedAlone env s.cfg p t hist ∨ ApprovedInList env s.cfg p t hist) ∧
        now ≤ p.approveBy + s.cfg.window ∧ now ≤ t.expires + s.cfg.window
```

##### `agent_only_segment` (`formal/Vault/AgentBounds.lean`)

**The one real loosening.** Without a new signature, the agent could begin at most one swap; now it can begin as many as stood approved when the run of events started: one, or up to eight when a signed list stood. `State.approved` is the slot's approved proposal plus the sales left in an approved list.

Old:
```lean
def agent_only_segment : Prop :=
  ∀ {env : Env} {hist seg : List Event} {s₀ z : State},
    Reach env hist s₀ → Run (Step env) s₀ seg z →
    (∀ e ∈ seg, e.agentOrAnyone = true) →
      (z.cfg = s₀.cfg ∧ z.creator = s₀.creator ∧ z.destinations = s₀.destinations ∧
        z.listed = s₀.listed ∧ z.counter = s₀.counter ∧ z.opened = s₀.opened ∧
        z.confirmed = s₀.confirmed ∧ z.locked = s₀.locked ∧ z.exitTo = s₀.exitTo) ∧
      (∀ signer p a following to, Event.beginSwap signer p a following to ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p a route n, Event.finishSwap p a route n ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p, Event.executeMove p ∈ seg →
        (∃ tm, s₀.slot = .approved p tm) ∧ ApprovedBy env s₀.cfg p hist) ∧
      (seg.filterMap Event.begun).length ≤ 1 ∧
      (seg.filterMap Event.executed).length ≤ 1 ∧
      (s₀.exitTo = none → ∀ e ∈ seg, beneficiaries env.deployment e ≠ [] →
        ∃ kind w, e = .stray kind w)
```

New:
```lean
def agent_only_segment : Prop :=
  ∀ {env : Env} {hist seg : List Event} {s₀ z : State},
    Reach env hist s₀ → Run (Step env) s₀ seg z →
    (∀ e ∈ seg, e.agentOrAnyone = true) →
      (z.cfg = s₀.cfg ∧ z.creator = s₀.creator ∧ z.destinations = s₀.destinations ∧
        z.listed = s₀.listed ∧ z.counter = s₀.counter ∧ z.opened = s₀.opened ∧
        z.confirmed = s₀.confirmed ∧ z.locked = s₀.locked ∧ z.exitTo = s₀.exitTo) ∧
      (∀ signer p a following to, Event.beginSwap signer p a following to ∈ seg →
        p ∈ s₀.approved ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p a route n, Event.finishSwap p a route n ∈ seg →
        p ∈ s₀.approved ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p, Event.executeMove p ∈ seg →
        p ∈ s₀.approved ∧ ApprovedBy env s₀.cfg p hist) ∧
      (seg.filterMap Event.begun).length ≤ s₀.approved.length ∧
      (seg.filterMap Event.executed).length ≤ s₀.approved.length ∧
      s₀.approved.length ≤ 8 ∧
      (s₀.exitTo = none → ∀ e ∈ seg, beneficiaries env.deployment e ≠ [] →
        ∃ kind w, e = .stray kind w)
```

##### `lock_effective` (`formal/Vault/Lockdown.lean`)

Stronger: a locked vault holds no sale list either.

Old:
```lean
def lock_effective : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s → s.locked = true →
    s.slot = .empty ∧ s.swap = none ∧
    ∀ e z, Step env s e z → e.afterLock = true
```

New:
```lean
def lock_effective : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s → s.locked = true →
    s.slot = .empty ∧ s.sales = .empty ∧ s.swap = none ∧
    ∀ e z, Step env s e z → e.afterLock = true
```

##### `exit_effective` (`formal/Vault/Lockdown.lean`)

Stronger: a closing vault holds no sale list either.

Old:
```lean
def exit_effective : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s → s.exitTo ≠ none →
    s.slot = .empty ∧ s.swap = none ∧
    ∀ e z, Step env s e z → e.afterExit = true
```

New:
```lean
def exit_effective : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s → s.exitTo ≠ none →
    s.slot = .empty ∧ s.sales = .empty ∧ s.swap = none ∧
    ∀ e z, Step env s e z → e.afterExit = true
```

##### `move_authorized` (`formal/Vault/Moves.lean`)

Stronger: a move is always approved on its own, never as part of a list.

Old:
```lean
def move_authorized : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {p : Proposal} {z : State},
    Reach env hist s → Step env s (.executeMove p) z →
      ApprovedBy env s.cfg p hist ∧ p.isMove = true ∧ s.locked = false ∧
      s.exitTo = none ∧ s.swap = none ∧ z.slot = .empty
```

New:
```lean
def move_authorized : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {p : Proposal} {z : State},
    Reach env hist s → Step env s (.executeMove p) z →
      (∃ t, ApprovedAlone env s.cfg p t hist) ∧ p.isMove = true ∧ s.locked = false ∧
      s.exitTo = none ∧ s.swap = none ∧ z.slot = .empty
```
