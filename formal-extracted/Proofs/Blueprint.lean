import Proofs.Simulation
import Proofs.DailyLimit
import Proofs.WebAuthn
import Proofs.Message

/-!
# Extracted-code certificate (`formal-extracted`)

Single reviewer entry point for the end-to-end Rust-to-Lean theorems in
`formal-extracted/`, mirroring `formal/Blueprint.lean` for the hand-written
model.

## Trust boundary at a glance

- **Generated Rust rules:** `VaultCore/` is generated from `programs/vault/core`
  by Charon + Aeneas (`extract.sh --check` diffs it with zero unmodelled axioms).
- **Assumptions for `program_*`:** `Keys`, `Exec`, `ProgramStep`, `ProgramTrace`
  (`Proofs/Simulation.lean`); `Derived` and those `*Accounts` that `Exec` names
  (`Proofs/Accounts.lean`; the README says which);
  `VaultLinked`, `Outside`, `DepositSpec`, `RouteSpec`, and `Op` specs
  (`Proofs/Ledger.lean`).
- **Passkey approvals:** `passkey_assertion_accepted`, `client_data_binds_challenge`
  and `message_header_binds` need no assumption beyond the extraction; SHA-256
  and the secp256r1 signature check stay with the runtime
  (`Proofs/WebAuthn.lean`, `Proofs/Message.lean`).
- **Axioms:** `AxiomsCheck.lean` checks `Proofs.Blueprint.certified` and every
  non-internal theorem in `Proofs` against `[propext, Classical.choice, Quot.sound]`.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs
namespace Blueprint

