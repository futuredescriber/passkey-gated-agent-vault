import Vault
import Helper
import Fueler
import Composition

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

  only_stopped :
    ∀ {status : Spec.Status} {v : Nat} {α : Type} {s : α} {saved : Spec.Snapshot α},
      Spec.preUpgrade status v s = some saved → status = Spec.Status.stopped

  consumes :
    ∀ {v : Nat} {α : Type} {valid : α → Bool} {clear : α → α} {snap : Spec.Snapshot α} {s : α}
      {rest : Spec.Snapshot α},
      Spec.postUpgrade v valid clear snap = some (s, rest) →
        rest = ⟨Spec.consumedVersion, some (clear s)⟩ ∧
          ∀ (nextVersion : Nat) (validate : α → Bool), Spec.postUpgrade nextVersion validate clear rest = none

  preconfirm_no_outflow :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {e : Vault.Event}
      {z : Vault.State},
      Vault.Reach env hist s →
        s.confirmed = false →
          Vault.Step env s e z →
            (∀ (o : Vault.Opening), e ≠ Vault.Event.opening o) →
            (∀ o t, e ≠ Vault.Event.walletOpen o t) →
            e.wallet = none ∧
            e.executed = none ∧
            ∀ (m : Spec.Move),
            m ∈ Vault.moves env.deployment e →
            m.dst = env.deployment.wrapped ∧ (m.src = env.deployment.intake ∨ m.src = env.deployment.sleeve)

  open_allocations :
    ∀ {env : Vault.Env} {s : Vault.State} {o : Vault.Opening} {z : Vault.State},
      Vault.Step env s (Vault.Event.opening o) z →
        o.ataRentCharge ≤ env.deployment.ataRent - (s.lamports env.deployment.wrapped).toNat ∧
        1000000 ≤ o.float ∧
          o.float ≤ 10000000 ∧
            o.refund ≤ 500000 ∧
            Vault.credits env.deployment.helper (Vault.allocation env.deployment o) ≤ 500000 ∧
            Vault.credits env.deployment.cyclesRecipient (Vault.allocation env.deployment o) = 3000000 ∧
            ∃ rest,
            rest > 0 ∧
            rest + o.vaultRentCharge + o.ataRentCharge + o.float + o.refund + 3000000 = o.held ∧
            Vault.moves env.deployment (Vault.Event.opening o) =
            [⟨env.deployment.intake, env.deployment.vault, o.vaultRentCharge⟩,
            ⟨env.deployment.intake, env.deployment.wrapped, o.ataRentCharge⟩,
            ⟨env.deployment.intake, o.cfg.agent, o.float⟩,
            ⟨env.deployment.intake, env.deployment.helper, o.refund⟩,
            ⟨env.deployment.intake, env.deployment.cyclesRecipient, 3000000⟩,
            ⟨env.deployment.intake, env.deployment.wrapped, rest⟩]

  wallet_allocations :
    ∀ {env : Vault.Env} {s : Vault.State} {o : Vault.Opening} {t : Vault.Ticket} {z : Vault.State},
      Vault.Step env s (.walletOpen o t) z →
      o.ataRentCharge ≤ env.deployment.ataRent - (s.lamports env.deployment.wrapped).toNat ∧
      o.signer = o.candidate ∧ o.cfg = env.deployment.committedSetup ∧ o.refund = 0 ∧
      1000000 ≤ o.float ∧ o.float ≤ 10000000 ∧ 0 < Vault.wrapAmount o ∧
      Vault.wrapAmount o + o.vaultRentCharge + o.ataRentCharge + o.float + 3000000 = o.held ∧
      Vault.moves env.deployment (.walletOpen o t) =
        [⟨o.signer, env.deployment.vault, o.vaultRentCharge⟩, ⟨o.signer, env.deployment.wrapped, o.ataRentCharge⟩,
         ⟨o.signer, o.cfg.agent, o.float⟩, ⟨o.signer, env.deployment.cyclesRecipient, 3000000⟩,
         ⟨o.signer, env.deployment.wrapped, Vault.wrapAmount o⟩]

  enrollment_no_spend :
    ∀ {env : Vault.Env} {s : Vault.State} {m : Spec.Address} {t : Vault.Ticket} {z : Vault.State},
      Vault.Step env s (.enroll m t) z →
      ∃ now, Vault.Active s ∧ s.cfg.expandable = true ∧ Vault.verify env.deployment env.signed s now 13 t (.addMint m) ∧
        z.listed = s.listed ++ [m] ∧ z.lamports = s.lamports ∧ z.tokens = s.tokens ∧
        z.slot = s.slot ∧ z.destinations = s.destinations ∧ z.cfg = s.cfg

  enrolled_origin :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State},
      Vault.Reach env hist s → ∀ (w : Vault.Key), w ∈ s.destinations → w = s.creator ∧ (((∃ t, Vault.Event.confirm w s.cfg.credential t ∈ hist ∧
            env.signed s.cfg.credential ⟨s.cfg.network, env.deployment.program, env.deployment.vault,
            11, t, .confirm s.cfg.hash w⟩) ∨
            (∃ o t, Vault.Event.walletOpen o t ∈ hist ∧ o.signer = w ∧ o.cfg = s.cfg ∧
              env.signed s.cfg.credential ⟨s.cfg.network, env.deployment.program, env.deployment.vault,
              14, t, .confirm s.cfg.hash w⟩)) ∧ s.cfg = env.deployment.committedSetup)

  payout_to_confirmed_wallet :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {e : Vault.Event}
      {z : Vault.State} {w : Spec.Address},
      Vault.Reach env hist s →
        Vault.Step env s e z → w ∈ Vault.beneficiaries env.deployment e → w = s.creator ∧ (((∃ t, Vault.Event.confirm w s.cfg.credential t ∈ hist ∧
            env.signed s.cfg.credential ⟨s.cfg.network, env.deployment.program, env.deployment.vault,
            11, t, .confirm s.cfg.hash w⟩) ∨
            (∃ o t, Vault.Event.walletOpen o t ∈ hist ∧ o.signer = w ∧ o.cfg = s.cfg ∧
              env.signed s.cfg.credential ⟨s.cfg.network, env.deployment.program, env.deployment.vault,
              14, t, .confirm s.cfg.hash w⟩)) ∧ s.cfg = env.deployment.committedSetup)

  exit_target :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {w : Spec.Address},
      Vault.Reach env hist s → s.exitTo = some w → w = s.creator ∧ (((∃ t, Vault.Event.confirm w s.cfg.credential t ∈ hist ∧
            env.signed s.cfg.credential ⟨s.cfg.network, env.deployment.program, env.deployment.vault,
            11, t, .confirm s.cfg.hash w⟩) ∨
            (∃ o t, Vault.Event.walletOpen o t ∈ hist ∧ o.signer = w ∧ o.cfg = s.cfg ∧
              env.signed s.cfg.credential ⟨s.cfg.network, env.deployment.program, env.deployment.vault,
              14, t, .confirm s.cfg.hash w⟩)) ∧ s.cfg = env.deployment.committedSetup)

  withdrawal_authorized :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {w : Vault.Withdrawal}
      {owner : Spec.Address} {t : Vault.Ticket} {z : Vault.State},
      Vault.Reach env hist s →
        Vault.Step env s (Vault.Event.withdraw w owner t) z →
          ∃ now,
            Vault.verify env.deployment env.signed s now 3 t (Vault.Payload.withdraw w) ∧
            s.confirmed = true ∧
            w.wallet = s.creator ∧
            owner = w.wallet ∧
            w.amount > 0 ∧
            w.amount ≤ Spec.max64 ∧
            ↑w.amount ≤ s.tokens w.mint (Vault.treasury env.deployment w.mint) ∧ z.counter = t.counter + 1

  begin_authorized :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {signer : Spec.Address}
      {p : Vault.Proposal} {a : Vault.SwapAccounts} {following : Option (Nat × Vault.SwapAccounts)} {z : Vault.State},
      Vault.Reach env hist s →
        Vault.Step env s (Vault.Event.beginSwap signer p a following) z →
          Vault.ApprovedBy env s.cfg p hist ∧
            signer = s.cfg.agent ∧
            s.locked = false ∧ s.exitTo = none ∧ following = some (5, a) ∧ z.swap = some (Vault.snapshot s p a)

  swap_authorized :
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
          z.opened = true ∧ z.cfg = start.cfg ∧ z.cfg.credential = start.cfg.credential ∧ z.creator = start.creator

  final_flags :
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
      s.opened ∧ Vault.moves env.deployment (.wrap a b n) = [⟨env.deployment.sleeve, env.deployment.wrapped, n⟩]

  wallet_enrollment_reachable :
    ∃ (world : Vault.Env) (o : Vault.Opening) (z : Vault.State),
      Vault.Reach world [.close o.signer, .enroll 13 Vault.Example.t1, .walletOpen o Vault.Example.t0] z ∧
      z.destinations = [o.signer] ∧ z.exitTo = some o.signer ∧ z.listed = [12,13] ∧ z.counter = 2

  positive_reachability :
    ∃ z,
      Vault.Reach Vault.Example.env Vault.Example.events.reverse z ∧
        List.flatMap Vault.Event.tags Vault.Example.events = [21, 24, 1, 3, 4, 5, 7, 26] ∧
          z.confirmed = true ∧
            z.exitTo = some 11 ∧
            z.counter = 3 ∧
            z.seq = 1 ∧
            z.tokens 8 5 = 49189000 ∧
            z.tokens 12 13 = 45 ∧ z.tokens 12 11 = 20 ∧ z.lamports 3 = 0 ∧ z.lamports 5 = 49989000

  overdraw_rejected :
    ∀ (amount : Nat),
      65 < amount →
        ∀ (sig : Vault.Signatures) (t : Vault.Ticket) (z : Vault.State),
          ¬Vault.Step
            { Vault.Example.env with signed := sig }
            Vault.Example.settled
            (Vault.Event.withdraw
            { Vault.Example.request with amount }
            11 t)
            z

  witness_unique_first_sender :
    ∀ {tx : Nat → Helper.Receipt} {opening d i x a : Nat}
      {banned : List Spec.Address},
      Helper.Unopened tx opening d →
        i < opening →
          Helper.WitnessOK (tx i) d x a banned →
            (∀ (j : Nat), j < i → (tx j).post d < x) ∧
            (∀ (j b : Nat), j < i → ¬Helper.Qualifies (tx j) d x b) ∧
            ∀ (j b : Nat), j < opening → Helper.WitnessOK (tx j) d x b banned → j = i ∧ b = a

  post_open_witness_before_open :
    ∀ (dep opening : Helper.Position) (indices : Option (Nat × Nat)),
      (∀ (i j : Nat), indices = some (i, j) → i = dep.index ∧ j = opening.index) →
        Helper.ordered dep.slot opening.slot indices = true →
          Helper.Before dep opening ∧ ¬(Helper.Before opening dep ∨ dep = opening)

  admission_binds_receipt :
    ∀ {network quorum : Bool} {t : Helper.Receipt} {d sender : Nat}
      {banned : List Spec.Address} {vr ar float refund : Nat} (readAt : Nat → Helper.AccountRead),
      Helper.admission network quorum t d sender banned readAt vr ar float refund →
        Helper.WitnessOK t d 60000000 sender banned ∧
          t.slot ≤ (readAt t.slot).contextSlot ∧ t.post d ≤ (readAt t.slot).balance ∧ vr + ar + float + refund + 3000000 < (readAt t.slot).balance

  open_fee_bounds :
    ∀ (p : Fin (2 ^ 64)),
      10000 ≤ Helper.openFee ↑p ∧
        Helper.openFee ↑p ≤ 210150 ∧
          210150 ≤ 500000 ∧
            Helper.feeProduct ↑p < 2 ^ 128 ∧ 10000 + Helper.priority ↑p ≤ Spec.max64 ∧ Helper.openFee 0 = 10000

  cycle_floor_preserved :
    ∀ {balance fullCallCost floor left : Nat},
      Helper.spend balance fullCallCost floor = some left → floor ≤ left ∧ left + fullCallCost = balance

  preH_only_stopped :
    ∀ {status : Spec.Status} {α : Type} {s : α} {saved : Spec.Snapshot α},
      Spec.preUpgrade status 3 s = some saved → status = Spec.Status.stopped

  postH_consumes :
    ∀ {α : Type} {valid : α → Bool} {clear : α → α} {snap : Spec.Snapshot α} {s : α}
      {rest : Spec.Snapshot α},
      Spec.postUpgrade 3 valid clear snap = some (s, rest) →
        rest = ⟨Spec.consumedVersion, some (clear s)⟩ ∧
          ∀ (nextVersion : Nat) (validate : α → Bool), Spec.postUpgrade nextVersion validate clear rest = none

  series_terminates :
    ∀ {f : Nat}, f ≤ Fueler.scale → Fueler.term f 20 = 0

  price_antitone :
    ∀ {a b l fair bps tau : Nat},
      a ≤ b → Fueler.price l fair b bps tau ≤ Fueler.price l fair a bps tau

  price_floor :
    ∀ (l fair elapsed bps tau : Nat),
      Fueler.floorPrice l fair bps ≤ Fueler.price l fair elapsed bps tau

  usable_rate :
    ∀ {r : Fueler.Rate} {now age sources fair : Nat},
      Fueler.usableFair r now age sources = some fair →
        r.decimals = 9 ∧
          r.timestamp ≤ now ∧
            now - r.timestamp ≤ age ∧
            sources ≤ r.baseSources ∧ sources ≤ r.quoteSources ∧ fair = ↑r.raw * 1000 ∧ fair ≤ Spec.max128

  save_counts_first_send :
    ∀ {f : Fueler.Tx → Prop} {landed : Fueler.Tx → Nat → Prop} {cap : Nat}
      {p : Fueler.Payout} {t : Fueler.Tx} {q : Fueler.Payout},
      Fueler.Tick f landed cap p (Fueler.Event.save t) q →
        q.phase = Fueler.Phase.pending t 1 true ∧ q.attempts = t :: p.attempts

  send_has_saved_bytes :
    ∀ {f : Fueler.Tx → Prop} {landed : Fueler.Tx → Nat → Prop} {cap : Nat}
      {hist : List Fueler.Event} {p : Fueler.Payout} {t : Fueler.Tx} {q : Fueler.Payout},
      Spec.Run (Fueler.Tick f landed cap) {} hist p →
        Fueler.Tick f landed cap p (Fueler.Event.send t) q →
          Fueler.Event.save t ∈ hist ∧ t ∈ p.attempts ∧ (List.map Fueler.Tx.nonce p.attempts).Nodup

  paid_has_landing :
    ∀ {f : Fueler.Tx → Prop} {landed : Fueler.Tx → Nat → Prop} {cap : Nat}
      {hist : List Fueler.Event} {p : Fueler.Payout},
      Spec.Run (Fueler.Tick f landed cap) {} hist p →
        p.phase = Fueler.Phase.paid → ∃ t, t ∈ p.attempts ∧ ∃ slot, Fueler.Event.finalized t slot ∈ hist ∧ landed t slot

  at_most_one_landing :
    ∀ {f : Fueler.Tx → Prop} {landed : Fueler.Tx → Nat → Prop} {cap : Nat}
      {hist : List Fueler.Event} {p : Fueler.Payout} {t u : Fueler.Tx} {i j : Nat},
      Fueler.ChainLaws f landed →
        Spec.Run (Fueler.Tick f landed cap) {} hist p → t ∈ p.attempts → u ∈ p.attempts → landed t i → landed u j → i = j

  ledger_decision_sound :
    ∀ (n block : Nat),
      Fueler.ledgerDecision n (Fueler.Withdrawal.paid block) = Fueler.Decision.sell block ∧
        Fueler.ledgerDecision n (Fueler.Withdrawal.duplicate block) = Fueler.Decision.hold ∧
          (Fueler.ledgerDecision n Fueler.Withdrawal.outsideWindow =
            if n ≤ 1 then Fueler.Decision.release else Fueler.Decision.hold) ∧
            (Fueler.ledgerDecision n Fueler.Withdrawal.notSent =
            if n ≤ 1 then Fueler.Decision.release else Fueler.Decision.retry) ∧
            Fueler.ledgerDecision n Fueler.Withdrawal.unknown = Fueler.Decision.retry ∧
            Fueler.ledgerDecision n Fueler.Withdrawal.refused = Fueler.Decision.release

  upgrade_attempt_floor :
    ∀ (cap : Nat) (lots : List Fueler.LotSummary),
      lots.any (Fueler.rejects cap) = false ↔
        ∀ (l : Fueler.LotSummary),
          l ∈ lots →
            l.sold = true → l.paid = false → l.failed ≤ cap ∧ (l.waiting = true → l.pending = false → l.failed < cap)

  preF_only_stopped :
    ∀ {status : Spec.Status} {α : Type} {s : α} {saved : Spec.Snapshot α},
      Spec.preUpgrade status 2 s = some saved → status = Spec.Status.stopped

  postF_consumes :
    ∀ {α : Type} {valid : α → Bool} {clear : α → α} {snap : Spec.Snapshot α} {s : α}
      {rest : Spec.Snapshot α},
      Spec.postUpgrade 2 valid clear snap = some (s, rest) →
        rest = ⟨Spec.consumedVersion, some (clear s)⟩ ∧
          ∀ (nextVersion : Nat) (validate : α → Bool), Spec.postUpgrade nextVersion validate clear rest = none

  byzantine_helper_safety :
    ∀ {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State} {e : Vault.Event}
      {z : Vault.State} {w : Spec.Address} (strategy : Composition.HelperStrategy),
      Composition.Interaction env strategy hist s →
        strategy hist s e →
          Vault.Step env s e z →
            w ∈ Vault.beneficiaries env.deployment e → w = s.creator ∧ (((∃ t, Vault.Event.confirm w s.cfg.credential t ∈ hist ∧
            env.signed s.cfg.credential ⟨s.cfg.network, env.deployment.program, env.deployment.vault,
            11, t, .confirm s.cfg.hash w⟩) ∨
            (∃ o t, Vault.Event.walletOpen o t ∈ hist ∧ o.signer = w ∧ o.cfg = s.cfg ∧
              env.signed s.cfg.credential ⟨s.cfg.network, env.deployment.program, env.deployment.vault,
              14, t, .confirm s.cfg.hash w⟩)) ∧ s.cfg = env.deployment.committedSetup)

