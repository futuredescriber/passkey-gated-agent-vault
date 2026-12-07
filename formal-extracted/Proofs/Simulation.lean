import Proofs.Accounts
import Vault.Safety
import Vault.Replay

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

The passkey instructions (`add_token`, `approve`, `withdraw`, `exit`,
`lock_down`) take the passkey check's hypotheses: that `passkey::verify`
succeeding means the model's `Vault.verify` for the instruction's kind,
ticket and payload on the model state before the instruction, and that it
writes only `action_counter` (one more) and the passkeys (`passkeyWrite`),
between the core calls where the wrapper makes it.

Joining steps into a run needs three facts that no single refinement
needed, which `ProgramStep` adds as named hypotheses (see its fields):
`runtime` (the model's `runtimeOK`), `funds` (the model's `balancesOK`: the
model's ledgers are not linked to the accounts, so the wrapper's CPIs are
assumed to agree with them) and `sequence` (while a swap is open, the
instruction is `finish_swap`).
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
  ⟨hl.1, hl.2, hl.3, hl.4, hl.5, hl.6, hl.7, hl.8, hl.9, hl.10, hl.11, hl.12, hl.13, hl.14⟩

/-- `Links` does not read the model's ledgers, so a link to the model's
    control state after an event is a link to its full state after it. -/
theorem links_after {addr : Bytes32 → Spec.Address} {v : state.Vault} {d : Vault.Deployment}
    {now : Int} {s : Vault.State} {e : Vault.Event}
    (hl : Links addr v (Vault.controlAfter now s e)) : Links addr v (Vault.after d now s e) :=
  ⟨hl.1, hl.2, hl.3, hl.4, hl.5, hl.6, hl.7, hl.8, hl.9, hl.10, hl.11, hl.12, hl.13, hl.14⟩