/-- Fixes the exact proposition types of the 37 end-to-end extracted claims. -/
structure Claims : Prop where
  -- Whole-run simulation and safety

  program_trace_sim :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W : Bal} {hist : List Vault.Event} {v : state.Vault} {s : Vault.State},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          Vault.Reach env hist s ∧ Links addr v s ∧ CounterLinked v s ∧ Reachable v ∧
            Derived C addr env.deployment v ∧ VaultLinked VS addr s W

  program_destination_is_opening_wallet :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W : Bal} {hist : List Vault.Event} {v : state.Vault} {s : Vault.State},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ∀ x ∈ destinationsOf v,
            addr x = addr v.creator_wallet ∧ Vault.ConfirmedBy env s.cfg (addr x) hist

  program_exit_target :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W : Bal} {hist : List Vault.Event} {v : state.Vault} {s : Vault.State},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W → v.exiting = 1#u8 →
          addr v.exit_destination = addr v.creator_wallet ∧
            Vault.ConfirmedBy env s.cfg (addr v.exit_destination) hist

  program_payout_to_confirmed_wallet :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {e : Vault.Event} {w : Spec.Address},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s e v' W W1 →
            w ∈ Vault.beneficiaries env.deployment e →
              w = addr v.creator_wallet ∧ Vault.ConfirmedBy env s.cfg w hist

  program_action_counters_unique :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W : Bal} {hist : List Vault.Event} {v : state.Vault} {s : Vault.State},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          (hist.filterMap Vault.Event.counterUsed).Nodup

  program_executed_proposals_unique :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W : Bal} {hist : List Vault.Event} {v : state.Vault} {s : Vault.State},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          (hist.filterMap Vault.Event.executed).Nodup

  program_passkey_events_signed :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {e : Vault.Event},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s e v' W W1 →
            (e.passkeySigned = true → ∃ kind t payload, e.request s = some (kind, t, payload) ∧
              Vault.verify env.deployment env.signed s now kind t payload ∧
              u64 v.action_counter = t.counter ∧ u64 v'.action_counter = t.counter + 1) ∧
            (e.passkeySigned = false → u64 v'.action_counter = u64 v.action_counter)

  program_withdrawal_authorized :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {w : Vault.Withdrawal} {payee : Vault.Payee} {t : Vault.Ticket},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s (.withdraw w payee t) v' W W1 →
            Vault.verify env.deployment env.signed s now 3 t (.withdraw w) ∧
              w.wallet = addr v.creator_wallet ∧ payee.owner = w.wallet ∧
              (∃ mint, w.mint = addr mint ∧
                payee.account = addr (C.ata v.creator_wallet mint (C.mintOwner mint))) ∧
              w.amount > 0 ∧ w.amount ≤ Spec.max64 ∧
              (w.amount : Int) ≤ s.tokens w.mint (Vault.treasury env.deployment w.mint) ∧
              u64 v'.action_counter = t.counter + 1

  program_begin_authorized :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {signer : Spec.Address} {p : Vault.Proposal} {a : Vault.SwapAccounts}
      {following : Option (Nat × Vault.SwapAccounts)} {payee : Vault.Payee},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s (.beginSwap signer p a following payee) v' W W1 →
            Vault.ApprovedBy env s.cfg p hist ∧ signer = addr v.proposer ∧
              v.locked_down = 0#u8 ∧ v.exiting ≠ 1#u8 ∧ following = some (5, a)

  program_finish_authorized :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {p : Vault.Proposal} {a : Vault.SwapAccounts} {route : Spec.Address} {n : Nat},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s (.finishSwap p a route n) v' W W1 →
            Vault.ApprovedBy env s.cfg p hist ∧ Vault.Settles s p a n ∧
              v.locked_down = 0#u8 ∧ v.exiting ≠ 1#u8

  program_move_authorized :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {p : Vault.Proposal},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s (.executeMove p) v' W W1 →
            (∃ t, Vault.ApprovedAlone env s.cfg p t hist) ∧ p.isMove = true ∧ v.locked_down = 0#u8 ∧
              v.exiting ≠ 1#u8 ∧ v.swap.open ≠ 1#u8 ∧
              (Vault.after env.deployment now s (.executeMove p)).slot = .empty

  program_move_effect :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {p : Vault.Proposal},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s (.executeMove p) v' W W1 →
            let z := Vault.after env.deployment now s (.executeMove p)
            let src := Vault.holding env.deployment p.sleeve p.input
            let dst := Vault.holding env.deployment p.toSleeve p.input
            p.sleeve < v.sleeve_count.val ∧ p.toSleeve < v.sleeve_count.val ∧ p.sleeve ≠ p.toSleeve ∧
              Vault.isReserve env.deployment p.input ∧ src ≠ dst ∧
              z.tokens p.input src = s.tokens p.input src - p.amount ∧
              z.tokens p.input dst = s.tokens p.input dst + p.amount ∧
              (∀ m a, (m ≠ p.input ∨ (a ≠ src ∧ a ≠ dst)) → z.tokens m a = s.tokens m a) ∧
              Vault.beneficiaries env.deployment (.executeMove p) = []

  -- The treasury (sleeve 0) never trades

  record_refuses_treasury_swap :
    ∀ (v : state.Vault) (now : I64) (t : proposal.Terms),
      t.sleeve = 0#u8 → t.kind ≠ 3#u8 →
        proposal.record v now t = ok (.Err .InvalidInstruction, v)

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

  program_sleeve_token_debit_classified :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {e : Vault.Event} {m : Spec.Address} {i : Nat},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s e v' W W1 →
            let z := Vault.after env.deployment now s e
            let acct := Vault.holding env.deployment i m
            z.tokens m acct < s.tokens m acct →
              (∃ signer p a following payee, e = .beginSwap signer p a following payee ∧ p.input = m ∧
                Vault.holding env.deployment p.sleeve m = acct ∧ signer = addr v.proposer ∧
                Vault.ApprovedBy env s.cfg p hist ∧ z.tokens m acct = s.tokens m acct - p.amount) ∨
              (∃ w payee t, e = .withdraw w payee t ∧ w.mint = m ∧
                Vault.treasury env.deployment m = acct ∧ payee.owner = addr v.creator_wallet ∧
                Vault.ConfirmedBy env s.cfg (addr v.creator_wallet) hist ∧
                z.tokens m acct = s.tokens m acct - w.amount) ∨
              (∃ p, e = .executeMove p ∧ p.isMove = true ∧ p.input = m ∧
                Vault.holding env.deployment p.sleeve m = acct ∧ p.sleeve < v.sleeve_count.val ∧
                p.toSleeve < v.sleeve_count.val ∧ p.sleeve ≠ p.toSleeve ∧
                Vault.ApprovedBy env s.cfg p hist ∧
                z.tokens m acct = s.tokens m acct - p.amount) ∨
              (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
                Vault.beneficiaries env.deployment e ≠ [] ∧
                (∀ b ∈ Vault.beneficiaries env.deployment e, b = addr v.creator_wallet) ∧
                Vault.ConfirmedBy env s.cfg (addr v.creator_wallet) hist)

  program_treasury_debits_to_owner_or_sleeve :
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
                  p.toSleeve ≠ 0 ∧ p.toSleeve < v.sleeve_count.val ∧ Vault.ApprovedBy env s.cfg p hist ∧
                  z.tokens m treasury = s.tokens m treasury - p.amount) ∨
                (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
                  Vault.beneficiaries env.deployment e ≠ [] ∧
                  ∀ b ∈ Vault.beneficiaries env.deployment e, b = addr v.creator_wallet)

  -- Sale lists: up to eight sales on one passkey approval

  program_sales_only_sell :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W : Bal} {hist : List Vault.Event} {v : state.Vault} {s : Vault.State},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ∀ ps, ((∃ signer, Vault.Event.recordSales signer ps ∈ hist) ∨
              ∃ t, Vault.Event.approveSales ps t ∈ hist) →
            ps ≠ [] ∧ ps.length ≤ 8 ∧ (ps.map (·.seq)).Nodup ∧ ∀ p ∈ ps, Vault.SaleOnly s.cfg p

  program_loaded_sale_authorized :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {signer : Spec.Address} {p : Vault.Proposal},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s (.loadSale signer p) v' W W1 →
            signer = addr v.proposer ∧ v.locked_down = 0#u8 ∧ v.exiting ≠ 1#u8 ∧ v.swap.open ≠ 1#u8 ∧
              (∃ t, Vault.ApprovedInList env s.cfg p t hist) ∧
              proposalOf addr v'.proposal = p ∧ v'.proposal.state = 2#u8 ∧
              v'.proposal.approved_at = v.sales.approved_at ∧
              (∀ q ∈ (salesOf addr v'.sales).held,
                q.seq ≠ p.seq ∧ q ∈ (salesOf addr v.sales).held) ∧ W1 = W

  program_sales_loaded_once :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W : Bal} {hist : List Vault.Event} {v : state.Vault} {s : Vault.State},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          (hist.filterMap Vault.Event.loaded).Nodup

  -- Flags and settings

  program_lock_and_exit_final :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {e : Vault.Event},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s e v' W W1 →
            (v.locked_down ≠ 0#u8 → v'.locked_down ≠ 0#u8) ∧
              (v.exiting = 1#u8 → v'.exiting = 1#u8) ∧
              (Vault.Trades e → v.locked_down = 0#u8 ∧ v.exiting ≠ 1#u8) ∧
              (Vault.after env.deployment now s e).cfg = s.cfg ∧
              addr v'.creator_wallet = addr v.creator_wallet

  program_removal_holds_none :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {i : Nat} {m : Spec.Address} {t : Vault.Ticket},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s (.unlist i m t) v' W W1 →
            ∃ (sleeve : U8) (mint : Bytes32), i = sleeve.val ∧ m = addr mint ∧
              i < v.sleeve_count.val ∧ (sleeveAt v i).strict = 2#u8 ∧ mint ∈ listedOf v i ∧
              HoldsNone (sleeveAt v i) mint ∧ ¬ ApprovedToTrade v now sleeve mint ∧
              listedOf v' i = (listedOf v i).filter (· ≠ mint) ∧
              (v'.proposal.state = 0#u8 ∨ ¬ ProposalTrades v'.proposal sleeve mint) ∧
              (v'.sales.status = 0#u8 ∨ ¬ SalesTrade v'.sales sleeve mint) ∧
              ∀ j, j < 4 → j ≠ i → sleeveAt v' j = sleeveAt v j

  -- Real-balance ledger theorems, opening allocations, and CPI spec satisfiability

  program_step_balances :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {e : Vault.Event},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s e v' W W1 →
            Vault.Step env s e (Vault.after env.deployment now s e) ∧
              ∀ k, VS k →
                (W1.lam k : Int) = W.lam k + Spec.net (· == addr k) (Vault.moves env.deployment e) ∧
                (W.amt k : Int) = s.tokens (addr (W.mint k)) (addr k) ∧
                (W1.amt k : Int) = Vault.tokenAfter env.deployment s e (addr (W1.mint k)) (addr k)

  program_lamports_conserved :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {e : Vault.Event},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s e v' W W1 →
            ∀ (ks : List Bytes32), ks.Nodup → (∀ k ∈ ks, VS k) →
              (∀ m ∈ Vault.moves env.deployment e, m.src ∈ ks.map addr ∧ m.dst ∈ ks.map addr) →
                (ks.map fun k => (W1.lam k : Int)).sum = (ks.map fun k => (W.lam k : Int)).sum

  program_wrap_scope :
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

  program_stray_scope :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W W1 : Bal} {hist : List Vault.Event} {v v' : state.Vault} {s : Vault.State}
      {now : Int} {kind : Nat} {w : Vault.Sweep},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          ProgramStep env C addr VS now v s (.stray kind w) v' W W1 →
            w.wallet = addr v.creator_wallet ∧ w.owner = w.authority ∧
              ((kind = 0 ∧ w.authority = env.deployment.intake) ∨
                (kind = 1 ∧ w.authority = env.deployment.vault)) ∧
              Vault.tokenTarget env.deployment w

  program_wallet_allocations :
    ∀ {env : Vault.Env} {C : Chain} {addr : Bytes32 → Spec.Address} {VS : Bytes32 → Prop}
      {W : Bal} {hist : List Vault.Event} {v : state.Vault} {s : Vault.State}
      {o : Vault.Opening} {t : Vault.Ticket},
      Keys addr env.deployment →
        ProgramTrace env C addr VS hist v s W →
          Vault.Event.walletOpen o t ∈ hist →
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
               ⟨o.signer, env.deployment.wrapped, Vault.wrapAmount o⟩]

  op_spec_satisfiable :
    ∀ (op : Op) (W : Bal), op.Pre W → ∃ W', op.Spec W W'

  program_trace_inhabited :
    ∃ (env : Vault.Env) (C : Chain) (addr : Bytes32 → Spec.Address) (VS : Bytes32 → Prop)
      (hist : List Vault.Event) (v : state.Vault) (s : Vault.State) (W : Bal),
      Keys addr env.deployment ∧ ProgramTrace env C addr VS hist v s W

  -- The daily limits, over a vault's life; the opening transaction

  maximum_never_changes :
    ∀ {v v' : state.Vault},
      Reachable v → Step v v' → ∀ (r : Fin 2), (dayLimit v' r).maximum = (dayLimit v r).maximum

  limit_within_maximum :
    ∀ {v : state.Vault},
      Reachable v → ∀ (r : Fin 2) (at_ : Int), limitAt (dayLimit v r) at_ ≤ u64 (dayLimit v r).maximum

  raise_waits_a_day :
    ∀ {v v' : state.Vault},
      Reachable v → Step v v' → ∀ (r : Fin 2) (at_ : Int),
        limitAt (dayLimit v r) at_ < limitAt (dayLimit v' r) at_ →
          ∃ now limit raise, day_limit.check_set_day_limit v (reserveMint r) limit = ok (.Ok ()) ∧
            day_limit.set_day_limit v now (reserveMint r) limit raise = ok (.Ok (), v') ∧
            (now.val + 86400 ≤ at_ ∧ raise = 1#u8 ∨ at_ < now.val)

  net_buys_within_limit :
    ∀ {trades : List Trade} {v : state.Vault},
      Life trades v →
        ∀ (r : Fin 2) (t0 : Int) (most : Nat),
          (∀ t ∈ trades, t.reserve = reserveMint r → t.sells = false →
            t0 ≤ t.time.val → t.time.val ≤ t0 + 86400 → t.limit ≤ most) →
          netWithinDay (tradesIn (reserveMint r) trades) t0 ≤ most

  net_buys_within_maximum :
    ∀ {trades : List Trade} {v : state.Vault},
      Life trades v →
        ∀ (r : Fin 2) (t0 : Int),
          netWithinDay (tradesIn (reserveMint r) trades) t0 ≤ u64 (dayLimit v r).maximum

  opening_transaction_allowed :
    ∀ (ids : List Bytes32) (current : Usize) (program : Bytes32) (metas : Usize),
      ids.length ≤ 65536 → 0 < current.val → (hin : current.val < ids.length) →
        ids[current.val] = program →
        opening.check_precompile (ids[current.val - 1]) metas = ok (.Ok ()) →
        (∀ i : Usize, (hi : i.val < ids.length) → opening.is_opening_pair i current = ok false →
          opening.check_sibling (ids[i.val]) = ok (.Ok ())) →
        program ∉ [opening.COMPUTE_BUDGET, opening.LIGHTHOUSE, opening.MEMO, opening.SECP256R1] →
          ids[current.val - 1] = opening.SECP256R1 ∧ metas.val = 0 ∧
          (∀ i : Usize, (hi : i.val < ids.length) → i.val ≠ current.val → i.val ≠ current.val - 1 →
            ids[i.val] ∈ [opening.COMPUTE_BUDGET, opening.LIGHTHOUSE, opening.MEMO]) ∧
          (∀ i : Usize, (hi : i.val < ids.length) → ids[i.val] = opening.SECP256R1 → i.val = current.val - 1) ∧
          (∀ i : Usize, (hi : i.val < ids.length) → ids[i.val] = program → i.val = current.val)

  -- Passkey approvals: the WebAuthn assertion bytes and the signed message

  passkey_assertion_accepted :
    ∀ (data cd origin pk msg : Slice U8) (rp h challenge : Bytes32),
      webauthn.parse_precompile data = ok (.Ok (pk, msg)) →
      webauthn.check_signed_message msg rp h = ok (.Ok ()) →
      webauthn.check_client_data cd challenge origin = ok true →
        PrecompileOK data.val ∧ pk.val = (data.val.drop 16).take 33 ∧ msg.val = data.val.drop 113 ∧
        69 ≤ msg.length ∧ rp.val <+: msg.val ∧
        msg.val[32]! &&& 1#u8 ≠ 0#u8 ∧ msg.val[32]! &&& 4#u8 ≠ 0#u8 ∧ h.val <:+ msg.val ∧
        ∃ enc : Array U8 43#usize, (∀ k, k < 43 → enc.val[k]!.val = b64Char (sextet challenge.val k)) ∧
          ClientDataOK cd.val enc.val origin.val

  client_data_binds_challenge :
    ∀ (cd : Slice U8) (c1 c2 : Bytes32) (o1 o2 : Slice U8),
      webauthn.check_client_data cd c1 o1 = ok true →
      webauthn.check_client_data cd c2 o2 = ok true → c1 = c2

  message_header_binds :
    ∀ (n p v n' p' v' : Bytes32) (kind kind' : U8) (c c' : U64) (e e' : I64)
      (out : Array U8 129#usize),
      message.header n p v kind c e = ok out → message.header n' p' v' kind' c' e' = ok out →
        n = n' ∧ p = p' ∧ v = v' ∧ kind = kind' ∧ c = c' ∧ e = e'

/-- Single certificate combining every end-to-end extracted claim above. -/
theorem certified : Claims where
  program_trace_sim := @Proofs.program_trace_sim
  program_destination_is_opening_wallet := @Proofs.program_destination_is_opening_wallet
  program_exit_target := @Proofs.program_exit_target
  program_payout_to_confirmed_wallet := @Proofs.program_payout_to_confirmed_wallet
  program_action_counters_unique := @Proofs.program_action_counters_unique
  program_executed_proposals_unique := @Proofs.program_executed_proposals_unique
  program_passkey_events_signed := @Proofs.program_passkey_events_signed
  program_withdrawal_authorized := @Proofs.program_withdrawal_authorized
  program_begin_authorized := @Proofs.program_begin_authorized
  program_finish_authorized := @Proofs.program_finish_authorized
  program_move_authorized := @Proofs.program_move_authorized
  program_move_effect := @Proofs.program_move_effect
  record_refuses_treasury_swap := @Proofs.record_refuses_treasury_swap
  program_treasury_never_trades := @Proofs.program_treasury_never_trades
  program_sleeve_token_debit_classified := @Proofs.program_sleeve_token_debit_classified
  program_treasury_debits_to_owner_or_sleeve := @Proofs.program_treasury_debits_to_owner_or_sleeve
  program_sales_only_sell := @Proofs.program_sales_only_sell
  program_loaded_sale_authorized := @Proofs.program_loaded_sale_authorized
  program_sales_loaded_once := @Proofs.program_sales_loaded_once
  program_lock_and_exit_final := @Proofs.program_lock_and_exit_final
  program_removal_holds_none := @Proofs.program_removal_holds_none
  program_step_balances := @Proofs.program_step_balances
  program_lamports_conserved := @Proofs.program_lamports_conserved
  program_wrap_scope := @Proofs.program_wrap_scope
  program_stray_scope := @Proofs.program_stray_scope
  program_wallet_allocations := @Proofs.program_wallet_allocations
  op_spec_satisfiable := Proofs.Op.spec_satisfiable
  program_trace_inhabited := Proofs.program_trace_inhabited
  maximum_never_changes := @Proofs.maximum_never_changes
  limit_within_maximum := @Proofs.limit_within_maximum
  raise_waits_a_day := @Proofs.raise_waits_a_day
  net_buys_within_limit := @Proofs.net_buys_within_limit
  net_buys_within_maximum := @Proofs.net_buys_within_maximum
  opening_transaction_allowed := Proofs.opening_transaction_allowed
  passkey_assertion_accepted := Proofs.passkey_assertion_accepted
  client_data_binds_challenge := Proofs.client_data_binds_challenge
  message_header_binds := Proofs.header_binds

end Blueprint
end Proofs
