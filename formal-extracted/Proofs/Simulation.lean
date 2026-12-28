import Proofs.Accounts
import Proofs.Ledger
import Vault.Safety
import Vault.Replay
import Vault.Moves
import Vault.Sales

/-!
# A run of the program is a run of the model

The `*_refines_model` theorems relate one instruction's core calls to one
model step, and `reachable_inv` follows the account over a run. This file
joins them: a run of the program, as a sequence of instructions each made of
its core calls in the wrapper's order, from `wallet_open` on a zeroed
account, is a run of the model (`Vault.Reach`) to a model state linked to
the account at every step (`program_trace_sim`). The model's whole-run
theorems in `../formal` then hold of the accounts such a run reaches (the
`program_*` corollaries at the end).

`Exec env C addr now v s e v'` lists, per instruction, the core calls the
wrapper in `programs/vault/src/ix/` makes and the facts of the wrapper that
the refinement theorems take as named hypotheses, in the wrapper's order;
`e` is the instruction's model event and `v'` the account it leaves. Every
instruction is one model event: the instructions that only check
(`sweep_sol`, `sweep_stray`, `wrap_sol`, `sweep_in`) leave the account as
it was, and their model events change only the ledgers, which `Links` does
not read.

The passkey instructions (`add_token`, `remove_token`, `set_day_limit`, `approve`, `approve_sales`,
`withdraw`, `exit`, `lock_down`) take the passkey check's hypotheses: that `passkey::verify`
succeeding means the model's `Vault.verify` for the instruction's kind,
ticket and payload on the model state before the instruction, and that it
writes only `action_counter` (one more) and the passkeys (`passkeyWrite`),
between the core calls where the wrapper makes it.

Joining steps into a run needs three facts that no single refinement
needed, which `ProgramStep` adds as named hypotheses (see its fields):
`runtime` (the model's `runtimeOK`), `outside` (the model's balance
conditions at the accounts outside the vault, whose model entries are not
linked) and `sequence` (while a swap is open, the instruction is
`finish_swap`). Between instructions, a run may take deposits into the
vault's accounts (`ProgramTrace.deposit`, `DepositSpec`), each a model
`deposit` event.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- The account after the passkey check (`passkey::verify`), which changes
    only `action_counter` and the passkeys. -/
abbrev passkeyWrite (v : state.Vault) (c : LeU64) (ps : Array state.Passkey 1#usize) : state.Vault :=
  { v with action_counter := c, passkeys := ps }

/-- `Links` reads neither `action_counter` nor the passkeys. -/
theorem links_passkey {addr : Bytes32 → Spec.Address} {v : state.Vault} {s : Vault.State}
    (c : LeU64) (ps : Array state.Passkey 1#usize) (hl : Links addr v s) :
    Links addr (passkeyWrite v c ps) s :=
  ⟨hl.1, hl.2, hl.3, hl.4, hl.5, hl.6, hl.7, hl.8, hl.9, hl.10, hl.11, hl.12, hl.13, hl.14, hl.15, hl.16, hl.17⟩

/-- `Links` does not read the model's ledgers, so a link to the model's
    control state after an event is a link to its full state after it. -/
theorem links_after {addr : Bytes32 → Spec.Address} {v : state.Vault} {d : Vault.Deployment}
    {now : Int} {s : Vault.State} {e : Vault.Event}
    (hl : Links addr v (Vault.controlAfter now s e)) : Links addr v (Vault.after d now s e) :=
  ⟨hl.1, hl.2, hl.3, hl.4, hl.5, hl.6, hl.7, hl.8, hl.9, hl.10, hl.11, hl.12, hl.13, hl.14, hl.15, hl.16, hl.17⟩

/-- The address facts every run uses (item 7 of the README's list): `addr`
    is injective, and maps the zero key to the model's 0, the program's
    wrapped-SOL and USDC mints to the model's `nativeMint` and `usdcMint`,
    and Token-2022's wrapped SOL to the model's `nativeMint2022`. -/
structure Keys (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) : Prop where
  inj : Function.Injective addr
  zero : addr zeroKey = 0
  wsol : addr sweep.WSOL_MINT = d.nativeMint
  usdc : addr usdcMint = d.usdcMint
  wsol2022 : addr wsol2022 = d.nativeMint2022

theorem Keys.native {addr : Bytes32 → Spec.Address} {d : Vault.Deployment} (h : Keys addr d) : NativeKeys addr d :=
  ⟨h.wsol, h.wsol2022⟩

/-- What the wrapper read from account `a`, parsed as token account `t`, is
    the account's real balance in `W`: its lamports, units and mint. -/
def Reads (W : Bal) (a : Acct) (t : account.TokenAccount) : Prop :=
  W.lam a.key = a.lamports.val ∧ W.amt a.key = t.amount.val ∧ W.mint a.key = t.mint

/-- One instruction after `wallet_open`: its core calls in the wrapper's
    order, with only the wrapper facts that `exec_sim` or `exec_ledger`
    actually consumes (every instruction's full account-check theorem is
    proven separately in `Accounts.lean` and is not part of the certificate),
    from account `v` and model state `s` at time `now`, as model event `e`,
    leaving account `v'`, and taking the real balances from `W` to `W'`.
    All balance reads are stated on the real balances `W`/`W'`, not the
    model's ledgers. The instructions that move money also list the calls
    the wrapper makes with the core's results, in its order, each behaving
    as its specification in `Ledger.lean` says (`Runs`), the accounts of
    `VS` they read, and those outside `VS` they pay; the others leave the
    balances as they are. -/