/-- The address facts every run uses (item 7 of the README's list): `addr`
    is injective, maps the zero key to the model's 0, and the program's
    wrapped-SOL mint to the model's `nativeMint`. -/
structure Keys (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) : Prop where
  inj : Function.Injective addr
  zero : addr zeroKey = 0
  wsol : addr sweep.WSOL_MINT = d.nativeMint

/-- One instruction after `wallet_open`: its core calls in the wrapper's
    order, with the wrapper facts the refinements name, from account `v`
    and model state `s` at time `now`, as model event `e`, leaving account
    `v'`. For `begin_swap`, `sweep`, `sweep_stray`, `wrap_sol` and
    `sweep_in`, the instruction's account checks (`Accounts.lean`) stand in
    for the address facts those refinements take. -/
inductive Exec (env : Vault.Env) (C : Chain) (addr : Bytes32 → Spec.Address) :
    Int → state.Vault → Vault.State → Vault.Event → state.Vault → Prop
  /-- `add_token` (28): `check_add_token`, the passkey check, `add_token` on
      sleeve 0, stored in sleeve 0; `read_mint` accepted the mint. -/
  | addToken (now : Int) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket) (mint : Bytes32)
      (c : LeU64) (ps : Array state.Passkey 1#usize) (sl' : state.Sleeve)
      (h1 : listing.check_add_token v = ok (.Ok ()))
      (hsup : env.deployment.supportedMint (addr mint) = true)
      (passkey : Vault.verify env.deployment env.signed s now 13 t (.addMint (addr mint)))
      (hctr : u64 c = u64 v.action_counter + 1)
      (h2 : listing.add_token (sleeve0 (passkeyWrite v c ps)) mint = ok (.Ok (), sl')) :
      Exec env C addr now v s (.enroll (addr mint) t)
        { passkeyWrite v c ps with sleeves := Array.make 1#usize [sl'] }
  /-- `record_proposal` (1): `check_record`, `check_terms`, `record`. -/
  | record (now : I64) (v : state.Vault) (s : Vault.State) (signer : Bytes32) (t : proposal.Terms)
      (v' : state.Vault)
      (h1 : proposal.check_record v signer now = ok (.Ok ()))
      (h2 : proposal.check_terms v now t.sleeve t.to_sleeve t.amount t.approve_by = ok (.Ok ()))
      (h3 : proposal.record v now t = ok (.Ok (), v')) :
      Exec env C addr now.val v s (.record (addr signer) (proposalOf addr v'.proposal)) v'
  /-- `cancel_proposal` (2): `cancel`. -/
  | cancel (now : Int) (v : state.Vault) (s : Vault.State) (signer : Bytes32) (v' : state.Vault)
      (h : proposal.cancel v signer = ok (.Ok (), v')) :
      Exec env C addr now v s (.cancel (addr signer)) v'
  /-- `approve` (3): `check_approve`, the passkey check, `approve`. -/
  | approve (now : I64) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket)
      (c : LeU64) (ps : Array state.Passkey 1#usize) (v' : state.Vault)
      (h1 : proposal.check_approve v now = ok (.Ok ()))
      (passkey : Vault.verify env.deployment env.signed s now.val 2 t (.approve (proposalOf addr v.proposal)))
      (hctr : u64 c = u64 v.action_counter + 1)
      (h2 : proposal.approve (passkeyWrite v c ps) now = ok v') :
      Exec env C addr now.val v s (.approve (proposalOf addr v.proposal) t) v'
  /-- `begin_swap` (4): `check_begin`, the account checks
      (`BeginSwapAccounts`; each mint account owned by `C.mintOwner` of its
      address; the two sleeve accounts different, the balances read the
      model's ledger entries), `charge`, `require_finish_next` (the model's
      `following`), `open`. -/
  | beginSwap (now : I64) (v : state.Vault) (s : Vault.State)
      (executor vault sleeve sin sout ein imint omint tprog ixs : Acct) (bump di dout : U8)
      (tin tout te : account.TokenAccount)
      (following : Option (Nat × Vault.SwapAccounts)) (v1 v' : state.Vault)
      (h1 : trade.check_begin v executor.key now = ok (.Ok ()))
      (accts : BeginSwapAccounts C v executor vault sleeve sin sout ein imint omint tprog ixs bump di dout
        tin tout te)
      (hmi : imint.owner = C.mintOwner imint.key) (hmo : omint.owner = C.mintOwner omint.key)
      (hne : addr sin.key ≠ addr sout.key)
      (hib : s.tokens (addr v.proposal.input_mint) (addr sin.key) = (tin.amount.val : Int))
      (hob : s.tokens (addr v.proposal.output_mint) (addr sout.key) = (tout.amount.val : Int))
      (h2 : trade.charge v now = ok (.Ok (), v1))
      (hnext : following = some (5, ⟨env.deployment.vault, addr sin.key, addr sout.key⟩))
      (h3 : trade.open v1 sin.key sout.key tin.amount tout.amount = ok v') :
      Exec env C addr now.val v s
        (.beginSwap (addr executor.key) (proposalOf addr v.proposal)
          ⟨env.deployment.vault, addr sin.key, addr sout.key⟩ following) v'
  /-- `finish_swap` (5): `check_finish`, the sleeve check, the account reads
      (the input balance the model's entry, the output balance the model's
      entry plus what the route delivers, the route's source not the output
      account), `finish`. -/
  | finishSwap (now : Int) (v : state.Vault) (s : Vault.State) (ia oa : Bytes32) (bump : U8)
      (ib ob : U64) (route : Spec.Address) (n : Nat) (v' : state.Vault)
      (h1 : trade.check_finish v ia oa = ok (.Ok ()))
      (hbump : state.Vault.sleeve_bump v v.proposal.sleeve = ok (.Ok bump))
      (hroute : route ≠ addr oa)
      (hib : s.tokens (addr v.proposal.input_mint) (addr ia) = (ib.val : Int))
      (hob : s.tokens (addr v.proposal.output_mint) (addr oa) + n = (ob.val : Int))
      (h2 : trade.finish v ib ob = ok (.Ok (), v')) :
      Exec env C addr now v s
        (.finishSwap (proposalOf addr v.proposal) ⟨env.deployment.vault, addr ia, addr oa⟩ route n) v'
  /-- `withdraw` (7): the sleeve check, `destinations`, `withdraw` on sleeve
      0's positions, the passkey check, the positions stored in sleeve 0. -/
  | withdraw (now : Int) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket) (decimals : Nat)
      (bump : U8) (ds : Slice Bytes32) (dest : Bytes32) (acct : payout.DestinationAccount) (mint : Bytes32)
      (amount : U64) (p : withdraw.Payout) (ps' : Array position.Position 8#usize)
      (c : LeU64) (ps : Array state.Passkey 1#usize)
      (hbump : state.Vault.sleeve_bump v 0#u8 = ok (.Ok bump))
      (hds : state.Vault.impl.destinations v = ok ds)
      (h1 : withdraw.withdraw ds dest acct mint amount (sleeve0 v).positions = ok (.Ok p, ps'))
      (passkey : Vault.verify env.deployment env.signed s now 3 t
        (.withdraw { wallet := addr dest, mint := addr mint, decimals, amount := amount.val }))
      (hctr : u64 c = u64 v.action_counter + 1) :
      Exec env C addr now v s
        (.withdraw { wallet := addr dest, mint := addr mint, decimals, amount := amount.val }
          (addr p.beneficiary) t)
        { passkeyWrite v c ps with sleeves := Array.make 1#usize [{ sleeve0 v with positions := ps' }] }
  /-- `exit` (8): `check_exit`, the passkey check (kind 10 when an exit is
      in effect, else 4, with the exit in effect in the payload),
      `begin_exit`. -/
  | exit (now : Int) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket) (dest : Bytes32)
      (cur : Option Bytes32) (c : LeU64) (ps : Array state.Passkey 1#usize) (v' : state.Vault)
      (h1 : exit.check_exit v dest = ok (.Ok cur))
      (passkey : Vault.verify env.deployment env.signed s now (if cur.isSome then 10 else 4) t
        (.exit (addr dest) (cur.map addr)))
      (hctr : u64 c = u64 v.action_counter + 1)
      (h2 : state.Vault.begin_exit (passkeyWrite v c ps) dest = ok v') :
      Exec env C addr now v s (.exit (addr dest) t) v'
  /-- `close_to_source` (26): `close_to_source`. -/
  | close (now : Int) (v : state.Vault) (s : Vault.State) (authority : Bytes32) (v' : state.Vault)
      (h : exit.close_to_source v authority = ok (.Ok (), v')) :
      Exec env C addr now v s (.close (addr authority)) v'
  /-- `sweep` (11): `check_exiting`, the account checks (`SweepAccounts`),
      `check_exit_wallet`, `take` on the sleeve's positions, stored back;
      the destination check when tokens move. -/
  | sweep (now : Int) (v : state.Vault) (s : Vault.State) (index bump dec : U8)
      (vault sleeve acct mint wallet tprog : Acct) (t : account.TokenAccount)
      (a : sweep.HeldAccount) (rent : Nat) (close : Bool)
      (dacc : payout.DestinationAccount) (plan : sweep.Plan) (ps' : Array position.Position 8#usize)
      (accts : SweepAccounts C v vault sleeve acct mint wallet tprog index bump dec t a)
      (h1 : sweep.check_exiting v = ok (.Ok ()))
      (h3 : sweep.check_exit_wallet v wallet.key = ok (.Ok ()))
      (h4 : sweep.take (sleeve0 v).positions a sleeve.key mint.key mint.owner close = ok (.Ok plan, ps'))
      (hdest : plan.transfer.val ≠ 0 →
        payout.check_destination_fields dacc wallet.key mint.key = ok (.Ok ())) :
      Exec env C addr now v s
        (.sweep (sweepOf addr wallet.key sleeve.key acct.key dacc.owner mint.key a rent close))
        { v with sleeves := Array.make 1#usize [{ sleeve0 v with positions := ps' }] }
  /-- `sweep_sol` (12): `check_sweep_sol`, the sleeve check. -/
  | sweepSol (now : Int) (v : state.Vault) (s : Vault.State) (wallet : Bytes32) (index bump : U8)
      (held excess : Nat)
      (h : sweep.check_sweep_sol v wallet = ok (.Ok ()))
      (hbump : state.Vault.sleeve_bump v index = ok (.Ok bump)) :
      Exec env C addr now v s (.sweepSol (addr wallet) held excess) v
  /-- `sweep_stray` (27): `check_stray`, the account checks
      (`StrayAccounts`: kind 0 and the deposit address, or kind 1 and the
      vault), `check_stray_account`; the destination check when tokens
      move. -/
  | stray (now : Int) (v : state.Vault) (s : Vault.State) (kind : Nat) (dec : U8)
      (vault authority acct mint wallet tprog : Acct) (t : account.TokenAccount)
      (a : sweep.HeldAccount) (rent : Nat) (close : Bool)
      (dacc : payout.DestinationAccount) (plan : sweep.Plan)
      (accts : StrayAccounts C v vault authority acct mint wallet tprog kind dec t a)
      (h1 : sweep.check_stray v wallet.key = ok (.Ok ()))
      (h2 : sweep.check_stray_account a authority.key mint.key mint.owner close = ok (.Ok plan))
      (hdest : plan.transfer.val ≠ 0 →
        payout.check_destination_fields dacc wallet.key mint.key = ok (.Ok ())) :
      Exec env C addr now v s
        (.stray kind (sweepOf addr wallet.key authority.key acct.key dacc.owner mint.key a rent close)) v
  /-- `lock_down` (13): `check_lock_down`, the passkey check, `lock`. -/
  | lock (now : Int) (v : state.Vault) (s : Vault.State) (t : Vault.Ticket)
      (c : LeU64) (ps : Array state.Passkey 1#usize) (v' : state.Vault)
      (h1 : lock.check_lock_down v = ok (.Ok ()))
      (passkey : Vault.verify env.deployment env.signed s now 6 t .lock)
      (hctr : u64 c = u64 v.action_counter + 1)
      (h2 : lock.lock (passkeyWrite v c ps) = ok (.Ok (), v')) :
      Exec env C addr now v s (.lock t) v'
  /-- `wrap_sol` (17): the account checks (`WrapAccounts`: the sleeve, its
      wrapped-SOL account, the system and token programs). -/
  | wrap (now : Int) (v : state.Vault) (s : Vault.State) (index bump : U8)
      (vault sleeve wsol system tprog : Acct) (t : account.TokenAccount) (held : Nat)
      (accts : WrapAccounts C v vault sleeve wsol system tprog index bump t) :
      Exec env C addr now v s (.wrap (addr sleeve.key) (addr wsol.key) held) v
  /-- `sweep_in` (23): `check_sweep_in` and the account checks
      (`SweepInAccounts`: the sleeve, the deposit address derived from the
      stored setup hash, the sleeve's wrapped-SOL account). -/
  | sweepIn (now : Int) (v : state.Vault) (s : Vault.State) (bump : U8)
      (vault intake sleeve wsol system tprog : Acct) (t : account.TokenAccount) (held : Nat)
      (h : sweep.check_sweep_in v = ok (.Ok ()))
      (accts : SweepInAccounts C v vault intake sleeve wsol system tprog bump t) :
      Exec env C addr now v s (.sweepIn (addr intake.key) (addr wsol.key) held) v

/-- One instruction of a run, with the three facts that joining steps into
    a run needs (none of the single-step refinements takes them). -/
structure ProgramStep (env : Vault.Env) (C : Chain) (addr : Bytes32 → Spec.Address) (now : Int)
    (v : state.Vault) (s : Vault.State) (e : Vault.Event) (v' : state.Vault) : Prop where
  exec : Exec env C addr now v s e v'
  /-- The model's `runtimeOK` (the decoder, signer, account and CPI checks
      the model leaves abstract) accepts the step. -/
  runtime : env.runtimeOK now s e
  /-- The model's `balancesOK`: the model's ledgers fund the event's moves.
      The ledgers are not linked to the accounts; this is where the
      wrapper's transfers and balance reads are assumed to agree with them. -/
  funds : Vault.balancesOK env.deployment s e
  /-- While a swap is open (`swap.open` = 1), the instruction is
      `finish_swap`: `begin_swap`'s `require_finish_next` makes it the
      program's next instruction, and a failed `finish_swap` discards the
      transaction. -/
  sequence : v.swap.open = 1#u8 → ∃ p a route n, e = .finishSwap p a route n

/-- A run of the program: `wallet_open` on a zeroed account (the hypotheses
    of `wallet_open_refines_model`, with `read_setup`'s fee as the
    opening's float, and `Derived`: the model's addresses are those `C`
    derives from the opened account's seeds), then any sequence of `ProgramStep`s. The history is
    newest first, as in the model's `Run`. The model states are the ones the
    model's `after` computes from its initial state. -/
inductive ProgramTrace (env : Vault.Env) (C : Chain) (addr : Bytes32 → Spec.Address) :
    List Vault.Event → state.Vault → Vault.State → Prop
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
      (funds : Vault.balancesOK env.deployment (Vault.initial env) (.walletOpen o t)) :
      ProgramTrace env C addr [.walletOpen o t] v4
        (Vault.after env.deployment now (Vault.initial env) (.walletOpen o t))
  | step {hist : List Vault.Event} {v : state.Vault} {s : Vault.State} {now : Int} {e : Vault.Event}
      {v' : state.Vault}
      (prev : ProgramTrace env C addr hist v s) (st : ProgramStep env C addr now v s e v') :
      ProgramTrace env C addr (e :: hist) v' (Vault.after env.deployment now s e)

/-! ## One instruction -/

/-- A step from a reachable account keeps the seeds. -/
theorem seeds_step {v v' : state.Vault} (hr : Reachable v) (hs : Step v v') : seedsOf v' = seedsOf v :=
  step_seeds hs (reachable_inv hr)

/-- Each instruction, from an account reachable by the program and linked
    to `s`, is allowed by the model, and leaves a reachable account linked
    (counter included) to the model's state after it. -/
theorem exec_sim {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {now : Int} {v v' : state.Vault}
    {s : Vault.State} {e : Vault.Event}
    (hk : Keys addr env.deployment) (hr : Reachable v) (hl : Links addr v s) (hc : CounterLinked v s)
    (hclean : SwapClean env.deployment s) (hd : Derived C addr env.deployment v)
    (ex : Exec env C addr now v s e v') :
    Vault.Allowed env.deployment env.signed now s e ∧
      Links addr v' (Vault.controlAfter now s e) ∧ CounterLinked v' (Vault.controlAfter now s e) ∧
      Reachable v' ∧ seedsOf v' = seedsOf v := by
  have hone := (reachable_inv hr).one
  cases ex with
  | addToken now v s t mint c ps sl' h1 hsup pk hctr h2 =>
    have hrp : Reachable (passkeyWrite v c ps) := .step hr (.passkey v c ps)
    have h := add_token_refines_model_reach addr env.deployment env.signed now s t (passkeyWrite v c ps) mint
      (links_passkey c ps hl) hrp hk.inj hk.zero hk.wsol hsup h1
    rw [h2, WP.spec_ok] at h
    obtain ⟨ha, hl'⟩ := h rfl
    refine ⟨ha pk, hl', ?_, .step hrp (.addToken _ mint sl' h2),
      (seeds_step hrp (.addToken _ mint sl' h2)).trans (seeds_step hr (.passkey v c ps))⟩
    show s.counter + 1 = u64 c
    rw [hc, hctr]
  | record now v s signer t v' h1 h2 h3 =>
    have h := record_refines_model_reach addr env.deployment env.signed now s v signer t hl hr hk.inj hk.wsol h1 h2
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
  | beginSwap now v s executor vault sleeve sin sout ein imint omint tprog ixs bump di dout tin tout te
      following v1 v' h1 accts hmi hmo hne hib hob h2 hnext h3 =>
    obtain ⟨hin, hout⟩ := begin_swap_treasury accts hone hd hmi hmo
    have h := begin_swap_refines_model_reach addr env.deployment env.signed now s v v1 executor.key sin.key
      sout.key tin.amount tout.amount following hl hc hr h1 h2 hnext hin hout hne hib hob
    rw [h3, WP.spec_ok] at h
    obtain ⟨ha, hl', hc'⟩ := h
    have hr1 : Reachable v1 := .step hr (.charge v v1 now h2)
    exact ⟨ha, hl', hc', .step hr1 (.openSwap v1 v' _ _ _ _ h3),
      (seeds_step hr1 (.openSwap v1 v' _ _ _ _ h3)).trans (seeds_step hr (.charge v v1 now h2))⟩
  | finishSwap now v s ia oa bump ib ob route n v' h1 _ hroute hib hob h2 =>
    have h := finish_swap_refines_model_reach addr env.deployment env.signed now s v ia oa ib ob route n
      hl hc hr hclean h1 hroute hib hob
    rw [h2, WP.spec_ok] at h
    obtain ⟨ha, hl', hc'⟩ := h rfl
    exact ⟨ha, hl', hc', .step hr (.finish v v' ib ob h2), seeds_step hr (.finish v v' ib ob h2)⟩
  | withdraw now v s t decimals bump ds dest acct mint amount p ps' c ps _ hds h1 pk hctr =>
    have h := withdraw_refines_model addr env.deployment env.signed now s t decimals v hl dest acct mint amount
      (sleeve0 v).positions
    rw [hds, bind_ok, h1, WP.spec_ok] at h
    obtain ⟨ha, -, -, -, hl'⟩ := h p rfl
    have hrp : Reachable (passkeyWrite v c ps) := .step hr (.passkey v c ps)
    refine ⟨ha pk, links_passkey c ps hl', ?_, .step hrp (.withdraw _ ds dest acct mint amount p ps' h1),
      (seeds_step hrp (.withdraw _ ds dest acct mint amount p ps' h1)).trans (seeds_step hr (.passkey v c ps))⟩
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
      hdest =>
    obtain ⟨-, -, -, -, -, -, hsl, -⟩ := sweep_accounts accts hone
    have hsleeve : index.val = 0 → addr sleeve.key = env.deployment.sleeve := fun _ => by
      rw [hsl]; exact hd.sleeve
    have h := sweep_refines_model_reach addr env.deployment env.signed now s v index bump wallet.key sleeve.key
      acct.key mint.key mint.owner a rent close (sleeve0 v).positions dacc hl hc hr hk.wsol hsleeve h1
      accts.auth.bump h3
    rw [h4, WP.spec_ok] at h
    obtain ⟨ha, hlk⟩ := h plan rfl hdest
    obtain ⟨hl', hc'⟩ := hlk (Array.make 1#usize [{ sleeve0 v with positions := ps' }]) ⟨rfl, rfl, rfl⟩
    exact ⟨ha, hl', hc', .step hr (.sweep v a sleeve.key mint.key mint.owner close plan ps' h4),
      seeds_step hr (.sweep v a sleeve.key mint.key mint.owner close plan ps' h4)⟩
  | sweepSol now v s wallet index bump held excess h _ =>
    have hcr := sweep_sol_refines_model addr env.deployment env.signed now s v wallet held excess hl hc
    rw [h, WP.spec_ok] at hcr
    obtain ⟨ha, hl', hc'⟩ := hcr rfl
    exact ⟨ha, hl', hc', hr, rfl⟩
  | stray now v s kind dec vault authority acct mint wallet tprog t a rent close dacc plan accts h1 h2 hdest =>
    have h := sweep_stray_refines_model addr env.deployment env.signed now s v kind wallet.key authority.key
      acct.key mint.key mint.owner a rent close dacc hl hc hk.wsol (stray_authority accts hd) h1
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
    obtain ⟨-, -, -, -, -, -, -, -, hsl, hwa, -⟩ := wrap_accounts accts hone
    have hcr := wrap_sol_refines_model_reach addr env.deployment env.signed now s v index sleeve.key wsol.key held
      hl hc hr (fun _ => by rw [hsl]; exact hd.sleeve) (by rw [hwa]; exact hd.wrapped)
    rw [accts.auth.bump, WP.spec_ok] at hcr
    obtain ⟨ha, hl', hc'⟩ := hcr bump rfl
    exact ⟨ha, hl', hc', hr, rfl⟩
  | sweepIn now v s bump vault intake sleeve wsol system tprog t held h accts =>
    obtain ⟨-, -, -, -, -, -, -, -, hik, hwa, -⟩ := sweep_in_accounts accts hone
    have hcr := sweep_in_refines_model addr env.deployment env.signed now s v intake.key wsol.key held hl hc
      (by rw [hik]; exact hd.intake) (by rw [hwa]; exact hd.wrapped)
    rw [h, WP.spec_ok] at hcr
    obtain ⟨ha, hl', hc'⟩ := hcr rfl
    exact ⟨ha, hl', hc', hr, rfl⟩

/-- One `ProgramStep` from a reachable account linked to `s` is a step of
    the model (`Vault.Step`) to a state linked to the reachable account it
    leaves. `SwapClean` holds of every reachable model state
    (`swap_clean_reach`). -/
theorem program_step_sim {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {now : Int}
    {v v' : state.Vault} {s : Vault.State} {e : Vault.Event}
    (hk : Keys addr env.deployment) (hr : Reachable v) (hl : Links addr v s) (hc : CounterLinked v s)
    (hclean : SwapClean env.deployment s) (hd : Derived C addr env.deployment v)
    (st : ProgramStep env C addr now v s e v') :
    Vault.Step env s e (Vault.after env.deployment now s e) ∧
      Links addr v' (Vault.after env.deployment now s e) ∧
      CounterLinked v' (Vault.after env.deployment now s e) ∧ Reachable v' ∧
      Derived C addr env.deployment v' := by
  obtain ⟨ha, hl', hc', hr', hseeds⟩ := exec_sim hk hr hl hc hclean hd st.exec
  refine ⟨.commit now ha st.runtime st.funds ?_, links_after hl', hc', hr', derived_of_seeds hseeds hd⟩
  by_cases ho : v.swap.open = 1#u8
  · exact .inr (st.sequence ho)
  · left
    have hsw := hl.swap
    cases hs : s.swap with
    | none => rfl
    | some w => rw [hs] at hsw; exact absurd hsw.1 ho

/-! ## A whole run -/

/-- A run of the program is a run of the model: the model reaches the
    run's model state by the run's events (`Vault.Reach`), and every
    account along it is linked to its model state (counter included) and
    reachable by the program (`Reachable`, so `Inv` holds). -/
theorem program_trace_sim {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {hist : List Vault.Event}
    {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr hist v s) :
    Vault.Reach env hist s ∧ Links addr v s ∧ CounterLinked v s ∧ Reachable v ∧
      Derived C addr env.deployment v := by
  induction tr with
  | opened Hi h hh now o t v0 v1 v2 v4 bump hash wallet agent intake vk sl setup config mode fee ctr p
      hz hrs h1 h2 hctr h4 hsigner hcfg hfloat hintake hvk hsl derived wrapper runtime funds =>
    obtain ⟨hl, hc, -, -, -, -, -, -, -, -, -, -, hallow⟩ :=
      wallet_open_refines_model Hi h hh addr env.deployment env.signed now o t v0 v1 v2 v4 bump hash wallet
        agent intake vk sl config ctr p hz h1 h2 hctr h4 hsigner hcfg
    have ha := hallow setup mode fee hrs hfloat hk.inj hk.zero hk.wsol hintake hvk hsl wrapper
    exact ⟨.next .nil (.commit now ha runtime funds (.inl rfl)), links_after hl, hc,
      .opened Hi h hh v0 v1 v2 v4 bump hash wallet agent intake vk sl config ctr p hz h1 h2 hctr h4, derived⟩
  | step _ st ih =>
    obtain ⟨hreach, hl, hc, hr, hd⟩ := ih
    obtain ⟨hs, hl', hc', hr', hd'⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd st
    exact ⟨.next hreach hs, hl', hc', hr', hd'⟩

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
theorem program_reach {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {hist : List Vault.Event}
    {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr hist v s) : Vault.Reach env hist s :=
  (program_trace_sim hk tr).1

/-- `enrolled_origin`: every enrolled destination of the account is its
    creator wallet, whose passkey signed the opening (kind 14) with the
    deployment's committed setup, in the run. -/
theorem program_enrolled_origin {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr hist v s) :
    ∀ x ∈ destinationsOf v, addr x = addr v.creator_wallet ∧ Vault.ConfirmedBy env s.cfg (addr x) hist := by
  obtain ⟨hreach, hl, -, -, -⟩ := program_trace_sim hk tr
  intro x hx
  have hm : addr x ∈ s.destinations := by rw [hl.destinations]; exact List.mem_map_of_mem hx
  have := Vault.enrolled_origin hreach _ hm
  rw [hl.creator] at this
  exact this

/-- `exit_target`: an exit in effect on the account goes to its creator
    wallet, confirmed as above. -/
theorem program_exit_target {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr hist v s) (he : v.exiting = 1#u8) :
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
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int} {e : Vault.Event}
    {w : Spec.Address}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr hist v s)
    (st : ProgramStep env C addr now v s e v') (paid : w ∈ Vault.beneficiaries env.deployment e) :
    w = addr v.creator_wallet ∧ Vault.ConfirmedBy env s.cfg w hist := by
  obtain ⟨hreach, hl, hc, hr, hd⟩ := program_trace_sim hk tr
  have hs := (program_step_sim hk hr hl hc (swap_clean_reach hreach) hd st).1
  have := Vault.payout_to_confirmed_wallet hreach hs paid
  rw [hl.creator] at this
  exact this

/-- `action_counters_unique`: no passkey counter is used twice in the run. -/
theorem program_action_counters_unique {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr hist v s) :
    (hist.filterMap Vault.Event.counterUsed).Nodup :=
  Vault.action_counters_unique (program_reach hk tr)

/-- `executed_proposals_unique`: no proposal sequence number is executed
    (`finish_swap`) twice in the run. -/
theorem program_executed_proposals_unique {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr hist v s) :
    (hist.filterMap Vault.Event.executed).Nodup :=
  Vault.executed_proposals_unique (program_reach hk tr)

/-- `withdrawal_authorized`: a further `withdraw` pays the creator wallet's
    own token account (`owner`), no more than the model's treasury holds,
    after the model's passkey check, and the account's counter moves past
    the ticket's. -/
theorem program_withdrawal_authorized {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int}
    {w : Vault.Withdrawal} {owner : Spec.Address} {t : Vault.Ticket}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr hist v s)
    (st : ProgramStep env C addr now v s (.withdraw w owner t) v') :
    ∃ now', Vault.verify env.deployment env.signed s now' 3 t (.withdraw w) ∧
      w.wallet = addr v.creator_wallet ∧ owner = w.wallet ∧ w.amount > 0 ∧ w.amount ≤ Spec.max64 ∧
      (w.amount : Int) ≤ s.tokens w.mint (Vault.treasury env.deployment w.mint) ∧
      u64 v'.action_counter = t.counter + 1 := by
  obtain ⟨hreach, hl, hc, hr, hd⟩ := program_trace_sim hk tr
  obtain ⟨hs, -, hc', -⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd st
  obtain ⟨now', hv, -, hw, ho, hpos, hmax, hbal, hz⟩ := Vault.withdrawal_authorized hreach hs
  refine ⟨now', hv, hl.creator ▸ hw, ho, hpos, hmax, hbal, ?_⟩
  rw [← hz]; exact hc'.symm

/-- `begin_authorized`: a further `begin_swap` runs a proposal the passkey
    approved in the run (`ApprovedBy`), by the agent key, on an account
    neither locked down nor exiting, with `finish_swap` next. -/
theorem program_begin_authorized {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int}
    {signer : Spec.Address} {p : Vault.Proposal} {a : Vault.SwapAccounts}
    {following : Option (Nat × Vault.SwapAccounts)}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr hist v s)
    (st : ProgramStep env C addr now v s (.beginSwap signer p a following) v') :
    Vault.ApprovedBy env s.cfg p hist ∧ signer = addr v.proposer ∧ v.locked_down = 0#u8 ∧
      v.exiting ≠ 1#u8 ∧ following = some (5, a) := by
  obtain ⟨hreach, hl, hc, hr, hd⟩ := program_trace_sim hk tr
  obtain ⟨hs, -⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd st
  obtain ⟨happ, hsig, hlock, hex, hnext, -⟩ := Vault.begin_authorized hreach hs
  refine ⟨happ, hl.agent ▸ hsig, ?_, ?_, hnext⟩
  · exact unlocked_of_links hl hlock
  · exact not_exiting_of_links hl hex

/-- `swap_authorized`: a further `finish_swap` executes a proposal the
    passkey approved in the run, the model's input fell by its amount and
    its output rose by at least its minimum (`Settles`), on an account
    neither locked down nor exiting. -/
theorem program_swap_authorized {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int}
    {p : Vault.Proposal} {a : Vault.SwapAccounts} {route : Spec.Address} {n : Nat}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr hist v s)
    (st : ProgramStep env C addr now v s (.finishSwap p a route n) v') :
    Vault.ApprovedBy env s.cfg p hist ∧ Vault.Settles s p a n ∧ v.locked_down = 0#u8 ∧
      v.exiting ≠ 1#u8 := by
  obtain ⟨hreach, hl, hc, hr, hd⟩ := program_trace_sim hk tr
  obtain ⟨hs, -⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd st
  obtain ⟨happ, hset, hlock, hex, -⟩ := Vault.swap_authorized hreach hs
  refine ⟨happ, hset, ?_, ?_⟩
  · exact unlocked_of_links hl hlock
  · exact not_exiting_of_links hl hex

/-- `final_flags` and `settings_fixed`: a further instruction keeps a lock
    down and an exit in effect, runs a trade (`Trades`) only on an account
    neither locked down nor exiting, and keeps the model's configuration
    and the creator wallet. -/
theorem program_final_flags {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address}
    {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State} {now : Int} {e : Vault.Event}
    (hk : Keys addr env.deployment) (tr : ProgramTrace env C addr hist v s)
    (st : ProgramStep env C addr now v s e v') :
    (v.locked_down ≠ 0#u8 → v'.locked_down ≠ 0#u8) ∧ (v.exiting = 1#u8 → v'.exiting = 1#u8) ∧
      (Vault.Trades e → v.locked_down = 0#u8 ∧ v.exiting ≠ 1#u8) ∧
      (Vault.after env.deployment now s e).cfg = s.cfg ∧ addr v'.creator_wallet = addr v.creator_wallet := by
  obtain ⟨hreach, hl, hc, hr, hd⟩ := program_trace_sim hk tr
  obtain ⟨hs, hl', -⟩ := program_step_sim hk hr hl hc (swap_clean_reach hreach) hd st
  obtain ⟨fl, fe, ft⟩ := Vault.final_flags hs
  have hopen : s.opened = true := by rw [hl.opened]; simpa using (reachable_inv hr).opened.1
  obtain ⟨-, hcfg, -, hcr⟩ := Vault.settings_fixed (.next .nil hs) hopen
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

end Proofs