theorem certified : Claims where
  net_all := @Spec.net_all
  balance_sum_conserved := @Spec.balance_sum_conserved
  only_stopped := @Spec.only_stopped
  consumes := @Spec.consumes
  preconfirm_no_outflow := @Vault.preconfirm_no_outflow
  open_allocations := @Vault.open_allocations
  wallet_allocations := @Vault.wallet_allocations
  enrollment_no_spend := @Vault.enrollment_no_spend
  enrolled_origin := @Vault.enrolled_origin
  payout_to_confirmed_wallet := @Vault.payout_to_confirmed_wallet
  exit_target := @Vault.exit_target
  withdrawal_authorized := @Vault.withdrawal_authorized
  begin_authorized := @Vault.begin_authorized
  swap_authorized := @Vault.swap_authorized
  action_counters_unique := @Vault.action_counters_unique
  executed_proposals_unique := @Vault.executed_proposals_unique
  settings_fixed := @Vault.settings_fixed
  final_flags := @Vault.final_flags
  lamports_conserved := @Vault.lamports_conserved
  stray_scope := @Vault.stray_scope
  sweep_in_scope := @Vault.sweep_in_scope
  wrap_scope := @Vault.wrap_scope
  wallet_enrollment_reachable := Vault.wallet_enrollment_reachable
  positive_reachability := @Vault.positive_reachability
  overdraw_rejected := @Vault.overdraw_rejected
  witness_unique_first_sender := @Helper.witness_unique_first_sender
  post_open_witness_before_open := @Helper.post_open_witness_before_open
  admission_binds_receipt := @Helper.admission_binds_receipt
  open_fee_bounds := @Helper.open_fee_bounds
  cycle_floor_preserved := @Helper.cycle_floor_preserved
  preH_only_stopped := @Helper.preH_only_stopped
  postH_consumes := @Helper.postH_consumes
  series_terminates := @Fueler.series_terminates
  price_antitone := @Fueler.price_antitone
  price_floor := @Fueler.price_floor
  usable_rate := @Fueler.usable_rate
  save_counts_first_send := @Fueler.save_counts_first_send
  send_has_saved_bytes := @Fueler.send_has_saved_bytes
  paid_has_landing := @Fueler.paid_has_landing
  at_most_one_landing := @Fueler.at_most_one_landing
  ledger_decision_sound := @Fueler.ledger_decision_sound
  upgrade_attempt_floor := @Fueler.upgrade_attempt_floor
  preF_only_stopped := @Fueler.preF_only_stopped
  postF_consumes := @Fueler.postF_consumes
  byzantine_helper_safety := @Composition.byzantine_helper_safety

end Blueprint
