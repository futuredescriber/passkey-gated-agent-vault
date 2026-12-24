import Vault

namespace Blueprint

/-- Each field fixes the proposition that CI requires from its corresponding proof. -/
structure Claims : Prop where
  net_all :
    ∀ (ms : List Spec.Move), Spec.net (fun _ => true) ms = 0

  balance_sum_conserved :
    ∀ (l : Spec.Ledger) (ms : List Spec.Move) (ks : List Spec.Address),
      ks.Nodup →
        (∀ (m : Spec.Move), m ∈ ms → m.src ∈ ks ∧ m.dst ∈ ks) →
          (List.map (Spec.applyMoves l ms) ks).sum = (List.map l ks).sum

  nothing_before_opening :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {e : Vault.Event}
      {z : Vault.State},
      Vault.Reach env hist s →
        s.opened = false →
          Vault.Step env s e z →
            (∀ o t, e ≠ Vault.Event.walletOpen o t) →
              (∀ src b n m u, e ≠ Vault.Event.deposit src b n m u) → False

  wallet_allocations :
    ∀ {env : Vault.Env} {s : Vault.State} {o : Vault.Opening} {t : Vault.Ticket} {z : Vault.State},
      Vault.Step env s (.walletOpen o t) z →
      o.vaultRentCharge = env.deployment.vaultRent - (s.lamports env.deployment.vault).toNat ∧
      o.ataRentCharge ≤ env.deployment.ataRent - (s.lamports env.deployment.wrapped).toNat ∧
      o.signer ∉ [0, env.deployment.intake, env.deployment.vault, env.deployment.sleeve,
        o.cfg.recovery, o.cfg.agent] ∧ o.cfg = env.deployment.committedSetup ∧
      1000000 ≤ o.float ∧ o.float ≤ 10000000 ∧ 0 < Vault.wrapAmount o ∧
      Vault.wrapAmount o + o.vaultRentCharge + o.ataRentCharge + o.float = o.held ∧
      Vault.moves env.deployment (.walletOpen o t) =
        [⟨o.signer, env.deployment.vault, o.vaultRentCharge⟩,
         ⟨o.signer, env.deployment.wrapped, o.ataRentCharge⟩,
         ⟨o.signer, o.cfg.agent, o.float⟩,
         ⟨o.signer, env.deployment.wrapped, Vault.wrapAmount o⟩]

  enrollment_no_spend :
    ∀ {env : Vault.Env} {s : Vault.State} {i : Nat} {m : Spec.Address} {t : Vault.Ticket} {z : Vault.State},
      Vault.Step env s (.enroll i m t) z →
      ∃ now, env.runtimeOK now s (.enroll i m t) ∧ Vault.Active s ∧ i < s.cfg.count ∧ (s.cfg.sleeve i).expandable = true ∧
        Vault.verify env.deployment env.signed s now 13 t (.addMint m i) ∧
        z.listed i = s.listed i ++ [m] ∧ (∀ j, j ≠ i → z.listed j = s.listed j) ∧
        z.lamports = s.lamports ∧ z.tokens = s.tokens ∧
        z.slot = s.slot ∧ z.destinations = s.destinations ∧ z.cfg = s.cfg

  destination_is_opening_wallet :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State},
      Vault.Reach env hist s → ∀ (w : Vault.Key), w ∈ s.destinations → w = s.creator ∧
        ((∃ o t, Vault.Event.walletOpen o t ∈ hist ∧ o.signer = w ∧ o.cfg = s.cfg ∧
          env.signed s.cfg.credential ⟨s.cfg.network, env.deployment.program, env.deployment.vault,
          14, t, .confirm s.cfg.hash w⟩) ∧ s.cfg = env.deployment.committedSetup)

  payout_to_confirmed_wallet :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {e : Vault.Event}
      {z : Vault.State} {w : Spec.Address},
      Vault.Reach env hist s →
        Vault.Step env s e z → w ∈ Vault.beneficiaries env.deployment e → w = s.creator ∧
          ((∃ o t, Vault.Event.walletOpen o t ∈ hist ∧ o.signer = w ∧ o.cfg = s.cfg ∧
            env.signed s.cfg.credential ⟨s.cfg.network, env.deployment.program, env.deployment.vault,
            14, t, .confirm s.cfg.hash w⟩) ∧ s.cfg = env.deployment.committedSetup)

  exit_target :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {w : Spec.Address},
      Vault.Reach env hist s → s.exitTo = some w → w = s.creator ∧
        ((∃ o t, Vault.Event.walletOpen o t ∈ hist ∧ o.signer = w ∧ o.cfg = s.cfg ∧
          env.signed s.cfg.credential ⟨s.cfg.network, env.deployment.program, env.deployment.vault,
          14, t, .confirm s.cfg.hash w⟩) ∧ s.cfg = env.deployment.committedSetup)

  withdrawal_authorized :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {w : Vault.Withdrawal}
      {to : Vault.Payee} {t : Vault.Ticket} {z : Vault.State},
      Vault.Reach env hist s →
        Vault.Step env s (Vault.Event.withdraw w to t) z →
          ∃ now,
            env.runtimeOK now s (.withdraw w to t) ∧
            Vault.verify env.deployment env.signed s now 3 t (Vault.Payload.withdraw w) ∧
            s.confirmed = true ∧
            w.wallet = s.creator ∧
            to.owner = w.wallet ∧
            w.amount > 0 ∧
            w.amount ≤ Spec.max64 ∧
            ↑w.amount ≤ s.tokens w.mint (Vault.treasury env.deployment w.mint) ∧ z.counter = t.counter + 1

  begin_authorized :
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

  finish_authorized :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {p : Vault.Proposal}
      {a : Vault.SwapAccounts} {route : Spec.Address} {n : Nat} {z : Vault.State},
      Vault.Reach env hist s →
        Vault.Step env s (Vault.Event.finishSwap p a route n) z →
          Vault.ApprovedBy env s.cfg p hist ∧
            (∃ saved, s.swap = some saved ∧ saved.accounts = a ∧
            saved.inputBefore = s.tokens p.input a.input + p.amount ∧
            saved.outputBefore + p.minOut ≤ s.tokens p.output a.output + n) ∧
            s.locked = false ∧
            s.exitTo = none ∧
            z.slot = Vault.Slot.empty ∧ z.swap = none ∧ z.tokens p.output a.output = s.tokens p.output a.output + ↑n

  action_counters_unique :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State},
      Vault.Reach env hist s → (List.filterMap Vault.Event.counterUsed hist).Nodup

  executed_proposals_unique :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State},
      Vault.Reach env hist s → (List.filterMap Vault.Event.executed hist).Nodup

  settings_fixed :
    ∀ {env : Vault.Env} {start : Vault.State} {hist : List Vault.Event} {z : Vault.State},
      Spec.Run (Vault.Step env) start hist z →
        start.opened = true →
          z.opened = true ∧ z.cfg = start.cfg ∧ z.creator = start.creator

  lock_and_exit_final :
    ∀ {env : Vault.Env} {s : Vault.State} {e : Vault.Event} {z : Vault.State},
      Vault.Step env s e z →
        (s.locked = true → z.locked = true) ∧
          (s.exitTo.isSome = true → z.exitTo.isSome = true) ∧ (Vault.Trades e → s.locked = false ∧ s.exitTo = none)

  lamports_conserved :
    ∀ {env : Vault.Env} {start : Vault.State} {hist : List Vault.Event} {z : Vault.State},
      Spec.Run (Vault.Step env) start hist z →
        ∀ (keys : List Spec.Address),
          keys.Nodup →
            (∀ (e : Vault.Event),
            e ∈ hist → ∀ (m : Spec.Move), m ∈ Vault.moves env.deployment e → m.src ∈ keys ∧ m.dst ∈ keys) →
            (List.map z.lamports keys).sum = (List.map start.lamports keys).sum

  stray_scope :
    ∀ {env : Vault.Env} {s : Vault.State} {kind : Nat} {w : Vault.Sweep} {z : Vault.State},
      Vault.Step env s (Vault.Event.stray kind w) z →
        s.confirmed = true ∧
          w.wallet = s.creator ∧
            w.owner = w.authority ∧
            (kind = 0 ∧ w.authority = env.deployment.intake ∨ kind = 1 ∧ w.authority = env.deployment.vault) ∧
            Vault.tokenTarget env.deployment w

  sweep_in_scope :
    ∀ {env : Vault.Env} {s : Vault.State} {a b n : Nat} {z : Vault.State},
      Vault.Step env s (Vault.Event.sweepIn a b n) z →
        s.opened = true ∧
          z.lamports = Spec.applyMoves s.lamports [⟨a, b, n⟩] ∧
            Vault.moves env.deployment (Vault.Event.sweepIn a b n) =
            [⟨env.deployment.intake, env.deployment.wrapped, n⟩]

  wrap_scope :
    ∀ {env : Vault.Env} {s : Vault.State} {a b n : Nat} {z : Vault.State},
      Vault.Step env s (.wrap a b n) z →
      s.opened ∧ ∃ i, i < s.cfg.count ∧
        Vault.moves env.deployment (.wrap a b n) = [⟨env.deployment.sleeveAt i, env.deployment.wrappedAt i, n⟩]

  add_token_reachable :
    ∃ (world : Vault.Env) (o : Vault.Opening) (z : Vault.State),
      Vault.Reach world [.close o.signer, .enroll 1 13 Vault.Example.t1, .walletOpen o Vault.Example.t0] z ∧
      z.destinations = [o.signer] ∧ z.exitTo = some o.signer ∧ z.listed 0 = [] ∧ z.listed 1 = [12,13] ∧ z.counter = 2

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
  unsigned_step_keeps_routing : Vault.Claim.unsigned_step_keeps_routing
  agent_key_distinct : Vault.Claim.agent_key_distinct
  begun_proposals_unique : Vault.Claim.begun_proposals_unique
  begins_bounded_by_approvals : Vault.Claim.begins_bounded_by_approvals
  begin_within_window : Vault.Claim.begin_within_window
  swap_round_trip : Vault.Claim.swap_round_trip
  sleeve_token_debit_classified : Vault.Claim.sleeve_token_debit_classified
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
  move_effect : Vault.Claim.move_effect
  treasury_never_trades : Vault.Claim.treasury_never_trades
  treasury_debits_to_owner_or_sleeve : Vault.Claim.treasury_debits_to_owner_or_sleeve
  move_reachable : Vault.Claim.move_reachable
  -- Sale lists. Each proposition is the `Vault.Claim` definition of the same name in
  -- Vault/Sales.lean.
  sales_only_sell : Vault.Claim.sales_only_sell
  loaded_sale_authorized : Vault.Claim.loaded_sale_authorized
  sales_loaded_once : Vault.Claim.sales_loaded_once
  sale_list_reachable : Vault.Claim.sale_list_reachable
  -- Token lists. Each proposition is the `Vault.Claim` definition of the same name in
  -- Vault/Listing.lean.
  removal_leaves_nothing : Vault.Claim.removal_leaves_nothing
  swap_trades_listed : Vault.Claim.swap_trades_listed
  remove_token_reachable : Vault.Claim.remove_token_reachable
  no_list_reachable : Vault.Claim.no_list_reachable