inductive Exec (env : Vault.Env) (C : Chain) (addr : Bytes32 → Spec.Address) (VS : Bytes32 → Prop) :
    Int → state.Vault → Vault.State → Vault.Event → state.Vault → Bal → Bal → Prop
  /-- `add_token` (28): `check_add_token` for sleeve `sleeve`, the passkey
      check, `add_token` on that sleeve, stored back in it; `read_mint`
      accepted the mint. -/
  | addToken (now : Int) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket) (sleeve : U8) (mint : Bytes32)
      (c : LeU64) (ps : Array state.Passkey 1#usize) (sl' : state.Sleeve)
      (h1 : listing.check_add_token v sleeve = ok (.Ok ()))
      (hsup : env.deployment.supportedMint (addr mint) = true)
      (passkey : Vault.verify env.deployment env.signed s now 13 t (.addMint (addr mint) sleeve.val))
      (hctr : u64 c = u64 v.action_counter + 1)
      (h2 : listing.add_token (sleeveAt (passkeyWrite v c ps) sleeve.val) mint = ok (.Ok (), sl')) (W : Bal) :
      Exec env C addr VS now v s (.enroll sleeve.val (addr mint) t)
        (setSleeve (passkeyWrite v c ps) sleeve.val sl') W W
  /-- `remove_token` (34): `check_remove_token` for sleeve `sleeve`, the
      passkey check, `remove_token`. -/
  | removeToken (now : I64) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket) (sleeve : U8) (mint : Bytes32)
      (c : LeU64) (ps : Array state.Passkey 1#usize) (v' : state.Vault)
      (h1 : listing.check_remove_token v now sleeve mint = ok (.Ok ()))
      (passkey : Vault.verify env.deployment env.signed s now.val 16 t (.removeMint (addr mint) sleeve.val))
      (hctr : u64 c = u64 v.action_counter + 1)
      (h2 : listing.remove_token (passkeyWrite v c ps) sleeve mint = ok v') (W : Bal) :
      Exec env C addr VS now.val v s (.unlist sleeve.val (addr mint) t) v' W W
  /-- `set_day_limit` (35): `check_set_day_limit`, the passkey check,
      `set_day_limit`. -/
  | setDayLimit (now : I64) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket) (mint : Bytes32) (limit : U64) (raise : U8)
      (c : LeU64) (ps : Array state.Passkey 1#usize) (v' : state.Vault)
      (h1 : day_limit.check_set_day_limit v mint limit = ok (.Ok ()))
      (passkey : Vault.verify env.deployment env.signed s now.val 17 t (.dayLimit (addr mint) limit.val raise.val))
      (hctr : u64 c = u64 v.action_counter + 1)
      (h2 : day_limit.set_day_limit (passkeyWrite v c ps) now mint limit raise = ok (.Ok (), v')) (W : Bal) :
      Exec env C addr VS now.val v s (.setDayLimit (addr mint) limit.val raise.val t) v' W W
  /-- `record_proposal` (1): `check_record`, `check_terms`, `record`. -/
  | record (now : I64) (v : state.Vault) (s : Vault.State) (signer : Bytes32) (t : proposal.Terms)
      (v' : state.Vault)
      (h1 : proposal.check_record v signer now = ok (.Ok ()))
      (h2 : proposal.check_terms v now t.sleeve t.to_sleeve t.amount t.approve_by = ok (.Ok ()))
      (h3 : proposal.record v now t = ok (.Ok (), v')) (W : Bal) :
      Exec env C addr VS now.val v s (.record (addr signer) (proposalOf addr v'.proposal)) v' W W
  /-- `cancel_proposal` (2): `cancel`. -/
  | cancel (now : Int) (v : state.Vault) (s : Vault.State) (signer : Bytes32) (v' : state.Vault)
      (h : proposal.cancel v signer = ok (.Ok (), v')) (W : Bal) :
      Exec env C addr VS now v s (.cancel (addr signer)) v' W W
  /-- `approve` (3): `check_approve`, the passkey check, `approve`. -/
  | approve (now : I64) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket)
      (c : LeU64) (ps : Array state.Passkey 1#usize) (v' : state.Vault)
      (h1 : proposal.check_approve v now = ok (.Ok ()))
      (passkey : Vault.verify env.deployment env.signed s now.val 2 t (.approve (proposalOf addr v.proposal)))
      (hctr : u64 c = u64 v.action_counter + 1)
      (h2 : proposal.approve (passkeyWrite v c ps) now = ok v') (W : Bal) :
      Exec env C addr VS now.val v s (.approve (proposalOf addr v.proposal) t) v' W W
  /-- `record_sales` (31): `check_record`, then the sale list's `record` with
      the instruction's `count` entries. The model event holds the list now
      in the account. -/
  | recordSales (now : I64) (v : state.Vault) (s : Vault.State) (signer : Bytes32) (approve_by : I64)
      (terms : Array proposal.Terms 8#usize) (count : U8) (v' : state.Vault)
      (h1 : proposal.check_record v signer now = ok (.Ok ()))
      (h2 : sales.record v now approve_by terms count = ok (.Ok (), v')) (W : Bal) :
      Exec env C addr VS now.val v s
        (.recordSales (addr signer) ((List.range count.val).map (saleOf addr v'.sales))) v' W W
  /-- `approve_sales` (32): the list's `check_approve`, the passkey check
      (kind 15, over the whole pending list), its `approve`. -/
  | approveSales (now : I64) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket)
      (c : LeU64) (ps : Array state.Passkey 1#usize) (v' : state.Vault)
      (h1 : sales.check_approve v now = ok (.Ok ()))
      (passkey : Vault.verify env.deployment env.signed s now.val 15 t
        (.approveSales ((unusedOf v.sales).map (saleOf addr v.sales))))
      (hctr : u64 c = u64 v.action_counter + 1)
      (h2 : sales.approve (passkeyWrite v c ps) now = ok v') (W : Bal) :
      Exec env C addr VS now.val v s
        (.approveSales ((unusedOf v.sales).map (saleOf addr v.sales)) t) v' W W
  /-- `load_sale` (33): `check_load`, `load`. -/
  | loadSale (now : I64) (v : state.Vault) (s : Vault.State) (executor : Bytes32) (index : U8)
      (v' : state.Vault)
      (h1 : sales.check_load v executor now index = ok (.Ok ()))
      (h2 : sales.load v index = ok (.Ok (), v')) (W : Bal) :
      Exec env C addr VS now.val v s (.loadSale (addr executor) (saleOf addr v.sales index.val)) v' W W
  /-- `begin_swap` (4): `check_begin`, the account checks
      (`BeginSwapAccounts`; each mint account owned by `C.mintOwner` of its
      address; the two sleeve accounts different, both in `VS` and read from
      the real balances `W`), `charge`, `require_finish_next` (the model's
      `following`), `open`; then the transfer of the proposal's amount from
      the sleeve's input account to the executor's (outside `VS`), with the
      input mint's transfer fee `fee` (the model's payee). -/
  | beginSwap (now : I64) (v : state.Vault) (s : Vault.State)
      (executor vault sleeve sin sout ein imint omint tprog ixs : Acct) (bump di dout : U8)
      (tin tout te : account.TokenAccount)
      (following : Option (Nat × Vault.SwapAccounts)) (v1 v' : state.Vault)
      (h1 : trade.check_begin v executor.key now = ok (.Ok ()))
      (accts : BeginSwapAccounts C v executor vault sleeve sin sout ein imint omint tprog ixs bump di dout
        tin tout te)
      (hmi : imint.owner = C.mintOwner imint.key) (hmo : omint.owner = C.mintOwner omint.key)
      (hne : addr sin.key ≠ addr sout.key)
      (h2 : trade.charge v now = ok (.Ok (), v1))
      (hnext : following = some (5, ⟨env.deployment.vault, addr sin.key, addr sout.key⟩))
      (h3 : trade.open v1 sin.key sout.key tin.amount tout.amount = ok v')
      (W W' : Bal) (rin : Reads W sin tin) (rout : Reads W sout tout)
      (vin : VS sin.key) (vout : VS sout.key) (nein : ¬ VS ein.key) (fee : Vault.TransferFee)
      (ops : Runs [.token (isNativeKey v.proposal.input_mint) fee sin.key ein.key
        (u64 v.proposal.amount)] W W') :
      Exec env C addr VS now.val v s
        (.beginSwap (addr executor.key) (proposalOf addr v.proposal)
          ⟨env.deployment.vault, addr sin.key, addr sout.key⟩ following ⟨addr ein.key, addr te.owner, fee⟩)
        v' W W'
  /-- `finish_swap` (5): `check_finish`, the real balances read from the
      input (`W`, after `begin_swap`) and output (`W'`, after the route)
      accounts, `finish`. It makes no call: `W` is the balances when
      `begin_swap` ended, `W'` those after the route, which delivered `n`
      into the output account (`RouteSpec`); both accounts are in `VS`,
      hold their proposal mints, and the route's model source is no account
      of `VS`. `hsleeves` is assumed, not proved: the token-program fact
      `Vault.RouteOutsideSleeves` (the route's source is no sleeve's
      account for the output mint, as only the vault program can sign for
      a sleeve's accounts), which the model's finish guard states. -/
  | finishSwap (now : Int) (v : state.Vault) (s : Vault.State) (ia oa : Bytes32)
      (ib ob : U64) (route : Spec.Address) (n : Nat) (v' : state.Vault)
      (h1 : trade.check_finish v ia oa = ok (.Ok ()))
      (h2 : trade.finish v ib ob = ok (.Ok (), v'))
      (W W' : Bal) (vin : VS ia) (vout : VS oa) (hsource : ∀ k, VS k → addr k ≠ route)
      (hsleeves : Vault.RouteOutsideSleeves env.deployment (proposalOf addr v.proposal) route)
      (hsim : W.mint ia = v.proposal.input_mint) (hsm : W.mint oa = v.proposal.output_mint)
      (hib : W.amt ia = ib.val) (hob : W'.amt oa = ob.val)
      (rt : RouteSpec VS (isNativeKey v.proposal.output_mint) oa n W W') :
      Exec env C addr VS now v s
        (.finishSwap (proposalOf addr v.proposal) ⟨env.deployment.vault, addr ia, addr oa⟩ route n) v' W W'
  /-- `withdraw` (7): the account checks (`WithdrawAccounts`, including
      `sleeve_bump` and the destination token account `td`), `destinations`,
      `withdraw` with `td`'s fields, the passkey check; then the transfer
      of the payout's amount from the treasury account (read as `ts`, in `VS`) to
      the destination token account (outside `VS`), with the mint's
      transfer fee `fee`. -/
  | withdraw (now : Int) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket)
      (ds : Slice Bytes32) (dest : Bytes32) (amount : U64)
      (p : withdraw.Payout)
      (c : LeU64) (ps : Array state.Passkey 1#usize)
      (W W' : Bal) (vault treasury src dst mintA tprog ixs : Acct) (b2 dec : U8) (ts td : account.TokenAccount)
      (accts : WithdrawAccounts C v vault treasury src dst mintA tprog ixs dest b2 dec ts td)
      (hds : state.Vault.impl.destinations v = ok ds)
      (h1 : withdraw.withdraw ds dest { owner := td.owner, mint := td.mint, state := td.state } mintA.key amount
        = ok (.Ok p))
      (passkey : Vault.verify env.deployment env.signed s now 3 t
        (.withdraw { wallet := addr dest, mint := addr mintA.key, decimals := dec.val, amount := amount.val }))
      (hctr : u64 c = u64 v.action_counter + 1)
      (hmo : mintA.owner = C.mintOwner mintA.key) (rsrc : Reads W src ts)
      (vsrc : VS src.key) (ndst : ¬ VS dst.key) (fee : Vault.TransferFee)
      (ops : Runs [.token (isNativeKey mintA.key) fee src.key dst.key p.amount.val] W W') :
      Exec env C addr VS now v s
        (.withdraw { wallet := addr dest, mint := addr mintA.key, decimals := dec.val, amount := amount.val }
          ⟨addr dst.key, addr p.beneficiary, fee⟩ t)
        (passkeyWrite v c ps) W W'
  /-- `exit` (8): `check_exit`, the passkey check (kind 10 when an exit is
      in effect, else 4, with the exit in effect in the payload),
      `begin_exit`. -/
  | exit (now : Int) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket) (dest : Bytes32)
      (cur : Option Bytes32) (c : LeU64) (ps : Array state.Passkey 1#usize) (v' : state.Vault)
      (h1 : exit.check_exit v dest = ok (.Ok cur))
      (passkey : Vault.verify env.deployment env.signed s now (if cur.isSome then 10 else 4) t
        (.exit (addr dest) (cur.map addr)))
      (hctr : u64 c = u64 v.action_counter + 1)
      (h2 : state.Vault.begin_exit (passkeyWrite v c ps) dest = ok v') (W : Bal) :
      Exec env C addr VS now v s (.exit (addr dest) t) v' W W
  /-- `close_to_source` (26): `close_to_source`. -/
  | close (now : Int) (v : state.Vault) (s : Vault.State) (authority : Bytes32) (v' : state.Vault)
      (h : exit.close_to_source v authority = ok (.Ok (), v')) (W : Bal) :
      Exec env C addr VS now v s (.close (addr authority)) v' W W
  /-- `sweep` (11): `check_exiting`, the account checks (`SweepAccounts`,
      for sleeve `index`), `check_exit_wallet`, `take` on that sleeve's
      positions, stored back in it;
      the destination check when tokens move; then the plan's calls
      (`sweepOps`) on the swept account (read as `t`, in `VS`), paying the
      wallet and its token account `dst` (both outside `VS`). With no units
      moving the destination account is not read, and its owner is taken to
      be the wallet. The model's sweep closes the account if asked to or if it
      unwraps (`closes`). The model's `rent` is the account's lamports beyond
      its wrapped-SOL units; `fee` is the mint's transfer fee. -/
  | sweep (now : Int) (v : state.Vault) (s : Vault.State) (index bump dec : U8)
      (vault sleeve acct mint wallet tprog : Acct) (t : account.TokenAccount)
      (a : sweep.HeldAccount) (rent : Nat) (close : Bool)
      (dacc : payout.DestinationAccount) (plan : sweep.Plan) (ps' : Array position.Position 8#usize)
      (accts : SweepAccounts C v vault sleeve acct mint wallet tprog index bump dec t a)
      (h1 : sweep.check_exiting v = ok (.Ok ()))
      (h3 : sweep.check_exit_wallet v wallet.key = ok (.Ok ()))
      (h4 : sweep.take (sleeveAt v index.val).positions a sleeve.key mint.key mint.owner close = ok (.Ok plan, ps'))
      (hdest : plan.transfer.val ≠ 0 →
        payout.check_destination_fields dacc wallet.key mint.key = ok (.Ok ()))
      (W W' : Bal) (dst : Acct) (rd : Reads W acct t)
      (vacct : VS acct.key) (ndst : ¬ VS dst.key) (nwal : ¬ VS wallet.key)
      (hdacc : plan.transfer.val = 0 → dacc.owner = wallet.key)
      (hrent : closes mint.key mint.owner close = true → rent + (if isNativeKey mint.key then t.amount.val else 0) = W.lam acct.key)
      (fee : Vault.TransferFee)
      (ops : Runs (sweepOps plan (isNativeKey mint.key) fee acct.key dst.key wallet.key) W W') :
      Exec env C addr VS now v s
        (.sweep (sweepOf addr wallet.key sleeve.key acct.key dacc.owner mint.key a rent
          (closes mint.key mint.owner close) (addr dst.key) fee index.val))
        (setSleeve v index.val { sleeveAt v index.val with positions := ps' }) W W'
  /-- `sweep_sol` (12): `check_sweep_sol`, the account checks
      (`SweepSolAccounts`, including `sleeve_bump`, for sleeve `index`);
      then the sleeve's lamports `held` to the wallet, and, for sleeve 0
      only, the vault's lamports above the rent sysvar's minimum at that time
      (`vault_excess`), moved by the wrapper. The sleeve and the vault are in `VS` (different
      accounts), the wallet is not. -/
  | sweepSol (now : Int) (v : state.Vault) (s : Vault.State) (index bump : U8)
      (held excess : Nat)
      (W W' : Bal) (vault sleeve walletA system : Acct)
      (h : sweep.check_sweep_sol v walletA.key = ok (.Ok ()))
      (accts : SweepSolAccounts C v vault sleeve walletA system index bump)
      (hex : if index.val = 0 then
          ∃ lam minimum x : U64, W.lam vault.key = lam.val ∧ sweep.vault_excess lam minimum = ok x ∧
            excess = x.val
        else excess = 0)
      (hheld : held = W.lam sleeve.key)
      (vsl : VS sleeve.key) (vvt : VS vault.key) (hsv : sleeve.key ≠ vault.key) (nwal : ¬ VS walletA.key)
      (ops : Runs (sweepSolOps held excess sleeve.key vault.key walletA.key) W W') :
      Exec env C addr VS now v s (.sweepSol (addr walletA.key) held excess index.val) v W W'
  /-- `sweep_stray` (27): `check_stray`, the account checks
      (`StrayAccounts`: kind 0 and the deposit address, or kind 1 and the
      vault), `check_stray_account`; the destination check when tokens
      move; then the plan's calls, as for `sweep`. -/
  | stray (now : Int) (v : state.Vault) (s : Vault.State) (kind : Nat) (dec : U8)
      (vault authority acct mint wallet tprog : Acct) (t : account.TokenAccount)
      (a : sweep.HeldAccount) (rent : Nat) (close : Bool)
      (dacc : payout.DestinationAccount) (plan : sweep.Plan)
      (accts : StrayAccounts C v vault authority acct mint wallet tprog kind dec t a)
      (h1 : sweep.check_stray v wallet.key = ok (.Ok ()))
      (h2 : sweep.check_stray_account a authority.key mint.key mint.owner close = ok (.Ok plan))
      (hdest : plan.transfer.val ≠ 0 →
        payout.check_destination_fields dacc wallet.key mint.key = ok (.Ok ()))
      (W W' : Bal) (dst : Acct) (rd : Reads W acct t)
      (vacct : VS acct.key) (ndst : ¬ VS dst.key) (nwal : ¬ VS wallet.key)
      (hdacc : plan.transfer.val = 0 → dacc.owner = wallet.key)
      (hrent : closes mint.key mint.owner close = true → rent + (if isNativeKey mint.key then t.amount.val else 0) = W.lam acct.key)
      (fee : Vault.TransferFee)
      (ops : Runs (sweepOps plan (isNativeKey mint.key) fee acct.key dst.key wallet.key) W W') :
      Exec env C addr VS now v s
        (.stray kind (sweepOf addr wallet.key authority.key acct.key dacc.owner mint.key a rent
          (closes mint.key mint.owner close) (addr dst.key) fee)) v W W'
  /-- `lock_down` (13): `check_lock_down`, the passkey check, `lock`. -/
  | lock (now : Int) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket)
      (c : LeU64) (ps : Array state.Passkey 1#usize) (v' : state.Vault)
      (h1 : lock.check_lock_down v = ok (.Ok ()))
      (passkey : Vault.verify env.deployment env.signed s now 6 t .lock)
      (hctr : u64 c = u64 v.action_counter + 1)
      (h2 : lock.lock (passkeyWrite v c ps) = ok (.Ok (), v')) (W : Bal) :
      Exec env C addr VS now v s (.lock t) v' W W
  /-- `wrap_sol` (17): the account checks (`WrapAccounts`: sleeve `index`, its
      wrapped-SOL account, the system and token programs); then the
      sleeve's lamports `held` to the wrapped-SOL account (read as `t`, of
      the mint it holds) and `SyncNative`. Both are in `VS` (different
      accounts), and the wrapped-SOL account is synced: SOL sent to it
      directly since is first a deposit of its units (`wrap_unsynced`). -/
  | wrap (now : Int) (v : state.Vault) (s : Vault.State) (index bump : U8)
      (vault sleeve wsol system tprog : Acct) (t : account.TokenAccount) (held : Nat)
      (accts : WrapAccounts C v vault sleeve wsol system tprog index bump t)
      (W W' : Bal) (rmint : W.mint wsol.key = t.mint) (hheld : held = W.lam sleeve.key)
      (vsl : VS sleeve.key) (vw : VS wsol.key) (hne : sleeve.key ≠ wsol.key)
      (hsync : W.lam wsol.key = W.amt wsol.key + t.native_reserve.val)
      (ops : Runs (wrapOps held t.native_reserve.val sleeve.key wsol.key) W W') :
      Exec env C addr VS now v s (.wrap (addr sleeve.key) (addr wsol.key) held) v W W'
  /-- `sweep_in` (23): `check_sweep_in` and the account checks
      (`SweepInAccounts`: the sleeve, the deposit address derived from the
      stored setup hash, the sleeve's wrapped-SOL account); then the
      deposit address's lamports to the wrapped-SOL account and
      `SyncNative`, as for `wrap_sol`. -/
  | sweepIn (now : Int) (v : state.Vault) (s : Vault.State) (bump : U8)
      (vault intake sleeve wsol system tprog : Acct) (t : account.TokenAccount) (held : Nat)
      (h : sweep.check_sweep_in v = ok (.Ok ()))
      (accts : SweepInAccounts C v vault intake sleeve wsol system tprog bump t)
      (W W' : Bal) (rmint : W.mint wsol.key = t.mint) (hheld : held = W.lam intake.key)
      (vin : VS intake.key) (vw : VS wsol.key) (hne : intake.key ≠ wsol.key)
      (hsync : W.lam wsol.key = W.amt wsol.key + t.native_reserve.val)
      (ops : Runs (wrapOps held t.native_reserve.val intake.key wsol.key) W W') :
      Exec env C addr VS now v s (.sweepIn (addr intake.key) (addr wsol.key) held) v W W'
  /-- `execute_move` (30): `check_execute` and the account checks
      (`MoveAccounts`: both of the proposal's sleeves and their accounts
      for its input mint, the mint owned by `C.mintOwner` of its address),
      `execute`; then the transfer of the proposal's amount from the source
      sleeve's account (read as `tf`) to the destination sleeve's (read as
      `tt`), two different accounts, both in `VS`, with no transfer fee
      (`{}`: a reserve asset). -/
  | executeMove (now : I64) (v : state.Vault) (s : Vault.State)
      (vault fromS toS fromA toA mint tprog : Acct) (b1 b2 dec : U8) (tf tt : account.TokenAccount)
      (v' : state.Vault)
      (accts : MoveAccounts C v vault fromS toS fromA toA mint tprog b1 b2 dec tf tt)
      (hm : mint.owner = C.mintOwner mint.key)
      (h1 : moves.check_execute v now = ok (.Ok ()))
      (h2 : moves.execute v = ok (.Ok (), v'))
      (W W' : Bal) (rf : Reads W fromA tf) (rt : Reads W toA tt)
      (vfrom : VS fromA.key) (vto : VS toA.key) (hne : fromA.key ≠ toA.key)
      (ops : Runs [.token (isNativeKey v.proposal.input_mint) {} fromA.key toA.key
        (u64 v.proposal.amount)] W W') :
      Exec env C addr VS now.val v s (.executeMove (proposalOf addr v.proposal)) v' W W'

/-- One instruction of a run, with the facts that joining steps into a run
    needs (none of the single-step refinements takes them). -/
structure ProgramStep (env : Vault.Env) (C : Chain) (addr : Bytes32 → Spec.Address) (VS : Bytes32 → Prop)
    (now : Int) (v : state.Vault) (s : Vault.State) (e : Vault.Event) (v' : state.Vault) (W W' : Bal) :
    Prop where
  exec : Exec env C addr VS now v s e v' W W'
  /-- The model's `runtimeOK` (the decoder, signer, account and CPI checks
      the model leaves abstract) accepts the step. -/
  runtime : env.runtimeOK now s e
  /-- The model's balance conditions at the addresses outside `VS` (the
      wallet, the executor, the swap route's source), whose model entries
      are not linked to real balances (`Outside`). -/
  outside : Outside env.deployment s e
  /-- While a swap is open (`swap.open` = 1), the instruction is
      `finish_swap`: `begin_swap`'s `require_finish_next` makes it the
      program's next instruction, and a failed `finish_swap` discards the
      transaction. -/
  sequence : v.swap.open = 1#u8 → ∃ p a route n, e = .finishSwap p a route n

/-- A run of the program: `wallet_open` on a zeroed account (the hypotheses
    of `wallet_open_refines_model`, with `read_setup`'s fee as the
    opening's float, and `Derived`: the model's addresses are those `C`
    derives from the opened account's seeds), after which the model's
    ledgers are the real balances `W` on `VS` (`linked`); then any sequence
    of `ProgramStep`s and deposits from outside the program into an
    account of `VS` (`DepositSpec`, from an account outside `VS`), each
    deposit a model `deposit` event (`depositOf`). Between instructions,
    the accounts of `VS` change only by such deposits. The history is
    newest first, as in the model's `Run`. The model states are the ones
    the model's `after` computes from its initial state; `W` is the real
    balances after the last step. -/
inductive ProgramTrace (env : Vault.Env) (C : Chain) (addr : Bytes32 → Spec.Address) (VS : Bytes32 → Prop) :
    List Vault.Event → state.Vault → Vault.State → Bal → Prop
  | opened {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h) (now : Int)
      (o : Vault.Opening) (t : Vault.Ticket)
      (v0 v1 v2 v4 : state.Vault) (bump : U8) (hash wallet agent intake vk sl : Bytes32)
      (setup config : Slice U8) (mode : U8) (fee : U64) (ctr : LeU64) (p : state.Passkey)
      (hz : Zeroed v0)
      (hrs : opening.read_setup setup mode = ok (.Ok (config, fee)))
      (h1 : opening.initialize Hi h v0 bump hash config wallet agent = ok (.Ok (), v1))
      (h2 : opening.check_creator v1 wallet intake vk sl = ok (.Ok (), v2))
      (hctr : u64 ctr = 1)
      (h4 : opening.activate Hi h { v2 with action_counter := ctr } p = ok (.Ok (), v4))
      (hsigner : o.signer = addr wallet) (hcfg : CfgRead addr v4 o.cfg) (hfloat : o.float = fee.val)
      (hintake : addr intake = env.deployment.intake) (hvk : addr vk = env.deployment.vault)
      (hsl : addr sl = env.deployment.sleeve) (derived : Derived C addr env.deployment v4)
      (wrapper : OpeningWrapper env.deployment env.signed now o t addr v4)
      (runtime : env.runtimeOK now (Vault.initial env) (.walletOpen o t))
      (funds : Vault.balancesOK env.deployment (Vault.initial env) (.walletOpen o t))
      (W : Bal) (linked : VaultLinked VS addr
        (Vault.after env.deployment now (Vault.initial env) (.walletOpen o t)) W) :
      ProgramTrace env C addr VS [.walletOpen o t] v4
        (Vault.after env.deployment now (Vault.initial env) (.walletOpen o t)) W
  | step {hist : List Vault.Event} {v : state.Vault} {s : Vault.State} {now : Int} {e : Vault.Event}
      {v' : state.Vault} {W W1 : Bal}
      (prev : ProgramTrace env C addr VS hist v s W)
      (st : ProgramStep env C addr VS now v s e v' W W1) :
      ProgramTrace env C addr VS (e :: hist) v' (Vault.after env.deployment now s e) W1
  | deposit {hist : List Vault.Event} {v : state.Vault} {s : Vault.State} {W W1 : Bal}
      (prev : ProgramTrace env C addr VS hist v s W) (now : Int) (src k : Bytes32)
      (hk : VS k) (nsrc : ¬ VS src) (dep : DepositSpec VS k W W1)
      (runtime : env.runtimeOK now s (depositOf addr src k W W1)) :
      ProgramTrace env C addr VS (depositOf addr src k W W1 :: hist) v
        (Vault.after env.deployment now s (depositOf addr src k W W1)) W1

/-! ## One instruction -/

/-- A step from a reachable account keeps the seeds. -/
theorem seeds_step {v v' : state.Vault} (hr : Reachable v) (hs : Step v v') : seedsOf v' = seedsOf v :=
  step_seeds hs (reachable_inv hr)

/-- Each instruction, from an account reachable by the program and linked
    to `s` (with the model's ledgers equal to `W` on `VS`), is allowed by
    the model, and leaves a reachable account linked (counter included) to
    the model's state after it. -/
theorem exec_sim {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop} {now : Int}
    {v v' : state.Vault} {s : Vault.State} {e : Vault.Event} {W W' : Bal}
    (hk : Keys addr env.deployment) (hr : Reachable v) (hl : Links addr v s) (hc : CounterLinked v s)
    (hclean : SwapClean env.deployment s) (hd : Derived C addr env.deployment v)
    (inv : VaultLinked VS addr s W)
    (ex : Exec env C addr VS now v s e v' W W') :
    Vault.Allowed env.deployment env.signed now s e ∧
      Links addr v' (Vault.controlAfter now s e) ∧ CounterLinked v' (Vault.controlAfter now s e) ∧
      Reachable v' ∧ seedsOf v' = seedsOf v := by
  have hb := (reachable_inv hr).bound
  cases ex with
  | addToken now v s t sleeve mint c ps sl' h1 hsup pk hctr h2 =>
    have hrp : Reachable (passkeyWrite v c ps) := .step hr (.passkey v c ps)
    have hlt : sleeve.val < v.sleeve_count.val := by
      have hs := check_add_token_spec v sleeve hb
      rw [h1, WP.spec_ok] at hs
      by_contra hn
      simp [hn] at hs
    have h := add_token_refines_model_reach addr env.deployment env.signed now s t (passkeyWrite v c ps) sleeve mint
      (links_passkey c ps hl) hrp hk.inj hk.zero hsup h1
    rw [h2, WP.spec_ok] at h
    obtain ⟨ha, hl'⟩ := h rfl
    refine ⟨ha pk, hl', ?_, .step hrp (.addToken (passkeyWrite v c ps) sleeve.val hlt mint sl' h2),
      (seeds_step hrp (.addToken (passkeyWrite v c ps) sleeve.val hlt mint sl' h2)).trans
        (seeds_step hr (.passkey v c ps))⟩
    show s.counter + 1 = u64 c
    rw [hc, hctr]
  | removeToken now v s t sleeve mint c ps v' h1 pk hctr h2 =>
    have hrp : Reachable (passkeyWrite v c ps) := .step hr (.passkey v c ps)
    have hlt : sleeve.val < v.sleeve_count.val := by
      have hs := check_add_token_spec v sleeve hb
      rw [((check_remove_token_ok hb).mp h1).1, WP.spec_ok] at hs
      by_contra hn
      simp [hn] at hs
    have h := remove_token_refines_model_reach addr env.deployment env.signed now s t (passkeyWrite v c ps) sleeve mint
      (links_passkey c ps hl) hrp hk.inj
      ((check_remove_token_ok (v := passkeyWrite v c ps) hb).mpr ((check_remove_token_ok hb).mp h1))
    rw [h2, WP.spec_ok] at h
    obtain ⟨ha, hl', hac⟩ := h
    refine ⟨ha pk, hl', ?_, .step hrp (.removeToken _ v' sleeve hlt mint h2),
      (seeds_step hrp (.removeToken _ v' sleeve hlt mint h2)).trans (seeds_step hr (.passkey v c ps))⟩
    show s.counter + 1 = u64 v'.action_counter
    rw [hac, hc, hctr]
  | setDayLimit now v s t mint limit raise c ps v' h1 pk hctr h2 =>
    have hrp : Reachable (passkeyWrite v c ps) := .step hr (.passkey v c ps)
    have h1' : day_limit.check_set_day_limit (passkeyWrite v c ps) mint limit = ok (.Ok ()) := h1
    have h := set_day_limit_refines_model_reach addr env.deployment env.signed now s t (passkeyWrite v c ps) mint limit raise
      (links_passkey c ps hl) hrp hk.wsol hk.usdc h1'
    rw [h2, WP.spec_ok] at h
    obtain ⟨ha, hl'⟩ := h rfl
    have hac : v'.action_counter = c := by
      have hs := set_day_limit_spec (passkeyWrite v c ps) now mint limit raise
      rw [h2, WP.spec_ok] at hs
      obtain ⟨⟨dl, rfl⟩, -⟩ := hs
      rfl
    have st : Step (passkeyWrite v c ps) v' := .setDayLimit _ v' now mint limit raise h1' h2
    refine ⟨ha pk, hl', ?_, .step hrp st, (seeds_step hrp st).trans (seeds_step hr (.passkey v c ps))⟩
    show s.counter + 1 = u64 v'.action_counter
    rw [hac, hc, hctr]
  | record now v s signer t v' h1 h2 h3 =>
    have h := record_refines_model_reach addr env.deployment env.signed now s v signer t hl hr hk.inj hk.wsol hk.usdc
      h1 h2
    rw [h3, WP.spec_ok] at h
    obtain ⟨-, -, -, -, -, -, -, ha, hl', hac⟩ := h rfl
    refine ⟨ha, hl', ?_, .step hr (.record v v' now t h3), seeds_step hr (.record v v' now t h3)⟩
    show s.counter = u64 v'.action_counter
    rw [hac, hc]
  | cancel now v s signer v' h =>
    have hcr := cancel_refines_model_reach addr env.deployment env.signed now s v signer hl hc hr
    rw [h, WP.spec_ok] at hcr
    obtain ⟨ha, hl', hc', -⟩ := hcr rfl
    exact ⟨ha, hl', hc', .step hr (.cancel v v' signer h), seeds_step hr (.cancel v v' signer h)⟩
  | approve now v s t c ps v' h1 pk hctr h2 =>
    have hrp : Reachable (passkeyWrite v c ps) := .step hr (.passkey v c ps)
    have h := approve_refines_model_reach addr env.deployment env.signed now s t (passkeyWrite v c ps)
      (links_passkey c ps hl) hrp
    rw [show proposal.check_approve (passkeyWrite v c ps) now = ok (.Ok ()) from h1, WP.spec_ok] at h
    obtain ⟨-, ha, hw⟩ := h rfl
    rw [h2, WP.spec_ok] at hw
    obtain ⟨hl', hac⟩ := hw
    refine ⟨ha pk, hl', ?_, .step hrp (.approve _ v' now h2),
      (seeds_step hrp (.approve _ v' now h2)).trans (seeds_step hr (.passkey v c ps))⟩
    show s.counter + 1 = u64 v'.action_counter
    rw [hac, hc, hctr]
  | recordSales now v s signer ab terms count v' h1 h2 =>
    have h := record_sales_refines_model_reach addr env.deployment env.signed now ab s v signer terms count hl hr
      hk.inj h1
    rw [h2, WP.spec_ok] at h
    obtain ⟨-, -, ha, hl', hac⟩ := h rfl
    refine ⟨ha, hl', ?_, .step hr (.recordSales v v' now ab terms count h2),
      seeds_step hr (.recordSales v v' now ab terms count h2)⟩
    show s.counter = u64 v'.action_counter
    rw [hac, hc]
  | approveSales now v s t c ps v' h1 pk hctr h2 =>
    have hrp : Reachable (passkeyWrite v c ps) := .step hr (.passkey v c ps)
    have h := approve_sales_refines_model_reach addr env.deployment env.signed now s t (passkeyWrite v c ps)
      (links_passkey c ps hl) hrp
    have h1' : sales.check_approve (passkeyWrite v c ps) now = ok (.Ok ()) := h1
    rw [h1', WP.spec_ok] at h
    obtain ⟨-, ha, hw⟩ := h rfl
    rw [h2, WP.spec_ok] at hw
    obtain ⟨hl', hac⟩ := hw
    refine ⟨ha pk, hl', ?_, .step hrp (.approveSales _ v' now h1' h2),
      (seeds_step hrp (.approveSales _ v' now h1' h2)).trans (seeds_step hr (.passkey v c ps))⟩
    show s.counter + 1 = u64 v'.action_counter
    rw [hac, hc, hctr]
  | loadSale now v s executor index v' h1 h2 =>
    have h := load_sale_refines_model_reach addr env.deployment env.signed now s v executor index hl hr h1
    rw [h2, WP.spec_ok] at h
    obtain ⟨-, -, ha, hl', hac⟩ := h rfl
    refine ⟨ha, hl', ?_, .step hr (.loadSale v v' executor now index h1 h2),
      seeds_step hr (.loadSale v v' executor now index h1 h2)⟩
    show s.counter = u64 v'.action_counter
    rw [hac, hc]
  | beginSwap now v s executor vault sleeve sin sout ein imint omint tprog ixs bump di dout tin tout te
      following v1 v' h1 accts hmi hmo hne h2 hnext h3 W W' rin rout vin vout nein fee =>
    obtain ⟨hin, hout⟩ := begin_swap_holding accts hb hd hmi hmo
    have hmi_eq : W.mint sin.key = v.proposal.input_mint := rin.2.2.trans (accts.inAcct.right).2.2.2.2.2.1
    have hmo_eq : W.mint sout.key = v.proposal.output_mint := rout.2.2.trans (accts.outAcct.right).2.2.2.2.2.1
    have hib : s.tokens (addr v.proposal.input_mint) (addr sin.key) = (tin.amount.val : Int) := by
      have := (inv sin.key vin).2 v.proposal.input_mint
      simp only [hmi_eq, ↓reduceIte] at this
      rw [this, rin.2.1]
    have hob : s.tokens (addr v.proposal.output_mint) (addr sout.key) = (tout.amount.val : Int) := by
      have := (inv sout.key vout).2 v.proposal.output_mint
      simp only [hmo_eq, ↓reduceIte] at this
      rw [this, rout.2.1]
    have h := begin_swap_refines_model_reach addr env.deployment env.signed now s v v1 executor.key sin.key
      sout.key tin.amount tout.amount following ⟨addr ein.key, addr te.owner, fee⟩ hl hc hr h1 h2 hnext hin
      hout hne hib hob
    rw [h3, WP.spec_ok] at h
    obtain ⟨ha, hl', hc'⟩ := h
    have hr1 : Reachable v1 := .step hr (.charge v v1 now h2)
    exact ⟨ha, hl', hc', .step hr1 (.openSwap v1 v' _ _ _ _ h3),
      (seeds_step hr1 (.openSwap v1 v' _ _ _ _ h3)).trans (seeds_step hr (.charge v v1 now h2))⟩
  | finishSwap now v s ia oa ib ob route n v' h1 h2 W W' vin vout hsource hsleeves hsim hsm hib hob rt =>
    have hroute : route ≠ addr oa := Ne.symm (hsource oa vout)
    have hibi : s.tokens (addr v.proposal.input_mint) (addr ia) = (ib.val : Int) := by
      have := (inv ia vin).2 v.proposal.input_mint
      simp only [hsim, ↓reduceIte] at this
      rw [this, hib]
    have hobi : s.tokens (addr v.proposal.output_mint) (addr oa) + n = (ob.val : Int) := by
      have := (inv oa vout).2 v.proposal.output_mint
      simp only [hsm, ↓reduceIte] at this
      rw [this, ← hob, rt.amt]; push_cast; rfl
    have h := finish_swap_refines_model_reach addr env.deployment env.signed now s v ia oa ib ob route n
      hl hc hr hclean h1 hroute hsleeves hibi hobi
    rw [h2, WP.spec_ok] at h
    obtain ⟨ha, hl', hc'⟩ := h rfl
    exact ⟨ha, hl', hc', .step hr (.finish v v' ib ob h2), seeds_step hr (.finish v v' ib ob h2)⟩
  | withdraw now v s t ds dest amount p c ps W W'
      vault treasury src dst mintA tprog ixs b2 dec ts td accts hds h1 pk hctr hmo rsrc vsrc ndst fee =>
    let acct : payout.DestinationAccount := { owner := td.owner, mint := td.mint, state := td.state }
    have h := withdraw_refines_model addr env.deployment env.signed now s t dec.val v hl dest acct mintA.key amount
    rw [hds, bind_ok, h1, WP.spec_ok] at h
    obtain ⟨ha, -, -, hl'⟩ := h p rfl (addr dst.key) fee
    refine ⟨ha pk, links_passkey c ps hl', ?_, .step hr (.passkey v c ps), seeds_step hr (.passkey v c ps)⟩
    show s.counter + 1 = u64 c
    rw [hc, hctr]
  | exit now v s t dest cur c ps v' h1 pk hctr h2 =>
    have hrp : Reachable (passkeyWrite v c ps) := .step hr (.passkey v c ps)
    have h := exit_refines_model addr env.deployment env.signed now s t (passkeyWrite v c ps) dest
      (links_passkey c ps hl)
    rw [show exit.check_exit (passkeyWrite v c ps) dest = ok (.Ok cur) from h1, WP.spec_ok] at h
    obtain ⟨hcur, ha, hw⟩ := h cur rfl
    rw [h2, WP.spec_ok] at hw
    obtain ⟨hl', hac⟩ := hw
    refine ⟨ha (hcur ▸ pk), hl', ?_, .step hrp (.exit _ v' dest h2),
      (seeds_step hrp (.exit _ v' dest h2)).trans (seeds_step hr (.passkey v c ps))⟩
    show s.counter + 1 = u64 v'.action_counter
    rw [hac, hc, hctr]
  | close now v s authority v' h =>
    have hcr := close_to_source_refines_model addr env.deployment env.signed now s v authority hl hc
    rw [h, WP.spec_ok] at hcr
    obtain ⟨ha, hl', hc'⟩ := hcr rfl
    exact ⟨ha, hl', hc', .step hr (.close v v' authority h), seeds_step hr (.close v v' authority h)⟩
  | sweep now v s index bump dec vault sleeve acct mint wallet tprog t a rent close dacc plan ps' accts h1 h3 h4
      hdest W W' dst rd vacct ndst nwal hdacc hrent fee =>
    obtain ⟨-, -, -, -, -, hlt, hsl, -⟩ := sweep_accounts accts hb
    have h := sweep_refines_model_reach addr env.deployment env.signed now s v index bump wallet.key sleeve.key
      acct.key mint.key mint.owner a rent close (sleeveAt v index.val).positions dacc (addr dst.key) fee hl hc hr
      hk.wsol (by rw [hsl]; exact hd.sleeve index hlt) h1 accts.auth.bump h3
    rw [h4, WP.spec_ok] at h
    obtain ⟨ha, -, hl', hc'⟩ := h plan rfl hdest
    exact ⟨ha, hl', hc', .step hr (.sweep v index.val hlt a sleeve.key mint.key mint.owner close plan ps' h4),
      seeds_step hr (.sweep v index.val hlt a sleeve.key mint.key mint.owner close plan ps' h4)⟩
  | sweepSol now v s index bump held excess W W' vault sleeve walletA system h accts =>
    obtain ⟨-, -, -, -, -, -, hlt, -⟩ := sweep_sol_accounts accts hb
    have hcr := sweep_sol_refines_model addr env.deployment env.signed now s v walletA.key held excess index hl hc
      hlt
    rw [h, WP.spec_ok] at hcr
    obtain ⟨ha, hl', hc'⟩ := hcr rfl
    exact ⟨ha, hl', hc', hr, rfl⟩
  | stray now v s kind dec vault authority acct mint wallet tprog t a rent close dacc plan accts h1 h2 hdest
      W W' dst rd vacct ndst nwal hdacc hrent fee =>
    have h := sweep_stray_refines_model addr env.deployment env.signed now s v kind wallet.key authority.key
      acct.key mint.key mint.owner a rent close dacc (addr dst.key) fee hl hc hk.wsol (stray_authority accts hd) h1
    rw [h2, WP.spec_ok] at h
    obtain ⟨ha, hl', hc'⟩ := h plan rfl hdest
    exact ⟨ha, hl', hc', hr, rfl⟩
  | lock now v s t c ps v' h1 pk hctr h2 =>
    have hrp : Reachable (passkeyWrite v c ps) := .step hr (.passkey v c ps)
    have h := lock_down_refines_model_reach addr env.deployment env.signed now s t (passkeyWrite v c ps)
      (links_passkey c ps hl) hrp
    rw [show lock.check_lock_down (passkeyWrite v c ps) = ok (.Ok ()) from h1, WP.spec_ok] at h
    have h' := h rfl
    rw [h2, WP.spec_ok] at h'
    obtain ⟨ha, hl', hac⟩ := h' rfl
    refine ⟨ha pk, hl', ?_, .step hrp (.lock _ v' h2),
      (seeds_step hrp (.lock _ v' h2)).trans (seeds_step hr (.passkey v c ps))⟩
    show s.counter + 1 = u64 v'.action_counter
    rw [hac, hc, hctr]
  | wrap now v s index bump vault sleeve wsol system tprog t held accts =>
    obtain ⟨-, -, -, -, -, -, -, hlt, hsl, hwa, -⟩ := wrap_accounts accts hb
    have hcr := wrap_sol_refines_model_reach addr env.deployment env.signed now s v index sleeve.key wsol.key held
      hl hc hr (by rw [hsl]; exact hd.sleeve index hlt) (by rw [hwa]; exact hd.wrapped index hlt)
    rw [accts.auth.bump, WP.spec_ok] at hcr
    obtain ⟨ha, hl', hc'⟩ := hcr bump rfl
    exact ⟨ha, hl', hc', hr, rfl⟩
  | sweepIn now v s bump vault intake sleeve wsol system tprog t held h accts =>
    obtain ⟨-, -, -, -, -, -, -, h0, -, hik, hwa, -⟩ := sweep_in_accounts accts hb
    have hcr := sweep_in_refines_model addr env.deployment env.signed now s v intake.key wsol.key held hl hc
      (by rw [hik]; exact hd.intake) (by rw [hwa]; exact hd.wrapped 0#u8 h0)
    rw [h, WP.spec_ok] at hcr
    obtain ⟨ha, hl', hc'⟩ := hcr rfl
    exact ⟨ha, hl', hc', hr, rfl⟩
  | executeMove now v s vault fromS toS fromA toA mint tprog b1 b2 dec tf tt v' accts hm h1 h2 =>
    have h := execute_move_refines_model_reach addr env.deployment env.signed now s v hl hr h1
    rw [h2, WP.spec_ok] at h
    obtain ⟨ha, hl', hac⟩ := h rfl
    refine ⟨ha, hl', ?_, .step hr (.move v v' h2), seeds_step hr (.move v v' h2)⟩
    show s.counter = u64 v'.action_counter
    rw [hac, hc]

/-! ## The money one instruction moves -/

theorem u64_le (x : LeU64) : u64 x ≤ Spec.max64 := by
  unfold u64 Spec.max64; scalar_tac

/-- `vault_excess` is the lamports above the minimum (none below it). -/
theorem vault_excess_spec (l m : U64) : sweep.vault_excess l m ⦃ x => x.val = l.val - m.val ⦄ := by
  unfold sweep.vault_excess
  split
  · step as ⟨z, hz⟩
    scalar_tac
  · simp only [WP.spec_ok]
    scalar_tac

/-- An event that moves nothing leaves the model's ledgers as they were. -/
theorem quiet_linked {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} {d : Vault.Deployment} {now : Int}
    {s : Vault.State} {W : Bal} {e : Vault.Event}
    (hm : Vault.moves d e = []) (ht : Vault.tokenAfter d s e = s.tokens) (inv : VaultLinked VS addr s W) :
    VaultLinked VS addr (Vault.after d now s e) W := by
  intro k hk
  obtain ⟨pl, pt⟩ := inv k hk
  refine ⟨?_, fun m => ?_⟩
  · show Spec.applyMoves s.lamports (Vault.moves d e) (addr k) = _
    rw [hm]; simp [Spec.applyMoves, Spec.net, pl]
  · show Vault.tokenAfter d s e (addr m) (addr k) = _
    rw [ht]; exact pt m

/-- The money one instruction moves: from a reachable account with
    `Derived` and `Keys`, if the model's ledgers are the real balances on
    `VS` before, the model's balance conditions (`balancesOK`) hold, given
    those outside `VS` (`Outside`), and its ledgers after are the real
    balances on `VS` after. -/
theorem exec_ledger {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
    {now : Int} {v v' : state.Vault} {s : Vault.State} {e : Vault.Event} {W W' : Bal}
    (hk : Keys addr env.deployment) (hr : Reachable v) (hd : Derived C addr env.deployment v)
    (inv : VaultLinked VS addr s W) (out : Outside env.deployment s e)
    (ex : Exec env C addr VS now v s e v' W W') :
    Vault.balancesOK env.deployment s e ∧ VaultLinked VS addr (Vault.after env.deployment now s e) W' := by
  have hb := (reachable_inv hr).bound
  cases ex with
  | addToken => exact ⟨⟨trivial, trivial, trivial, trivial⟩, quiet_linked rfl (by funext m a; rfl) inv⟩
  | removeToken => exact ⟨⟨trivial, trivial, trivial, trivial⟩, quiet_linked rfl (by funext m a; rfl) inv⟩
  | setDayLimit => exact ⟨⟨trivial, trivial, trivial, trivial⟩, quiet_linked rfl (by funext m a; rfl) inv⟩
  | record => exact ⟨⟨trivial, trivial, trivial, trivial⟩, quiet_linked rfl (by funext m a; rfl) inv⟩
  | cancel => exact ⟨⟨trivial, trivial, trivial, trivial⟩, quiet_linked rfl (by funext m a; rfl) inv⟩
  | approve => exact ⟨⟨trivial, trivial, trivial, trivial⟩, quiet_linked rfl (by funext m a; rfl) inv⟩
  | recordSales => exact ⟨⟨trivial, trivial, trivial, trivial⟩, quiet_linked rfl (by funext m a; rfl) inv⟩
  | approveSales => exact ⟨⟨trivial, trivial, trivial, trivial⟩, quiet_linked rfl (by funext m a; rfl) inv⟩
  | loadSale => exact ⟨⟨trivial, trivial, trivial, trivial⟩, quiet_linked rfl (by funext m a; rfl) inv⟩
  | exit => exact ⟨⟨trivial, trivial, trivial, trivial⟩, quiet_linked rfl (by funext m a; rfl) inv⟩
  | close => exact ⟨⟨trivial, trivial, trivial, trivial⟩, quiet_linked rfl (by funext m a; rfl) inv⟩
  | lock => exact ⟨⟨trivial, trivial, trivial, trivial⟩, quiet_linked rfl (by funext m a; rfl) inv⟩
  | beginSwap now v s executor vault sleeve sin sout ein imint omint tprog ixs bump di dout tin tout te
      following v1 v' h1 accts hmi hmo hne h2 hnext h3 W W' rin rout vin vout nein fee ops =>
    have hf := (accts.inAcct.right).2.2.2.2
    have hsm : W.mint sin.key = v.proposal.input_mint := rin.2.2.trans hf.2.1
    obtain ⟨bal, link, -, -⟩ := begin_ledger (p := proposalOf addr v.proposal) hk.inj hk.native now.val
      rfl rfl rfl rfl rfl (u64_le _) vin vout nein hsm inv ops out
    exact ⟨bal, link⟩
  | finishSwap now v s ia oa ib ob route n v' h1 h2 W W' vin vout hsource hsleeves hsim hsm hib hob rt =>
    exact finish_ledger (p := proposalOf addr v.proposal) hk.inj hk.native now rfl rfl vout hsource hsm inv rt out
  | withdraw now v s t ds dest amount p c ps W W'
      vault treasury src dst mintA tprog ixs b2 dec ts td accts hds h1 pk hctr hmo rsrc vsrc ndst fee ops =>
    have hw := withdraw_spec ds dest { owner := td.owner, mint := td.mint, state := td.state } mintA.key amount
    rw [h1, WP.spec_ok] at hw
    obtain ⟨-, hp⟩ := hw
    subst hp
    have htr := withdraw_treasury accts hb hd hmo
    have hsf := (accts.source.right).2.2.2.2
    have hsm : W.mint src.key = mintA.key := rsrc.2.2.trans hsf.2.1
    obtain ⟨bal, link, -, -⟩ := withdraw_ledger
      (w := { wallet := addr dest, mint := addr mintA.key, decimals := dec.val, amount := amount.val })
      (payee := ⟨addr dst.key, addr dest, fee⟩)
      hk.inj hk.native now htr rfl rfl (by unfold Spec.max64; scalar_tac) vsrc ndst hsm inv ops out
    exact ⟨bal, link⟩
  | sweep now v s index bump dec vault sleeve acct mint wallet tprog t a rent close dacc plan ps' accts h1 h3 h4
      hdest W W' dst rd vacct ndst nwal hdacc hrent fee ops =>
    have ht := take_spec (sleeveAt v index.val).positions a sleeve.key mint.key mint.owner close
    rw [h4, WP.spec_ok] at ht
    split at ht
    · rename_i hok
      obtain ⟨hpl, -⟩ := ht
      simp only [core.result.Result.Ok.injEq] at hpl
      subst hpl
      obtain ⟨-, -, -, -, -, -, -, -, -, -, -, -, ha⟩ := sweep_accounts accts hb
      refine (fun h => ⟨h.1, h.2.1⟩) (sweep_ledger hk.inj hk.native now (.inl rfl) (amount := a.amount)
        (program := mint.owner) rfl rfl rfl rfl rfl (closes_idem _ _ _) (fun hc => ?_) vacct ndst nwal
        (by rw [rd.2.2]; simpa [ha] using hok.2) (by rw [rd.2.1, ha]) inv
        (by simpa only [sweepOf, planOf_closes] using ops) out)
      have := hrent hc
      simpa only [sweepOf, ha, hk.native.iff hk.inj] using this
    · simp at ht
  | stray now v s kind dec vault authority acct mint wallet tprog t a rent close dacc plan accts h1 h2 hdest
      W W' dst rd vacct ndst nwal hdacc hrent fee ops =>
    have ht := check_stray_account_spec a authority.key mint.key mint.owner close
    rw [h2, WP.spec_ok] at ht
    split at ht
    · simp at ht
    · split at ht
      · simp at ht
      · rename_i hok _
        simp only [not_not, core.result.Result.Ok.injEq] at ht hok
        subst ht
        obtain ⟨-, -, -, -, -, -, -, -, -, -, -, ha⟩ := stray_accounts accts
        refine (fun h => ⟨h.1, h.2.1⟩) (sweep_ledger hk.inj hk.native now (.inr ⟨kind, rfl⟩) (amount := a.amount)
          (program := mint.owner) rfl rfl rfl rfl rfl (closes_idem _ _ _) (fun hc => ?_) vacct ndst nwal
          (by rw [rd.2.2]; simpa [ha] using hok.2) (by rw [rd.2.1, ha]) inv
        (by simpa only [sweepOf, planOf_closes] using ops) out)
        have := hrent hc
        simpa only [sweepOf, ha, hk.native.iff hk.inj] using this
  | sweepSol now v s index bump held excess W W' vault sleeve walletA system h accts hex hheld vsl vvt hsv nwal ops =>
    obtain ⟨-, -, -, -, -, hvk, hlt, hsk⟩ := sweep_sol_accounts accts hb
    obtain ⟨least, hex'⟩ : ∃ least, excess = if index.val = 0 then W.lam vault.key - least else 0 := by
      split at hex
      · obtain ⟨lam, minimum, x, hlam, hx, rfl⟩ := hex
        have hxs := vault_excess_spec lam minimum
        rw [hx, WP.spec_ok] at hxs
        rename_i h0
        exact ⟨minimum.val, by rw [ite_eq_left h0, hxs, ← hlam]⟩
      · rename_i h0
        exact ⟨0, by rw [ite_eq_right h0, hex]⟩
    obtain ⟨bal, link, -⟩ := sweep_sol_ledger hk.inj now (by rw [hsk]; exact hd.sleeve index hlt)
      (by rw [hvk]; exact hd.vault)
      rfl hheld hex' vsl vvt hsv nwal inv ops out
    exact ⟨bal, link⟩
  | wrap now v s index bump vault sleeve wsol system tprog t held accts W W' rmint hheld vsl vw hne hsync ops =>
    obtain ⟨-, -, -, -, -, -, -, -, -, -, -, hf, -, -⟩ := wrap_accounts accts hb
    exact wrap_ledger hk.inj hk.wsol now (.inl rfl) rfl rfl hheld vsl vw hne (rmint.trans hf.2.1) hsync inv ops
  | sweepIn now v s bump vault intake sleeve wsol system tprog t held h accts W W' rmint hheld vin vw hne hsync ops =>
    obtain ⟨-, -, -, -, -, -, -, -, -, -, -, -, hf, -, -⟩ := sweep_in_accounts accts hb
    exact wrap_ledger hk.inj hk.wsol now (.inr rfl) rfl rfl hheld vin vw hne (rmint.trans hf.2.1) hsync inv ops
  | executeMove now v s vault fromS toS fromA toA mint tprog b1 b2 dec tf tt v' accts hm h1 h2 W W' rf rt
      vfrom vto hne ops =>
    obtain ⟨hsrc, hdst⟩ := move_holding accts hb hd hm
    have hfm : W.mint fromA.key = v.proposal.input_mint := rf.2.2.trans (accts.fromAcct.right).2.2.2.2.2.1
    have htm : W.mint toA.key = v.proposal.input_mint := rt.2.2.trans (accts.toAcct.right).2.2.2.2.2.1
    exact move_ledger (p := proposalOf addr v.proposal) hk.inj hk.native now.val hsrc hdst rfl (u64_le _)
      vfrom vto hne hfm htm inv ops

/-- One `ProgramStep` from a reachable account linked to `s`, with the
    model's ledgers the real balances on `VS`, is a step of the model
    (`Vault.Step`) to a state linked to the reachable account it leaves,
    whose ledgers are the real balances on `VS` after it. `SwapClean`
    holds of every reachable model state (`swap_clean_reach`). -/
theorem program_step_sim {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
    {now : Int} {v v' : state.Vault} {s : Vault.State} {e : Vault.Event} {W W' : Bal}
    (hk : Keys addr env.deployment) (hr : Reachable v) (hl : Links addr v s) (hc : CounterLinked v s)
    (hclean : SwapClean env.deployment s) (hd : Derived C addr env.deployment v)
    (inv : VaultLinked VS addr s W)
    (st : ProgramStep env C addr VS now v s e v' W W') :
    Vault.Step env s e (Vault.after env.deployment now s e) ∧
      Links addr v' (Vault.after env.deployment now s e) ∧
      CounterLinked v' (Vault.after env.deployment now s e) ∧ Reachable v' ∧
      Derived C addr env.deployment v' ∧ VaultLinked VS addr (Vault.after env.deployment now s e) W' := by
  obtain ⟨ha, hl', hc', hr', hseeds⟩ := exec_sim hk hr hl hc hclean hd inv st.exec
  obtain ⟨funds, inv'⟩ := exec_ledger hk hr hd inv st.outside st.exec
  refine ⟨.commit now ha st.runtime funds ?_, links_after hl', hc', hr', derived_of_seeds hseeds hd, inv'⟩
  by_cases ho : v.swap.open = 1#u8
  · exact .inr (.inl (st.sequence ho))
  · left
    have hsw := hl.swap
    cases hs : s.swap with
    | none => rfl
    | some w => rw [hs] at hsw; exact absurd hsw.1 ho

/-! ## A whole run -/

/-- A run of the program is a run of the model: the model reaches the
    run's model state by the run's events (`Vault.Reach`), every account
    along it is linked to its model state (counter included) and reachable
    by the program (`Reachable`, so `Inv` holds), and the model's ledgers
    are the real balances on `VS`. -/
theorem program_trace_sim {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
    {W : Bal} {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W) :
    Vault.Reach env hist s ∧ Links addr v s ∧ CounterLinked v s ∧ Reachable v ∧
      Derived C addr env.deployment v ∧ VaultLinked VS addr s W := by
  induction tr with
  | opened Hi h hh now o t v0 v1 v2 v4 bump hash wallet agent intake vk sl setup config mode fee ctr p
      hz hrs h1 h2 hctr h4 hsigner hcfg hfloat hintake hvk hsl derived wrapper runtime funds W linked =>
    obtain ⟨hl, hc, -, -, -, -, -, -, -, -, hallow⟩ :=
      wallet_open_refines_model Hi h hh addr env.deployment env.signed now o t v0 v1 v2 v4 bump hash wallet
        agent intake vk sl config ctr p hz h1 h2 hctr h4 hsigner hcfg
    have ha := hallow setup mode fee hrs hfloat hk.inj hk.zero hk.wsol hk.usdc hintake hvk hsl wrapper
    exact ⟨.next .nil (.commit now ha runtime funds (.inl rfl)), links_after hl, hc,
      .opened (.mk Hi h hh v0 v1 v2 v4 bump hash wallet agent intake vk sl config ctr p hz h1 h2 hctr h4), derived,
      linked⟩
  | step _ st ih =>
    obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := ih
    obtain ⟨hs, hl', hc', hr', hd', inv'⟩ :=
      program_step_sim hk hr hl hc (swap_clean_reach hreach) hd inv st
    exact ⟨.next hreach hs, hl', hc', hr', hd', inv'⟩
  | deposit _ now src k hk' nsrc dep runtime ih =>
    obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := ih
    obtain ⟨funds, inv'⟩ := deposit_ledger (d := env.deployment) hk.inj now hk' nsrc inv dep
    exact ⟨.next hreach (.commit now trivial runtime funds (.inr (.inr ⟨_, _, _, _, _, rfl⟩))),
      links_after hl, hc, hr, hd, inv'⟩

/-! ## The model's whole-run results, for the accounts a run reaches

Each takes a `ProgramTrace` (and `Keys`), so each rests on the hypotheses
listed in `Exec`, `ProgramStep` and `ProgramTrace.opened`. -/

/-- The account's flags read through `Links`. -/
theorem unlocked_of_links {addr : Bytes32 → Spec.Address} {v : state.Vault} {s : Vault.State}
    (hl : Links addr v s) (h : s.locked = false) : v.locked_down = 0#u8 := by
  have := hl.locked; rw [h] at this; by_contra hne; simp [hne] at this

theorem not_exiting_of_links {addr : Bytes32 → Spec.Address} {v : state.Vault} {s : Vault.State}
    (hl : Links addr v s) (h : s.exitTo = none) : v.exiting ≠ 1#u8 := by
  intro h1; have := hl.exitTo; simp [h, exitToOf, h1] at this

theorem exitTo_of_links {addr : Bytes32 → Spec.Address} {v : state.Vault} {s : Vault.State}
    (hl : Links addr v s) (h1 : v.exiting = 1#u8) : s.exitTo = some (addr v.exit_destination) := by
  rw [hl.exitTo]; simp [exitToOf, h1]

/-- The run's model state is reachable in the model. -/
theorem program_reach {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop} {W : Bal}
    {hist : List Vault.Event}
    {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W) : Vault.Reach env hist s :=
  (program_trace_sim hk tr).1

/-- `destination_is_opening_wallet`: every enrolled destination of the account is its
    creator wallet, whose passkey signed the opening (kind 14) with the
    deployment's committed setup, in the run. -/
theorem program_destination_is_opening_wallet {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W : Bal}
    {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W) :
    ∀ x ∈ destinationsOf v, addr x = addr v.creator_wallet ∧ Vault.ConfirmedBy env s.cfg (addr x) hist := by
  obtain ⟨hreach, hl, -, -, -⟩ := program_trace_sim hk tr
  intro x hx
  have hm : addr x ∈ s.destinations := by rw [hl.destinations]; exact List.mem_map_of_mem hx
  have := Vault.destination_is_opening_wallet hreach _ hm
  rw [hl.creator] at this
  exact this

/-- `exit_target`: an exit in effect on the account goes to its creator
    wallet, confirmed as above. -/
theorem program_exit_target {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W : Bal}
    {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W) (he : v.exiting = 1#u8) :
    addr v.exit_destination = addr v.creator_wallet ∧
      Vault.ConfirmedBy env s.cfg (addr v.exit_destination) hist := by
  obtain ⟨hreach, hl, -, -, -⟩ := program_trace_sim hk tr
  have hx := exitTo_of_links hl he
  have := Vault.exit_target hreach hx
  rw [hl.creator] at this
  exact this

/-- `payout_to_confirmed_wallet`: every beneficiary of a further
    instruction's payouts (its model event's `beneficiaries`) is the
    account's creator wallet, confirmed as above. -/
theorem program_payout_to_confirmed_wallet {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int} {e : Vault.Event}
    {w : Spec.Address}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s e v' W W1) (paid : w ∈ Vault.beneficiaries env.deployment e) :
    w = addr v.creator_wallet ∧ Vault.ConfirmedBy env s.cfg w hist := by
  obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := program_trace_sim hk tr
  have hs := (program_step_sim hk hr hl hc (swap_clean_reach hreach) hd inv st).1
  have := Vault.payout_to_confirmed_wallet hreach hs paid
  rw [hl.creator] at this
  exact this

/-- `action_counters_unique`: no passkey counter is used twice in the run. -/
theorem program_action_counters_unique {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W : Bal}
    {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W) :
    (hist.filterMap Vault.Event.counterUsed).Nodup :=
  Vault.action_counters_unique (program_reach hk tr)

/-- `executed_proposals_unique`: no proposal sequence number is executed
    (`finish_swap` or `execute_move`) twice in the run. -/
theorem program_executed_proposals_unique {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W : Bal}
    {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W) :
    (hist.filterMap Vault.Event.executed).Nodup :=
  Vault.executed_proposals_unique (program_reach hk tr)

/-- `passkey_events_signed`: a further instruction that needs the passkey
    passed the model's passkey check (`Vault.verify`) at the instruction's own
    time `now`, over exactly the kind, ticket and terms of its event
    (`Vault.Event.request`), and the account's counter moves from the ticket's
    to the next. So the signature had not expired and expires within 900
    seconds. No other instruction changes the counter. The opening is not a
    further instruction: `ProgramTrace.opened` holds its check
    (`OpeningWrapper.verify`). That check runs outside the extracted rules, so
    `Exec` assumes it. -/
theorem program_passkey_events_signed {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int} {e : Vault.Event}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s e v' W W1) :
    (e.passkeySigned = true → ∃ kind t payload, e.request s = some (kind, t, payload) ∧
      Vault.verify env.deployment env.signed s now kind t payload ∧
      u64 v.action_counter = t.counter ∧ u64 v'.action_counter = t.counter + 1) ∧
    (e.passkeySigned = false → u64 v'.action_counter = u64 v.action_counter) := by
  obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := program_trace_sim hk tr
  obtain ⟨ha, -, hc', -⟩ := exec_sim hk hr hl hc (swap_clean_reach hreach) hd inv st.exec
  obtain ⟨hs, -⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd inv st
  have hopen : s.opened = true := by rw [hl.opened]; simpa using (reachable_inv hr).opened.1
  obtain ⟨-, hcfg, -⟩ := Vault.settings_fixed (.next .nil hs) hopen
  have hcfg : (Vault.controlAfter now s e).cfg = s.cfg := hcfg
  unfold CounterLinked at hc hc'
  refine ⟨fun h => ?_, fun h => ?_⟩
  · obtain ⟨kind, t, payload, req, sig, -, next⟩ := Vault.signed_request ha h
    rw [hcfg] at sig
    exact ⟨kind, t, payload, req, sig, hc.symm.trans sig.2.1.symm, hc'.symm.trans next⟩
  · obtain ⟨-, -, -, -, hcount, -⟩ := Vault.unsigned_step_keeps_routing hs h
    have hcount : (Vault.controlAfter now s e).counter = s.counter := hcount
    rw [← hc', ← hc, hcount]

/-- A further `remove_token` takes exactly one token off one sleeve's list,
    and only where that leaves nothing behind: the sleeve is expandable and
    listed the token, none of its positions holds units of it, and no approval to trade
    it there was in time. Afterwards the sleeve lists the other tokens, in
    the same order, no proposal or sale list trades the token there, and the
    other sleeves are as they were. That the passkey signed this mint and sleeve is
    `program_passkey_events_signed`. -/
theorem program_removal_holds_none {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int}
    {i : Nat} {m : Spec.Address} {t : Vault.Ticket}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s (.unlist i m t) v' W W1) :
    ∃ (sleeve : U8) (mint : Bytes32), i = sleeve.val ∧ m = addr mint ∧
      i < v.sleeve_count.val ∧ (sleeveAt v i).strict = 2#u8 ∧ mint ∈ listedOf v i ∧
      HoldsNone (sleeveAt v i) mint ∧ ¬ ApprovedToTrade v now sleeve mint ∧
      listedOf v' i = (listedOf v i).filter (· ≠ mint) ∧
      (v'.proposal.state = 0#u8 ∨ ¬ ProposalTrades v'.proposal sleeve mint) ∧
      (v'.sales.status = 0#u8 ∨ ¬ SalesTrade v'.sales sleeve mint) ∧
      ∀ j, j < 4 → j ≠ i → sleeveAt v' j = sleeveAt v j := by
  obtain ⟨-, -, -, hr, -⟩ := program_trace_sim hk tr
  have hb := (reachable_inv hr).bound
  cases st.exec with
  | removeToken now _ _ _ sleeve mint c ps _ h1 passkey hctr h2 =>
    obtain ⟨hadd, hm, hn, ha⟩ := (check_remove_token_ok hb).mp h1
    have hc := check_add_token_spec v sleeve hb
    rw [hadd] at hc
    simp only [WP.spec_ok] at hc
    have hlt : sleeve.val < v.sleeve_count.val := by
      by_contra h; simp [h] at hc
    have h4 : sleeve.val < 4 := by unfold SleeveBound at hb; omega
    have hconf : v.creator_confirmed = 1#u8 ∧ (sleeveAt v sleeve.val).strict = 2#u8 := by
      by_contra h; simp [hlt, h] at hc
    have hrm := remove_token_spec (passkeyWrite v c ps) sleeve mint h4
    rw [h2, WP.spec_ok] at hrm
    obtain ⟨sl', rfl, -, hls⟩ := hrm
    refine ⟨sleeve, mint, rfl, rfl, hlt, hconf.2, hm, hn, ha, ?_, ?_, ?_, fun j hj hji => ?_⟩
    · rw [listedOf_eq, sleeveAt_set_same _ h4]; exact hls
    · by_cases h : ProposalTrades v.proposal sleeve mint
      · left; simp [setSleeve, dropTrades, h]
      · right; simp [setSleeve, dropTrades, h]
    · by_cases h : SalesTrade v.sales sleeve mint
      · left; simp [setSleeve, dropTrades, h]
      · right; simp [setSleeve, dropTrades, h]
    · rw [sleeveAt_set _ h4 hj]
      simp only [hji, ↓reduceIte]
      rfl

/-- `withdrawal_authorized`: a further `withdraw` passed the model's passkey
    check for its exact terms at its own time `now`, and pays the creator
    wallet's own token account: the account is the associated token account
    the program derives from that wallet, the mint and the mint's token
    program (`C.ata`), and the program read the wallet as its owner. It pays
    no more than the model's treasury holds, and the account's counter moves
    past the ticket's. -/
theorem program_withdrawal_authorized {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int}
    {w : Vault.Withdrawal} {payee : Vault.Payee} {t : Vault.Ticket}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s (.withdraw w payee t) v' W W1) :
    Vault.verify env.deployment env.signed s now 3 t (.withdraw w) ∧
      w.wallet = addr v.creator_wallet ∧ payee.owner = w.wallet ∧
      (∃ mint, w.mint = addr mint ∧
        payee.account = addr (C.ata v.creator_wallet mint (C.mintOwner mint))) ∧ w.amount > 0 ∧ w.amount ≤ Spec.max64 ∧
      (w.amount : Int) ≤ s.tokens w.mint (Vault.treasury env.deployment w.mint) ∧
      u64 v'.action_counter = t.counter + 1 := by
  obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := program_trace_sim hk tr
  obtain ⟨hs, -, hc', -⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd inv st
  obtain ⟨ha, -⟩ := exec_sim hk hr hl hc (swap_clean_reach hreach) hd inv st.exec
  obtain ⟨-, -, -, -, hw, ho, hpos, hmax, hbal, hz⟩ := Vault.withdrawal_authorized hreach hs
  have hw : w.wallet = addr v.creator_wallet := hl.creator ▸ hw
  have hacc : ∃ mint, w.mint = addr mint ∧
      payee.account = addr (C.ata v.creator_wallet mint (C.mintOwner mint)) := by
    cases st.exec with
    | withdraw _ _ _ _ ds dest amount p c ps _ _ vault treasury src dst mintA tprog ixs b2 dec ts td accts
        hds h1 passkey hctr hmo =>
      obtain ⟨-, -, -, -, -, -, -, -, -, -, -, -, -, -, hdst, -⟩ :=
        withdraw_accounts accts (reachable_inv hr).bound
      refine ⟨mintA.key, rfl, ?_⟩
      show addr dst.key = _
      rw [hdst, hmo, hk.inj hw]
  refine ⟨ha.2.2.2.2, hw, ho, hacc, hpos, hmax, hbal, ?_⟩
  rw [← hz]; exact hc'.symm

/-- `begin_authorized`: a further `begin_swap` runs a proposal the passkey
    approved in the run (`ApprovedBy`), by the agent key, on an account
    neither locked down nor exiting, with `finish_swap` next. -/
theorem program_begin_authorized {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int}
    {signer : Spec.Address} {p : Vault.Proposal} {a : Vault.SwapAccounts}
    {following : Option (Nat × Vault.SwapAccounts)} {payee : Vault.Payee}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s (.beginSwap signer p a following payee) v' W W1) :
    Vault.ApprovedBy env s.cfg p hist ∧ signer = addr v.proposer ∧ v.locked_down = 0#u8 ∧
      v.exiting ≠ 1#u8 ∧ following = some (5, a) := by
  obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := program_trace_sim hk tr
  obtain ⟨hs, -⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd inv st
  obtain ⟨happ, hsig, hlock, hex, hnext, -⟩ := Vault.begin_authorized hreach hs
  refine ⟨happ, hl.agent ▸ hsig, ?_, ?_, hnext⟩
  · exact unlocked_of_links hl hlock
  · exact not_exiting_of_links hl hex

/-- `finish_authorized`: a further `finish_swap` executes a proposal the
    passkey approved in the run, the model's input fell by its amount and
    its output rose by at least its minimum (`Settles`), on an account
    neither locked down nor exiting. -/
theorem program_finish_authorized {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int}
    {p : Vault.Proposal} {a : Vault.SwapAccounts} {route : Spec.Address} {n : Nat}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s (.finishSwap p a route n) v' W W1) :
    Vault.ApprovedBy env s.cfg p hist ∧ Vault.Settles s p a n ∧ v.locked_down = 0#u8 ∧
      v.exiting ≠ 1#u8 := by
  obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := program_trace_sim hk tr
  obtain ⟨hs, -⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd inv st
  obtain ⟨happ, hset, hlock, hex, -⟩ := Vault.finish_authorized hreach hs
  refine ⟨happ, hset, ?_, ?_⟩
  · exact unlocked_of_links hl hlock
  · exact not_exiting_of_links hl hex

/-- `move_authorized`: a further `execute_move` carries out a move the
    passkey approved in the run on its own, never in a sale list
    (`ApprovedAlone`), on an account neither locked down nor exiting and
    with no swap open, and empties the model's
    proposal slot. -/
theorem program_move_authorized {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int} {p : Vault.Proposal}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s (.executeMove p) v' W W1) :
    (∃ t, Vault.ApprovedAlone env s.cfg p t hist) ∧ p.isMove = true ∧ v.locked_down = 0#u8 ∧ v.exiting ≠ 1#u8 ∧
      v.swap.open ≠ 1#u8 ∧ (Vault.after env.deployment now s (.executeMove p)).slot = .empty := by
  obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := program_trace_sim hk tr
  obtain ⟨hs, -⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd inv st
  obtain ⟨happ, hmv, hlock, hex, hsw, hslot⟩ := Vault.move_authorized hreach hs
  have hsl := hl.swap
  rw [hsw] at hsl
  exact ⟨happ, hmv, unlocked_of_links hl hlock, not_exiting_of_links hl hex, hsl, hslot⟩

/-- `move_effect`: a further `execute_move` moves between two different
    sleeves of the account, in a reserve asset, between two different
    holdings; the source sleeve's holding falls by exactly the amount and
    the destination's rises by exactly it, no other token balance changes,
    and the step pays no one. The model's ledgers are the real balances on
    `VS` before and after it (`program_trace_sim`). -/
theorem program_move_effect {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int} {p : Vault.Proposal}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s (.executeMove p) v' W W1) :
    let z := Vault.after env.deployment now s (.executeMove p)
    let src := Vault.holding env.deployment p.sleeve p.input
    let dst := Vault.holding env.deployment p.toSleeve p.input
    p.sleeve < v.sleeve_count.val ∧ p.toSleeve < v.sleeve_count.val ∧ p.sleeve ≠ p.toSleeve ∧
      Vault.isReserve env.deployment p.input ∧ src ≠ dst ∧
      z.tokens p.input src = s.tokens p.input src - p.amount ∧
      z.tokens p.input dst = s.tokens p.input dst + p.amount ∧
      (∀ m a, (m ≠ p.input ∨ (a ≠ src ∧ a ≠ dst)) → z.tokens m a = s.tokens m a) ∧
      Vault.beneficiaries env.deployment (.executeMove p) = [] := by
  obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := program_trace_sim hk tr
  obtain ⟨hs, -⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd inv st
  obtain ⟨h1, h2, h3, h4, h5, h6, h7, -, h9, -, -, h12, -⟩ := Vault.move_effect hreach hs
  exact ⟨hl.count ▸ h1, hl.count ▸ h2, h3, h4, h5, h6, h7, h9, h12⟩

/-! ## Sale lists -/

/-- `sales_only_sell`: every sale list the agent recorded or the passkey
    approved in the run holds one to eight entries with different sequence
    numbers, each a sale (`SaleOnly`): not a move, in a trading sleeve of
    the vault and never the treasury, into that sleeve's own reserve, for a
    positive amount and minimum. -/
theorem program_sales_only_sell {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W : Bal}
    {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W) :
    ∀ ps, ((∃ signer, Vault.Event.recordSales signer ps ∈ hist) ∨ ∃ t, Vault.Event.approveSales ps t ∈ hist) →
      ps ≠ [] ∧ ps.length ≤ 8 ∧ (ps.map (·.seq)).Nodup ∧ ∀ p ∈ ps, Vault.SaleOnly s.cfg p :=
  Vault.sales_only_sell (program_reach hk tr)

/-- `loaded_sale_authorized`: a further `load_sale` is the agent's, on an
    account neither locked down nor exiting, with the proposal slot empty
    and no swap open, and puts in the slot one sale of a list the passkey
    signed whole in the run (`ApprovedInList`), approved when the list was.
    That sale is then no longer in the list, and no real balance changes. -/
theorem program_loaded_sale_authorized {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int}
    {signer : Spec.Address} {p : Vault.Proposal}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s (.loadSale signer p) v' W W1) :
    signer = addr v.proposer ∧ v.locked_down = 0#u8 ∧ v.exiting ≠ 1#u8 ∧ v.swap.open ≠ 1#u8 ∧
      (∃ t, Vault.ApprovedInList env s.cfg p t hist) ∧
      proposalOf addr v'.proposal = p ∧ v'.proposal.state = 2#u8 ∧
      v'.proposal.approved_at = v.sales.approved_at ∧
      (∀ q ∈ (salesOf addr v'.sales).held, q.seq ≠ p.seq ∧ q ∈ (salesOf addr v.sales).held) ∧ W1 = W := by
  obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := program_trace_sim hk tr
  obtain ⟨hs, hl', -⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd inv st
  obtain ⟨hsig, hlock, hex, -, hsw, happ, -, hleft, -⟩ := Vault.loaded_sale_authorized hreach hs
  have hsl := hl.swap
  rw [hsw] at hsl
  rw [hl'.sales, hl.sales] at hleft
  have hslot : proposalOf addr v'.proposal = p ∧ v'.proposal.state = 2#u8 ∧
      v'.proposal.approved_at = v.sales.approved_at ∧ W1 = W := by
    cases st.exec with
    | loadSale now _ _ executor index _ h1 h2 =>
      have c1 := check_load_spec v executor now index
      rw [h1] at c1
      obtain ⟨-, -, -, -, -, -, -, -, hi8, -⟩ := (WP.spec_ok _).mp c1 rfl
      have h := load_spec v index hi8
      rw [h2, WP.spec_ok] at h
      simp only [WP.uncurry'_pair] at h
      have hL := h.2 trivial
      exact ⟨hL.terms addr, hL.state, hL.approved, rfl⟩
  exact ⟨hl.agent ▸ hsig, unlocked_of_links hl hlock, not_exiting_of_links hl hex, hsl, happ,
    hslot.1, hslot.2.1, hslot.2.2.1, hleft, hslot.2.2.2⟩

/-- `sales_loaded_once`: no sale of a list is loaded twice in the run. With
    `program_executed_proposals_unique`, each is carried out at most once. -/
theorem program_sales_loaded_once {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W : Bal}
    {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W) :
    (hist.filterMap Vault.Event.loaded).Nodup :=
  Vault.sales_loaded_once (program_reach hk tr)

/-- `lock_and_exit_final` and `settings_fixed`: a further instruction keeps a lock
    down and an exit in effect, runs a trade (`Trades`) only on an account
    neither locked down nor exiting, and keeps the model's configuration
    and the creator wallet. -/
theorem program_lock_and_exit_final {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int} {e : Vault.Event}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s e v' W W1) :
    (v.locked_down ≠ 0#u8 → v'.locked_down ≠ 0#u8) ∧ (v.exiting = 1#u8 → v'.exiting = 1#u8) ∧
      (Vault.Trades e → v.locked_down = 0#u8 ∧ v.exiting ≠ 1#u8) ∧
      (Vault.after env.deployment now s e).cfg = s.cfg ∧ addr v'.creator_wallet = addr v.creator_wallet := by
  obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := program_trace_sim hk tr
  obtain ⟨hs, hl', -⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd inv st
  obtain ⟨fl, fe, ft⟩ := Vault.lock_and_exit_final hs
  have hopen : s.opened = true := by rw [hl.opened]; simpa using (reachable_inv hr).opened.1
  obtain ⟨-, hcfg, hcr⟩ := Vault.settings_fixed (.next .nil hs) hopen
  refine ⟨fun h => ?_, fun h => ?_, fun h => ?_, hcfg, by rw [← hl'.creator, ← hl.creator, hcr]⟩
  · have := fl (by rw [hl.locked]; simpa using h)
    rw [hl'.locked] at this; simpa using this
  · have := fe (by rw [exitTo_of_links hl h]; rfl)
    rw [hl'.exitTo] at this
    by_contra hn; simp [exitToOf, hn] at this
  · obtain ⟨hlock, hex⟩ := ft h
    refine ⟨?_, fun h1 => ?_⟩
    · exact unlocked_of_links hl hlock
    · exact not_exiting_of_links hl hex h1

/-! ## The model's ledger results, for the real balances a run reaches -/

/-- The real balances of a further step, on `VS`: each account's lamports
    change by the model's moves (`Vault.moves`), and its units are the
    model's ledger after the event (`Vault.tokenAfter`) for the mint it
    holds. -/
theorem program_step_balances {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int} {e : Vault.Event}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s e v' W W1) :
    Vault.Step env s e (Vault.after env.deployment now s e) ∧
    ∀ k, VS k →
      (W1.lam k : Int) = W.lam k + Spec.net (· == addr k) (Vault.moves env.deployment e) ∧
      (W.amt k : Int) = s.tokens (addr (W.mint k)) (addr k) ∧
      (W1.amt k : Int) = Vault.tokenAfter env.deployment s e (addr (W1.mint k)) (addr k) := by
  obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := program_trace_sim hk tr
  have inv0 := inv
  obtain ⟨hs, -, -, -, -, inv'⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd inv0 st
  refine ⟨hs, fun k hk' => ⟨?_, ?_, ?_⟩⟩
  · rw [← (inv' k hk').1, ← (inv0 k hk').1]; rfl
  · rw [(inv0 k hk').2]; simp
  · have := (inv' k hk').2 (W1.mint k); simp only [↓reduceIte] at this; rw [← this]; rfl

/-- `lamports_conserved` for real lamports: over accounts of `VS` that
    every model move of a further step goes from and to, the step keeps
    the sum of their lamports. -/
theorem program_lamports_conserved {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int} {e : Vault.Event}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s e v' W W1)
    (ks : List Bytes32) (unique : ks.Nodup) (hvs : ∀ k ∈ ks, VS k)
    (covered : ∀ m ∈ Vault.moves env.deployment e, m.src ∈ ks.map addr ∧ m.dst ∈ ks.map addr) :
    (ks.map fun k => (W1.lam k : Int)).sum = (ks.map fun k => (W.lam k : Int)).sum := by
  obtain ⟨hreach, hl, hc, hr, hd, inv⟩ := program_trace_sim hk tr
  have inv0 := inv
  obtain ⟨hs, -, -, -, -, inv'⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd inv0 st
  have hcon := Vault.lamports_conserved (.next .nil hs) (ks.map addr) (unique.map hk.inj)
    (by intro e' he' m hm; rw [List.mem_singleton] at he'; subst he'; exact covered m hm)
  simp only [List.map_map] at hcon
  have h1 : ks.map (fun k => (W1.lam k : Int)) =
      ks.map ((Vault.after env.deployment now s e).lamports ∘ addr) :=
    List.map_congr_left fun k hk' => ((inv' k (hvs k hk')).1).symm
  have h0 : ks.map (fun k => (W.lam k : Int)) = ks.map (s.lamports ∘ addr) :=
    List.map_congr_left fun k hk' => ((inv0 k (hvs k hk')).1).symm
  rw [h1, h0]; exact hcon

/-- `treasury_never_trades`: in the account and history of any run, the
    treasury (sleeve 0) lists no token and none was ever added, no waiting
    or approved swap proposal names it, no swap proposal for it was ever
    recorded or approved, and no swap ever began or finished in it. -/
theorem program_treasury_never_trades {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W : Bal}
    {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W) :
    listedOf v 0 = [] ∧
      (v.proposal.state = 1#u8 ∨ v.proposal.state = 2#u8 → v.proposal.kind ≠ 3#u8 →
        v.proposal.sleeve ≠ 0#u8) ∧
      (∀ m t, Vault.Event.enroll 0 m t ∉ hist) ∧
      (∀ signer p, Vault.Event.record signer p ∈ hist → p.isMove = false → p.sleeve ≠ 0) ∧
      (∀ p t, Vault.Event.approve p t ∈ hist → p.isMove = false → p.sleeve ≠ 0) ∧
      (∀ signer p a following payee, Vault.Event.beginSwap signer p a following payee ∈ hist → p.sleeve ≠ 0) ∧
      (∀ p a route n, Vault.Event.finishSwap p a route n ∈ hist → p.sleeve ≠ 0) := by
  obtain ⟨hreach, hl, -, hr, -⟩ := program_trace_sim hk tr
  obtain ⟨hlist, henroll, hslot, hrec, happ, hbegin, hfin⟩ := Vault.treasury_never_trades hreach
  refine ⟨?_, fun hst hkd h0 => ?_, henroll, hrec, happ, hbegin, hfin⟩
  · have h := hl.listed 0 (by have := (reachable_inv hr).setup.count.1; omega)
    rw [hlist] at h
    exact List.map_eq_nil_iff.mp h.symm
  · refine hslot (proposalOf addr v.proposal) ?_ (by simp [proposalOf, hkd]) (by simp [proposalOf, h0])
    rw [hl.slot, slotOf]
    rcases hst with e | e
    · left; simp [e]
    · right; exact ⟨i64 v.proposal.approved_at, by simp [e]⟩

/-- `sleeve_token_debit_classified`: a further instruction that lowers any
    sleeve's balance of a mint is one of four things: a `begin_swap` by the
    agent key of a proposal the passkey approved in the run, for exactly its
    amount; a `withdraw` from the treasury to an account the creator wallet
    owns, for exactly its amount; an `execute_move` into another sleeve that
    the passkey approved in the run, for exactly its amount; or a sweep that
    pays someone, and only the creator wallet. A `finish_swap` is not among
    them, by the token-program fact `Exec.finishSwap` assumes (`hsleeves`).
    The model's ledgers are the real balances on `VS`
    (`program_step_balances`). -/
theorem program_sleeve_token_debit_classified {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int} {e : Vault.Event}
    {m : Spec.Address} {i : Nat}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s e v' W W1) :
    let z := Vault.after env.deployment now s e
    let acct := Vault.holding env.deployment i m
    z.tokens m acct < s.tokens m acct →
      (∃ signer p a following payee, e = .beginSwap signer p a following payee ∧ p.input = m ∧
        Vault.holding env.deployment p.sleeve m = acct ∧ signer = addr v.proposer ∧
        Vault.ApprovedBy env s.cfg p hist ∧ z.tokens m acct = s.tokens m acct - p.amount) ∨
      (∃ w payee t, e = .withdraw w payee t ∧ w.mint = m ∧ Vault.treasury env.deployment m = acct ∧
        payee.owner = addr v.creator_wallet ∧ Vault.ConfirmedBy env s.cfg (addr v.creator_wallet) hist ∧
        z.tokens m acct = s.tokens m acct - w.amount) ∨
      (∃ p, e = .executeMove p ∧ p.isMove = true ∧ p.input = m ∧
        Vault.holding env.deployment p.sleeve m = acct ∧ p.sleeve < v.sleeve_count.val ∧
        p.toSleeve < v.sleeve_count.val ∧ p.sleeve ≠ p.toSleeve ∧ Vault.ApprovedBy env s.cfg p hist ∧
        z.tokens m acct = s.tokens m acct - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        Vault.beneficiaries env.deployment e ≠ [] ∧
        (∀ b ∈ Vault.beneficiaries env.deployment e, b = addr v.creator_wallet) ∧
        Vault.ConfirmedBy env s.cfg (addr v.creator_wallet) hist) := by
  intro z acct less
  obtain ⟨hreach, hl, -⟩ := program_trace_sim hk tr
  obtain ⟨hs, -⟩ := program_step_balances hk tr st
  have h := Vault.sleeve_token_debit_classified hreach hs less
  rw [hl.creator, hl.count, hl.agent] at h
  exact h

/-- `treasury_debits_to_owner_or_sleeve`: where the treasury's account for a mint is no
    other sleeve's (true on chain: associated token accounts of different
    authorities), a further instruction that lowers its balance is a
    passkey-signed `withdraw` to the creator wallet's own account, a move
    out of it that the passkey approved in the run, or a sweep that pays
    someone, and only the creator wallet. The model's ledgers are the real balances on `VS`
    (`program_step_balances`). -/
theorem program_treasury_debits_to_owner_or_sleeve {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int} {e : Vault.Event}
    {m : Spec.Address}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s e v' W W1)
    (apart : ∀ j, j ≠ 0 → Vault.holding env.deployment j m ≠ Vault.treasury env.deployment m)
    (less : (Vault.after env.deployment now s e).tokens m (Vault.treasury env.deployment m) <
      s.tokens m (Vault.treasury env.deployment m)) :
    (∃ w payee t, e = .withdraw w payee t ∧ e.passkeySigned = true ∧ w.mint = m ∧
        payee.owner = addr v.creator_wallet ∧
        (Vault.after env.deployment now s e).tokens m (Vault.treasury env.deployment m) =
          s.tokens m (Vault.treasury env.deployment m) - w.amount) ∨
      (∃ p, e = .executeMove p ∧ p.sleeve = 0 ∧ p.input = m ∧
        p.toSleeve ≠ 0 ∧ p.toSleeve < v.sleeve_count.val ∧ Vault.ApprovedBy env s.cfg p hist ∧
        (Vault.after env.deployment now s e).tokens m (Vault.treasury env.deployment m) =
          s.tokens m (Vault.treasury env.deployment m) - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        Vault.beneficiaries env.deployment e ≠ [] ∧
        ∀ b ∈ Vault.beneficiaries env.deployment e, b = addr v.creator_wallet) := by
  obtain ⟨hreach, hl, -⟩ := program_trace_sim hk tr
  obtain ⟨hs, -⟩ := program_step_balances hk tr st
  have h := Vault.treasury_debits_to_owner_or_sleeve hreach hs apart less
  rw [hl.creator, hl.count] at h
  exact h

/-- `wrap_scope` and `sweep_in_scope` for real lamports: a further
    `wrap_sol` or `sweep_in` changes the lamports of the accounts of `VS`
    only by the one move from a sleeve `i` of the vault (`wrap_sol`) to its
    wrapped-SOL account, or from the deposit address (`sweep_in`) to the
    wrapped-SOL account of a sleeve `i`, on an opened vault. The statement
    does not say that this `i` is 0, though the step's account checks use sleeve 0. -/
theorem program_wrap_scope {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int} {e : Vault.Event}
    {a b : Spec.Address} {n : Nat}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s e v' W W1)
    (he : e = .wrap a b n ∨ e = .sweepIn a b n) :
    s.opened ∧ ∃ i, i < s.cfg.count ∧ ∀ k, VS k → (W1.lam k : Int) = W.lam k + Spec.net (· == addr k)
      [⟨if e = .wrap a b n then env.deployment.sleeveAt i else env.deployment.intake,
        env.deployment.wrappedAt i, n⟩] := by
  obtain ⟨hs, hb⟩ := program_step_balances hk tr st
  rcases he with rfl | rfl
  · obtain ⟨ho, i, hi, hm⟩ := Vault.wrap_scope hs
    refine ⟨ho, i, hi, fun k hk' => ?_⟩
    rw [(hb k hk').1, hm]; simp
  · obtain ⟨ho, -, hm⟩ := Vault.sweep_in_scope hs
    obtain ⟨-, hl, -, hr, -⟩ := program_trace_sim hk tr
    have h0 : 0 < s.cfg.count := by rw [hl.count]; exact (reachable_inv hr).setup.count.1
    refine ⟨ho, 0, h0, fun k hk' => ?_⟩
    rw [(hb k hk').1, hm]; simp [Vault.Deployment.wrapped]

/-- `stray_scope` for a run: a further `sweep_stray` pays the account's
    creator wallet, sweeps an account the deposit address (kind 0) or the
    vault (kind 1) owns, and its tokens go to the wallet's own account. -/
theorem program_stray_scope {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W W1 : Bal}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int}
    {kind : Nat} {w : Vault.Sweep}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (st : ProgramStep env C addr VS now v s (.stray kind w) v' W W1) :
    w.wallet = addr v.creator_wallet ∧ w.owner = w.authority ∧
      ((kind = 0 ∧ w.authority = env.deployment.intake) ∨ (kind = 1 ∧ w.authority = env.deployment.vault)) ∧
      Vault.tokenTarget env.deployment w := by
  obtain ⟨-, hl, -⟩ := program_trace_sim hk tr
  obtain ⟨hs, -⟩ := program_step_balances hk tr st
  obtain ⟨-, hw, ho, hkd, ht⟩ := Vault.stray_scope hs
  exact ⟨hl.creator ▸ hw, ho, hkd, ht⟩

/-- `wallet_allocations` for a run: every `wallet_open` in a `ProgramTrace`
    enforces the role exclusions, fee bounds, positive wrapped remainder,
    exact sum to `o.held`, the vault's missing rent, ATA rent bound, and exact four opening moves. -/
theorem program_wallet_allocations {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {VS : Bytes32 → Prop} {W : Bal} {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    {o : Vault.Opening} {t : Vault.Ticket}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr VS hist v s W)
    (hmem : Vault.Event.walletOpen o t ∈ hist) :
    o.vaultRentCharge = env.deployment.vaultRent - ((Vault.initial env).lamports env.deployment.vault).toNat ∧
    o.ataRentCharge ≤ env.deployment.ataRent - ((Vault.initial env).lamports env.deployment.wrapped).toNat ∧
    o.signer ∉ [0, env.deployment.intake, env.deployment.vault, env.deployment.sleeve,
      o.cfg.recovery, o.cfg.agent] ∧
    o.cfg = env.deployment.committedSetup ∧
    1000000 ≤ o.float ∧ o.float ≤ 10000000 ∧ 0 < Vault.wrapAmount o ∧
    Vault.wrapAmount o + o.vaultRentCharge + o.ataRentCharge + o.float = o.held ∧
    Vault.moves env.deployment (.walletOpen o t) =
      [⟨o.signer, env.deployment.vault, o.vaultRentCharge⟩,
       ⟨o.signer, env.deployment.wrapped, o.ataRentCharge⟩,
       ⟨o.signer, o.cfg.agent, o.float⟩,
       ⟨o.signer, env.deployment.wrapped, Vault.wrapAmount o⟩] := by
  induction tr with
  | opened Hi h hh now o' t' v0 v1 v2 v4 bump hash wallet agent intake vk sl setup config mode fee ctr p
      hz hrs h1 h2 hctr h4 hsigner hcfg hfloat hintake hvk hsl derived wrapper runtime funds W linked =>
    simp only [List.mem_singleton, Vault.Event.walletOpen.injEq] at hmem
    obtain ⟨rfl, rfl⟩ := hmem
    obtain ⟨-, -, -, -, -, -, -, -, -, -, hallow⟩ :=
      wallet_open_refines_model Hi h hh addr env.deployment env.signed now o t v0 v1 v2 v4 bump hash wallet
        agent intake vk sl config ctr p hz h1 h2 hctr h4 hsigner hcfg
    have ha := hallow setup mode fee hrs hfloat hk.inj hk.zero hk.wsol hk.usdc hintake hvk hsl wrapper
    exact Vault.wallet_allocations (.commit now ha runtime funds (.inl rfl))
  | step _ st ih =>
    rcases List.mem_cons.mp hmem with heq | htail
    · cases st.exec <;> simp at heq
    · exact ih htail
  | deposit _ _ _ _ _ _ _ _ ih =>
    rcases List.mem_cons.mp hmem with heq | htail
    · simp [depositOf] at heq
    · exact ih htail

/-! ## Non-vacuity: `ProgramTrace` (with `Keys`) is inhabited -/

section Inhabited

private def witnessKey (b : U8) : Bytes32 :=
  (Array.repeat 32#usize 0#u8).set 0#usize b

@[irreducible]
private def witnessAddr (k : Bytes32) : Spec.Address :=
  k.val.foldl (fun acc b => acc * 256 + b.val) 0

private theorem foldl_base256_inj :
    ∀ {l1 l2 : List U8} {a1 a2 : Nat},
      l1.length = l2.length →
      l1.foldl (fun acc b => acc * 256 + b.val) a1 =
        l2.foldl (fun acc b => acc * 256 + b.val) a2 →
      a1 = a2 ∧ l1 = l2
  | [], [], _, _, _, h => ⟨h, rfl⟩
  | b1 :: t1, b2 :: t2, a1, a2, hlen, h => by
    simp only [List.length_cons, Nat.add_right_cancel_iff] at hlen
    simp only [List.foldl_cons] at h
    obtain ⟨hstep, ht⟩ := foldl_base256_inj hlen h
    have hb1 : b1.val < 256 := b1.hBounds
    have hb2 : b2.val < 256 := b2.hBounds
    have ha : a1 = a2 := by omega
    have hb : b1 = b2 := UScalar.eq_of_val_eq (by omega)
    exact ⟨ha, by rw [hb, ht]⟩

private theorem witnessAddr_inj : Function.Injective witnessAddr := by
  intro k1 k2 h
  unfold witnessAddr at h
  have hlen : k1.val.length = k2.val.length := by simp
  exact Aeneas.Std.Array.ext k1 k2 (foldl_base256_inj hlen h).2

private theorem witnessAddr_zero : witnessAddr zeroKey = 0 := by
  unfold witnessAddr
  decide

private theorem witnessKey_ne {a b : U8} (h : a ≠ b) : witnessKey a ≠ witnessKey b := by
  intro heq
  have h0 : (witnessKey a).val[0]'(by simp) = (witnessKey b).val[0]'(by simp) := by
    rw [heq]
  simp [witnessKey, Aeneas.Std.Array.set_val_eq] at h0
  exact h h0

private theorem witnessAddr_ne {a b : U8} (h : a ≠ b) :
    witnessAddr (witnessKey a) ≠ witnessAddr (witnessKey b) :=
  fun heq => witnessKey_ne h (witnessAddr_inj heq)

private def witnessHost : opening.Host Unit where
  slot_commitment _ _ _ := ok zeroKey
  passkey_commitment _ _ := ok zeroKey
  passkey_ok _ _ := ok true
  sleeve_bump _ _ := ok 0#u8

private def zeroLe64 : Array U8 8#usize := core.num.U64.to_le_bytes 0#u64

private def zeroWindow : spend_window.Window where
  hour := zeroLe64
  spent := Array.repeat 25#usize zeroLe64

private def zeroPosition : position.Position where
  mint := zeroKey
  held := zeroLe64
  cost := zeroLe64

private def zeroSleeve : state.Sleeve where
  reserve_mint := zeroKey
  strict := 0#u8
  token_count := 0#u8
  bump := 0#u8
  tokens := Array.repeat 8#usize zeroKey
  positions := Array.repeat 8#usize zeroPosition

private def zeroDayLimit : state.DayLimit where
  maximum := zeroLe64
  current := zeroLe64
  raise := zeroLe64
  raise_at := core.num.I64.to_le_bytes 0#i64

private def zeroPasskey : state.Passkey where
  pubkey := Array.repeat 33#usize 0#u8
  rp_id_hash := zeroKey
  origin_len := 0#u8
  origin := Array.repeat 96#usize 0#u8
  proven := 0#u8
  enrolled_seq := zeroLe64

private def zeroProposal : state.Proposal where
  state := 0#u8
  kind := 0#u8
  sleeve := 0#u8
  to_sleeve := 0#u8
  input_decimals := 0#u8
  output_decimals := 0#u8
  seq := zeroLe64
  input_mint := zeroKey
  output_mint := zeroKey
  amount := zeroLe64
  min_out := zeroLe64
  recorded_at := zeroLe64
  approve_by := zeroLe64
  approved_at := zeroLe64

private def zeroSwapState : state.SwapState where
  «open» := 0#u8
  input_account := zeroKey
  output_account := zeroKey
  input_before := zeroLe64
  output_before := zeroLe64

private def zeroSaleEntry : state.SaleEntry where
  used := 0#u8
  sleeve := 0#u8
  input_decimals := 0#u8
  output_decimals := 0#u8
  input_mint := zeroKey
  output_mint := zeroKey
  amount := zeroLe64
  min_out := zeroLe64

private def zeroSaleList : state.SaleList where
  status := 0#u8
  count := 0#u8
  left := 0#u8
  base_seq := zeroLe64
  recorded_at := zeroLe64
  approve_by := zeroLe64
  approved_at := zeroLe64
  entries := Array.repeat 8#usize zeroSaleEntry

private def zeroVault : state.Vault where
  tag := zeroLe64
  bump := 0#u8
  locked_down := 0#u8
  exiting := 0#u8
  passkey_count := 0#u8
  destination_count := 0#u8
  sleeve_count := 0#u8
  has_recovery := 0#u8
  active := 0#u8
  unproven_count := 0#u8
  unproven := Array.repeat 1#usize zeroKey
  config_hash := zeroKey
  creator := zeroKey
  network := zeroKey
  proposer := zeroKey
  executor := zeroKey
  recovery := zeroKey
  recovery_delay := zeroLe64
  execution_window := zeroLe64
  action_counter := zeroLe64
  proposal_seq := zeroLe64
  exit_destination := zeroKey
  passkeys := Array.repeat 1#usize zeroPasskey
  destinations := Array.repeat 1#usize zeroKey
  sleeves := Array.repeat 4#usize zeroSleeve
  proposal := zeroProposal
  swap := zeroSwapState
  reserve_windows := Array.repeat 2#usize zeroWindow
  day_limits := Array.repeat 2#usize zeroDayLimit
  opened := 0#u8
  creator_wallet := zeroKey
  creator_confirmed := 0#u8
  sales := zeroSaleList

/-- The witness's sleeves: one, the treasury. -/
private def witnessSleeves : List U8 :=
  1#u8 :: (sweep.WSOL_MINT.val ++ [1#u8, 0#u8])

/-- One reserve asset's maximum and starting daily limit, both 0. -/
private def witnessLimit (rest : List U8) : List U8 :=
  (core.num.U64.to_le_bytes 0#u64).val ++ ((core.num.U64.to_le_bytes 0#u64).val ++ rest)

private def witnessConfigList : List U8 :=
  zeroKey.val ++
  (witnessKey 2#u8).val ++
  (witnessKey 2#u8).val ++
  (witnessKey 3#u8).val ++
  (core.num.I64.to_le_bytes 259200#i64).val ++
  (core.num.I64.to_le_bytes 30#i64).val ++
  [1#u8, 1#u8] ++
  zeroKey.val ++ zeroKey.val ++
  0#u8 :: witnessLimit (witnessLimit witnessSleeves)

private def witnessFeeArr : Array U8 8#usize :=
  Array.make 8#usize [64#u8, 66#u8, 15#u8, 0#u8, 0#u8, 0#u8, 0#u8, 0#u8]

private def witnessSetupList : List U8 :=
  witnessConfigList ++
  witnessFeeArr.val ++
  (witnessKey 1#u8).val

private theorem witnessConfigList_len : witnessConfigList.length = (278#usize).val := by
  simp [witnessConfigList, witnessLimit, witnessSleeves]

private theorem witnessSetupList_len : witnessSetupList.length = (318#usize).val := by
  simp [witnessSetupList, witnessConfigList_len]

private def witnessSetup : Slice U8 :=
  Array.to_slice (Array.make 318#usize witnessSetupList witnessSetupList_len)

private theorem ok_of_spec {α : Type} {m : Result α} {P : α → Prop} {x : α}
    (h : m ⦃ y => P y ⦄) (hp : ∀ y, P y → y = x) : m = ok x :=
  eq_ok_of_spec (WP.spec_mono h hp)

private def witnessCtr : LeU64 := core.num.U64.to_le_bytes 1#u64

private theorem witnessFeeArr_val : core.num.U64.from_le_bytes witnessFeeArr = 1000000#u64 := by
  apply UScalar.eq_of_val_eq
  unfold witnessFeeArr core.num.U64.from_le_bytes
  decide

private theorem witness_read_setup :
    ∃ cfg : Slice U8, opening.read_setup witnessSetup 0#u8 = ok (.Ok (cfg, 1000000#u64)) ∧
      cfg.val = witnessConfigList := by
  have hs := read_setup_spec witnessSetup 0#u8
  have hlen : witnessSetup.length = 318 := by
    simp [witnessSetup, Array.to_slice, Slice.length, Array.make, witnessSetupList_len]
  have hge40 : ¬ witnessSetup.length < 40 := by omega
  have hge8 : ¬ witnessSetup.length < 8 := by omega
  simp only [hge40, hge8, ↓reduceIte] at hs
  obtain ⟨r, hr_ok, a, f, ha, hf, hr⟩ := run_of_spec hs
  have hwsval : witnessSetup.val = witnessSetupList := by
    simp [witnessSetup, Array.to_slice, Array.make]
  have hclen : witnessConfigList.length = 278 := witnessConfigList_len
  have hflen : witnessFeeArr.val.length = 8 := by simp
  have ha_val : a = witnessFeeArr := by
    apply Aeneas.Std.Array.ext
    rw [ha, hlen, hwsval]
    simp only [witnessSetupList, show 318 - 40 = 278 from rfl, List.append_assoc,
      List.drop_left' hclen,
      List.take_append_of_le_length (le_of_eq hflen.symm),
      List.take_of_length_le (le_of_eq hflen)]
  subst ha_val
  have hf_val : f = witnessFeeArr := by
    apply Aeneas.Std.Array.ext
    rw [hf]
    rfl
  subst hf_val
  have hmode : ¬ witnessFeeArr.val[7]! ≠ 0#u8 := by decide
  have hfee_u64 : u64 witnessFeeArr = 1000000 := by
    simp [u64, witnessFeeArr_val]
  have hbounds : ¬ ¬ (1000000 ≤ u64 witnessFeeArr ∧ u64 witnessFeeArr ≤ 10000000) := by omega
  have hsalt_drop : witnessSetup.val.drop (witnessSetup.length - 32) = (witnessKey 1#u8).val := by
    rw [hlen, hwsval]
    have hboth : (witnessConfigList ++ witnessFeeArr.val).length = 286 := by
      rw [List.length_append, hclen, hflen]
    simp only [witnessSetupList, show 318 - 32 = 286 from rfl, List.drop_left' hboth]
  have hsalt_ne : witnessSetup.val.drop (witnessSetup.length - 32) ≠ List.replicate 32 0#u8 := by
    rw [hsalt_drop]
    intro heq
    exact witnessKey_ne (by decide : (1#u8) ≠ 0#u8)
      (Aeneas.Std.Array.ext _ zeroKey (by simpa [zeroKey] using heq))
  simp only [hmode, hbounds, hsalt_ne, ↓reduceIte] at hr
  obtain ⟨cfg, hok, hcfgval⟩ := hr
  refine ⟨cfg, ?_, ?_⟩
  · rw [hr_ok, hok, witnessFeeArr_val]
  · rw [hcfgval, hlen, hwsval]
    simp only [witnessSetupList, show 318 - 40 = 278 from rfl, List.append_assoc,
      List.take_append_of_le_length (le_of_eq hclen.symm),
      List.take_of_length_le (le_of_eq hclen)]

private theorem reader_array_append {N : Usize} (a : Array U8 N) (rest : List U8) (r : bytes.Reader)
    (hr : r.data.val = a.val ++ rest) :
    bytes.Reader.array N r ⦃ res r' => res = .Ok a ∧ r'.data.val = rest ⦄ := by
  have hs := reader_array_spec N r
  have hal : a.val.length = N.val := by simp
  have hge : ¬ r.data.length < N.val := by
    have : r.data.length = a.val.length + rest.length := by
      change r.data.val.length = _; rw [hr, List.length_append]
    omega
  simp only [hge, ↓reduceIte] at hs
  refine WP.spec_mono hs fun ⟨res, r'⟩ ⟨a', hok, ha', hr'⟩ => ?_
  have h1 : a' = a := by
    apply Aeneas.Std.Array.ext
    rw [ha', hr, List.take_append_of_le_length (le_of_eq hal.symm), List.take_of_length_le (le_of_eq hal)]
  have h2 : r'.data.val = rest := by
    rw [hr', hr, List.drop_left' hal]
  exact ⟨h1 ▸ hok, h2⟩

private theorem reader_u8_cons (b : U8) (rest : List U8) (r : bytes.Reader)
    (hr : r.data.val = b :: rest) :
    bytes.Reader.u8 r ⦃ res r' => res = .Ok b ∧ r'.data.val = rest ⦄ := by
  have hs := reader_u8_spec r
  have hge : ¬ r.data.length < 1 := by
    have : r.data.length = rest.length + 1 := by
      change r.data.val.length = _; rw [hr, List.length_cons]
    omega
  simp only [hge, ↓reduceIte] at hs
  refine WP.spec_mono hs fun ⟨res, r'⟩ ⟨b', hok, hb', hr'⟩ => ?_
  rw [hr] at hb' hr'
  simp only [List.take_succ_cons, List.take_zero, List.cons.injEq, and_true] at hb'
  exact ⟨hb' ▸ hok, by simpa using hr'⟩

private theorem reader_u64_append (x : U64) (rest : List U8) (r : bytes.Reader)
    (hr : r.data.val = (core.num.U64.to_le_bytes x).val ++ rest) :
    bytes.Reader.u64 r ⦃ res r' => res = .Ok x ∧ r'.data.val = rest ⦄ := by
  have hs := reader_u64_spec r
  have hal : (core.num.U64.to_le_bytes x).val.length = 8 := by simp
  have hge : ¬ r.data.length < 8 := by
    have : r.data.length = 8 + rest.length := by
      change r.data.val.length = _; rw [hr, List.length_append, hal]
    omega
  simp only [hge, ↓reduceIte] at hs
  refine WP.spec_mono hs fun ⟨res, r'⟩ ⟨a', hok, ha', hr'⟩ => ?_
  have h1 : a' = core.num.U64.to_le_bytes x := by
    apply Aeneas.Std.Array.ext
    rw [ha', hr, List.take_append_of_le_length (le_of_eq hal.symm), List.take_of_length_le (le_of_eq hal)]
  have h2 : r'.data.val = rest := by
    rw [hr', hr, List.drop_left' hal]
  rw [h1, from_to_le] at hok
  exact ⟨hok, h2⟩

private theorem reader_i64_append (x : I64) (rest : List U8) (r : bytes.Reader)
    (hr : r.data.val = (core.num.I64.to_le_bytes x).val ++ rest) :
    bytes.Reader.i64 r ⦃ res r' => res = .Ok x ∧ r'.data.val = rest ⦄ := by
  have hs := reader_i64_spec r
  have hal : (core.num.I64.to_le_bytes x).val.length = 8 := by simp
  have hge : ¬ r.data.length < 8 := by
    have : r.data.length = 8 + rest.length := by
      change r.data.val.length = _; rw [hr, List.length_append, hal]
    omega
  simp only [hge, ↓reduceIte] at hs
  refine WP.spec_mono hs fun ⟨res, r'⟩ ⟨a', hok, ha', hr'⟩ => ?_
  have h1 : a' = core.num.I64.to_le_bytes x := by
    apply Aeneas.Std.Array.ext
    rw [ha', hr, List.take_append_of_le_length (le_of_eq hal.symm), List.take_of_length_le (le_of_eq hal)]
  have h2 : r'.data.val = rest := by
    rw [hr', hr, List.drop_left' hal]
  rw [h1, from_to_le_i64] at hok
  exact ⟨hok, h2⟩

private theorem witness_day_limits (r : bytes.Reader) (v : state.Vault)
    (hr : r.data.val = witnessLimit (witnessLimit witnessSleeves)) :
    opening.read_day_limits r v ⦃ res r' v' =>
      res = .Ok () ∧ r'.data.val = witnessSleeves ∧ ∃ dl, v' = { v with day_limits := dl } ⦄ := by
  have one : ∀ (r : bytes.Reader) (v : state.Vault) (i : Usize) (rest : List U8), i.val < 2 →
      r.data.val = witnessLimit rest →
      opening.read_day_limit r v i ⦃ res r' v' =>
        res = .Ok () ∧ r'.data.val = rest ∧ ∃ dl, v' = { v with day_limits := dl } ⦄ := by
    intro r v i rest hi hr
    unfold witnessLimit at hr
    unfold opening.read_day_limit
    step with reader_u64_append 0#u64 _ _ hr as ⟨ res, r1, hres, hr1 ⟩; subst hres; qsimp
    step with reader_u64_append 0#u64 _ _ hr1 as ⟨ res, r2, hres, hr2 ⟩; subst hres; qsimp
    simp only [show ¬ (0#u64 > 0#u64) from by decide, ↓reduceIte]
    step as ⟨ l, back, hl, hback ⟩
    step as ⟨ lu, hlu ⟩
    step as ⟨ l1, back1, hl1, hback1 ⟩
    step as ⟨ lu1, hlu1 ⟩
    exact ⟨hr2, _, rfl⟩
  have hloop : opening.read_day_limits_loop r v 0#usize ⦃ r' v' res =>
      res = .Ok () ∧ r'.data.val = witnessSleeves ∧ ∃ dl, v' = { v with day_limits := dl } ⦄ := by
    unfold opening.read_day_limits_loop
    apply loop.spec_decr_nat (fun (x : bytes.Reader × state.Vault × Usize) => 2 - x.2.2.val)
      (fun x => (∃ dl, x.2.1 = { v with day_limits := dl }) ∧
        ((x.2.2.val = 0 ∧ x.1.data.val = witnessLimit (witnessLimit witnessSleeves)) ∨
          (x.2.2.val = 1 ∧ x.1.data.val = witnessLimit witnessSleeves) ∨
          (x.2.2.val = 2 ∧ x.1.data.val = witnessSleeves)))
    · rintro ⟨r2, v2, k⟩ ⟨⟨dl, hv2⟩, hk⟩
      simp only at hv2 hk
      subst hv2
      dsimp only
      unfold opening.read_day_limits_loop.body
      simp only [state.RESERVE_COUNT]
      have next : ∀ rest, k.val < 2 → r2.data.val = witnessLimit rest →
          opening.read_day_limit r2 { v with day_limits := dl } k ⦃ res r' v' =>
            res = .Ok () ∧ r'.data.val = rest ∧ ∃ dl, v' = { v with day_limits := dl } ⦄ := fun rest h h' =>
        one r2 { v with day_limits := dl } k rest h h'
      rcases hk with ⟨hk, hd⟩ | ⟨hk, hd⟩ | ⟨hk, hd⟩
      · simp only [show k < 2#usize by scalar_tac, ↓reduceIte]
        step with next _ (by omega) hd as ⟨ res, r3, v3, hres, hr3, dl3, hv3 ⟩
        subst hres
        step as ⟨ k1, hk1 ⟩
        exact ⟨⟨dl3, hv3⟩, .inr (.inl ⟨by scalar_tac, hr3⟩), by scalar_tac⟩
      · simp only [show k < 2#usize by scalar_tac, ↓reduceIte]
        step with next _ (by omega) hd as ⟨ res, r3, v3, hres, hr3, dl3, hv3 ⟩
        subst hres
        step as ⟨ k1, hk1 ⟩
        exact ⟨⟨dl3, hv3⟩, .inr (.inr ⟨by scalar_tac, hr3⟩), by scalar_tac⟩
      · simp only [show ¬ k < 2#usize by scalar_tac, ↓reduceIte, WP.spec_ok, WP.uncurry']
        exact ⟨trivial, hd, dl, rfl⟩
    · exact ⟨⟨v.day_limits, rfl⟩, .inl ⟨rfl, hr⟩⟩
  unfold opening.read_day_limits
  step with hloop as ⟨ r1, v1, res, hres, hr1, dl, hv ⟩
  exact ⟨hres, hr1, dl, hv⟩

private structure WitnessSleeveDone (up1 : Array Bytes32 1#usize) (ew : LeI64) (v_sl : state.Vault) : Prop where
  sleeve_count : v_sl.sleeve_count = 1#u8
  reserve_mint : (sleeveAt v_sl 0).reserve_mint = sweep.WSOL_MINT
  strict : (sleeveAt v_sl 0).strict = 1#u8
  token_count : (sleeveAt v_sl 0).token_count = 0#u8
  sleeve_bump : (sleeveAt v_sl 0).bump = 0#u8
  unproven_count : v_sl.unproven_count = 1#u8
  passkey_count : v_sl.passkey_count = 0#u8
  destination_count : v_sl.destination_count = 0#u8
  has_recovery : v_sl.has_recovery = 1#u8
  unproven : v_sl.unproven = up1
  recovery : v_sl.recovery = witnessKey 3#u8
  proposer : v_sl.proposer = witnessKey 2#u8
  executor : v_sl.executor = witnessKey 2#u8
  config_hash : v_sl.config_hash = witnessKey 8#u8
  bump : v_sl.bump = 0#u8
  execution_window : v_sl.execution_window = ew

private theorem witness_apply_config (cfg : Slice U8) (hcfg_val : cfg.val = witnessConfigList) :
    opening.apply_starting_config witnessHost ()
      (headerOf zeroVault 0#u8 (witnessKey 8#u8) (witnessKey 1#u8))
      cfg ⦃ res v' =>
        res = .Ok () ∧
        v'.sleeve_count = 1#u8 ∧ v'.unproven_count = 1#u8 ∧ v'.passkey_count = 0#u8 ∧
        v'.destination_count = 0#u8 ∧ v'.has_recovery = 1#u8 ∧
        v'.unproven.val[0]'(by simp) = zeroKey ∧
        v'.recovery = witnessKey 3#u8 ∧ v'.proposer = witnessKey 2#u8 ∧ v'.executor = witnessKey 2#u8 ∧
        v'.config_hash = witnessKey 8#u8 ∧ v'.bump = 0#u8 ∧
        (sleeveAt v' 0).bump = 0#u8 ∧ (sleeveAt v' 0).strict = 1#u8 ∧ (sleeveAt v' 0).reserve_mint = sweep.WSOL_MINT ∧
        (sleeveAt v' 0).token_count = 0#u8 ∧ i64 v'.execution_window = 30 ⦄ := by
  unfold opening.apply_starting_config
  simp only [bytes.Reader.new, bind_ok]
  have h0 : (bytes.Reader.mk cfg).data.val =
      zeroKey.val ++ ((witnessKey 2#u8).val ++ ((witnessKey 2#u8).val ++ ((witnessKey 3#u8).val ++
      ((core.num.I64.to_le_bytes 259200#i64).val ++
      ((core.num.I64.to_le_bytes 30#i64).val ++
      (1#u8 :: 1#u8 :: (zeroKey.val ++ (zeroKey.val ++
      (0#u8 :: witnessLimit (witnessLimit witnessSleeves)))))))))) := by
    simp [hcfg_val, witnessConfigList, List.append_assoc]
  step with reader_array_append zeroKey _ _ h0 as ⟨ res, r1, hres, hr1 ⟩; subst hres; qsimp
  step with reader_array_append (witnessKey 2#u8) _ _ hr1 as ⟨ res, r2, hres, hr2 ⟩; subst hres; qsimp
  step with reader_array_append (witnessKey 2#u8) _ _ hr2 as ⟨ res, r3, hres, hr3 ⟩; subst hres; qsimp
  step with reader_array_append (witnessKey 3#u8) _ _ hr3 as ⟨ res, r4, hres, hr4 ⟩; subst hres; qsimp
  step as ⟨ b, hb ⟩
  have hbrec : b = true := by
    rw [hb, decide_eq_true_iff]
    exact witnessKey_ne (by decide : (3#u8) ≠ 0#u8)
  subst hbrec
  simp only [lift, bind_ok]
  step with reader_i64_append 259200#i64 _ _ hr4 as ⟨ res, r6, hres, hr6 ⟩; subst hres; qsimp
  step as ⟨ rd, hrd ⟩
  step with reader_i64_append 30#i64 _ _ hr6 as ⟨ res, r7, hres, hr7 ⟩; subst hres; qsimp
  step as ⟨ ew, hew ⟩
  simp only [LeI64.get, bind_ok]
  step as ⟨ c2, hc2 ⟩
  rw [hrd, itePos (by simp only [opening.MIN_RECOVERY_DELAY_SECS, opening.MAX_RECOVERY_DELAY_SECS]; decide)] at hc2
  subst hc2; qsimp
  step as ⟨ c3, hc3 ⟩
  rw [hew, itePos (by simp only [opening.MIN_EXECUTION_WINDOW_SECS, opening.MAX_EXECUTION_WINDOW_SECS]; decide)] at hc3
  subst hc3; qsimp
  step with reader_u8_cons 1#u8 _ _ hr7 as ⟨ res, r8, hres, hr8 ⟩; subst hres; qsimp
  simp only [show ¬ (1#u8 > 1#u8) from by decide, ↓reduceIte]
  step with reader_u8_cons 1#u8 _ _ hr8 as ⟨ res, r9, hres, hr9 ⟩; subst hres; qsimp
  have hcast1 : (UScalar.cast UScalarTy.Usize 1#u8).val = 1 := cast_u8_usize 1#u8
  have hlt1 : ¬ (UScalar.cast UScalarTy.Usize 1#u8 < 1#usize) := by
    simp [UScalar.lt_equiv, hcast1]
  have hgt1 : ¬ (UScalar.cast UScalarTy.Usize 1#u8 > state.MAX_PASSKEYS) := by
    simp [state.MAX_PASSKEYS, UScalar.lt_equiv, hcast1]
  simp only [hlt1, hgt1, ↓reduceIte]
  -- read_passkey_slots (count = 1)
  let v_pre_pk : state.Vault :=
    { headerOf zeroVault 0#u8 (witnessKey 8#u8) (witnessKey 1#u8) with
      network := zeroKey, proposer := witnessKey 2#u8, executor := witnessKey 2#u8,
      recovery := witnessKey 3#u8, has_recovery := 1#u8,
      recovery_delay := rd, execution_window := ew }
  have hpk_loop : opening.read_passkey_slots witnessHost () r9 v_pre_pk (UScalar.cast UScalarTy.Usize 1#u8)
      ⦃ res r' v' => res = .Ok false ∧ r'.data.val =
        (0#u8 :: witnessLimit (witnessLimit witnessSleeves)) ∧
        ∃ up1, v' = { v_pre_pk with unproven := up1 } ∧ up1.val[0]'(by simp) = zeroKey ⦄ := by
    have hslot : opening.read_passkey_slot witnessHost () ⟨r9.data⟩ v_pre_pk 0#usize
        ⦃ res r' v' => res = .Ok zeroKey ∧ r'.data.val =
          (0#u8 :: witnessLimit (witnessLimit witnessSleeves)) ∧
          ∃ up1, v' = { v_pre_pk with unproven := up1 } ∧ up1.val[0]'(by simp) = zeroKey ⦄ := by
      unfold opening.read_passkey_slot
      step with reader_array_append zeroKey _ ⟨r9.data⟩ hr9 as ⟨ res, r10, hres, hr10 ⟩; subst hres; qsimp
      step with reader_array_append zeroKey _ r10 hr10 as ⟨ res, r11, hres, hr11 ⟩; subst hres; qsimp
      simp only [witnessHost, bind_ok]
      step as ⟨ sl, hsl, _ ⟩
      step as ⟨ en, hen ⟩
      have hnoten : en = false := by
        have : sl.val = [] := by simp [hsl]
        cases en <;> simp_all
      subst hnoten
      simp only [Bool.false_eq_true, ↓reduceIte]
      step as ⟨ up1, hup1 ⟩
      exact ⟨hr11, up1, rfl, by rw [hup1]; simp⟩
    have hloop : opening.read_passkey_slots_loop witnessHost () r9.data v_pre_pk (UScalar.cast UScalarTy.Usize 1#u8)
        (Array.repeat 32#usize 0#u8) false 0#usize
        ⦃ r' v' tp res => res = .Ok () ∧ tp = false ∧ r'.data.val =
          (0#u8 :: witnessLimit (witnessLimit witnessSleeves)) ∧
          ∃ up1, v' = { v_pre_pk with unproven := up1 } ∧ up1.val[0]'(by simp) = zeroKey ⦄ := by
      unfold opening.read_passkey_slots_loop
      apply loop.spec_decr_nat
        (fun (x : Slice U8 × state.Vault × Bytes32 × Bool × Usize) => 1 - x.2.2.2.2.val)
        (fun x =>
          (x.1 = r9.data ∧ x.2.1 = v_pre_pk ∧ x.2.2.2.1 = false ∧ x.2.2.2.2 = 0#usize) ∨
          (x.1.val = (0#u8 :: witnessLimit (witnessLimit witnessSleeves)) ∧
            (∃ up1, x.2.1 = { v_pre_pk with unproven := up1 } ∧ up1.val[0]'(by simp) = zeroKey) ∧
            x.2.2.2.1 = false ∧ x.2.2.2.2.val = 1))
      · rintro ⟨ss, vv, fo, tp, i⟩ (⟨rfl, rfl, rfl, rfl⟩ | ⟨hss, ⟨up1, rfl, hup0⟩, rfl, hi1⟩)
        · dsimp only
          unfold opening.read_passkey_slots_loop.body
          have h0lt : 0#usize < UScalar.cast UScalarTy.Usize 1#u8 := by
            simp [UScalar.lt_equiv, hcast1]
          simp only [h0lt, ↓reduceIte]
          step with hslot as ⟨ res, r11, v11, hres, hr11, up1, hv11, hup1 ⟩
          subst hres hv11
          dsimp only
          step as ⟨ i1, hi1 ⟩
          exact ⟨Or.inr ⟨hr11, ⟨up1, rfl, hup1⟩, by scalar_tac⟩, by scalar_tac⟩
        · dsimp only
          unfold opening.read_passkey_slots_loop.body
          have hge : ¬ (i < UScalar.cast UScalarTy.Usize 1#u8) := by
            simp [UScalar.lt_equiv, hcast1, hi1]
          simp only [hge, ↓reduceIte, WP.spec_ok, WP.uncurry']
          exact ⟨trivial, trivial, hss, up1, rfl, hup0⟩
      · exact Or.inl ⟨rfl, rfl, rfl, rfl⟩
    unfold opening.read_passkey_slots
    step with hloop as ⟨ r', v', tp, res, hres, htp, hr', up1, hv', hup0 ⟩
    subst hres htp hv'
    simp only [WP.spec_ok, WP.uncurry']
    exact ⟨trivial, hr', up1, rfl, hup0⟩
  simp only [show UScalar.cast_fromBool UScalarTy.U8 true = 1#u8 from rfl]
  dsimp only [v_pre_pk] at hpk_loop
  step with hpk_loop as ⟨ res_pk, r11, v_pk, hres_pk, hr11, up1, hv_pk, hup1 ⟩
  subst hres_pk hv_pk; qsimp
  have hcast_back : UScalar.cast UScalarTy.U8 (UScalar.cast UScalarTy.Usize 1#u8) = 1#u8 := by
    apply UScalar.eq_of_val_eq
    rw [UScalar.cast_val_eq]
    simp
  simp only [hcast_back]
  -- read_destinations (count = 0)
  have hdest_zero : ∀ (r : bytes.Reader) (v : state.Vault),
      r.data.val = (0#u8 :: witnessLimit (witnessLimit witnessSleeves)) →
      opening.read_destinations r v ⦃ res r' v' => res = .Ok () ∧ v' = v ∧ r'.data.val =
        witnessLimit (witnessLimit witnessSleeves) ⦄ := by
    intro r v hr
    unfold opening.read_destinations
    step with reader_u8_cons 0#u8 _ _ hr as ⟨ res, r12, hres, hr12 ⟩; subst hres; qsimp
    have hdl : opening.read_destinations_loop r12 v 0#u8 0#u8 ⦃ r' v' res => r' = r12 ∧ v' = v ∧ res = .Ok () ⦄ := by
      unfold opening.read_destinations_loop
      apply loop.spec_decr_nat (fun _ => 0) (fun x => x = (r12, v, 0#u8))
      · rintro ⟨ra, va, ja⟩ h; cases h
        unfold opening.read_destinations_loop.body
        simp
      · rfl
    step with hdl as ⟨ r', v', res', hr', hv', hres' ⟩
    subst hr' hv' hres'
    simp [hr12]
  step with hdest_zero r11 _ hr11 as ⟨ res_d, r12, v_d, hres_d, hv_d, hr12 ⟩
  subst hres_d hv_d; qsimp
  simp only [headerOf, zeroVault, ↓reduceIte]
  -- read_day_limits (both limits and maximums 0)
  step with witness_day_limits _ _ hr12 as ⟨ res_l, r12l, v_l, hres_l, hr12l, dl, hv_l ⟩
  subst hres_l hv_l; qsimp
  -- read_sleeves (count = 1)
  let v_pre_sl : state.Vault :=
    { v_pre_pk with unproven := up1, unproven_count := 1#u8, day_limits := dl }
  have hsl_zero : ∀ (r : bytes.Reader) (v : state.Vault),
      opening.read_sleeve_loop r v 0#u8 0#u8 0#u8 ⦃ r' v' res => r' = r ∧ v' = v ∧ res = .Ok () ⦄ := by
    intro r v
    unfold opening.read_sleeve_loop
    apply loop.spec_decr_nat (fun _ => 0) (fun x => x = (r, v, 0#u8))
    · rintro ⟨ra, va, ja⟩ h; cases h
      unfold opening.read_sleeve_loop.body
      simp
    · rfl
  have hsl_loop : opening.read_sleeves witnessHost () r12l v_pre_sl
      ⦃ res r' v_sl => res = .Ok () ∧ r'.data.val = [] ∧ WitnessSleeveDone up1 ew v_sl ⦄ := by
    unfold opening.read_sleeves
    step with reader_u8_cons 1#u8 _ _ hr12l as ⟨ res, r13, hres, hr13 ⟩; subst hres; qsimp
    have hsr : opening.read_sleeve witnessHost () r13 v_pre_sl 0#u8
        ⦃ res r' v_sl => res = .Ok () ∧ r'.data.val = [] ∧ WitnessSleeveDone up1 ew v_sl ⦄ := by
      unfold opening.read_sleeve
      step with reader_array_append sweep.WSOL_MINT _ _ hr13 as ⟨ res, r14, hres, hr14 ⟩; subst hres; qsimp
      step with reader_u8_cons 1#u8 _ _ hr14 as ⟨ res, r17, hres, hr17 ⟩; subst hres; qsimp
      have hadd : opening.add_sleeve witnessHost () v_pre_sl sweep.WSOL_MINT 1#u8
          ⦃ res v_sl => res = .Ok () ∧ WitnessSleeveDone up1 ew v_sl ⦄ := by
        unfold opening.add_sleeve
        have hsc0 : v_pre_sl.sleeve_count = 0#u8 := rfl
        have hcast0 : UScalar.cast UScalarTy.Usize v_pre_sl.sleeve_count = 0#usize := by
          apply UScalar.eq_of_val_eq; simp [hsc0]
        simp only [lift, bind_ok, state.MAX_SLEEVES, hcast0,
          show ¬ (0#usize ≥ 4#usize) from by decide, show ¬ (1#u8 > 2#u8) from by decide, ↓reduceIte]
        step as ⟨ o, ho ⟩
        cases o with
        | none => exact absurd reserveMint_wsol (ho 1)
        | some k =>
        simp only [Option.isNone_some, Bool.false_eq_true, ↓reduceIte]
        simp only [witnessHost, bind_ok]
        obtain ⟨pd, hpd⟩ := position_default_ok
        simp only [core.default.DefaultArray.default, hpd]
        step as ⟨ a3, ha3 ⟩
        step as ⟨ c, hc1 ⟩
        have hc_eq : c = 1#u8 := UScalar.eq_of_val_eq (by scalar_tac)
        subst hc_eq
        refine ⟨rfl, ?_, ?_, ?_, ?_, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩ <;>
          simp [sleeveAt, ha3]
      step with hadd as ⟨ res, v_sl, hres, hdone ⟩
      subst hres; qsimp
      step with reader_u8_cons 0#u8 _ _ hr17 as ⟨ res, r18, hres, hr18 ⟩; subst hres; qsimp
      step with hsl_zero r18 v_sl as ⟨ r19, v19, res19, hr19, hv19, hres19 ⟩
      subst hr19 hv19 hres19
      exact ⟨rfl, hr18, hdone⟩
    have hloop : opening.read_sleeves_loop witnessHost () r13 v_pre_sl 1#u8 0#u8
        ⦃ r' v_sl res => res = .Ok () ∧ r'.data.val = [] ∧ WitnessSleeveDone up1 ew v_sl ⦄ := by
      unfold opening.read_sleeves_loop
      apply loop.spec_decr_nat
        (fun (x : bytes.Reader × state.Vault × U8) => 1 - x.2.2.val)
        (fun x =>
          (x.1 = r13 ∧ x.2.1 = v_pre_sl ∧ x.2.2 = 0#u8) ∨
          (x.1.data.val = [] ∧ x.2.2.val = 1 ∧ WitnessSleeveDone up1 ew x.2.1))
      · rintro ⟨rr, vv, ii⟩ (⟨rfl, rfl, rfl⟩ | ⟨hrr, hii, hrest⟩)
        · dsimp only
          unfold opening.read_sleeves_loop.body
          simp only [show (0#u8 < 1#u8) from by decide, ↓reduceIte]
          step with hsr as ⟨ res, r18, v_sl, hres, hr18, hrest ⟩
          subst hres
          step as ⟨ i2, hi2 ⟩
          exact ⟨Or.inr ⟨hr18, by scalar_tac, hrest⟩, by scalar_tac⟩
        · dsimp only
          unfold opening.read_sleeves_loop.body
          have hge : ¬ (ii < 1#u8) := by simp [UScalar.lt_equiv, hii]
          simp only [hge, ↓reduceIte, WP.spec_ok, WP.uncurry']
          exact ⟨trivial, hrr, hrest⟩
      · exact Or.inl ⟨rfl, rfl, rfl⟩
    step with hloop as ⟨ r', v_sl, res, hres, hr', hrest ⟩
    subst hres
    exact ⟨rfl, hr', hrest⟩
  dsimp only [v_pre_sl, v_pre_pk, headerOf, zeroVault] at hsl_loop
  step with hsl_loop as ⟨ res_s, r18, v_sl, hres_s, hr18, hdone ⟩
  subst hres_s; qsimp
  step as ⟨ rfin, hrfin ⟩
  have hfin_ok : rfin = .Ok () := by simpa [hr18] using hrfin
  subst hfin_ok; qsimp
  simp only [hdone.sleeve_count, show ¬ (1#u8 < 1#u8) from by decide, Bool.false_eq_true,
    hdone.has_recovery, ↓reduceIte, WP.spec_ok, WP.uncurry']
  exact ⟨trivial, trivial, hdone.unproven_count, hdone.passkey_count, hdone.destination_count,
    trivial, by rw [hdone.unproven]; exact hup1, hdone.recovery, hdone.proposer, hdone.executor,
    hdone.config_hash, hdone.bump, hdone.sleeve_bump, hdone.strict, hdone.reserve_mint, hdone.token_count,
    by rw [hdone.execution_window]; simp [i64, hew]⟩

private theorem witness_initialize (cfg : Slice U8) (hcfg_val : cfg.val = witnessConfigList) :
    ∃ v1, opening.initialize witnessHost () zeroVault 0#u8 (witnessKey 8#u8) cfg
      (witnessKey 1#u8) (witnessKey 2#u8) = ok (.Ok (), v1) ∧
      v1.sleeve_count = 1#u8 ∧ v1.unproven_count = 1#u8 ∧ v1.passkey_count = 0#u8 ∧
      v1.destination_count = 0#u8 ∧ v1.has_recovery = 1#u8 ∧
      v1.unproven.val[0]'(by simp) = zeroKey ∧
      v1.recovery = witnessKey 3#u8 ∧ v1.proposer = witnessKey 2#u8 ∧
      v1.config_hash = witnessKey 8#u8 ∧ v1.bump = 0#u8 ∧
      (sleeveAt v1 0).bump = 0#u8 ∧ (sleeveAt v1 0).strict = 1#u8 ∧ (sleeveAt v1 0).token_count = 0#u8 ∧
      (sleeveAt v1 0).reserve_mint = sweep.WSOL_MINT ∧ i64 v1.execution_window = 30 := by
  have hspec : opening.initialize witnessHost () zeroVault 0#u8 (witnessKey 8#u8) cfg
      (witnessKey 1#u8) (witnessKey 2#u8) ⦃ res v1 =>
        res = .Ok () ∧
        v1.sleeve_count = 1#u8 ∧ v1.unproven_count = 1#u8 ∧ v1.passkey_count = 0#u8 ∧
        v1.destination_count = 0#u8 ∧ v1.has_recovery = 1#u8 ∧
        v1.unproven.val[0]'(by simp) = zeroKey ∧
        v1.recovery = witnessKey 3#u8 ∧ v1.proposer = witnessKey 2#u8 ∧
        v1.config_hash = witnessKey 8#u8 ∧ v1.bump = 0#u8 ∧
        (sleeveAt v1 0).bump = 0#u8 ∧ (sleeveAt v1 0).strict = 1#u8 ∧ (sleeveAt v1 0).token_count = 0#u8 ∧
        (sleeveAt v1 0).reserve_mint = sweep.WSOL_MINT ∧ i64 v1.execution_window = 30 ⦄ := by
    unfold opening.initialize
    have hcfg := witness_apply_config cfg hcfg_val
    unfold headerOf at hcfg
    step with hcfg as ⟨ res, v1, hres, hsc, huc, hpc, hdc, hhr, hup, hrec, hpr, hex, hch, hbm, hsb, hst, hrm, htc, hew ⟩
    subst hres; qsimp
    step as ⟨ r2, hr2 ⟩
    have hshape : ShapeOK v1 := by
      refine ⟨huc, hdc, hhr, by simp [hsc], by simp [hsc], fun j hj => ?_, ⟨hrm, hst, htc⟩, hpr.trans hex.symm, ?_, ?_⟩
      · have hj0 : j = 0 := by simp [hsc] at hj; omega
        subst hj0; exact Or.inl hst
      · rw [hpr]; exact witnessKey_ne (by decide)
      · rw [hpr, hrec]; exact witnessKey_ne (by decide)
    rw [itePos hshape] at hr2; subst hr2; qsimp
    step as ⟨ b, hb ⟩
    have hbf : b = false := by simp [hb, hpr]
    subst hbf
    simp only [Bool.false_eq_true, ↓reduceIte, WP.spec_ok, WP.uncurry']
    exact ⟨trivial, hsc, huc, hpc, hdc, hhr, hup, hrec, hpr, hch, hbm, hsb, hst, htc, hrm, hew⟩
  obtain ⟨⟨res, v1⟩, hok, hres, rest⟩ := run_of_spec hspec
  subst hres
  exact ⟨v1, hok, rest⟩

private theorem zeroLe64_reads : u64 zeroLe64 = 0 := by simp [u64, zeroLe64, from_to_le]

private theorem witness_zeroed : Zeroed zeroVault := by
  have hnew : NewWindow zeroWindow := ⟨fun j hj => (congrArg u64 (List.getElem_replicate (n := 25) (a := zeroLe64) (by simpa using hj))).trans
    zeroLe64_reads, zeroLe64_reads⟩
  refine ⟨rfl, rfl, rfl, rfl, rfl, zeroLe64_reads, rfl, rfl, fun r => ?_, fun r => ?_⟩
  · have hz : i64 (core.num.I64.to_le_bytes 0#i64) = 0 := by simp [i64, from_to_le_i64]
    have hw : dayLimit zeroVault r = zeroDayLimit := by
      match r with
      | 0 | 1 => rfl
    rw [hw]; exact ⟨hz, zeroLe64_reads⟩
  · have hw : reserveWindow zeroVault r = zeroWindow := by
      match r with
      | 0 | 1 => rfl
    rw [hw]; exact hnew

private def witnessCfg : Vault.Config := {
  hash := 0, network := 0, credential := 0,
  agent := witnessAddr (witnessKey 2#u8), recovery := witnessAddr (witnessKey 3#u8),
  window := 30, sleeves := [{ reserve := witnessAddr sweep.WSOL_MINT, expandable := false, starterTokens := [] }]
}

private def witnessDeploy : Vault.Deployment := {
  program := 0,
  vault := witnessAddr (witnessKey 5#u8),
  intake := witnessAddr (witnessKey 4#u8),
  sleeveAt := fun _ => witnessAddr (witnessKey 6#u8),
  wrappedAt := fun _ => witnessAddr (witnessKey 7#u8),
  nativeMint := witnessAddr sweep.WSOL_MINT,
  nativeMint2022 := witnessAddr wsol2022,
  usdcMint := witnessAddr usdcMint,
  committedSetup := witnessCfg,
  committedFloat := 1000000,
  vaultRent := 1000000,
  ataRent := 1000000,
  tokenAt := fun _ m => m,
  supportedMint := fun _ => true,
}

private def witnessEnv : Vault.Env := {
  deployment := witnessDeploy,
  initialLamports := fun a => if a = witnessAddr (witnessKey 1#u8) then 100000000 else 0,
  initialTokens := fun _ _ => 0,
  signed := fun _ _ => True,
  runtimeOK := fun _ _ _ => True,
}

private def witnessChain : Chain := {
  program := zeroKey,
  instructions := zeroKey,
  ataProgram := zeroKey,
  vault := fun _ _ => witnessKey 5#u8,
  findVault := fun _ => (witnessKey 5#u8, 0#u8),
  intake := fun _ => witnessKey 4#u8,
  sleeve := fun _ _ _ => witnessKey 6#u8,
  ata := fun _ m _ => if m = sweep.WSOL_MINT then witnessKey 7#u8 else m,
  mintOwner := fun _ => sweep.TOKEN_PROGRAM,
}

private def witnessVS (k : Bytes32) : Prop :=
  k = witnessKey 5#u8 ∨ k = witnessKey 4#u8 ∨ k = witnessKey 6#u8 ∨ k = witnessKey 7#u8

private def witnessOpening : Vault.Opening := {
  cfg := witnessCfg, signer := witnessAddr (witnessKey 1#u8), float := 1000000, held := 60000000,
  vaultRentCharge := 1000000, ataRentCharge := 1000000
}

private def witnessTicket : Vault.Ticket := { counter := 0, expires := 0 }

private def witnessBal : Bal := {
  lam := fun k => if k = witnessKey 5#u8 then 1000000 else if k = witnessKey 7#u8 then 58000000 else 0,
  amt := fun k => if k = witnessKey 7#u8 then 57000000 else 0,
  mint := fun _ => sweep.WSOL_MINT,
  u64 := fun k => by split_ifs <;> simp only [Spec.max64] <;> omega,
}

private theorem witness_funds :
    Vault.balancesOK witnessDeploy (Vault.initial witnessEnv) (.walletOpen witnessOpening witnessTicket) := by
  have hne15 := witnessAddr_ne (by decide : (1#u8) ≠ 5#u8)
  have hne17 := witnessAddr_ne (by decide : (1#u8) ≠ 7#u8)
  have hne12 := witnessAddr_ne (by decide : (1#u8) ≠ 2#u8)
  have hne57 := witnessAddr_ne (by decide : (5#u8) ≠ 7#u8)
  have hne52 := witnessAddr_ne (by decide : (5#u8) ≠ 2#u8)
  have hne72 := witnessAddr_ne (by decide : (7#u8) ≠ 2#u8)
  refine ⟨?_, trivial, ?_, ?_, ?_, ?_⟩
  · simp only [Vault.moves, Vault.wrapAmount, Vault.funded, Vault.initial, witnessEnv, witnessDeploy, Vault.Deployment.wrapped,
      witnessOpening, witnessCfg, Spec.applyMoves, Spec.net, List.map_cons, List.map_nil,
      List.sum_cons, List.sum_nil, Int.add_zero, beq_iff_eq,
      hne15, hne15.symm, hne17, hne17.symm, hne12, hne12.symm,
      hne57, hne52, hne72, hne72.symm, ↓reduceIte, Spec.max64]
    repeat' constructor <;> trivial
  · simp [Vault.wrappedCredit, Vault.wrapAmount, Vault.initial, witnessEnv, witnessDeploy, Vault.Deployment.wrapped, witnessOpening, Spec.max64]
  · simp [Vault.initial, witnessEnv, witnessOpening]
  · simp [Vault.initial, witnessEnv, witnessDeploy, witnessOpening, hne15.symm]
  · simp [Vault.initial, witnessEnv, witnessDeploy, Vault.Deployment.wrapped, witnessOpening, hne17.symm]

private theorem witness_linked :
    VaultLinked witnessVS witnessAddr
      (Vault.after witnessDeploy 0 (Vault.initial witnessEnv) (.walletOpen witnessOpening witnessTicket)) witnessBal := by
  intro k hk_vs
  have hne15 := witnessAddr_ne (by decide : (1#u8) ≠ 5#u8)
  have hne17 := witnessAddr_ne (by decide : (1#u8) ≠ 7#u8)
  have hne57 := witnessAddr_ne (by decide : (5#u8) ≠ 7#u8)
  have hne52 := witnessAddr_ne (by decide : (5#u8) ≠ 2#u8)
  have hne72 := witnessAddr_ne (by decide : (7#u8) ≠ 2#u8)
  have hne41 := witnessAddr_ne (by decide : (4#u8) ≠ 1#u8)
  have hne45 := witnessAddr_ne (by decide : (4#u8) ≠ 5#u8)
  have hne47 := witnessAddr_ne (by decide : (4#u8) ≠ 7#u8)
  have hne42 := witnessAddr_ne (by decide : (4#u8) ≠ 2#u8)
  have hne61 := witnessAddr_ne (by decide : (6#u8) ≠ 1#u8)
  have hne65 := witnessAddr_ne (by decide : (6#u8) ≠ 5#u8)
  have hne67 := witnessAddr_ne (by decide : (6#u8) ≠ 7#u8)
  have hne62 := witnessAddr_ne (by decide : (6#u8) ≠ 2#u8)
  rcases hk_vs with rfl | rfl | rfl | rfl
  · refine ⟨?_, fun m => ?_⟩
    · simp only [Vault.after, Vault.initial, Vault.moves, Vault.wrapAmount, Spec.applyMoves, Spec.net,
        List.map_cons, List.map_nil, List.sum_cons, List.sum_nil, Int.add_zero, beq_iff_eq,
        witnessEnv, witnessDeploy, Vault.Deployment.wrapped, witnessOpening, witnessCfg, witnessBal, hne15, hne15.symm, hne57.symm, hne52.symm, ↓reduceIte]
      omega
    · simp only [Vault.after, Vault.initial, Vault.tokenAfter, Vault.tokenTransfer, Vault.wrappedCredit,
        Vault.wrapAmount, witnessEnv, witnessDeploy, Vault.Deployment.wrapped, witnessOpening, witnessBal, hne57,
        witnessKey_ne (by decide : (5#u8) ≠ 7#u8), and_false, ↓reduceIte, Int.add_zero, Int.ofNat_zero]
      split_ifs <;> rfl
  · refine ⟨?_, fun m => ?_⟩
    · simp only [Vault.after, Vault.initial, Vault.moves, Vault.wrapAmount, Spec.applyMoves, Spec.net,
        List.map_cons, List.map_nil, List.sum_cons, List.sum_nil, Int.add_zero, beq_iff_eq,
        witnessEnv, witnessDeploy, Vault.Deployment.wrapped, witnessOpening, witnessCfg, witnessBal,
        hne41, hne41.symm, hne45.symm, hne47.symm, hne42.symm,
        witnessKey_ne (by decide : (4#u8) ≠ 5#u8), witnessKey_ne (by decide : (4#u8) ≠ 7#u8), ↓reduceIte]
      omega
    · simp only [Vault.after, Vault.initial, Vault.tokenAfter, Vault.tokenTransfer, Vault.wrappedCredit,
        Vault.wrapAmount, witnessEnv, witnessDeploy, Vault.Deployment.wrapped, witnessOpening, witnessBal, hne47,
        witnessKey_ne (by decide : (4#u8) ≠ 7#u8), and_false, ↓reduceIte, Int.add_zero, Int.ofNat_zero]
      split_ifs <;> rfl
  · refine ⟨?_, fun m => ?_⟩
    · simp only [Vault.after, Vault.initial, Vault.moves, Vault.wrapAmount, Spec.applyMoves, Spec.net,
        List.map_cons, List.map_nil, List.sum_cons, List.sum_nil, Int.add_zero, beq_iff_eq,
        witnessEnv, witnessDeploy, Vault.Deployment.wrapped, witnessOpening, witnessCfg, witnessBal,
        hne61, hne61.symm, hne65.symm, hne67.symm, hne62.symm,
        witnessKey_ne (by decide : (6#u8) ≠ 5#u8), witnessKey_ne (by decide : (6#u8) ≠ 7#u8), ↓reduceIte]
      omega
    · simp only [Vault.after, Vault.initial, Vault.tokenAfter, Vault.tokenTransfer, Vault.wrappedCredit,
        Vault.wrapAmount, witnessEnv, witnessDeploy, Vault.Deployment.wrapped, witnessOpening, witnessBal, hne67,
        witnessKey_ne (by decide : (6#u8) ≠ 7#u8), and_false, ↓reduceIte, Int.add_zero, Int.ofNat_zero]
      split_ifs <;> rfl
  · refine ⟨?_, fun m => ?_⟩
    · simp only [Vault.after, Vault.initial, Vault.moves, Vault.wrapAmount, Spec.applyMoves, Spec.net,
        List.map_cons, List.map_nil, List.sum_cons, List.sum_nil, Int.add_zero, beq_iff_eq,
        witnessEnv, witnessDeploy, Vault.Deployment.wrapped, witnessOpening, witnessCfg, witnessBal,
        hne17, hne17.symm, hne57, hne72.symm, witnessKey_ne (by decide : (7#u8) ≠ 5#u8), ↓reduceIte]
      omega
    · simp only [Vault.after, Vault.initial, Vault.tokenAfter, Vault.tokenTransfer, Vault.wrappedCredit,
        Vault.wrapAmount, witnessEnv, witnessDeploy, Vault.Deployment.wrapped, witnessOpening, witnessBal, ↓reduceIte, Int.zero_add]
      by_cases hm : m = sweep.WSOL_MINT
      · subst hm; simp
      · have hne : witnessAddr m ≠ witnessAddr sweep.WSOL_MINT := fun h => hm (witnessAddr_inj h)
        simp [hne, Ne.symm hm]

/-- Non-vacuity: `ProgramTrace` together with `Keys` is inhabited by a
    concrete one-step `wallet_open` run on a zeroed vault. -/
theorem program_trace_inhabited :
    ∃ (env : Vault.Env) (C : Chain) (addr : Bytes32 → Spec.Address) (VS : Bytes32 → Prop)
      (hist : List Vault.Event) (v : state.Vault) (s : Vault.State) (W : Bal),
      Keys addr env.deployment ∧ ProgramTrace env C addr VS hist v s W := by
  obtain ⟨cfgSlice, hread, hcfg_val⟩ := witness_read_setup
  obtain ⟨v1, hinit, hsc, huc, hpc, hdc, hhr, hup, hrec, hpr, hch, hbm, hsb, hst, htc, hrm, hew⟩ :=
    witness_initialize cfgSlice hcfg_val
  have hcc_spec := check_creator_spec v1 (witnessKey 1#u8) (witnessKey 4#u8) (witnessKey 5#u8) (witnessKey 6#u8)
  have hnot : witnessKey 1#u8 ∉ [zeroKey, witnessKey 4#u8, witnessKey 5#u8, witnessKey 6#u8, v1.recovery, v1.proposer] := by
    rw [hrec, hpr]
    simp only [List.mem_cons, List.not_mem_nil, or_false, not_or]
    exact ⟨witnessKey_ne (by decide), witnessKey_ne (by decide), witnessKey_ne (by decide),
      witnessKey_ne (by decide), witnessKey_ne (by decide), witnessKey_ne (by decide)⟩
  simp only [hnot, ↓reduceIte] at hcc_spec
  obtain ⟨⟨r_cc, v2⟩, hcc_ok, hr_cc, hv2⟩ := run_of_spec hcc_spec
  subst hr_cc
  have hact_spec := activate_spec witnessHost () { v2 with action_counter := witnessCtr } zeroPasskey zeroKey true
    rfl rfl (by rw [hv2]; exact huc) (by rw [hv2]; exact hpc) (by rw [hv2]; exact hdc) (by rw [hv2]; exact hhr)
  have hup3 : ¬ ({ v2 with action_counter := witnessCtr }.unproven.val[0]'(by simp) ≠ zeroKey) := by
    simp [hv2, hup]
  have hcw3 : ¬ ({ v2 with action_counter := witnessCtr }.creator_wallet = zeroKey) := by
    rw [hv2]; exact witnessKey_ne (by decide)
  simp only [hup3, hcw3, ↓reduceIte, Bool.true_eq_false] at hact_spec
  obtain ⟨⟨r_act, v4⟩, hact_ok, hr_act, hv4⟩ := run_of_spec hact_spec
  subst hr_act
  have hk : Keys witnessAddr witnessDeploy := ⟨witnessAddr_inj, witnessAddr_zero, rfl, rfl, rfl⟩
  have hhost : HostOk witnessHost () :=
    ⟨fun _ _ => ⟨_, rfl⟩, fun _ => ⟨_, rfl⟩, fun _ => ⟨_, rfl⟩, fun _ => ⟨_, rfl⟩⟩
  have hctr : u64 witnessCtr = 1 := by simp [u64, witnessCtr, from_to_le]
  have hsl_eq : sleeveAt v4 0 = sleeveAt v1 0 := by simp [sleeveAt, hv4, hv2]
  have hsc4 : v4.sleeve_count.val = 1 := by simp [hv4, hv2, hsc]
  have hcfg : CfgRead witnessAddr v4 witnessOpening.cfg := by
    refine ⟨?_, ?_, ?_, ?_, fun i hi => ?_, fun i hi => ?_, fun i hi => ?_⟩
    · simp [witnessOpening, witnessCfg, hv4, hv2, hpr]
    · simp [witnessOpening, witnessCfg, hv4, hv2, hrec]
    · simp [witnessOpening, witnessCfg, hv4, hv2, hew]
    · simp [witnessOpening, witnessCfg, Vault.Config.count, hsc4]
    · have hi0 : i = 0 := by omega
      subst hi0; simp [witnessOpening, witnessCfg, Vault.Config.sleeve, hsl_eq, hrm]
    · have hi0 : i = 0 := by omega
      subst hi0; simp only [witnessOpening, witnessCfg, Vault.Config.sleeve, hsl_eq, hst]; decide
    · have hi0 : i = 0 := by omega
      subst hi0; simp [witnessOpening, witnessCfg, Vault.Config.sleeve, listedOf, hsl_eq, htc]
  have hder : Derived witnessChain witnessAddr witnessDeploy v4 := by
    refine ⟨rfl, rfl, fun _ _ => rfl, fun _ _ => ?_, fun _ _ m => ?_⟩
    · simp [witnessChain, witnessDeploy]
    · simp only [witnessChain, witnessDeploy, Vault.holding]
      by_cases hm : m = sweep.WSOL_MINT
      · subst hm; simp
      · have hne : witnessAddr m ≠ witnessAddr sweep.WSOL_MINT := fun h => hm (witnessAddr_inj h)
        simp [hm, hne]
  have hwrap : OpeningWrapper witnessDeploy witnessEnv.signed 0 witnessOpening witnessTicket witnessAddr v4 :=
    ⟨by dsimp only [witnessOpening]; omega, by dsimp only [witnessOpening, Spec.max64]; omega,
     by dsimp only [witnessOpening]; omega, rfl, rfl, fun _ _ _ _ => rfl,
     ⟨trivial, rfl, by dsimp only [Spec.max64]; omega, by dsimp only [witnessTicket]; omega,
      by dsimp only [witnessTicket]; omega⟩⟩
  exact ⟨witnessEnv, witnessChain, witnessAddr, witnessVS, [.walletOpen witnessOpening witnessTicket], v4,
    Vault.after witnessDeploy 0 (Vault.initial witnessEnv) (.walletOpen witnessOpening witnessTicket), witnessBal, hk,
    ProgramTrace.opened witnessHost () hhost 0 witnessOpening witnessTicket zeroVault v1 v2 v4 0#u8
      (witnessKey 8#u8) (witnessKey 1#u8) (witnessKey 2#u8) (witnessKey 4#u8) (witnessKey 5#u8) (witnessKey 6#u8)
      witnessSetup cfgSlice 0#u8 1000000#u64 witnessCtr zeroPasskey
      witness_zeroed hread hinit hcc_ok hctr hact_ok rfl hcfg rfl rfl rfl rfl hder hwrap trivial witness_funds
      witnessBal witness_linked⟩

end Inhabited

end Proofs
