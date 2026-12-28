# What is proved, claim by claim

This is the index for anyone, person or agent, who wants to check what the Lean proofs say about the vault. Each row gives a certified theorem, its meaning in plain words, the code it is about, and the limits that apply. The Lean statement is what counts: if a row says more than its theorem, the row is wrong, so please report it.

Nothing here has been audited by an independent person, and a proof about these rules is not a proof that the deployed program is safe.

## How to check it

| To check | Run from the repository root | Needs |
|---|---|---|
| The hand-written model's theorems, with no placeholder and only Lean's three standard axioms | the commands in [README.md](README.md#verification) | elan, ripgrep |
| The generated Lean matches the Rust, and the extracted theorems hold | `scripts/check-extracted.sh` | Docker |
| Every certified theorem has a row here, and every name in this file and in the [source table](README.md#source-correspondence) exists | `node scripts/check-claims.mjs` | Node |

CI runs all three on every push. The last one checks names, not meaning: whether a row describes its theorem fairly takes reading both.

## Where the statements are

- **Model claims** (first column) are fields of `Blueprint.Claims` in [Blueprint.lean](Blueprint.lean). Some are written out there; the others point to a definition of the same name under `Vault.Claim`.
- **Extracted claims** (starting with `program_`, and a few others) are fields of `Proofs.Blueprint.Claims` in [../formal-extracted/Proofs/Blueprint.lean](../formal-extracted/Proofs/Blueprint.lean). They speak of the rules generated from the Rust in `programs/vault/core`.
- **Code** paths are relative to `programs/vault`, written `file::name`.

**Kind** says how much a theorem adds:

- `run`: holds after any sequence of accepted steps, or of any step taken from a state reached that way. These carry the weight.
- `step`: follows from the rule for a single step. It confirms what the rule says, and is as good as the rule.
- `example`: one concrete run, showing that the claims are not about an impossible case.
- `limit`: shows something the model does *not* rule out.
- `sum`: arithmetic about transfers, used by other claims.

Wherever an extracted claim speaks of balances, it covers only the accounts the proof tracks.

## Limits

Rows cite these by number.

1. **The model is written by hand.** It leaves out some checks and stands for them with `runtimeOK`, which may refuse any step. So "is accepted" always means "if the runtime and the unmodeled checks also accept it". The extracted claims tie the model to the Rust rules, not to the whole program.
2. **The code around the Rust rules is assumed**, not proved: reading accounts, whether the submitting key really signed, deriving addresses, the clock, storing results, and calls to other programs. So are the compilers, Solana and the token programs. The full list is in [the extraction's assumptions](../formal-extracted/README.md#trust-boundary-and-assumptions).
3. **Signatures are taken as given.** SHA-256, the secp256r1 check and the passkey device are outside the proofs, and so is what the page showed the owner before they approved.
4. **A swap's route never pays from a sleeve's own account for the token being bought.** This is assumed (`RouteOutsideSleeves`), because only the vault program can sign for those accounts. The program does not check it.
5. **Addresses are plain numbers in the model.** It does not stop an outside deposit from naming a vault account as its source, so claims about SOL leaving the vault exclude that case.
6. **Nothing is said about value.** Prices, whether a minimum was sensible, and whether a token is worth anything are outside every claim.
7. **Each step has its own time reading.** That the reading is the true time is assumed. A model claim that mentions time gives a reading at which the runtime accepts the step. For steps that need the passkey, the signature had not expired at that reading; in `begin_within_window` it may have, by at most the execution window. The extracted claims name the step's own reading. The rules also refuse a late move or a late sale from a list, but no claim says so. The readings of different steps are not ordered, except in the two claims about 24-hour limits over a vault's life (`net_buys_within_limit`, `net_buys_within_maximum`), which assume that the readings of its trades never go backwards.
8. **Who is paid is the declared owner.** The claims name the owner recorded for the receiving account. That the account really has that owner, and that a sweep's source account is the one named, is checked by the program and assumed here. The claims also do not say which account a swap's input goes to: the approval does not fix it, and the program requires a token account owned by the agent key.
9. **Little promises success.** Most claims say what cannot happen. `close_always_available`, `exit_sweeps_unsigned` and the examples say what the model's rules accept, and even then the unmodeled checks in limit 1 must pass.
10. **A mint's permanent delegate can take tokens without the vault.** This is not modeled. The program refuses to list or trade such a mint, but anyone can still send its tokens to a vault.
11. **The accounts the proof tracks are fixed for a whole run.** The extracted claims do not cover a run in which a token account goes from outside that set to inside it, for example one the agent used for a swap's input and later handed to a sleeve, and that a sweep then empties.

## What is not claimed

**No claim says that a started swap finishes.** The model allows a run that stops after the start, with the input handed to the agent's side. On Solana the program refuses a start unless the finish is the next vault instruction in the same transaction, and a failed finish undoes the whole transaction. Both facts are assumed (`require_finish_next` and transaction rollback); the tests exercise them.

**No claim limits a sale or a loss.** The daily limit counts what buys spend less what sales bring back. The program has no limit on the size, number or price of sales: an approved sale with a bad minimum can bring back far less than its tokens are worth, and one approved buy can use the whole daily limit.

No claim covers, over whole runs, that a position's recorded units and cost match what was really bought. The Rust rules handle this and the tests exercise it. The two claims about 24-hour limits come with no example of a vault life that contains a trade.

For a sleeve opened without a token list, no claim says which tokens it trades. The code that reads accounts checks the mint each time a trade is recorded and started; the tests exercise that, and no proof covers it.

No claim says how much SOL a sweep takes, or that it leaves the vault account its rent.

No example run locks, wraps, cancels, sweeps or uses the passkey exit. For sweeps after an exit, `exit_sweeps_unsigned` shows that the rules accept them if the unmodeled checks pass. For the others, the claims say only what is true if they happen.

## Where money can go

"Opening wallet" is the wallet that signed and funded the opening, and that the passkey confirmed.

| Model claim | Meaning | Kind | Extracted claim | Code | Limits |
|---|---|---|---|---|---|
| `payout_to_confirmed_wallet` | Every withdrawal or sweep names only the opening wallet, or a token account recorded as that wallet's, as the one paid. The input an approved swap hands to the trade executor is not a payout and is not covered here. | run | `program_payout_to_confirmed_wallet` | `core/src/withdraw.rs::withdraw`, `core/src/sweep.rs::check_exit_wallet`, `core/src/sweep.rs::check_stray`, `core/src/payout.rs::check_destination_fields` | 1, 2, 3, 8 |
| `destination_is_opening_wallet` | The only wallet a vault can list as a destination is its opening wallet. | run | `program_destination_is_opening_wallet` | `core/src/opening.rs::activate` | 1, 2, 3 |
| `exit_target` | If an exit has started, it points to the opening wallet. | run | `program_exit_target` | `core/src/exit.rs::check_exit`, `core/src/exit.rs::close_to_source` | 1, 2, 3 |
| `exit_pays_target` | After an exit starts, every payout names that same wallet and the target never changes. | run | | `core/src/sweep.rs::check_exit_wallet` | 1, 2, 3, 8, 9 |
| `withdrawal_authorized` | A withdrawal needs a passkey signature, still in time, over its wallet, token and amount, names the opening wallet as the receiving account's owner, and takes no more than the treasury holds. The signature does not cover the receiving account's address, but the extracted claim says which one it is: the opening wallet's own associated token account for that token. | run | `program_withdrawal_authorized` | `core/src/withdraw.rs::withdraw`, `core/src/account.rs::check_token_address`, `src/ix/transfer.rs::withdraw` | 1, 2, 3, 7, 8 |
| `sleeve_token_debit_classified` | When the balance of a sleeve's own account for a token falls, the step was an approved swap, a withdrawal from the treasury (which needs the passkey: `withdrawal_authorized`), an approved move into a different sleeve, or a sweep to the opening wallet. Other token accounts under a sleeve's authority are not covered. Swaps, withdrawals and moves take exactly their approved amount. Sweeps need no approval. | run | `program_sleeve_token_debit_classified` | `core/src/trade.rs::check_begin`, `core/src/moves.rs::check_execute` | 1, 2, 3, 4, 8, 10 |
| `custody_lamport_debit_classified` | When the SOL of the vault account, the deposit address or a sleeve falls, the step was a swap start, withdrawal, move or sweep as above, a wrap or deposit collection into a sleeve, or the finish of an approved swap that pays into the swapping sleeve. In that last case the model does not rule out that the vault's own SOL was used. Of a sleeve's accounts, this covers the authority and its accounts for wrapped SOL, not the rent held in its other token accounts. | run | | `src/ix/exit.rs::sweep_sol`, `src/ix/housekeeping.rs::wrap_sol`, `src/ix/open.rs::sweep_in`, `src/ix/swap.rs::begin_swap` | 1, 3, 4, 5, 8 |
| `treasury_debits_to_owner_or_sleeve` | The treasury's token balance falls only by a signed withdrawal, an approved move to a trading sleeve, or a sweep to the opening wallet. Anyone may submit the approved move, and sweeps need no passkey. Requires that no other sleeve shares the treasury's account, which is true on Solana. | run | `program_treasury_debits_to_owner_or_sleeve` | `core/src/moves.rs::check_execute`, `core/src/proposal.rs::check_swap`, `src/ix/transfer.rs::withdraw` | 1, 2, 3, 4, 8, 10 |
| `stray_scope` | Sweeping stray tokens takes them only from an account recorded as owned by the deposit address or the vault, and names the opening wallet. No passkey is needed (`passkey_events_signed`). | step | `program_stray_scope` | `core/src/sweep.rs::check_stray`, `core/src/sweep.rs::check_stray_account`, `src/ix/stray.rs::sweep_stray` | 1, 2, 8 |
| `wrap_scope` | Wrapping SOL moves it only from a sleeve to that same sleeve's wrapped-SOL account. | step | `program_wrap_scope` | `src/ix/housekeeping.rs::wrap_sol` | 1, 2 |
| `sweep_in_scope` | Collecting a deposit moves SOL only from the deposit address to the treasury's wrapped-SOL account. The extracted claim says only that it goes to some sleeve's wrapped-SOL account. | step | `program_wrap_scope` | `src/ix/open.rs::sweep_in` | 1, 2 |

## What needs the owner's passkey

| Model claim | Meaning | Kind | Extracted claim | Code | Limits |
|---|---|---|---|---|---|
| `begin_authorized` | A swap starts only from terms the passkey signed, alone or in a sale list, is started by the agent key, and the next vault instruction must be its finish on the same accounts. For the Rust, that check of the next instruction is assumed. | run | `program_begin_authorized` | `core/src/trade.rs::check_begin`, `src/ix/swap.rs::require_finish_next`, `src/ix/proposal.rs::approve`, `src/ix/sales.rs::approve_sales` | 1, 2, 3, 7, 8 |
| `finish_authorized` | A swap finishes only for terms the passkey signed, with exactly the approved input spent and the output account up by at least the approved minimum since the start. It does not say the route paid that minimum: outside deposits in between also count. | run | `program_finish_authorized` | `core/src/trade.rs::check_finish`, `core/src/trade.rs::finish` | 1, 2, 3, 4, 5, 6, 7 |
| `swap_round_trip` | From start to finish of one swap, the input falls by exactly the approved amount and the output rises by at least the minimum. Outside deposits made in between count towards that minimum. | run | | `core/src/trade.rs::open`, `core/src/trade.rs::finish` | 1, 4, 5, 6 |
| `move_authorized` | The move instruction carries out only a move that the passkey signed on its own, with exactly those terms, while the vault is neither locked nor exiting. | run | `program_move_authorized` | `core/src/moves.rs::check_execute`, `core/src/moves.rs::execute`, `src/ix/proposal.rs::approve` | 1, 2, 3, 7 |
| `move_effect` | A move lowers one sleeve's token balance and raises another's by exactly the approved amount, changes no other token balance, and pays no one. For SOL, the model claim says only that the two accounts keep their total and no other account changes; the extracted claim does not cover SOL. | run | `program_move_effect` | `core/src/proposal.rs::check_move`, `core/src/moves.rs::execute`, `src/ix/transfer.rs::execute_move` | 1, 2 |
| `passkey_events_signed` | Opening, adding or removing a token, changing a daily limit, approving, withdrawing, exiting and locking each need a passkey signature over exactly that action and its terms, for this vault and its current counter, which is then used up. The signature had not expired and lasts at most 15 minutes after the step. Every other accepted step would also be accepted with no passkey signature at all. The extracted claim covers the steps after the opening, and says that the others leave the counter alone. | step | `program_passkey_events_signed` | `src/passkey.rs::verify_by` | 1, 2, 3, 7 |
| `enrollment_no_spend` | Adding a token to a sleeve needs its own passkey signature, still in time, and changes no balance. | step | | `core/src/listing.rs::check_add_token`, `core/src/listing.rs::add_token`, `src/ix/settings.rs::add_token` | 1, 3, 7 |
| `removal_leaves_nothing` | Taking a token off a sleeve's list needs its own passkey signature, still in time, for that token and sleeve. It is refused while an approval to trade the token there is still in time. Afterwards the other tokens stay listed, no waiting request or sale list trades the removed one there, and no balance changed. The extracted claim covers the list, the approvals and the cancelled requests, and adds that the vault's records showed no units of the token bought for that sleeve and still held; tokens sent or moved in are not in those records. `program_passkey_events_signed` covers the signature. | step | `program_removal_holds_none` | `core/src/listing.rs::check_remove_token`, `core/src/listing.rs::remove_token`, `core/src/position.rs::holds`, `src/ix/settings.rs::remove_token` | 1, 2, 3, 7 |
| `swap_trades_listed` | A swap that starts trades against its sleeve's reserve, and trades a token on that sleeve's list at that moment, unless the owner opened the sleeve without a list. A token taken off a list can therefore not be traded under an older approval. | run | | `core/src/proposal.rs::check_swap`, `core/src/listing.rs::remove_token` | 1, 6 |
| `begin_within_window` | There is a clock reading at which the runtime accepts a swap's start that is no later than the approve-by time plus the vault's execution window, and no later than the signature's expiry plus that window. This limits real time only if the runtime accepts a step at its true time alone, which is assumed. | run | | `core/src/trade.rs::check_begin` | 1, 3, 7 |

## No approval works twice

| Model claim | Meaning | Kind | Extracted claim | Code | Limits |
|---|---|---|---|---|---|
| `action_counters_unique` | No passkey counter is used twice, so a signature cannot be replayed. | run | `program_action_counters_unique` | `src/passkey.rs::verify_by` | 1, 2, 3 |
| `executed_proposals_unique` | No proposal is carried out twice, as a swap or as a move. | run | `program_executed_proposals_unique` | `core/src/trade.rs::finish`, `core/src/moves.rs::execute` | 1, 2 |
| `begun_proposals_unique` | No swap is started twice, even in a run that stops before the finish. | run | | `core/src/trade.rs::check_begin` | 1 |
| `begins_bounded_by_approvals` | There are never more started swaps than approved proposals, counting each sale in an approved list. | run | | `core/src/proposal.rs::approve`, `core/src/sales.rs::approve` | 1, 3 |

## What the agent key can do alone

| Model claim | Meaning | Kind | Extracted claim | Code | Limits |
|---|---|---|---|---|---|
| `agent_only_segment` | Without the owner or the recovery key, a run can only carry out what already stood approved when it began, and cannot change settings, wallets or token lists. Sweeps of stray tokens can still pay the opening wallet, and so can other sweeps if an exit had already started. It bounds how many trades happen, not their value. | run | | `core/src/trade.rs::check_begin`, `core/src/moves.rs::check_execute` | 1, 3, 5, 7, 8 |
| `unsigned_step_keeps_routing` | A step without the passkey cannot change settings, destinations, token lists or the counter. Among these steps, only `close`, by the opening wallet or recovery key, can start an exit. | step | | `core/src/exit.rs::close_to_source` | 1, 3 |
| `agent_key_distinct` | The agent key is never the opening wallet or the recovery key, so it can never close the vault. | run | | `core/src/opening.rs::check_creator`, `core/src/opening.rs::check_setup_shape` | 1 |

## The treasury and sale lists

| Model claim | Meaning | Kind | Extracted claim | Code | Limits |
|---|---|---|---|---|---|
| `treasury_never_trades` | No single swap proposal is ever recorded or approved in the treasury, no swap starts or finishes there, and its token list stays empty. Sale lists are covered by `sales_only_sell`. | run | `program_treasury_never_trades`, `record_refuses_treasury_swap` | `core/src/proposal.rs::check_swap`, `core/src/opening.rs::is_treasury` | 1, 2 |
| `sales_only_sell` | A sale list holds one to eight sales, each selling a token into its own sleeve's reserve, never in the treasury. | run | `program_sales_only_sell` | `core/src/sales.rs::check_entry`, `core/src/sales.rs::record` | 1, 2 |
| `loaded_sale_authorized` | A sale taken from the list is one the passkey signed, with its exact terms, and keeps the list's approval time. | run | `program_loaded_sale_authorized` | `core/src/sales.rs::check_load`, `core/src/sales.rs::load`, `src/ix/sales.rs::approve_sales` | 1, 2, 3, 7 |
| `sales_loaded_once` | No sale is taken from the list twice. | run | `program_sales_loaded_once` | `core/src/sales.rs::load` | 1, 2 |

## Opening, settings, locking and leaving

| Model claim | Meaning | Kind | Extracted claim | Code | Limits |
|---|---|---|---|---|---|
| `nothing_before_opening` | Before opening, nothing can happen except the opening itself or an outside deposit. | run | | `src/state.rs::load_vault`, `src/ix/open.rs::wallet_open` | 1, 5 |
| `wallet_allocations` | Opening uses the committed settings, and the funding wallet is not the agent key, the recovery key or one of the vault's own main addresses. It splits the amount the wallet declares into the rent the vault account lacks, at most the rent the wrapped-SOL account lacks, a bounded float for the agent key, and wrapped SOL, and the parts add up to it. For the Rust, only the bounds on the float and the wallets it may not be come from the extracted rules. That the settings are the committed ones, that the declared amount covers rent and float, and that the real transfers match are assumed. | step | `program_wallet_allocations` | `core/src/opening.rs::read_setup`, `core/src/opening.rs::check_creator`, `src/ix/open.rs::wallet_open` | 1, 2 |
| `settings_fixed` | Once open, the settings, passkey and opening wallet never change. The list of an expandable sleeve can still grow or shrink, and a daily limit can change, with the passkey. The extracted claim covers one step: the model's settings and the account's opening wallet stay the same. It says nothing about the passkey stored in the account; for the limits' maximums, see `maximum_never_changes`. | run | `program_lock_and_exit_final` | `core/src/opening.rs::apply_starting_config` | 1, 2 |
| `lock_and_exit_final` | A lock or an exit is never undone by a step, and neither recording, approving nor carrying out a swap is accepted after one. Moves are covered by `lock_effective` and `exit_effective`. | step | `program_lock_and_exit_final` | `core/src/lock.rs::lock`, `core/src/proposal.rs::check_record`, `core/src/proposal.rs::check_approve`, `core/src/trade.rs::check_begin` | 1, 2 |
| `lock_effective` | In a locked vault nothing is waiting or approved, and only ways out, wraps and deposits are accepted. | run | | `core/src/lock.rs::lock`, `core/src/proposal.rs::check_record`, `core/src/trade.rs::check_begin`, `core/src/moves.rs::check_execute` | 1 |
| `lock_permanent` | Once locked, always locked. | run | | `core/src/lock.rs::lock` | 1 |
| `lock_keeps_exits_open` | The locked flag itself does not change whether the rules allow a withdrawal, exit, close, sweep, wrap or deposit. Apart from this claim, locking uses up a counter, so a withdrawal or exit signed before it must be signed again. It does not say those steps succeed. | step | | `core/src/lock.rs::lock` | 1, 9 |
| `exit_effective` | Once an exit starts nothing is waiting or approved, and no trade or move is accepted. | run | | `core/src/state.rs::begin_exit`, `core/src/proposal.rs::check_record`, `core/src/trade.rs::check_begin`, `core/src/moves.rs::check_execute` | 1 |
| `close_always_available` | The opening wallet or recovery key can start the exit to the opening wallet without the passkey, unless an exit has already started or a swap is open. It does not cover paying the money out, which sweeps do (`exit_sweeps_unsigned`). | run | | `core/src/exit.rs::close_to_source` | 1, 9 |
| `close_waits_for_open_swap` | While a swap is open, closing has to wait. In the program, start and finish share one transaction. | step | | `src/ix/swap.rs::require_finish_next` | 1 |
| `exit_sweeps_unsigned` | After an exit starts, sweeping a sleeve to the opening wallet needs no passkey. | run | | `core/src/sweep.rs::check_exiting` | 1, 9 |

## Adding up

| Model claim | Meaning | Kind | Extracted claim | Code | Limits |
|---|---|---|---|---|---|
| `net_all` | A list of transfers creates and destroys nothing overall. | sum | | | |
| `balance_sum_conserved` | Transfers among a set of accounts leave their total unchanged. | sum | | | |
| `lamports_conserved` | Over any run, SOL moved among a set of accounts leaves their total unchanged. Network fees are not modeled. The extracted claim covers one step, and only accounts the proof tracks, so it does not cover payouts to outside wallets or SOL paid out or received in a swap. | run | `program_lamports_conserved` | | 1, 2 |

## Examples and known gaps of the model

| Model claim | Meaning | Kind | Extracted claim | Code | Limits |
|---|---|---|---|---|---|
| `positive_reachability` | One full run: open, move money to a sleeve, swap, withdraw, close. | example | | | 1 |
| `move_reachable` | The first part of that run, up to the move. | example | | | 1 |
| `sale_list_reachable` | A run in which a sleeve buys a token, then sells it with an approved list of two sales, the second before the first. | example | | | 1 |
| `add_token_reachable` | A run that opens, adds a token and closes. | example | | | 1 |
| `remove_token_reachable` | A run that opens, adds a token, records a request to buy a starting token, and takes that token off the list, which cancels the request. | example | | | 1 |
| `no_list_reachable` | A run that opens a vault whose sleeve 1 has no list, then records and approves a swap there that buys a token no list names. It stops before the swap starts. | example | | | 1 |
| `overdraw_rejected` | In the example vault, withdrawing more than the treasury holds is refused whatever is signed. | example | | | 1 |
| `deposit_source_unchecked` | The model lets an outside deposit take SOL from a vault account. This is a gap in the model, and the reason for limit 5. | limit | | | 5 |
| `swap_output_from_custody` | The model lets a swap's minimum be met with SOL the sleeve already held. This is a gap in the model, not known to be possible in the program. The program would refuse the example itself, because the sleeve never bought the tokens it sells. | limit | | | 4, 5 |

## About the Rust rules only

These have no matching model claim.

| Extracted claim | Meaning | Kind | Code | Limits |
|---|---|---|---|---|
| `program_trace_sim` | Any run of the extracted rules, joined under the assumptions in limit 2, is also a run of the model, with matching account fields and matching balances for the accounts the proof tracks. This is what lets the model's results speak about the Rust. | run | `src/lib.rs::process_instruction` | 1, 2, 3, 4 |
| `program_step_balances` | At each program instruction after the opening, the real balances of the accounts the proof tracks change exactly as the model says. That they match right after the opening is assumed. Outside deposits are covered by `program_trace_sim`. | run | `src/lib.rs::process_instruction` | 1, 2, 4 |
| `program_trace_inhabited` | A run of the extracted rules exists. The proof uses the opening step alone, so nothing shows this way that a trade, move or withdrawal is possible. | example | `core/src/opening.rs::initialize` | 2 |
| `op_spec_satisfiable` | The behaviour assumed of the transfers, account closings and wrapped-SOL updates that the program itself makes can actually be met, when the source holds enough and nothing overflows. It does not cover what is assumed of a swap's route or of outside deposits. | example | | 2 |
| `maximum_never_changes` | No step changes the maximum daily limit that the opening set for a reserve asset (USDC or wrapped SOL). | run | `core/src/opening.rs::read_day_limit`, `core/src/day_limit.rs::set_day_limit` | 2 |
| `limit_within_maximum` | The daily limit in force, at any moment now or later, is at most that maximum. | run | `core/src/opening.rs::read_day_limit`, `core/src/day_limit.rs::check_set_day_limit`, `core/src/day_limit.rs::limit_at` | 2 |
| `raise_waits_a_day` | If a step makes a daily limit higher at some moment than it was going to be, the step is `set_day_limit` for that asset, and by the clock reading it used, that moment is at least 24 hours away and the signed message calls the change a raise (or that moment is already past). `program_passkey_events_signed` covers the signature. A cut has no wait. | run | `core/src/day_limit.rs::set_day_limit`, `core/src/day_limit.rs::limit_at` | 2, 7 |
| `net_buys_within_limit` | From a vault's opening through any steps, take any 24 hours and one reserve asset. What the buys of all sleeves spent of it, less what sales brought back in it, is at most the highest daily limit applied to one of those buys. Nothing resets the count. It assumes that a new account starts zeroed and that the clock readings of the trades never go backwards. A buy is counted when its swap starts, a sale when its swap finishes; what a sale brings back is what the sleeve's account gained. It is about the trades charged to the account: it is **not** joined to the runs of `program_trace_sim`. It does not bound losses. | run | `core/src/trade.rs::charge`, `core/src/trade.rs::finish`, `core/src/spend_window.rs::try_spend`, `core/src/spend_window.rs::credit` | 2, 6, 7 |
| `net_buys_within_maximum` | The same with the maximum set at the opening in place of the limits, whatever the limits were. | run | `core/src/trade.rs::charge`, `core/src/trade.rs::finish`, `core/src/opening.rs::read_day_limit` | 2, 6, 7 |
| `opening_transaction_allowed` | The opening's transaction contains the passkey check just before it, no second opening, and otherwise only the ComputeBudget, Lighthouse and Memo programs. | step | `core/src/opening.rs::check_precompile`, `core/src/opening.rs::check_sibling` | 2 |
| `passkey_assertion_accepted` | An accepted approval has the one allowed layout of the signature check and an allowed form of the browser's record, has the user-present and user-verified flags, and names the expected challenge and page address. It does not say that the signature is valid, or that the signed hash is the hash of that record. | step | `core/src/webauthn.rs::parse_precompile`, `core/src/webauthn.rs::check_signed_message`, `core/src/webauthn.rs::check_client_data` | 2, 3 |
| `client_data_binds_challenge` | One signed browser record can approve only one challenge. | step | `core/src/webauthn.rs::check_client_data` | 3 |
| `message_header_binds` | Two messages with the same header bytes are for the same network, program, vault, action, counter and expiry. The action's own details come after the header and are not covered. | step | `core/src/message.rs::header` | 3 |