theorem certified : Claims where
  net_all := @Spec.net_all
  balance_sum_conserved := @Spec.balance_sum_conserved
  nothing_before_opening := @Vault.nothing_before_opening
  wallet_allocations := @Vault.wallet_allocations
  enrollment_no_spend := @Vault.enrollment_no_spend
  destination_is_opening_wallet := @Vault.destination_is_opening_wallet
  payout_to_confirmed_wallet := @Vault.payout_to_confirmed_wallet
  exit_target := @Vault.exit_target
  withdrawal_authorized := @Vault.withdrawal_authorized
  begin_authorized := @Vault.begin_authorized
  finish_authorized := @Vault.finish_authorized
  action_counters_unique := @Vault.action_counters_unique
  executed_proposals_unique := @Vault.executed_proposals_unique
  settings_fixed := @Vault.settings_fixed
  lock_and_exit_final := @Vault.lock_and_exit_final
  lamports_conserved := @Vault.lamports_conserved
  stray_scope := @Vault.stray_scope
  sweep_in_scope := @Vault.sweep_in_scope
  wrap_scope := @Vault.wrap_scope
  add_token_reachable := Vault.add_token_reachable
  positive_reachability := @Vault.positive_reachability
  overdraw_rejected := @Vault.overdraw_rejected
  passkey_events_signed := Vault.passkey_events_signed
  unsigned_step_keeps_routing := Vault.unsigned_step_keeps_routing
  agent_key_distinct := Vault.agent_key_distinct
  begun_proposals_unique := Vault.begun_proposals_unique
  begins_bounded_by_approvals := Vault.begins_bounded_by_approvals
  begin_within_window := Vault.begin_within_window
  swap_round_trip := Vault.swap_round_trip
  sleeve_token_debit_classified := Vault.sleeve_token_debit_classified
  custody_lamport_debit_classified := Vault.custody_lamport_debit_classified
  agent_only_segment := Vault.agent_only_segment
  deposit_source_unchecked := Vault.deposit_source_unchecked
  swap_output_from_custody := Vault.swap_output_from_custody
  lock_effective := Vault.lock_effective
  lock_permanent := Vault.lock_permanent
  lock_keeps_exits_open := Vault.lock_keeps_exits_open
  exit_effective := Vault.exit_effective
  exit_pays_target := Vault.exit_pays_target
  close_always_available := Vault.close_always_available
  close_waits_for_open_swap := Vault.close_waits_for_open_swap
  exit_sweeps_unsigned := Vault.exit_sweeps_unsigned
  move_authorized := Vault.move_authorized
  move_effect := Vault.move_effect
  treasury_never_trades := Vault.treasury_never_trades
  treasury_debits_to_owner_or_sleeve := Vault.treasury_debits_to_owner_or_sleeve
  move_reachable := Vault.move_reachable
  sales_only_sell := Vault.sales_only_sell
  loaded_sale_authorized := Vault.loaded_sale_authorized
  sales_loaded_once := Vault.sales_loaded_once
  sale_list_reachable := Vault.sale_list_reachable
  removal_leaves_nothing := Vault.removal_leaves_nothing
  swap_trades_listed := Vault.swap_trades_listed
  remove_token_reachable := Vault.remove_token_reachable
  no_list_reachable := Vault.no_list_reachable

end Blueprint
