# Treasury and trading sleeves (design note)

**Built, and on `main`. Unaudited, for test networks only.** It brings back a treasury home base inside one vault, next to up to
three trading sleeves, and a passkey-approved move between them. What is
tested is recorded in [STATUS](STATUS.md).

## What stays the same

One passkey, one payout wallet (the wallet that signs `wallet_open`), and
settings fixed at opening. The agent key proposes and carries out; only the
passkey approves. Every payout still goes to the opening wallet.

## Accounts

One vault account at `["vault", setup_hash]`, as today, with room for four
sleeves instead of one. Each sleeve `i` owns its token accounts through the
data-less program address `["sleeve", vault, i]`, as today.

| Sleeve | Reserve | Role |
|---|---|---|
| 0, treasury | wrapped SOL (required) | The home base: receives the opening funds and every later `sweep_in`, funds the trading sleeves by approved moves, and is the only sleeve `withdraw` pays from. It never trades |
| 1–3, trading sleeves (for example meme, alt, blue chip) | wrapped SOL or USDC, chosen at opening | Trade their own token list under their own caps |

A vault opens with 1 to 4 sleeves; one that trades needs at least two. The layout always has room for four, so
the account is **6,300 bytes** (2,272, 3 × 1,107 for three more sleeves, and
707 for the [sale list](#sale-lists)). Its
rent is never returned: (6,300 + 128) × 5,080 = 32,654,240 lamports
(0.033 SOL) at mainnet's 2026-12-01 rate, up from 0.012 SOL.

Every trading sleeve has its own reserve, caps, buy and sell windows, token
list (fixed, expandable, or none) and positions.

## The treasury never trades

`record_proposal` refuses a swap that names sleeve 0 (`check_swap`,
`InvalidInstruction`). That is the only place a swap's sleeve is chosen, so no
swap in the treasury can be recorded, and so none can be approved, begun or
finished. The opening also refuses a treasury with anything to trade with: its
caps must be zero and its token list fixed and empty (`is_treasury`,
`BadConfig`), so `add_token` never applies to it. `withdraw` therefore no
longer touches positions.

Consequences for the owner: the opening money lands in the treasury, so the
first trade needs one approved move into a trading sleeve first. And a token
bought in a trading sleeve leaves it only by a sale or by closing the vault: a
move carries only wrapped SOL and USDC, and a withdrawal pays only from the
treasury.

## Moves need the passkey and have no cap

A move of any amount, up to everything the source sleeve holds, is carried out
only after the passkey approves its exact terms. It counts against no trading
cap or window, and no rule of the program limits its size or how often it
happens. It pays no one: the money stays in the vault, in one of its own
sleeves.

## Sale lists

One passkey approval can cover up to eight sales, so an owner can clear out
several tokens with one tap. A list only sells.

- **What it is.** The agent records the list (`record_sales`, tag 31): each
  entry names a trading sleeve, a token it holds, an exact amount and its own
  minimum, and pays into that sleeve's reserve. A buy, a move, the treasury or
  an unlisted token (in a sleeve with a list) is refused.
- **What the passkey signs.** Every entry, all eight slots, in one message
  (`approve_sales`, tag 32, kind 15). The approval page shows the total
  minimum first, then every sale.
- **How it runs.** The agent takes one entry at a time into the proposal slot
  (`load_sale`, tag 33) and the usual `begin_swap` and `finish_swap` carry it
  out under all of their own checks, each sale in its own transaction. An
  entry is loaded at most once. One sale below its minimum leaves the others
  untouched.
- **One window.** The execution window starts at the tap and covers the whole
  list; loading an entry does not extend it. What has not run by then needs a
  new list and a new tap. The window is fixed when the vault opens (the kit's
  `setup --execution-window`, 120 seconds unless given), so an owner who means
  to use long lists should choose a longer one then. It also gives any single
  approved trade or move that much longer to be carried out.
- **One live thing.** Nothing else can be recorded while a proposal or a list
  waits or is approved. `cancel_proposal` stops what is left of a list, and so
  do lock down and closing.
- **A larger sell limit.** Selling eight positions, each up to the per-trade
  cap, has to fit in one day, so a sleeve's 24-hour limit on sells is the
  larger of its 24-hour cap and eight times its per-trade cap
  (`trade::sell_cap`), measured at purchase cost. Buys keep the 24-hour cap.
  The cost of that: a compromised agent, with an owner who approves sales at
  worthless minimums, can sell away more in a day than before. At the kit's
  default caps the most that buys and sells together can lose in a day goes
  from 0.10 to 0.13 SOL of purchase cost; at the hard ceilings, from 2.5 to
  3.25 SOL, and with six approvals instead of ten.

## Names

A sleeve is a number to the program, and nothing on chain holds a name. Every
page and tool shows the default, "Treasury" for sleeve 0 and "Sleeve 1" to
"Sleeve 3". An owner's own names are labels an approval link may carry
(`names=1:Meme,3:Blue chip`). The page always shows the default first and the
name after it in quotes, says that names are not checked, and never puts one
in the sentence the passkey signs. A name is 1 to 24 letters, digits, spaces,
`-` or `_`, cannot start with "Treasury" or "Sleeve", and cannot be used
twice in one link. No name decides where money
goes: every instruction and every signed message carries the sleeve number.

## Instructions

Unchanged numbering; removed numbers stay unused. New: tag 30 and proposal
kind 3, and for sale lists tags 31 to 33 and message kind 15.

| Tag | Instruction | Change |
|---|---|---|
| 29 | `wallet_open` | The setup may name 1–4 sleeves. Sleeve 0 must be the treasury (wrapped SOL, zero caps, a fixed empty list); the others' reserves are wrapped SOL or USDC. Each trading sleeve is fixed, expandable or without a list, and one with a list carries its own starter tokens (at most 8 each), passed as mint accounts in sleeve order. In the instruction data each sleeve's reserve is a one-byte code (0 wrapped SOL, 1 USDC) that the program writes back as the mint before hashing, so the opening fits in one transaction with four sleeves. The opening funds land in sleeve 0 |
| 1 | `record_proposal` | Refuses a swap in sleeve 0. Also records a move (kind 3): from sleeve, to sleeve (different, both opened), one mint that is a reserve asset (wrapped SOL or USDC), amount above zero, minimum 0 |
| 2, 3 | `cancel_proposal`, `approve` | Unchanged. The passkey signs the move's exact terms: kind, from sleeve, to sleeve, mint (twice), decimals, sequence, amount, times |
| 30 | `execute_move` (new) | Anyone carries out an approved move once, inside the execution window: exactly the approved amount, from the from-sleeve's token account to the to-sleeve's, both the sleeves' associated accounts for the approved mint. Clears the proposal |
| 31 | `record_sales` (new) | The agent records one to eight sales as one pending list; each takes its own sequence number |
| 32 | `approve_sales` (new) | The passkey approves the whole list (message kind 15), which starts one execution window |
| 33 | `load_sale` (new) | The agent puts one unused entry of the approved list in the empty proposal slot, approved when the list was |
| 4, 5 | `begin_swap`, `finish_swap` | Unchanged; only swaps (kind 1), listed or not |
| 7 | `withdraw` | Treasury (sleeve 0) only, to the opening wallet; reads and writes no positions, as the treasury has none |
| 8, 26 | `exit`, `close_to_source` | Unchanged |
| 11, 12, 17 | `sweep`, `sweep_sol`, `wrap_sol` | Unchanged: they already take a sleeve number, so exit sweeps work per sleeve |
| 23, 27 | `sweep_in`, `sweep_stray` | Unchanged: deposits land in sleeve 0 |
| 28 | `add_token` | Takes a sleeve number; that sleeve must be expandable, which the treasury never is. The passkey signs mint (32) and sleeve (1) |
| 34 | `remove_token` (new) | Takes a mint off that sleeve's expandable list. Refused while the sleeve holds bought units of it or an approved trade of it there is in time; cancels a request or list that waits for approval and trades it there. The passkey signs mint (32) and sleeve (1), kind 16 |
| 13 | `lock_down` | Also clears a sale list, as `cancel_proposal`, `exit` and `close_to_source` do |

A move retires the moved units from the source sleeve's positions, as a
sweep does, and they arrive in the destination sleeve without a
position: they can be traded there only if they are its reserve, and otherwise
only moved again, withdrawn (from the treasury) or swept at exit. Moves do not
count against trading caps or windows. Lock down and exit stop moves, as they
stop swaps.

## What the agent key alone can do

Record or cancel a swap or move proposal or a sale list, load an approved
list's sales one at a time, begin and finish an approved swap,
carry out an approved move, wrap SOL already at a sleeve address, sweep the
deposit address into the treasury, and create its own lookup tables. It cannot
approve, withdraw, exit, lock down, add a token, or change any setting. Without
a passkey approval of its exact terms, no move or swap happens, and a move
only ever shifts one reserve asset between two sleeves of the same vault.

## Choices taken (5 and 6 decided by the owner, the others to confirm)

1. **Token lists:** the opening carries a token list per sleeve (the setup
   format already allowed it), so the owner does not tap once per token later.
   Each trading sleeve is fixed, expandable or without a list on its own.
2. **Hard ceilings:** kept as they are, per reserve asset and shared across
   all sleeves (USDC 250 per day, SOL 1.25 per day, summed over the sleeves'
   24-hour caps at opening and counted across all sleeves' buys).
3. **Fixed size:** the account always has room for four sleeves, whatever the
   opening uses (one layout, one size check).
4. **Who executes a move:** anyone, as before its removal; the terms are fixed
   by the approval, so the caller chooses nothing.
5. **Treasury trading:** blocked in the program (the owner's decision; see
   "The treasury never trades" above).
6. **Moves:** need only the passkey's approval and are not capped (the
   owner's decision). Moved units leave the source position and arrive
   without one (as described above).
7. **Message kinds:** `add_token` keeps kind 13 with the sleeve byte added to
   its payload (nothing is released, and the longer payload cannot match an
   old signature).
8. **Opening size:** to keep a four-sleeve opening under 1,232 bytes (with
   Chrome's extra field and two compute-budget instructions, 32 starter mints
   take 1,163 bytes), the opening sends each sleeve's reserve as a one-byte
   code instead of its 32-byte mint. The setup that is hashed and signed is
   unchanged. Without this, four sleeves did not fit (up to 1,279 bytes).
