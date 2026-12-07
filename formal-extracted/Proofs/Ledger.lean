import Proofs.Accounts
import Vault.Model

/-!
# The model's ledgers and the real balances

The model keeps two ledgers: lamports per address and token units per
mint and address. On chain these are the lamports of each account and the
`amount` field of each token account. This file states what the other
programs the wrappers call do to those balances, as named specifications
(`SystemTransferSpec`, `TokenTransferSpec`, `CloseAccountSpec`,
`SyncNativeSpec`), shows that they can all be met (`Op.apply_spec`: a
concrete implementation of each), and links the real balances to the
model's ledgers (`VaultLinked`).

`Bal` is the real balances: every account's lamports, and every token
account's `amount` and mint (0 and any mint for other accounts). Each is a
`u64`. `Op` is one call the wrapper makes (or, for `sweep_sol`'s vault
excess, a lamport move the wrapper makes itself), and `Runs ops W W'` says
that running `ops` in order from `W` gives `W'` with each call behaving as
its specification says.

The model credits a payout to the wallet that owns the destination token
account (its "projection"), while the token program credits the token
account itself. So the link is split: `VaultLinked VS` holds for a set of
accounts `VS` the model tracks exactly (the vault's own accounts), and the
accounts a payout reaches (the wallet, its token accounts, the executor's
token account) are outside `VS`; for those, the per-instruction theorems
state the real change next to the model's.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

set_option linter.unusedSimpArgs false
set_option linter.unnecessarySeqFocus false
set_option linter.unusedTactic false

/-- The real balances: each account's lamports, each token account's
    `amount` and mint. All are `u64`s. -/
structure Bal where
  lam : Bytes32 → Nat
  amt : Bytes32 → Nat
  mint : Bytes32 → Bytes32
  u64 : ∀ k, lam k ≤ Spec.max64 ∧ amt k ≤ Spec.max64

/-- The change at `k` when `n` moves from `src` to `dst` (none if they are
    the same account). -/
def moved (src dst : Bytes32) (n : Nat) (k : Bytes32) : Int :=
  (if k = dst then (n : Int) else 0) - (if k = src then (n : Int) else 0)

/-! ## What the other programs do (named assumptions) -/

/-- System `Transfer` (2) of `n` lamports from `src` to `dst`: `src` held
    `n`, and the lamports moved; nothing else changes. Also the shape of
    `sweep_sol`'s move of the vault's excess, which the wrapper makes
    itself (`move_vault_excess`). -/
structure SystemTransferSpec (src dst : Bytes32) (n : Nat) (W W' : Bal) : Prop where
  funded : n ≤ W.lam src
  lam : ∀ k, (W'.lam k : Int) = W.lam k + moved src dst n k
  amt : W'.amt = W.amt
  mint : W'.mint = W.mint

/-- Token `TransferChecked` (12) of `n` units from token account `src` to
    `dst`, for a mint without a transfer fee: `src` held `n`, and the units
    moved; for wrapped SOL (`native`) the same lamports moved with them;
    nothing else changes. -/
structure TokenTransferSpec (native : Bool) (src dst : Bytes32) (n : Nat) (W W' : Bal) : Prop where
  funded : n ≤ W.amt src
  amt : ∀ k, (W'.amt k : Int) = W.amt k + moved src dst n k
  lam : ∀ k, (W'.lam k : Int) = W.lam k + (if native then moved src dst n k else 0)
  mint : W'.mint = W.mint

/-- Token `CloseAccount` (9) of token account `acct` to `dst`: they are
    different accounts, `acct` is empty unless it is wrapped SOL
    (`native`), all its lamports go to `dst`, and its units are gone;
    nothing else changes. -/
structure CloseAccountSpec (native : Bool) (acct dst : Bytes32) (W W' : Bal) : Prop where
  ne : acct ≠ dst
  empty : native = false → W.amt acct = 0
  lam : ∀ k, (W'.lam k : Int) = W.lam k + moved acct dst (W.lam acct) k
  amt : ∀ k, W'.amt k = if k = acct then 0 else W.amt k
  mint : W'.mint = W.mint

/-- Token `SyncNative` (17) on wrapped-SOL account `acct` with rent reserve
    `reserve`: its units become its lamports minus the reserve, which is
    no less than before; nothing else changes. -/
structure SyncNativeSpec (acct : Bytes32) (reserve : Nat) (W W' : Bal) : Prop where
  backed : W.amt acct + reserve ≤ W.lam acct
  lam : W'.lam = W.lam
  amt : ∀ k, W'.amt k = if k = acct then W.lam acct - reserve else W.amt k
  mint : W'.mint = W.mint

/-- One call the wrapper makes, in the order it makes them. `direct` is
    the lamport move `sweep_sol` makes itself (`set_lamports`). -/
inductive Op
  | system (src dst : Bytes32) (n : Nat)
  | token (native : Bool) (src dst : Bytes32) (n : Nat)
  | close (native : Bool) (acct dst : Bytes32)
  | sync (acct : Bytes32) (reserve : Nat)
  | direct (src dst : Bytes32) (n : Nat)

/-- The specification each call is assumed to meet. -/
def Op.Spec : Op → Bal → Bal → Prop
  | .system s d n => SystemTransferSpec s d n
  | .token nat s d n => TokenTransferSpec nat s d n
  | .close nat a d => CloseAccountSpec nat a d
  | .sync a r => SyncNativeSpec a r
  | .direct s d n => SystemTransferSpec s d n

/-- `ops` run in order from `W` give `W'`, each meeting its specification. -/
inductive Runs : List Op → Bal → Bal → Prop
  | nil (W : Bal) : Runs [] W W
  | cons {op : Op} {ops : List Op} {W W1 W2 : Bal} : op.Spec W W1 → Runs ops W1 W2 → Runs (op :: ops) W W2

theorem Runs.single {op : Op} {W W' : Bal} (h : Runs [op] W W') : op.Spec W W' := by
  cases h with | cons h1 h2 => cases h2; exact h1

theorem Runs.append {o1 o2 : List Op} {W W' : Bal} (h : Runs (o1 ++ o2) W W') :
    ∃ W1, Runs o1 W W1 ∧ Runs o2 W1 W' := by
  induction o1 generalizing W with
  | nil => exact ⟨W, .nil W, h⟩
  | cons op ops ih =>
    cases h with
    | cons h1 h2 =>
      obtain ⟨W2, r1, r2⟩ := ih h2
      exact ⟨W2, .cons h1 r1, r2⟩

/-! ## The specifications can all be met

`Op.apply` is one implementation of each call, and `Op.apply_spec` shows
it meets the call's specification whenever the call's preconditions hold
(`Op.Pre`: the source holds the amount, the destination does not
overflow, a closed account is empty unless wrapped SOL, a synced account
is backed). So the named assumptions are not contradictory. -/

/-- Lamports or units after moving `n` from `src` to `dst`. -/
def moveNat (f : Bytes32 → Nat) (src dst : Bytes32) (n : Nat) (k : Bytes32) : Nat :=
  (f k + (if k = dst then n else 0)) - (if k = src then n else 0)

theorem moveNat_int (f : Bytes32 → Nat) (src dst : Bytes32) (n : Nat) (h : n ≤ f src) (k : Bytes32) :
    (moveNat f src dst n k : Int) = f k + moved src dst n k := by
  unfold moveNat moved
  split_ifs <;> subst_vars <;> omega

/-- The preconditions under which each call succeeds. -/
def Op.Pre : Op → Bal → Prop
  | .system s d n, W | .direct s d n, W => n ≤ W.lam s ∧ (s ≠ d → W.lam d + n ≤ Spec.max64)
  | .token nat s d n, W => n ≤ W.amt s ∧ (s ≠ d → W.amt d + n ≤ Spec.max64) ∧
      (nat = true → n ≤ W.lam s ∧ (s ≠ d → W.lam d + n ≤ Spec.max64))
  | .close nat a d, W => a ≠ d ∧ (nat = false → W.amt a = 0) ∧ W.lam d + W.lam a ≤ Spec.max64
  | .sync a r, W => W.amt a + r ≤ W.lam a

private theorem moveNat_le (f : Bytes32 → Nat) (src dst : Bytes32) (n : Nat) (hf : ∀ k, f k ≤ Spec.max64)
    (hd : src ≠ dst → f dst + n ≤ Spec.max64) (k : Bytes32) : moveNat f src dst n k ≤ Spec.max64 := by
  unfold moveNat
  have := hf k
  split_ifs with h1 h2 h2
  · omega
  · subst h1; have := hd (Ne.symm h2); omega
  · omega
  · omega

private theorem close_lam_le (W : Bal) (a d : Bytes32) (h : W.lam d + W.lam a ≤ Spec.max64) (k : Bytes32) :
    (if k = a then 0 else if k = d then W.lam d + W.lam a else W.lam k) ≤ Spec.max64 := by
  have := (W.u64 k).1
  split_ifs with h1 h2
  · omega
  · exact h
  · exact this

private theorem clear_le (W : Bal) (a : Bytes32) (k : Bytes32) :
    (if k = a then 0 else W.amt k) ≤ Spec.max64 := by
  have := (W.u64 k).2
  split_ifs <;> omega

private theorem sync_le (W : Bal) (a : Bytes32) (r : Nat) (k : Bytes32) :
    (if k = a then W.lam a - r else W.amt k) ≤ Spec.max64 := by
  have := (W.u64 k).2; have := (W.u64 a).1
  split_ifs <;> omega

private theorem token_lam_le (W : Bal) (nat : Bool) (s d : Bytes32) (n : Nat)
    (h : nat = true → n ≤ W.lam s ∧ (s ≠ d → W.lam d + n ≤ Spec.max64)) (k : Bytes32) :
    (if nat = true then moveNat W.lam s d n else W.lam) k ≤ Spec.max64 := by
  cases nat
  · exact (W.u64 k).1
  · exact moveNat_le W.lam s d n (fun j => (W.u64 j).1) (h rfl).2 k

/-- One implementation of each call. -/
def Op.apply (op : Op) (W : Bal) (h : op.Pre W) : Bal :=
  match op, h with
  | .system s d n, h | .direct s d n, h =>
    ⟨moveNat W.lam s d n, W.amt, W.mint,
      fun k => ⟨moveNat_le W.lam s d n (fun j => (W.u64 j).1) h.2 k, (W.u64 k).2⟩⟩
  | .token nat s d n, h =>
    ⟨if nat = true then moveNat W.lam s d n else W.lam, moveNat W.amt s d n, W.mint,
      fun k => ⟨token_lam_le W nat s d n h.2.2 k, moveNat_le W.amt s d n (fun j => (W.u64 j).2) h.2.1 k⟩⟩
  | .close _ a d, h =>
    ⟨fun k => if k = a then 0 else if k = d then W.lam d + W.lam a else W.lam k,
      fun k => if k = a then 0 else W.amt k, W.mint,
      fun k => ⟨close_lam_le W a d h.2.2 k, clear_le W a k⟩⟩
  | .sync a r, _ =>
    ⟨W.lam, fun k => if k = a then W.lam a - r else W.amt k, W.mint,
      fun k => ⟨(W.u64 k).1, sync_le W a r k⟩⟩

/-- Each implementation meets its call's specification. -/
theorem Op.apply_spec (op : Op) (W : Bal) (h : op.Pre W) : op.Spec W (op.apply W h) := by
  match op, h with
  | .system s d n, h =>
    exact ⟨h.1, moveNat_int W.lam s d n h.1, rfl, rfl⟩
  | .direct s d n, h =>
    exact ⟨h.1, moveNat_int W.lam s d n h.1, rfl, rfl⟩
  | .token nat s d n, h =>
    refine ⟨h.1, moveNat_int W.amt s d n h.1, fun k => ?_, rfl⟩
    cases nat
    · simp [Op.apply]
    · simp only [Op.apply, ↓reduceIte]
      exact moveNat_int W.lam s d n (h.2.2 rfl).1 k
  | .close nat a d, h =>
    refine ⟨h.1, h.2.1, fun k => ?_, fun k => rfl, rfl⟩
    simp only [Op.apply, moved]
    by_cases ha : k = a
    · subst ha; simp [h.1]
    · by_cases hd : k = d
      · subst hd; simp [ha]
      · simp [ha, hd]
  | .sync a r, h =>
    exact ⟨h, rfl, fun k => rfl, rfl⟩

/-- Any list of calls whose preconditions hold in turn can be run. -/
theorem Op.runs_of_pre (op : Op) (W : Bal) (h : op.Pre W) {ops : List Op} {W' : Bal}
    (rest : Runs ops (op.apply W h) W') : Runs (op :: ops) W W' :=
  .cons (op.apply_spec W h) rest

/-- Each specification can be met whenever its call's preconditions hold. -/
theorem Op.spec_satisfiable (op : Op) (W : Bal) (h : op.Pre W) : ∃ W', op.Spec W W' :=
  ⟨op.apply W h, op.apply_spec W h⟩

/-- A concrete instance: with every account holding 10 lamports and 10
    units, a 5-unit token transfer between two different accounts meets
    `TokenTransferSpec` and really credits 5. -/
theorem token_transfer_example (a b : Bytes32) (hab : a ≠ b) :
    ∃ W W', TokenTransferSpec false a b 5 W W' ∧ W'.amt b = W.amt b + 5 := by
  let W : Bal := ⟨fun _ => 10, fun _ => 10, fun _ => a, fun _ => by unfold Spec.max64; omega⟩
  have h : (Op.token false a b 5).Pre W := by
    refine ⟨Nat.le_succ_of_le (by omega), fun _ => by unfold Spec.max64; show 10 + 5 ≤ _; omega, fun h => by cases h⟩
  refine ⟨W, (Op.token false a b 5).apply W h, (Op.token false a b 5).apply_spec W h, ?_⟩
  simp [Op.apply, moveNat, W, hab.symm]

/-! ## The link -/

/-- On the accounts in `VS`, the model's ledgers are the real balances:
    the lamports, and for each mint the account's units if it is a token
    account of that mint, else none. -/
def VaultLinked (VS : Bytes32 → Prop) (addr : Bytes32 → Spec.Address) (s : Vault.State) (W : Bal) : Prop :=
  ∀ k, VS k → s.lamports (addr k) = W.lam k ∧
    ∀ m, s.tokens (addr m) (addr k) = if W.mint k = m then (W.amt k : Int) else 0

/-- Nothing outside the program changed an account of `VS` between two
    instructions: no deposit, no other program's transfer. -/
def Untouched (VS : Bytes32 → Prop) (W W' : Bal) : Prop :=
  ∀ k, VS k → W'.lam k = W.lam k ∧ W'.amt k = W.amt k ∧ W'.mint k = W.mint k

theorem VaultLinked.untouched {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} {s : Vault.State} {W W' : Bal}
    (h : VaultLinked VS addr s W) (f : Untouched VS W W') : VaultLinked VS addr s W' := by
  intro k hk
  obtain ⟨hl, ht⟩ := h k hk
  obtain ⟨fl, fa, fm⟩ := f k hk
  exact ⟨by rw [fl]; exact hl, fun m => by rw [fa, fm]; exact ht m⟩

/-- The model's ledger at an account of `VS` after a move: with `addr`
    injective, a move whose source is `src` and whose destination is
    `dst` or an address outside `VS` changes it as the real move does. -/
theorem net_link {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {src dst b : Bytes32} {n : Nat} (hb : b = dst ∨ (¬ VS b ∧ ¬ VS dst)) {k : Bytes32} (hk : VS k) :
    Spec.net (· == addr k) [⟨addr src, addr b, n⟩] = moved src dst n k := by
  simp only [Spec.net, List.map_cons, List.map_nil, List.sum_cons, List.sum_nil, beq_iff_eq, moved,
    inj.eq_iff, Int.add_zero]
  rcases hb with rfl | ⟨nb, nd⟩
  · by_cases h1 : b = k <;> by_cases h2 : src = k <;> simp [h1, h2, eq_comm]
  · have ed : b ≠ k := fun h => nb (h ▸ hk)
    have kd : k ≠ dst := fun h => nd (h ▸ hk)
    by_cases h2 : src = k <;> simp [ed, kd, h2, eq_comm]

/-- One move, funded with checked `u64` endpoints, between different
    addresses. -/
theorem funded_one (l : Spec.Ledger) {src dst : Spec.Address} {n : Nat} (hne : src ≠ dst) :
    Vault.funded l [⟨src, dst, n⟩] ↔
      n ≤ Spec.max64 ∧ (n : Int) ≤ l src ∧ 0 ≤ l dst ∧ l src ≤ Spec.max64 ∧ l dst + n ≤ Spec.max64 := by
  simp only [Vault.funded, Spec.applyMoves, Spec.net, List.map_cons, List.map_nil, List.sum_cons,
    List.sum_nil, ↓reduceIte, beq_iff_eq, hne, and_true]
  omega

/-- The model's lamports at an account of `VS` after one move are the real
    lamports after the matching real move (`net_link`). -/
theorem lam_after_move {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {l : Spec.Ledger} {W W' : Bal} {src dst b : Bytes32} {n : Nat} (hb : b = dst ∨ (¬ VS b ∧ ¬ VS dst))
    {k : Bytes32} (hk : VS k) (pre : l (addr k) = W.lam k) (post : (W'.lam k : Int) = W.lam k + moved src dst n k) :
    Spec.applyMoves l [⟨addr src, addr b, n⟩] (addr k) = W'.lam k := by
  rw [Spec.applyMoves, net_link inj hb hk, pre, post]

/-- The same for a mint's units, with the account's mint: the model's units
    of each mint at an account of `VS`, after a move of `mint` from `src`,
    are the real ones after the matching transfer. -/
theorem tok_after_move {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {tokens : Spec.Address → Spec.Ledger} {W W' : Bal} {src dst b mint : Bytes32} {n : Nat}
    (hb : b = dst ∨ (¬ VS b ∧ ¬ VS dst)) (hnd : ¬ VS dst) (hmint : W.mint src = mint)
    {k : Bytes32} (hk : VS k)
    (pre : ∀ m, tokens (addr m) (addr k) = if W.mint k = m then (W.amt k : Int) else 0)
    (post : (W'.amt k : Int) = W.amt k + moved src dst n k) (pm : W'.mint = W.mint) (m : Bytes32) :
    (if addr mint = addr m then Spec.applyMoves (tokens (addr mint)) [⟨addr src, addr b, n⟩] (addr k)
      else tokens (addr m) (addr k)) = if W'.mint k = m then (W'.amt k : Int) else 0 := by
  have kd : k ≠ dst := fun h => hnd (h ▸ hk)
  rw [pm]
  by_cases hm : mint = m
  · subst hm
    simp only [↓reduceIte, Spec.applyMoves, net_link inj hb hk, pre, post]
    by_cases hks : k = src
    · subst hks; simp [hmint]
    · simp only [moved, kd, hks, ↓reduceIte, sub_self, add_zero]
  · have hne : addr mint ≠ addr m := fun h => hm (inj h)
    simp only [hne, ↓reduceIte, pre]
    by_cases hks : k = src
    · subst hks; simp [hmint, hm]
    · simp only [moved, kd, hks, ↓reduceIte, sub_self, add_zero] at post
      split <;> simp [post]

/-! ## The model's conditions outside the vault

The model's `balancesOK` also bounds its ledgers at the addresses a payout
reaches (the wallet, the executor) and requires the swap route's source to
hold what it delivers. Those addresses are outside `VS`: their real
balances change for reasons the model does not have (fees, the agent's
own transfers), so the model's entries there are not linked. `Outside`
lists those conditions; it is what remains of `balancesOK` once the
conditions on the vault's accounts are proven. -/

/-- `0 ≤ l a` and `l a + n` fits in a `u64`. -/
def DstOK (l : Spec.Ledger) (a : Spec.Address) (n : Nat) : Prop := 0 ≤ l a ∧ l a + n ≤ Spec.max64

/-- `l a` holds `n` and fits in a `u64`. -/
def SrcOK (l : Spec.Ledger) (a : Spec.Address) (n : Nat) : Prop := (n : Int) ≤ l a ∧ l a ≤ Spec.max64

/-- The lamports a sweep pays the wallet in the model. -/
def sweepPaid (d : Vault.Deployment) (w : Vault.Sweep) : Nat :=
  (if w.mint = d.nativeMint then w.tokens else 0) + (if w.close then w.rent else 0)

/-- The model's conditions at the addresses outside the vault. -/
def Outside (d : Vault.Deployment) (s : Vault.State) : Vault.Event → Prop
  | .withdraw w owner _ => DstOK (s.tokens w.mint) owner w.amount ∧
      (w.mint = d.nativeMint → DstOK s.lamports w.wallet w.amount)
  | .beginSwap signer p _ _ => DstOK (s.tokens p.input) signer p.amount ∧
      (p.input = d.nativeMint → DstOK s.lamports signer p.amount)
  | .finishSwap p _ route n => SrcOK (s.tokens p.output) route n ∧
      (p.output = d.nativeMint → SrcOK s.lamports route n)
  | .sweep w | .stray _ w => DstOK s.lamports w.wallet (sweepPaid d w) ∧
      (¬ (w.close = true ∧ w.mint = d.nativeMint) → DstOK (s.tokens w.mint) w.ataOwner w.tokens)
  | .sweepSol w held excess => DstOK s.lamports w (held + excess)
  | _ => True

/-! ## `withdraw` -/

/-- `withdraw`: the wrapper transfers the payout's amount of the mint from
    the treasury account `src` to the destination token account `dst`. If
    the model's ledgers are the real balances on `VS` before, and the
    transfer behaves as `TokenTransferSpec` says, then the model's balance
    conditions hold (given `Outside`), its ledgers after the step are the
    real balances on `VS`, and the destination account gained exactly the
    units (and, for wrapped SOL, the lamports) the model credits to the
    wallet. -/
theorem withdraw_ledger {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {d : Vault.Deployment} (hwsol : addr sweep.WSOL_MINT = d.nativeMint) (now : Int) {s : Vault.State}
    {W W' : Bal} {w : Vault.Withdrawal} {owner : Spec.Address} {t : Vault.Ticket}
    {src dst wallet mint : Bytes32}
    (hsrc : addr src = Vault.treasury d w.mint) (hmint : w.mint = addr mint) (hwallet : w.wallet = addr wallet)
    (howner : owner = w.wallet) (hamt : w.amount ≤ Spec.max64)
    (vsrc : VS src) (ndst : ¬ VS dst) (nwal : ¬ VS wallet) (hsm : W.mint src = mint)
    (inv : VaultLinked VS addr s W)
    (ops : Runs [.token (decide (mint = sweep.WSOL_MINT)) src dst w.amount] W W')
    (out : Outside d s (.withdraw w owner t)) :
    Vault.balancesOK d s (.withdraw w owner t) ∧
      VaultLinked VS addr (Vault.after d now s (.withdraw w owner t)) W' ∧
      (W'.amt dst : Int) = W.amt dst + w.amount ∧
      (W'.lam dst : Int) = W.lam dst + (if w.mint = d.nativeMint then w.amount else 0) := by
  have sp : TokenTransferSpec _ src dst w.amount W W' := ops.single
  have hsd : src ≠ dst := fun h => ndst (h ▸ vsrc)
  have hsw : addr src ≠ addr wallet := fun h => nwal (inj h ▸ vsrc)
  have hnat : (mint = sweep.WSOL_MINT) ↔ w.mint = d.nativeMint := by
    rw [hmint, ← hwsol]; exact inj.eq_iff.symm
  obtain ⟨il, it⟩ := inv src vsrc
  have hts : s.tokens w.mint (addr src) = W.amt src := by rw [hmint, it mint]; simp [hsm]
  have hdst_amt : (W'.amt dst : Int) = W.amt dst + w.amount := by
    rw [sp.amt dst]; simp [moved, hsd.symm]
  have hdst_lam : (W'.lam dst : Int) = W.lam dst + (if w.mint = d.nativeMint then w.amount else 0) := by
    rw [sp.lam dst]; by_cases hn : w.mint = d.nativeMint <;> simp [moved, hsd.symm, hn, hnat]
  have hsrc_amt := sp.amt src
  have hsrc_lam := sp.lam src
  simp only [moved, hsd, ↓reduceIte] at hsrc_amt hsrc_lam
  have u := W.u64 src
  have u' := W'.u64 src
  obtain ⟨o1, o2⟩ := out
  refine ⟨⟨?_, ?_, trivial, trivial⟩, ?_, hdst_amt, hdst_lam⟩
  · -- lamports: wrapped SOL moves from the wrapped-SOL account
    simp only [Vault.moves]
    split
    · rename_i hn
      have hw : Vault.treasury d w.mint = d.wrapped := by simp [Vault.treasury, hn]
      rw [← hw, ← hsrc, hwallet, funded_one _ hsw]
      have hl : (W'.lam src : Int) = W.lam src - w.amount := by
        rw [hsrc_lam]; simp [hnat.mpr hn]; omega
      obtain ⟨d1, d2⟩ := o2 hn
      rw [hwallet] at d1 d2
      refine ⟨hamt, ?_, d1, ?_, d2⟩ <;> rw [il] <;> omega
    · trivial
  · -- units: from the treasury account to the destination's owner
    simp only [Vault.tokenTransfer]
    rw [← hsrc, howner, hwallet, funded_one _ hsw]
    rw [howner, hwallet] at o1
    obtain ⟨d1, d2⟩ := o1
    refine ⟨⟨hamt, ?_, d1, ?_, d2⟩, hsw⟩
    · rw [hts]; have := sp.funded; omega
    · rw [hts]; omega
  · intro k hk
    obtain ⟨pl, pt⟩ := inv k hk
    have hb : wallet = dst ∨ (¬ VS wallet ∧ ¬ VS dst) := .inr ⟨nwal, ndst⟩
    refine ⟨?_, fun m => ?_⟩
    · simp only [Vault.after, Vault.moves]
      split
      · rename_i hn
        have hw : Vault.treasury d w.mint = d.wrapped := by simp [Vault.treasury, hn]
        rw [← hw, ← hsrc, hwallet]
        refine lam_after_move inj hb hk pl ?_
        rw [sp.lam k]; simp [hnat.mpr hn]
      · rename_i hn
        rw [Spec.applyMoves, pl]
        have := sp.lam k
        simp only [show decide (mint = sweep.WSOL_MINT) = false by simpa [hnat] using hn] at this
        simp [Spec.net, this]
    · simp only [Vault.after, Vault.tokenAfter, Vault.tokenTransfer]
      rw [← hsrc, howner, hwallet, hmint]
      rw [ite_apply]
      exact tok_after_move inj hb ndst hsm hk pt (sp.amt k) sp.mint m


/-! ## `begin_swap` -/

/-- `begin_swap`: the wrapper transfers the proposal's amount of the input
    mint from the sleeve's input account `sin` to the executor's token
    account `ein`. As `withdraw_ledger`, with the executor in place of the
    wallet. -/
theorem begin_ledger {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {d : Vault.Deployment} (hwsol : addr sweep.WSOL_MINT = d.nativeMint) (now : Int) {s : Vault.State}
    {W W' : Bal} {signer : Spec.Address} {p : Vault.Proposal} {a : Vault.SwapAccounts}
    {following : Option (Nat × Vault.SwapAccounts)}
    {sin sout ein exec imint omint : Bytes32}
    (hin : a.input = addr sin) (hout : a.output = addr sout) (hmint : p.input = addr imint)
    (hpo : p.output = addr omint)
    (hsig : signer = addr exec) (hamt : p.amount ≤ Spec.max64)
    (vin : VS sin) (vout : VS sout) (nein : ¬ VS ein) (nexec : ¬ VS exec) (hsm : W.mint sin = imint)
    (inv : VaultLinked VS addr s W)
    (ops : Runs [.token (decide (imint = sweep.WSOL_MINT)) sin ein p.amount] W W')
    (out : Outside d s (.beginSwap signer p a following)) :
    Vault.balancesOK d s (.beginSwap signer p a following) ∧
      VaultLinked VS addr (Vault.after d now s (.beginSwap signer p a following)) W' ∧
      (W'.amt ein : Int) = W.amt ein + p.amount ∧
      (W'.lam ein : Int) = W.lam ein + (if p.input = d.nativeMint then p.amount else 0) := by
  have sp : TokenTransferSpec _ sin ein p.amount W W' := ops.single
  have hsd : sin ≠ ein := fun h => nein (h ▸ vin)
  have hsw : addr sin ≠ addr exec := fun h => nexec (inj h ▸ vin)
  have hnat : (imint = sweep.WSOL_MINT) ↔ p.input = d.nativeMint := by
    rw [hmint, ← hwsol]; exact inj.eq_iff.symm
  obtain ⟨il, it⟩ := inv sin vin
  have hts : s.tokens p.input (addr sin) = W.amt sin := by rw [hmint, it imint]; simp [hsm]
  have hdst_amt : (W'.amt ein : Int) = W.amt ein + p.amount := by
    rw [sp.amt ein]; simp [moved, hsd.symm]
  have hdst_lam : (W'.lam ein : Int) = W.lam ein + (if p.input = d.nativeMint then p.amount else 0) := by
    rw [sp.lam ein]; by_cases hn : p.input = d.nativeMint <;> simp [moved, hsd.symm, hn, hnat]
  have hsrc_amt := sp.amt sin
  have hsrc_lam := sp.lam sin
  simp only [moved, hsd, ↓reduceIte] at hsrc_amt hsrc_lam
  have u := W.u64 sin
  have u' := W'.u64 sin
  obtain ⟨o1, o2⟩ := out
  refine ⟨⟨?_, ?_, trivial, ?_⟩, ?_, hdst_amt, hdst_lam⟩
  · simp only [Vault.moves]
    split
    · rename_i hn
      rw [hin, hsig, funded_one _ hsw]
      have hl : (W'.lam sin : Int) = W.lam sin - p.amount := by
        rw [hsrc_lam]; simp [hnat.mpr hn]; omega
      obtain ⟨d1, d2⟩ := o2 hn
      rw [hsig] at d1 d2
      refine ⟨hamt, ?_, d1, ?_, d2⟩ <;> rw [il] <;> omega
    · trivial
  · simp only [Vault.tokenTransfer]
    rw [hin, hsig, funded_one _ hsw]
    rw [hsig] at o1
    obtain ⟨d1, d2⟩ := o1
    refine ⟨⟨hamt, ?_, d1, ?_, d2⟩, hsw⟩
    · rw [hts]; have := sp.funded; omega
    · rw [hts]; omega
  · show 0 ≤ s.tokens p.output a.output ∧ s.tokens p.output a.output ≤ Spec.max64
    obtain ⟨-, ot⟩ := inv sout vout
    have := (W.u64 sout).2
    rw [hout]
    rw [hpo, ot omint]; split <;> omega
  · intro k hk
    obtain ⟨pl, pt⟩ := inv k hk
    have hb : exec = ein ∨ (¬ VS exec ∧ ¬ VS ein) := .inr ⟨nexec, nein⟩
    refine ⟨?_, fun m => ?_⟩
    · simp only [Vault.after, Vault.moves]
      split
      · rename_i hn
        rw [hin, hsig]
        refine lam_after_move inj hb hk pl ?_
        rw [sp.lam k]; simp [hnat.mpr hn]
      · rename_i hn
        rw [Spec.applyMoves, pl]
        have := sp.lam k
        simp only [show decide (imint = sweep.WSOL_MINT) = false by simpa [hnat] using hn] at this
        simp [Spec.net, this]
    · simp only [Vault.after, Vault.tokenAfter, Vault.tokenTransfer]
      rw [hin, hsig, hmint, ite_apply]
      exact tok_after_move inj hb nein hsm hk pt (sp.amt k) sp.mint m

/-! ## `finish_swap` -/

/-- What the swap route does between `begin_swap` and `finish_swap`, as far
    as the vault's accounts go (a named assumption about other programs):
    it delivers `n` units into the sleeve's output account `out` (and, for
    wrapped SOL, their lamports), and changes no other account of `VS`. -/
structure RouteSpec (VS : Bytes32 → Prop) (native : Bool) (out : Bytes32) (n : Nat) (W W' : Bal) : Prop where
  amt : W'.amt out = W.amt out + n
  lam : W'.lam out = W.lam out + (if native then n else 0)
  mint : W'.mint out = W.mint out
  others : ∀ k, VS k → k ≠ out → W'.lam k = W.lam k ∧ W'.amt k = W.amt k ∧ W'.mint k = W.mint k

/-- `finish_swap` makes no call; the route delivered the output before it.
    With `W` the balances when `begin_swap` ended and `W'` those
    `finish_swap` reads: if the route behaved as `RouteSpec` says and its
    source in the model is no account of `VS`, the model's balance
    conditions hold (given `Outside`, the route's source) and its ledgers
    after the step are the real balances on `VS`. -/
theorem finish_ledger {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {d : Vault.Deployment} (hwsol : addr sweep.WSOL_MINT = d.nativeMint) (now : Int) {s : Vault.State}
    {W W' : Bal} {p : Vault.Proposal} {a : Vault.SwapAccounts} {route : Spec.Address} {n : Nat}
    {sout omint : Bytes32}
    (hout : a.output = addr sout) (hmint : p.output = addr omint)
    (vout : VS sout) (hroute : ∀ k, VS k → addr k ≠ route) (hsm : W.mint sout = omint)
    (inv : VaultLinked VS addr s W)
    (rt : RouteSpec VS (decide (omint = sweep.WSOL_MINT)) sout n W W')
    (out : Outside d s (.finishSwap p a route n)) :
    Vault.balancesOK d s (.finishSwap p a route n) ∧
      VaultLinked VS addr (Vault.after d now s (.finishSwap p a route n)) W' := by
  have hnat : (omint = sweep.WSOL_MINT) ↔ p.output = d.nativeMint := by
    rw [hmint, ← hwsol]; exact inj.eq_iff.symm
  have hro : route ≠ addr sout := fun h => hroute sout vout h.symm
  obtain ⟨il, it⟩ := inv sout vout
  have hts : s.tokens p.output (addr sout) = W.amt sout := by rw [hmint, it omint]; simp [hsm]
  have u' := W'.u64 sout
  have ra := rt.amt
  have rl := rt.lam
  obtain ⟨o1, o2⟩ := out
  refine ⟨⟨?_, ?_, trivial, trivial⟩, ?_⟩
  · simp only [Vault.moves]
    split
    · rename_i hn
      rw [hout, funded_one _ hro]
      obtain ⟨s1, s2⟩ := o2 hn
      simp only [hnat.mpr hn, decide_true, ↓reduceIte] at rl
      refine ⟨by omega, s1, by rw [il]; omega, s2, by rw [il]; omega⟩
    · trivial
  · simp only [Vault.tokenTransfer]
    rw [hout, funded_one _ hro]
    obtain ⟨s1, s2⟩ := o1
    exact ⟨⟨by omega, s1, by rw [hts]; omega, s2, by rw [hts]; omega⟩, hro⟩
  · intro k hk
    obtain ⟨pl, pt⟩ := inv k hk
    have hrk : addr k ≠ route := hroute k hk
    by_cases hko : k = sout
    · subst hko
      refine ⟨?_, fun m => ?_⟩
      · simp only [Vault.after, Vault.moves]
        split
        · rename_i hn
          simp only [hnat.mpr hn, decide_true, ↓reduceIte] at rl
          simp [Spec.applyMoves, Spec.net, hout, hro, pl, rl]
        · rename_i hn
          simp only [show decide (omint = sweep.WSOL_MINT) = false by simpa [hnat] using hn,
            Bool.false_eq_true, ↓reduceIte, add_zero] at rl
          simp [Spec.applyMoves, Spec.net, pl, rl]
      · simp only [Vault.after, Vault.tokenAfter, Vault.tokenTransfer]
        rw [hmint, ite_apply, rt.mint, hsm]
        by_cases hm : omint = m
        · subst hm
          simp [Spec.applyMoves, Spec.net, hout, hro, pt, hsm, ra]
        · have hne : addr omint ≠ addr m := fun h => hm (inj h)
          simp [hne, pt, hsm, hm]
    · obtain ⟨ol, oa, om⟩ := rt.others k hk hko
      have hks : addr k ≠ addr sout := fun h => hko (inj h)
      refine ⟨?_, fun m => ?_⟩
      · simp only [Vault.after, Vault.moves]
        split <;> simp [Spec.applyMoves, Spec.net, hout, hks.symm, hrk.symm, pl, ol]
      · simp only [Vault.after, Vault.tokenAfter, Vault.tokenTransfer]
        rw [ite_apply]
        split
        · rename_i hx; rw [hx]; simp [Spec.applyMoves, Spec.net, hout, hks.symm, hrk.symm, pt, oa, om]
        · simp [pt, oa, om]


/-! ## Calls change only their own accounts -/

/-- The accounts a call names. -/
def Op.keys : Op → List Bytes32
  | .system s d _ | .token _ s d _ | .close _ s d | .direct s d _ => [s, d]
  | .sync a _ => [a]

/-- An account no call names keeps its balances. -/
theorem Op.Spec.frame {op : Op} {W W' : Bal} (h : op.Spec W W') {k : Bytes32} (hk : k ∉ op.keys) :
    W'.lam k = W.lam k ∧ W'.amt k = W.amt k ∧ W'.mint k = W.mint k := by
  cases op with
  | system s d n | direct s d n =>
    simp only [Op.keys, List.mem_cons, List.not_mem_nil, or_false, not_or] at hk
    have hl := h.lam k
    simp only [moved, hk.1, hk.2, ↓reduceIte, sub_self, add_zero, Nat.cast_inj] at hl
    exact ⟨hl, by rw [h.amt], by rw [h.mint]⟩
  | token nat s d n =>
    simp only [Op.keys, List.mem_cons, List.not_mem_nil, or_false, not_or] at hk
    have hl := h.lam k
    have ha := h.amt k
    simp only [moved, hk.1, hk.2, ↓reduceIte, sub_self, add_zero, Nat.cast_inj, ite_self] at hl ha
    exact ⟨hl, ha, by rw [h.mint]⟩
  | close nat a d =>
    simp only [Op.keys, List.mem_cons, List.not_mem_nil, or_false, not_or] at hk
    have hl := h.lam k
    simp only [moved, hk.1, hk.2, ↓reduceIte, sub_self, add_zero, Nat.cast_inj] at hl
    exact ⟨hl, by rw [h.amt k]; simp [hk.1], by rw [h.mint]⟩
  | sync a r =>
    simp only [Op.keys, List.mem_cons, List.not_mem_nil, or_false] at hk
    exact ⟨by rw [h.lam], by rw [h.amt k]; simp [hk], by rw [h.mint]⟩

/-- An account none of the calls names keeps its balances. -/
theorem Runs.frame {ops : List Op} {W W' : Bal} (h : Runs ops W W') {k : Bytes32}
    (hk : ∀ op ∈ ops, k ∉ op.keys) :
    W'.lam k = W.lam k ∧ W'.amt k = W.amt k ∧ W'.mint k = W.mint k := by
  induction h with
  | nil => exact ⟨rfl, rfl, rfl⟩
  | cons h1 _ ih =>
    obtain ⟨a1, a2, a3⟩ := h1.frame (hk _ (.head _))
    obtain ⟨b1, b2, b3⟩ := ih (fun op hop => hk op (.tail _ hop))
    exact ⟨b1.trans a1, b2.trans a2, b3.trans a3⟩

/-- No call changes a mint. -/
theorem Op.Spec.mint_eq {op : Op} {W W' : Bal} (h : op.Spec W W') : W'.mint = W.mint := by
  cases op <;> exact h.mint

theorem Runs.mint {ops : List Op} {W W' : Bal} (h : Runs ops W W') : W'.mint = W.mint := by
  induction h with
  | nil => rfl
  | cons h1 _ ih => rw [ih, h1.mint_eq]

/-! ## `sweep` and `sweep_stray` -/

/-- The calls `sweep` and `sweep_stray` make for a plan (`ix/exit.rs`,
    `ix/stray.rs`): unwrap (close the wrapped-SOL account to the wallet), or
    transfer the units to the wallet's token account `dst` if there are
    any, then close the account to the wallet if asked. -/
def sweepOps (plan : sweep.Plan) (native : Bool) (acct dst wallet : Bytes32) : List Op :=
  if plan.unwrap then [.close true acct wallet]
  else (if plan.transfer.val = 0 then [] else [.token native acct dst plan.transfer.val]) ++
    (if plan.close then [.close native acct wallet] else [])

theorem sweepOps_keys {plan : sweep.Plan} {native : Bool} {acct dst wallet k : Bytes32}
    (h1 : k ≠ acct) (h2 : k ≠ dst) (h3 : k ≠ wallet) : ∀ op ∈ sweepOps plan native acct dst wallet, k ∉ op.keys := by
  intro op hop
  unfold sweepOps at hop
  split at hop
  · simp only [List.mem_singleton] at hop; subst hop; simp [Op.keys, h1, h3]
  · simp only [List.mem_append] at hop
    rcases hop with hop | hop <;> split at hop <;>
      simp only [List.mem_singleton, List.not_mem_nil] at hop <;> subst hop <;> simp [Op.keys, h1, h2, h3]

/-- The lamports a sweep takes from the account: all of them if it closes
    it, else the units moved if they are wrapped SOL. -/
def sweptLam (W : Bal) (acct : Bytes32) (native close : Bool) (amount : Nat) : Nat :=
  if close then W.lam acct else if native then amount else 0

/-- What a sweep's calls do to the swept account: it ends empty, having
    lost `sweptLam`. -/
theorem sweep_effect {W W' : Bal} {mint program acct dst wallet : Bytes32} {amount : U64} {close : Bool}
    (hda : acct ≠ dst) (hwa : acct ≠ wallet) (hamt : W.amt acct = amount.val)
    (ops : Runs (sweepOps (planOf mint program amount close) (decide (mint = sweep.WSOL_MINT)) acct dst wallet)
      W W') :
    W'.amt acct = 0 ∧
      (W'.lam acct : Int) = W.lam acct - sweptLam W acct (decide (mint = sweep.WSOL_MINT)) close amount.val ∧
      sweptLam W acct (decide (mint = sweep.WSOL_MINT)) close amount.val ≤ W.lam acct := by
  unfold sweepOps planOf at ops
  split at ops
  · rename_i hu
    obtain ⟨-, -, hc⟩ := hu
    have sp : CloseAccountSpec _ acct wallet W W' := ops.single
    have hl := sp.lam acct
    simp only [moved, hwa, ↓reduceIte, zero_sub] at hl
    refine ⟨by rw [sp.amt acct]; simp, ?_, ?_⟩
    · simp [sweptLam, hc]; omega
    · simp [sweptLam, hc]
  · obtain ⟨W1, r1, r2⟩ := ops.append
    have e1 : W1.amt acct = 0 ∧ (W1.lam acct : Int) =
        W.lam acct - (if decide (mint = sweep.WSOL_MINT) = true then amount.val else 0) := by
      by_cases h0 : amount.val = 0
      · simp only [h0, ↓reduceIte] at r1
        cases r1
        simp [h0, hamt]
      · simp only [h0, ↓reduceIte] at r1
        have sp : TokenTransferSpec _ acct dst amount.val W W1 := r1.single
        have ha := sp.amt acct
        have hl := sp.lam acct
        simp only [moved, hda, ↓reduceIte, zero_sub] at ha hl
        refine ⟨by omega, ?_⟩
        rw [hl]; by_cases hn : decide (mint = sweep.WSOL_MINT) = true <;> simp only [hn, ↓reduceIte, Bool.false_eq_true] <;> push_cast <;> omega
    cases close
    · simp only [Bool.false_eq_true, ↓reduceIte] at r2
      cases r2
      refine ⟨e1.1, ?_, ?_⟩ <;> simp only [sweptLam, Bool.false_eq_true, ↓reduceIte]
      · exact e1.2
      · have := e1.2; by_cases hn : decide (mint = sweep.WSOL_MINT) = true <;> simp only [hn, ↓reduceIte, Bool.false_eq_true] at this ⊢ <;> omega
    · simp only [↓reduceIte] at r2
      have sp : CloseAccountSpec _ acct wallet W1 W' := r2.single
      have hl := sp.lam acct
      simp only [moved, hwa, ↓reduceIte, zero_sub] at hl
      refine ⟨by rw [sp.amt acct]; simp, ?_, by simp [sweptLam]⟩
      simp only [sweptLam, ↓reduceIte]; omega

/-- The model's lamports after a sweep event. -/
theorem sweep_lamports_after {d : Vault.Deployment} {now : Int} {s : Vault.State} {w : Vault.Sweep}
    {e : Vault.Event} (he : e = .sweep w ∨ ∃ kind, e = .stray kind w) :
    (Vault.after d now s e).lamports = Spec.applyMoves s.lamports [⟨w.tokenAccount, w.wallet, sweepPaid d w⟩] := by
  rcases he with rfl | ⟨kind, rfl⟩ <;> rfl

/-- The model's units after a sweep event: with an unwrap, the account's
    units are gone; otherwise they move to the destination's owner. -/
theorem sweep_tokens_after {d : Vault.Deployment} {now : Int} {s : Vault.State} {w : Vault.Sweep}
    {e : Vault.Event} (he : e = .sweep w ∨ ∃ kind, e = .stray kind w) (m a : Spec.Address) :
    (Vault.after d now s e).tokens m a =
      if (w.close && w.mint == d.nativeMint) = true then
        (if m = w.mint ∧ a = w.tokenAccount then 0 else s.tokens m a)
      else if w.mint = m then Spec.applyMoves (s.tokens w.mint) [⟨w.tokenAccount, w.ataOwner, w.tokens⟩] a
      else s.tokens m a := by
  by_cases hc : (w.close && w.mint == d.nativeMint) = true <;>
    rcases he with rfl | ⟨kind, rfl⟩ <;>
    simp only [Vault.after, Vault.tokenAfter, Vault.tokenTransfer, hc, ↓reduceIte, Bool.false_eq_true,
      Vault.wrappedCredit] <;> split <;> rfl

/-- The model's balance conditions for a sweep event. -/
theorem sweep_balancesOK {d : Vault.Deployment} {s : Vault.State} {w : Vault.Sweep} {e : Vault.Event}
    (he : e = .sweep w ∨ ∃ kind, e = .stray kind w)
    (h1 : Vault.funded s.lamports [⟨w.tokenAccount, w.wallet, sweepPaid d w⟩])
    (h2 : ¬ (w.close && w.mint == d.nativeMint) = true →
      Vault.funded (s.tokens w.mint) [⟨w.tokenAccount, w.ataOwner, w.tokens⟩] ∧ w.tokenAccount ≠ w.ataOwner)
    (h3 : s.tokens w.mint w.tokenAccount = w.tokens)
    (h4 : w.close = true → s.lamports w.tokenAccount =
      (w.rent : Int) + (if w.mint = d.nativeMint then (w.tokens : Int) else 0)) :
    Vault.balancesOK d s e := by
  rcases he with rfl | ⟨kind, rfl⟩ <;>
  · refine ⟨h1, ?_, trivial, h3, h4⟩
    by_cases hc : (w.close && w.mint == d.nativeMint) = true
    · simp only [Vault.tokenTransfer, hc, ↓reduceIte]
    · simp only [Vault.tokenTransfer, hc, ↓reduceIte, Bool.false_eq_true]; exact h2 hc

/-- `sweep` (an exit's sweep of a sleeve's token account) and `sweep_stray`
    (a token account of the deposit address or the vault): the wrapper
    runs the plan's calls on the swept account `acct`, paying the wallet
    and its token account `dst`. If the model's ledgers are the real
    balances on `VS` before and the calls behave as specified, the model's
    balance conditions hold (given `Outside`) and its ledgers after are the
    real balances on `VS`; the model's lamport payout to the wallet is what
    the account lost (`sweptLam`), and no account other than the swept
    one, the wallet and `dst` changes. The model's `rent` is the account's
    lamports beyond its wrapped-SOL units when it is closed. -/
theorem sweep_ledger {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {d : Vault.Deployment} (hwsol : addr sweep.WSOL_MINT = d.nativeMint) (now : Int) {s : Vault.State}
    {W W' : Bal} {w : Vault.Sweep} {e : Vault.Event} (he : e = .sweep w ∨ ∃ kind, e = .stray kind w)
    {acct dst wallet mint program : Bytes32} {amount : U64}
    (hwal : w.wallet = addr wallet) (hacct : w.tokenAccount = addr acct) (hown : w.ataOwner = addr wallet)
    (hmint : w.mint = addr mint) (htok : w.tokens = amount.val)
    (hrent : w.close = true → w.rent + (if w.mint = d.nativeMint then w.tokens else 0) = W.lam acct)
    (vacct : VS acct) (ndst : ¬ VS dst) (nwal : ¬ VS wallet) (hsm : W.mint acct = mint)
    (hamt : W.amt acct = amount.val)
    (inv : VaultLinked VS addr s W)
    (ops : Runs (sweepOps (planOf mint program amount w.close) (decide (mint = sweep.WSOL_MINT)) acct dst wallet)
      W W')
    (out : Outside d s e) :
    Vault.balancesOK d s e ∧ VaultLinked VS addr (Vault.after d now s e) W' ∧
      sweepPaid d w = sweptLam W acct (decide (mint = sweep.WSOL_MINT)) w.close amount.val ∧
      (∀ k, k ≠ acct → k ≠ dst → k ≠ wallet → W'.lam k = W.lam k ∧ W'.amt k = W.amt k) := by
  have hda : acct ≠ dst := fun h => ndst (h ▸ vacct)
  have hwa : acct ≠ wallet := fun h => nwal (h ▸ vacct)
  have haw : addr acct ≠ addr wallet := fun h => hwa (inj h)
  have hnat : (mint = sweep.WSOL_MINT) ↔ w.mint = d.nativeMint := by
    rw [hmint, ← hwsol]; exact inj.eq_iff.symm
  have hdec : decide (mint = sweep.WSOL_MINT) = decide (w.mint = d.nativeMint) := by simp [hnat]
  obtain ⟨ea, el, ele⟩ := sweep_effect hda hwa hamt ops
  rw [hdec] at el ele
  have pm := ops.mint
  obtain ⟨il, it⟩ := inv acct vacct
  have hts : s.tokens w.mint (addr acct) = W.amt acct := by rw [hmint, it mint]; simp [hsm]
  have hpaid : sweepPaid d w = sweptLam W acct (decide (w.mint = d.nativeMint)) w.close amount.val := by
    unfold sweepPaid sweptLam
    cases hc : w.close
    · by_cases hn : w.mint = d.nativeMint <;> simp [hn, htok]
    · have := hrent hc
      simp only [↓reduceIte] at this ⊢
      omega
  have u := W.u64 acct
  have fr : ∀ k, k ≠ acct → k ≠ dst → k ≠ wallet →
      W'.lam k = W.lam k ∧ W'.amt k = W.amt k ∧ W'.mint k = W.mint k :=
    fun k h1 h2 h3 => ops.frame (sweepOps_keys h1 h2 h3)
  obtain ⟨o1, o2⟩ : DstOK s.lamports w.wallet (sweepPaid d w) ∧
      (¬ (w.close = true ∧ w.mint = d.nativeMint) → DstOK (s.tokens w.mint) w.ataOwner w.tokens) := by
    rcases he with rfl | ⟨kind, rfl⟩ <;> exact out
  have hp : (sweepPaid d w : Int) ≤ W.lam acct := by rw [hpaid]; exact_mod_cast ele
  have bal : Vault.balancesOK d s e := by
    refine sweep_balancesOK he ?_ (fun hc => ?_) (by rw [hacct, hts, hamt, htok]) (fun hc => ?_)
    · rw [hacct, hwal, funded_one _ haw]
      rw [hwal] at o1
      obtain ⟨d1, d2⟩ := o1
      refine ⟨by omega, by rw [il]; exact hp, d1, by rw [il]; omega, d2⟩
    · simp only [Bool.and_eq_true, beq_iff_eq] at hc
      refine ⟨?_, by rw [hacct, hown]; exact haw⟩
      rw [hacct, hown, funded_one _ haw]
      obtain ⟨d1, d2⟩ := o2 hc
      rw [hown] at d1 d2
      refine ⟨by rw [htok]; unfold Spec.max64; scalar_tac, by rw [hts, hamt, htok], d1, by rw [hts]; omega, d2⟩
    · rw [hacct, il, ← hrent hc]; split <;> simp
  refine ⟨bal, ?_, hpaid.trans (by rw [hdec]), fun k h1 h2 h3 => ⟨(fr k h1 h2 h3).1, (fr k h1 h2 h3).2.1⟩⟩
  intro k hk
  obtain ⟨pl, pt⟩ := inv k hk
  have hkw : k ≠ wallet := fun h => nwal (h ▸ hk)
  have hk2 : addr wallet ≠ addr k := fun h => hkw (inj h).symm
  rw [sweep_lamports_after he]
  refine ⟨?_, fun m => ?_⟩
  · simp only [Spec.applyMoves, Spec.net, List.map_cons, List.map_nil, List.sum_cons, List.sum_nil,
      hacct, hwal, beq_iff_eq, hk2, ↓reduceIte, add_zero, zero_sub, pl]
    by_cases hka : k = acct
    · subst hka; simp only [↓reduceIte, el]; omega
    · have hk1 : addr acct ≠ addr k := fun h => hka (inj h).symm
      simp [hk1, (fr k hka (fun h => ndst (h ▸ hk)) hkw).1]
  · rw [sweep_tokens_after he, pm]
    by_cases hka : k = acct
    · subst hka
      rw [hsm]
      have hz : (if mint = m then (W'.amt k : Int) else 0) = 0 := by split <;> simp [ea]
      rw [hz]
      by_cases hm : mint = m
      · subst hm
        split
        · simp [hmint, hacct]
        · simp [Spec.applyMoves, Spec.net, hacct, hown, haw.symm, pt, hsm, hamt, htok, hmint]
      · have hne : addr m ≠ addr mint := fun h => hm (inj h).symm
        split
        · simp [hmint, hne, pt, hsm, hm]
        · simp [hmint, hne.symm, pt, hsm, hm]
    · obtain ⟨ol, oa, om⟩ := fr k hka (fun h => ndst (h ▸ hk)) hkw
      have hk1 : addr acct ≠ addr k := fun h => hka (inj h).symm
      rw [oa]
      split
      · simp [hacct, hk1.symm, pt]
      · split
        · rename_i hx; rw [hx]; simp [Spec.applyMoves, Spec.net, hacct, hown, hk1, hk2, pt]
        · simp [pt]


/-! ## `sweep_sol` -/

/-- The calls `sweep_sol` makes for sleeve 0 (`ix/exit.rs`): the sleeve's
    lamports to the wallet if there are any, then the vault's lamports above
    its rent-exempt minimum, which the wrapper moves itself. -/
def sweepSolOps (held excess : Nat) (sleeve vault wallet : Bytes32) : List Op :=
  (if held = 0 then [] else [.system sleeve wallet held]) ++
    (if excess = 0 then [] else [.direct vault wallet excess])

/-- `sweep_sol`: with `held` the sleeve's lamports and `excess` the vault's
    above `d.vaultRent`, if the model's ledgers are the real balances on
    `VS` before and the moves behave as specified, the model's balance
    conditions hold (given `Outside`), its ledgers after are the real
    balances on `VS`, and the wallet gained exactly `held + excess`. -/
theorem sweep_sol_ledger {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {d : Vault.Deployment} (now : Int) {s : Vault.State} {W W' : Bal} {w : Spec.Address} {held excess : Nat}
    {sleeve vault wallet : Bytes32}
    (hsl : addr sleeve = d.sleeve) (hvt : addr vault = d.vault) (hw : w = addr wallet)
    (hheld : held = W.lam sleeve) (hex : excess = W.lam vault - d.vaultRent)
    (vsl : VS sleeve) (vvt : VS vault) (hsv : sleeve ≠ vault) (nwal : ¬ VS wallet)
    (inv : VaultLinked VS addr s W) (ops : Runs (sweepSolOps held excess sleeve vault wallet) W W')
    (out : Outside d s (.sweepSol w held excess)) :
    Vault.balancesOK d s (.sweepSol w held excess) ∧
      VaultLinked VS addr (Vault.after d now s (.sweepSol w held excess)) W' ∧
      (W'.lam wallet : Int) = W.lam wallet + held + excess := by
  have hsw : sleeve ≠ wallet := fun h => nwal (h ▸ vsl)
  have hvw : vault ≠ wallet := fun h => nwal (h ▸ vvt)
  have asw : addr sleeve ≠ addr wallet := fun h => hsw (inj h)
  have avw : addr vault ≠ addr wallet := fun h => hvw (inj h)
  have asv : addr sleeve ≠ addr vault := fun h => hsv (inj h)
  -- the real moves
  obtain ⟨W1, r1, r2⟩ := ops.append
  have e1 : ∀ k, (W1.lam k : Int) = W.lam k + moved sleeve wallet held k := by
    intro k
    by_cases h0 : held = 0
    · simp only [h0, ↓reduceIte] at r1; cases r1; simp [moved, h0]
    · simp only [h0, ↓reduceIte] at r1; exact (r1.single : SystemTransferSpec _ _ _ _ _).lam k
  have e2 : ∀ k, (W'.lam k : Int) = W1.lam k + moved vault wallet excess k := by
    intro k
    by_cases h0 : excess = 0
    · simp only [h0, ↓reduceIte] at r2; cases r2; simp [moved, h0]
    · simp only [h0, ↓reduceIte] at r2; exact (r2.single : SystemTransferSpec _ _ _ _ _).lam k
  have amt : ∀ k, W'.amt k = W.amt k ∧ W'.mint k = W.mint k := by
    intro k
    have a1 : W1.amt k = W.amt k ∧ W1.mint k = W.mint k := by
      by_cases h0 : held = 0
      · simp only [h0, ↓reduceIte] at r1; cases r1; exact ⟨rfl, rfl⟩
      · simp only [h0, ↓reduceIte] at r1
        have sp : SystemTransferSpec _ _ _ _ _ := r1.single
        exact ⟨by rw [sp.amt], by rw [sp.mint]⟩
    have a2 : W'.amt k = W1.amt k ∧ W'.mint k = W1.mint k := by
      by_cases h0 : excess = 0
      · simp only [h0, ↓reduceIte] at r2; cases r2; exact ⟨rfl, rfl⟩
      · simp only [h0, ↓reduceIte] at r2
        have sp : SystemTransferSpec _ _ _ _ _ := r2.single
        exact ⟨by rw [sp.amt], by rw [sp.mint]⟩
    exact ⟨a2.1.trans a1.1, a2.2.trans a1.2⟩
  obtain ⟨sl, -⟩ := inv sleeve vsl
  obtain ⟨vl, -⟩ := inv vault vvt
  have usl := W.u64 sleeve
  have uvt := W.u64 vault
  have uw := W'.u64 wallet
  have hwal : (W'.lam wallet : Int) = W.lam wallet + held + excess := by
    rw [e2, e1]; simp [moved, hsw.symm, hvw.symm]
  refine ⟨⟨?_, trivial, trivial, ?_, ?_⟩, ?_, hwal⟩
  · simp only [Vault.moves, Vault.funded, Spec.applyMoves, Spec.net, List.map_cons, List.map_nil,
      List.sum_cons, List.sum_nil, beq_iff_eq, ← hsl, ← hvt, hw, asw, asw.symm, avw, avw.symm, asv, asv.symm,
      ↓reduceIte, and_true]
    obtain ⟨d1, d2⟩ := out
    rw [hw] at d1 d2
    rw [sl, vl]
    and_intros <;> omega
  · show s.lamports d.sleeve = held
    rw [← hsl, sl, hheld]
  · show excess = (s.lamports d.vault).toNat - d.vaultRent
    rw [← hvt, vl, hex]; simp
  · intro k hk
    obtain ⟨pl, pt⟩ := inv k hk
    have hkw : k ≠ wallet := fun h => nwal (h ▸ hk)
    have akw : addr wallet ≠ addr k := fun h => hkw (inj h).symm
    refine ⟨?_, fun m => ?_⟩
    · show Spec.applyMoves s.lamports [⟨d.sleeve, w, held⟩, ⟨d.vault, w, excess⟩] (addr k) = W'.lam k
      rw [e2, e1]
      simp only [Spec.applyMoves, Spec.net, List.map_cons, List.map_nil, List.sum_cons, List.sum_nil,
        beq_iff_eq, ← hsl, ← hvt, hw, akw, ↓reduceIte, pl, moved, hkw, inj.eq_iff]
      by_cases h1 : sleeve = k <;> by_cases h2 : vault = k <;> simp [h1, h2, eq_comm] <;> omega
    · show s.tokens (addr m) (addr k) = _
      rw [(amt k).1, (amt k).2]; exact pt m

/-! ## `wrap_sol` and `sweep_in` -/

/-- The calls `wrap_sol` and `sweep_in` make (`ix/housekeeping.rs`,
    `ix/open.rs`): the source's lamports to the wrapped-SOL account if there
    are any, then `SyncNative` on it. -/
def wrapOps (held reserve : Nat) (src wsol : Bytes32) : List Op :=
  (if held = 0 then [] else [.system src wsol held]) ++ [.sync wsol reserve]

/-- `wrap_sol` (the sleeve's lamports) and `sweep_in` (the deposit
    address's): if the model's ledgers are the real balances on `VS`
    before, the wrapped-SOL account is synced (its lamports are its units
    plus its rent reserve: no SOL was sent to it directly), and the calls
    behave as specified, then the model's balance conditions hold and its
    ledgers after are the real balances on `VS`. -/
theorem wrap_ledger {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {d : Vault.Deployment} (hwsol : addr sweep.WSOL_MINT = d.nativeMint) (now : Int) {s : Vault.State}
    {W W' : Bal} {a b : Spec.Address} {held : Nat} {e : Vault.Event}
    (he : e = .wrap a b held ∨ e = .sweepIn a b held) {src wsol : Bytes32} {reserve : Nat}
    (ha : a = addr src) (hb : b = addr wsol) (hheld : held = W.lam src)
    (vsrc : VS src) (vw : VS wsol) (hne : src ≠ wsol) (hwm : W.mint wsol = sweep.WSOL_MINT)
    (hsync : W.lam wsol = W.amt wsol + reserve)
    (inv : VaultLinked VS addr s W) (ops : Runs (wrapOps held reserve src wsol) W W') :
    Vault.balancesOK d s e ∧ VaultLinked VS addr (Vault.after d now s e) W' := by
  have asw : addr src ≠ addr wsol := fun h => hne (inj h)
  obtain ⟨W1, r1, r2⟩ := ops.append
  have e1 : (∀ k, (W1.lam k : Int) = W.lam k + moved src wsol held k) ∧ W1.amt = W.amt ∧ W1.mint = W.mint := by
    by_cases h0 : held = 0
    · simp only [h0, ↓reduceIte] at r1; cases r1; simp [moved, h0]
    · simp only [h0, ↓reduceIte] at r1
      have sp : SystemTransferSpec _ _ _ _ _ := r1.single
      exact ⟨sp.lam, sp.amt, sp.mint⟩
  have sp : SyncNativeSpec wsol reserve W1 W' := r2.single
  obtain ⟨l1, a1, m1⟩ := e1
  obtain ⟨sl, -⟩ := inv src vsrc
  obtain ⟨wl, wt⟩ := inv wsol vw
  have hwt : s.tokens d.nativeMint (addr wsol) = W.amt wsol := by rw [← hwsol, wt]; simp [hwm]
  have u1 := W.u64 src
  have u2 := W'.u64 wsol
  have lw : (W'.lam wsol : Int) = W.lam wsol + held := by rw [sp.lam, l1]; simp [moved, hne.symm]
  have aw : (W'.amt wsol : Int) = W.amt wsol + held := by
    rw [sp.amt wsol]; simp only [↓reduceIte]
    have := l1 wsol; simp [moved, hne.symm] at this; omega
  have bal : Vault.funded s.lamports [⟨a, b, held⟩] ∧ 0 ≤ s.tokens d.nativeMint b ∧
      s.tokens d.nativeMint b + held ≤ Spec.max64 ∧ s.lamports a = held := by
    rw [ha, hb, funded_one _ asw, hwt, sl, wl]
    refine ⟨⟨by omega, by omega, by omega, by omega, by omega⟩, by omega, by omega, by rw [hheld]⟩
  refine ⟨?_, ?_⟩
  · rcases he with rfl | rfl <;> exact ⟨bal.1, trivial, ⟨bal.2.1, bal.2.2.1⟩, bal.2.2.2⟩
  · intro k hk
    obtain ⟨pl, pt⟩ := inv k hk
    have lam : (Vault.after d now s e).lamports (addr k) = W'.lam k := by
      have : (Vault.after d now s e).lamports = Spec.applyMoves s.lamports [⟨a, b, held⟩] := by
        rcases he with rfl | rfl <;> rfl
      rw [this, ha, hb, sp.lam]
      exact lam_after_move inj (.inl rfl) hk pl (l1 k)
    have tok : ∀ m x, (Vault.after d now s e).tokens m x =
        s.tokens m x + (if m = d.nativeMint ∧ x = b then (held : Int) else 0) := by
      intro m x; rcases he with rfl | rfl <;> rfl
    refine ⟨lam, fun m => ?_⟩
    rw [tok, sp.mint, m1, pt m, hb]
    by_cases hkw : k = wsol
    · subst hkw
      rw [sp.amt k]
      simp only [↓reduceIte, hwm, and_true]
      by_cases hm : sweep.WSOL_MINT = m
      · subst hm
        simp only [hwsol, ↓reduceIte]
        have := l1 k; simp [moved, hne.symm] at this; omega
      · have : addr m ≠ d.nativeMint := fun h => hm (inj (hwsol.trans h.symm))
        simp [hm, this]
    · have akw : addr k ≠ addr wsol := fun h => hkw (inj h)
      rw [sp.amt k]
      simp [hkw, akw, a1]

end Proofs
