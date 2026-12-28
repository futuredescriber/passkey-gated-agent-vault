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

The link is split: `VaultLinked VS` holds for a set of accounts `VS` the
model tracks exactly (the vault's own accounts), and the accounts a payout
reaches (the wallet, its token accounts, the executor's token account) are
outside `VS`, whose model entries are not linked; for those, the
per-instruction theorems state the real change next to the model's.
Between instructions, the accounts of `VS` change only by deposits
(`DepositSpec`), each one a model `deposit` event (`deposit_ledger`).
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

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

/-! ## The two wrapped-SOL mints -/

/-- Token-2022's own native mint (`9pan9…`), as its 32 bytes. The program
    has no such constant: it treats this mint as an ordinary token, and only
    the token program moves lamports with its units. -/
def wsol2022 : Bytes32 := Array.make 32#usize [
  131#u8, 13#u8, 252#u8, 159#u8, 222#u8, 95#u8, 230#u8, 184#u8, 170#u8, 124#u8, 4#u8, 164#u8, 118#u8, 233#u8,
  30#u8, 138#u8, 198#u8, 187#u8, 38#u8, 74#u8, 173#u8, 144#u8, 250#u8, 25#u8, 201#u8, 223#u8, 73#u8, 216#u8,
  92#u8, 62#u8, 91#u8, 94#u8]

/-- The mints whose units are backed by lamports: wrapped SOL under each
    token program. The model's `isNative`. -/
def isNativeKey (mint : Bytes32) : Bool := decide (mint = sweep.WSOL_MINT ∨ mint = wsol2022)

/-- `addr` maps the two wrapped-SOL mints to the model's. -/
structure NativeKeys (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) : Prop where
  wsol : addr sweep.WSOL_MINT = d.nativeMint
  wsol2022 : addr wsol2022 = d.nativeMint2022

theorem NativeKeys.iff {addr : Bytes32 → Spec.Address} {d : Vault.Deployment} (h : NativeKeys addr d)
    (inj : Function.Injective addr) {mint : Bytes32} :
    isNativeKey mint = true ↔ Vault.isNative d (addr mint) := by
  unfold isNativeKey Vault.isNative
  rw [← h.wsol, ← h.wsol2022, inj.eq_iff, inj.eq_iff, decide_eq_true_eq]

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

/-- The units the token program withholds at the destination of a transfer
    of `n`: none for wrapped SOL (`native`), else the mint's transfer fee
    in effect (`fee`, Token-2022's `TransferFeeConfig`; the default, no fee,
    for every other mint). Never more than `n` (`withheldBy_le`). -/
def withheldBy (native : Bool) (fee : Vault.TransferFee) (n : Nat) : Nat :=
  if native then 0 else fee.on n

theorem withheldBy_le (native : Bool) (fee : Vault.TransferFee) (n : Nat) : withheldBy native fee n ≤ n := by
  unfold withheldBy; split
  · exact Nat.zero_le n
  · exact Vault.TransferFee.on_le fee n

/-- Token `TransferChecked` (12) of `n` units from token account `src` to
    `dst`, for a mint whose transfer fee in effect is `fee`: `src` held
    `n`, and `n` units left it; `dst` received them less the fee
    (`withheldBy`: Token-2022 keeps the fee in the destination account,
    outside its `amount`); for wrapped SOL (`native`, no fee) the same
    lamports moved with them; nothing else changes. -/
structure TokenTransferSpec (native : Bool) (fee : Vault.TransferFee) (src dst : Bytes32) (n : Nat)
    (W W' : Bal) : Prop where
  funded : n ≤ W.amt src
  amt : ∀ k, (W'.amt k : Int) = W.amt k + moved src dst n k -
    (if k = dst then (withheldBy native fee n : Int) else 0)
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
  | token (native : Bool) (fee : Vault.TransferFee) (src dst : Bytes32) (n : Nat)
  | close (native : Bool) (acct dst : Bytes32)
  | sync (acct : Bytes32) (reserve : Nat)
  | direct (src dst : Bytes32) (n : Nat)

/-- The specification each call is assumed to meet. -/
def Op.Spec : Op → Bal → Bal → Prop
  | .system s d n => SystemTransferSpec s d n
  | .token nat f s d n => TokenTransferSpec nat f s d n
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

/-- Units after moving `n` from `src` to `dst`, which keeps `w` of them. -/
def moveNatFee (f : Bytes32 → Nat) (src dst : Bytes32) (n w : Nat) (k : Bytes32) : Nat :=
  (f k + (if k = dst then n - w else 0)) - (if k = src then n else 0)

theorem moveNatFee_int (f : Bytes32 → Nat) (src dst : Bytes32) (n w : Nat) (h : n ≤ f src) (hw : w ≤ n)
    (k : Bytes32) :
    (moveNatFee f src dst n w k : Int) = f k + moved src dst n k - (if k = dst then (w : Int) else 0) := by
  unfold moveNatFee moved
  split_ifs <;> subst_vars <;> omega

/-- The preconditions under which each call succeeds. -/
def Op.Pre : Op → Bal → Prop
  | .system s d n, W | .direct s d n, W => n ≤ W.lam s ∧ (s ≠ d → W.lam d + n ≤ Spec.max64)
  | .token nat _ s d n, W => n ≤ W.amt s ∧ (s ≠ d → W.amt d + n ≤ Spec.max64) ∧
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

private theorem moveNatFee_le (f : Bytes32 → Nat) (src dst : Bytes32) (n w : Nat) (hf : ∀ k, f k ≤ Spec.max64)
    (hd : src ≠ dst → f dst + n ≤ Spec.max64) (k : Bytes32) : moveNatFee f src dst n w k ≤ Spec.max64 := by
  unfold moveNatFee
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
  | .token nat f s d n, h =>
    ⟨if nat = true then moveNat W.lam s d n else W.lam, moveNatFee W.amt s d n (withheldBy nat f n), W.mint,
      fun k => ⟨token_lam_le W nat s d n h.2.2 k, moveNatFee_le W.amt s d n _ (fun j => (W.u64 j).2) h.2.1 k⟩⟩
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
  | .token nat f s d n, h =>
    refine ⟨h.1, moveNatFee_int W.amt s d n _ h.1 (withheldBy_le nat f n), fun k => ?_, rfl⟩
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
    ∃ W W', TokenTransferSpec false {} a b 5 W W' ∧ W'.amt b = W.amt b + 5 := by
  let W : Bal := ⟨fun _ => 10, fun _ => 10, fun _ => a, fun _ => by unfold Spec.max64; omega⟩
  have h : (Op.token false {} a b 5).Pre W := by
    refine ⟨Nat.le_succ_of_le (by omega), fun _ => by unfold Spec.max64; show 10 + 5 ≤ _; omega, fun h => by cases h⟩
  refine ⟨W, (Op.token false {} a b 5).apply W h, (Op.token false {} a b 5).apply_spec W h, ?_⟩
  simp [Op.apply, moveNatFee, withheldBy, Vault.TransferFee.on, W, hab.symm]

/-- With a transfer fee of 100 basis points (at most 1,000 units), a
    500-unit transfer takes 500 from its source and credits 495. -/
theorem token_fee_example (a b : Bytes32) (hab : a ≠ b) :
    ∃ W W', TokenTransferSpec false ⟨100, 1000⟩ a b 500 W W' ∧
      W'.amt b = W.amt b + 495 ∧ W'.amt a + 500 = W.amt a := by
  let W : Bal := ⟨fun _ => 1000, fun _ => 1000, fun _ => a, fun _ => by unfold Spec.max64; omega⟩
  have h : (Op.token false ⟨100, 1000⟩ a b 500).Pre W := by
    refine ⟨by show 500 ≤ 1000; omega, fun _ => by unfold Spec.max64; show 1000 + 500 ≤ _; omega,
      fun h => by cases h⟩
  refine ⟨W, _, (Op.token false ⟨100, 1000⟩ a b 500).apply_spec W h, ?_, ?_⟩ <;>
    simp [Op.apply, moveNatFee, withheldBy, Vault.TransferFee.on, W, hab, hab.symm]

/-! ## The link -/

/-- On the accounts in `VS`, the model's ledgers are the real balances:
    the lamports, and for each mint the account's units if it is a token
    account of that mint, else none. -/
def VaultLinked (VS : Bytes32 → Prop) (addr : Bytes32 → Spec.Address) (s : Vault.State) (W : Bal) : Prop :=
  ∀ k, VS k → s.lamports (addr k) = W.lam k ∧
    ∀ m, s.tokens (addr m) (addr k) = if W.mint k = m then (W.amt k : Int) else 0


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

/-- `tok_after_move` for a transfer that keeps a fee at its destination
    outside `VS`: the fee changes no account of `VS`. -/
theorem tok_after_move_fee {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {tokens : Spec.Address → Spec.Ledger} {W W' : Bal} {src dst mint : Bytes32} {n f f' : Nat}
    (hnd : ¬ VS dst) (hmint : W.mint src = mint) {k : Bytes32} (hk : VS k)
    (pre : ∀ m, tokens (addr m) (addr k) = if W.mint k = m then (W.amt k : Int) else 0)
    (post : (W'.amt k : Int) = W.amt k + moved src dst n k - (if k = dst then (f' : Int) else 0))
    (pm : W'.mint = W.mint) (m : Bytes32) :
    (if addr mint = addr m then Spec.applyMoves (tokens (addr mint)) [⟨addr src, addr dst, n⟩] (addr k) -
        (if addr k = addr dst then (f : Int) else 0)
      else tokens (addr m) (addr k)) = if W'.mint k = m then (W'.amt k : Int) else 0 := by
  have kd : k ≠ dst := fun h => hnd (h ▸ hk)
  have akd : addr k ≠ addr dst := fun h => kd (inj h)
  simp only [kd, akd, ↓reduceIte, sub_zero] at post ⊢
  exact tok_after_move inj (.inl rfl) hnd hmint hk pre post pm m

/-! ## Deposits

Between two instructions, anyone outside the program can credit the
vault's accounts: send lamports to any account (a System transfer), send
or mint units to a token account, call `SyncNative` on a wrapped-SOL
account after sending it SOL, or create a token account at an address with
no data. None of these needs the program's signature. Debiting an account
of the vault does: the vault account is the program's, the deposit
address and the sleeve are addresses only the program signs for, and the
sleeves' associated token accounts have no delegate or close authority (the
program sets none, and checks them for it). For any other token account that
someone hands to the vault, this is assumed. `DepositSpec` names
this assumption, one account at a time; `deposit_ledger` shows each is a
model `deposit` event. One debit from outside is not covered: a
Token-2022 mint's permanent delegate (extension 12) can transfer or burn
units from any account of its mint. `read_mint` refuses that extension
for every listed mint, but `withdraw`, `sweep` and `sweep_stray` read
their mint with `read_mint_base`, which does not check extensions. -/

/-- Something outside the program credited account `k` of `VS` (a named
    assumption): its lamports and units did not decrease, its mint is the
    same unless it held no units (an account created at an address with
    none), and no other account of `VS` changed. -/
structure DepositSpec (VS : Bytes32 → Prop) (k : Bytes32) (W W' : Bal) : Prop where
  lam : W.lam k ≤ W'.lam k
  amt : W.amt k ≤ W'.amt k
  mint : W'.mint k = W.mint k ∨ W.amt k = 0
  others : ∀ j, VS j → j ≠ k → W'.lam j = W.lam j ∧ W'.amt j = W.amt j ∧ W'.mint j = W.mint j

/-- The model's event for a deposit into `k` from `src`. -/
def depositOf (addr : Bytes32 → Spec.Address) (src k : Bytes32) (W W' : Bal) : Vault.Event :=
  .deposit (addr src) (addr k) (W'.lam k - W.lam k) (addr (W'.mint k)) (W'.amt k - W.amt k)

/-- A deposit into an account of `VS` from an account outside it: if the
    model's ledgers are the real balances on `VS` before, the model's
    balance conditions for its `deposit` event hold, and its ledgers after
    it are the real balances on `VS` after. -/
theorem deposit_ledger {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {d : Vault.Deployment} (now : Int) {s : Vault.State} {W W' : Bal} {src k : Bytes32}
    (hk : VS k) (nsrc : ¬ VS src) (inv : VaultLinked VS addr s W) (dep : DepositSpec VS k W W') :
    Vault.balancesOK d s (depositOf addr src k W W') ∧
      VaultLinked VS addr (Vault.after d now s (depositOf addr src k W W')) W' := by
  obtain ⟨kl, kt⟩ := inv k hk
  have u := W'.u64 k
  have dl := dep.lam
  have da := dep.amt
  have hsk : src ≠ k := fun h => nsrc (h ▸ hk)
  have cl : ((W'.lam k - W.lam k : Nat) : Int) = (W'.lam k : Int) - W.lam k := Nat.cast_sub dl
  have ca : ((W'.amt k - W.amt k : Nat) : Int) = (W'.amt k : Int) - W.amt k := Nat.cast_sub da
  have htm : s.tokens (addr (W'.mint k)) (addr k) = W.amt k := by
    rw [kt]
    rcases dep.mint with hm | h0
    · simp [hm]
    · split <;> simp [h0]
  refine ⟨⟨⟨by rw [kl]; omega, by rw [kl, cl]; omega⟩, trivial, trivial, by rw [htm]; omega,
    by rw [htm, ca]; omega⟩, ?_⟩
  intro j hj
  obtain ⟨pl, pt⟩ := inv j hj
  have hsj : src ≠ j := fun h => nsrc (h ▸ hj)
  refine ⟨?_, fun m => ?_⟩
  · show Spec.applyMoves s.lamports [⟨addr src, addr k, W'.lam k - W.lam k⟩] (addr j) = W'.lam j
    refine lam_after_move inj (.inl rfl) hj pl ?_
    by_cases hjk : j = k
    · subst hjk; simp only [moved, ↓reduceIte, hsj.symm, cl]; omega
    · simp only [moved, hjk, hsj.symm, ↓reduceIte, sub_self, add_zero]
      exact_mod_cast (dep.others j hj hjk).1
  · show s.tokens (addr m) (addr j) + (if addr m = addr (W'.mint k) ∧ addr j = addr k then
        ((W'.amt k - W.amt k : Nat) : Int) else 0) = _
    simp only [inj.eq_iff]
    by_cases hjk : j = k
    · subst hjk
      rw [pt m, ca]
      by_cases h1 : W'.mint j = m
      · rw [ite_eq_left (⟨h1.symm, rfl⟩ : m = W'.mint j ∧ j = j), ite_eq_left h1]
        by_cases h2 : W.mint j = m
        · rw [ite_eq_left h2]; omega
        · rw [ite_eq_right h2]
          have h0 : W.amt j = 0 := dep.mint.resolve_left (fun h => h2 (h.symm.trans h1))
          rw [h0]; simp
      · rw [ite_eq_right (fun h : m = W'.mint j ∧ j = j => h1 h.1.symm), ite_eq_right h1]
        by_cases h2 : W.mint j = m
        · rw [ite_eq_left h2]
          have h0 : W.amt j = 0 := dep.mint.resolve_left (fun h => h1 (h.trans h2))
          rw [h0]; simp
        · rw [ite_eq_right h2]; simp
    · obtain ⟨ol, oa, om⟩ := dep.others j hj hjk
      simp [hjk, pt m, oa, om]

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

/-- The lamports a sweep takes from the account in the model. -/
def sweepPaid (d : Vault.Deployment) (w : Vault.Sweep) : Nat :=
  (if Vault.isNative d w.mint then w.tokens else 0) + (if w.close then w.rent else 0)

/-- The accounts a sweep's lamports reach (`Vault.sweepMoves`) can take them:
    the wallet for an unwrap, else the destination token account and then the
    wallet. -/
def SweepPayOK (d : Vault.Deployment) (l : Spec.Ledger) (w : Vault.Sweep) : Prop :=
  if w.close && w.mint == d.nativeMint then DstOK l w.wallet (w.tokens + w.rent)
  else DstOK l w.dest (if Vault.isNative d w.mint then w.tokens else 0) ∧
    DstOK (Spec.applyMoves l [⟨w.tokenAccount, w.dest, if Vault.isNative d w.mint then w.tokens else 0⟩])
      w.wallet (if w.close then w.rent else 0)

/-- The model's conditions at the addresses outside the vault. -/
def Outside (d : Vault.Deployment) (s : Vault.State) : Vault.Event → Prop
  | .withdraw w payee _ => DstOK (s.tokens w.mint) payee.account w.amount ∧
      (Vault.isNative d w.mint → DstOK s.lamports payee.account w.amount)
  | .beginSwap _ p _ _ payee => DstOK (s.tokens p.input) payee.account p.amount ∧
      (Vault.isNative d p.input → DstOK s.lamports payee.account p.amount)
  | .finishSwap p _ route n => SrcOK (s.tokens p.output) route n ∧
      (Vault.isNative d p.output → SrcOK s.lamports route n)
  | .sweep w | .stray _ w => SweepPayOK d s.lamports w ∧
      (¬ (w.close = true ∧ w.mint = d.nativeMint) → DstOK (s.tokens w.mint) w.dest w.tokens)
  | .sweepSol w held excess _ => DstOK s.lamports w (held + excess)
  | _ => True

/-! ## `withdraw` -/

/-- `withdraw`: the wrapper transfers the payout's amount of the mint from
    the treasury account `src` to the destination token account `dst`
    (the model's `payee.account`), with the mint's transfer fee `payee.fee`. If
    the model's ledgers are the real balances on `VS` before, and the
    transfer behaves as `TokenTransferSpec` says, then the model's balance
    conditions hold (given `Outside`), its ledgers after the step are the
    real balances on `VS`, and the destination account gained the amount
    less the fee withheld (and, for wrapped SOL, the lamports), as the
    model credits it. -/
theorem withdraw_ledger {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {d : Vault.Deployment} (hnk : NativeKeys addr d) (now : Int) {s : Vault.State}
    {W W' : Bal} {w : Vault.Withdrawal} {payee : Vault.Payee} {t : Vault.Ticket}
    {src dst mint : Bytes32}
    (hsrc : addr src = Vault.treasury d w.mint) (hmint : w.mint = addr mint) (hdst : payee.account = addr dst)
    (hamt : w.amount ≤ Spec.max64)
    (vsrc : VS src) (ndst : ¬ VS dst) (hsm : W.mint src = mint)
    (inv : VaultLinked VS addr s W)
    (ops : Runs [.token (isNativeKey mint) payee.fee src dst w.amount] W W')
    (out : Outside d s (.withdraw w payee t)) :
    Vault.balancesOK d s (.withdraw w payee t) ∧
      VaultLinked VS addr (Vault.after d now s (.withdraw w payee t)) W' ∧
      (W'.amt dst : Int) = W.amt dst + w.amount - Vault.charge d w.mint payee.fee w.amount ∧
      (W'.lam dst : Int) = W.lam dst + (if Vault.isNative d w.mint then w.amount else 0) := by
  have sp : TokenTransferSpec _ _ src dst w.amount W W' := ops.single
  have hsd : src ≠ dst := fun h => ndst (h ▸ vsrc)
  have hsw : addr src ≠ addr dst := fun h => hsd (inj h)
  have hnat : isNativeKey mint = true ↔ Vault.isNative d w.mint := by
    rw [hmint]; exact hnk.iff inj
  have hfee : withheldBy (isNativeKey mint) payee.fee w.amount = Vault.charge d w.mint payee.fee w.amount := by
    unfold withheldBy Vault.charge; by_cases hn : Vault.isNative d w.mint <;> simp [hn, hnat]
  obtain ⟨il, it⟩ := inv src vsrc
  have hts : s.tokens w.mint (addr src) = W.amt src := by rw [hmint, it mint]; simp [hsm]
  have hdst_amt : (W'.amt dst : Int) = W.amt dst + w.amount - Vault.charge d w.mint payee.fee w.amount := by
    rw [sp.amt dst, hfee]; simp [moved, hsd.symm]
  have hdst_lam : (W'.lam dst : Int) = W.lam dst + (if Vault.isNative d w.mint then w.amount else 0) := by
    rw [sp.lam dst]; by_cases hn : Vault.isNative d w.mint <;> simp [moved, hsd.symm, hn, hnat]
  have hsrc_amt := sp.amt src
  have hsrc_lam := sp.lam src
  simp only [moved, hsd, ↓reduceIte] at hsrc_amt hsrc_lam
  have u := W.u64 src
  have u' := W'.u64 src
  obtain ⟨o1, o2⟩ := out
  rw [hdst] at o1 o2
  refine ⟨⟨?_, ?_, trivial, trivial⟩, ?_, hdst_amt, hdst_lam⟩
  · -- lamports: wrapped SOL moves from the wrapped-SOL account
    simp only [Vault.moves]
    split
    · rename_i hn
      rw [← hsrc, hdst, funded_one _ hsw]
      have hl : (W'.lam src : Int) = W.lam src - w.amount := by
        rw [hsrc_lam]; simp [hnat.mpr hn]; omega
      obtain ⟨d1, d2⟩ := o2 hn
      refine ⟨hamt, ?_, d1, ?_, d2⟩ <;> rw [il] <;> omega
    · trivial
  · -- units: from the treasury account to the destination account
    simp only [Vault.tokenTransfer]
    rw [← hsrc, hdst, funded_one _ hsw]
    obtain ⟨d1, d2⟩ := o1
    refine ⟨⟨hamt, ?_, d1, ?_, d2⟩, hsw⟩
    · rw [hts]; have := sp.funded; omega
    · rw [hts]; omega
  · intro k hk
    obtain ⟨pl, pt⟩ := inv k hk
    refine ⟨?_, fun m => ?_⟩
    · simp only [Vault.after, Vault.moves]
      split
      · rename_i hn
        rw [← hsrc, hdst]
        refine lam_after_move inj (.inl rfl) hk pl ?_
        rw [sp.lam k]; simp [hnat.mpr hn]
      · rename_i hn
        rw [Spec.applyMoves, pl]
        have := sp.lam k
        simp only [show isNativeKey mint = false from Bool.eq_false_iff.mpr fun h => hn (hnat.mp h)] at this
        simp [Spec.net, this]
    · simp only [Vault.after, Vault.tokenAfter, Vault.tokenTransfer]
      rw [← hsrc, hdst, hmint, ite_apply]
      exact tok_after_move_fee inj ndst hsm hk pt (sp.amt k) sp.mint m


/-! ## `execute_move` -/

/-- `execute_move`: the wrapper transfers the proposal's amount of its
    input mint (a reserve asset) from the source sleeve's account `src` to
    the destination sleeve's account `dst`, both accounts of the vault (in
    `VS`), with no transfer fee (`{}`: the model withholds nothing on a
    move). If the model's ledgers are the real balances on `VS` before, and
    the transfer behaves as `TokenTransferSpec` says, then the model's
    balance conditions hold and its ledgers after the step are the real
    balances on `VS`. -/
theorem move_ledger {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {d : Vault.Deployment} (hnk : NativeKeys addr d) (now : Int) {s : Vault.State}
    {W W' : Bal} {p : Vault.Proposal} {src dst mint : Bytes32}
    (hsrc : addr src = Vault.holding d p.sleeve p.input) (hdst : addr dst = Vault.holding d p.toSleeve p.input)
    (hmint : p.input = addr mint) (hamt : p.amount ≤ Spec.max64)
    (vsrc : VS src) (vdst : VS dst) (hsd : src ≠ dst) (hsm : W.mint src = mint) (hdm : W.mint dst = mint)
    (inv : VaultLinked VS addr s W)
    (ops : Runs [.token (isNativeKey mint) {} src dst p.amount] W W') :
    Vault.balancesOK d s (.executeMove p) ∧ VaultLinked VS addr (Vault.after d now s (.executeMove p)) W' := by
  have sp : TokenTransferSpec _ _ src dst p.amount W W' := ops.single
  have hsw : addr src ≠ addr dst := fun h => hsd (inj h)
  have hnat : isNativeKey mint = true ↔ Vault.isNative d p.input := by
    rw [hmint]; exact hnk.iff inj
  have hw0 : withheldBy (isNativeKey mint) {} p.amount = 0 := by
    simp [withheldBy, Vault.TransferFee.on]
  have hamt' : ∀ k, (W'.amt k : Int) = W.amt k + moved src dst p.amount k := fun k => by
    rw [sp.amt k, hw0]; simp
  obtain ⟨ls, ts⟩ := inv src vsrc
  obtain ⟨ld, td⟩ := inv dst vdst
  have hts : s.tokens p.input (addr src) = W.amt src := by rw [hmint, ts mint]; simp [hsm]
  have htd : s.tokens p.input (addr dst) = W.amt dst := by rw [hmint, td mint]; simp [hdm]
  have as' := hamt' src
  have ad' := hamt' dst
  simp only [moved, hsd, hsd.symm, ↓reduceIte] at as' ad'
  have u := W.u64 src
  have ud := W.u64 dst
  have u' := W'.u64 src
  have ud' := W'.u64 dst
  have hfund := sp.funded
  refine ⟨⟨?_, ?_, trivial, trivial⟩, ?_⟩
  · -- lamports: wrapped SOL moves with its units between the wrapped-SOL accounts
    simp only [Vault.moves]
    split
    · rename_i hn
      rw [← hsrc, ← hdst, funded_one _ hsw]
      have hl := sp.lam src
      have hl' := sp.lam dst
      simp only [moved, hsd, hsd.symm, ↓reduceIte, hnat.mpr hn] at hl hl'
      have v1 := (W'.u64 src).1
      have v2 := (W'.u64 dst).1
      refine ⟨hamt, ?_, ?_, ?_, ?_⟩
      · rw [ls]; omega
      · rw [ld]; omega
      · rw [ls]; omega
      · rw [ld]; omega
    · trivial
  · -- units: from the source sleeve's account to the destination sleeve's
    simp only [Vault.tokenTransfer]
    rw [← hsrc, ← hdst, funded_one _ hsw]
    refine ⟨⟨hamt, ?_, ?_, ?_, ?_⟩, hsw⟩
    · rw [hts]; omega
    · rw [htd]; omega
    · rw [hts]; omega
    · rw [htd]; omega
  · intro k hk
    obtain ⟨pl, pt⟩ := inv k hk
    refine ⟨?_, fun m => ?_⟩
    · simp only [Vault.after, Vault.moves]
      split
      · rename_i hn
        rw [← hsrc, ← hdst]
        refine lam_after_move inj (.inl rfl) hk pl ?_
        rw [sp.lam k]; simp [hnat.mpr hn]
      · rename_i hn
        rw [Spec.applyMoves, pl]
        have := sp.lam k
        simp only [show isNativeKey mint = false from Bool.eq_false_iff.mpr fun h => hn (hnat.mp h)] at this
        simp [Spec.net, this]
    · simp only [Vault.after, Vault.tokenAfter, Vault.tokenTransfer, Vault.withheld]
      rw [← hsrc, ← hdst, hmint, sp.mint]
      have hk' := hamt' k
      by_cases hm : mint = m
      · subst hm
        simp only [↓reduceIte, Spec.applyMoves, net_link inj (.inl rfl) hk, pt, Nat.cast_zero, ite_self,
          sub_zero]
        by_cases hks : k = src
        · subst hks; simp only [hsm, ↓reduceIte]; omega
        · by_cases hkd : k = dst
          · subst hkd; simp only [hdm, ↓reduceIte]; omega
          · simp only [moved, hks, hkd, ↓reduceIte, sub_self, add_zero] at hk' ⊢
            split <;> omega
      · have hne : addr mint ≠ addr m := fun h => hm (inj h)
        simp only [hne, ↓reduceIte, pt]
        by_cases hks : k = src
        · subst hks; simp [hsm, hm]
        · by_cases hkd : k = dst
          · subst hkd; simp [hdm, hm]
          · simp only [moved, hks, hkd, ↓reduceIte, sub_self, add_zero] at hk'
            split <;> omega

/-! ## `begin_swap` -/

/-- `begin_swap`: the wrapper transfers the proposal's amount of the input
    mint from the sleeve's input account `sin` to the executor's token
    account `ein` (the model's `payee.account`). As `withdraw_ledger`. -/
theorem begin_ledger {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {d : Vault.Deployment} (hnk : NativeKeys addr d) (now : Int) {s : Vault.State}
    {W W' : Bal} {signer : Spec.Address} {p : Vault.Proposal} {a : Vault.SwapAccounts}
    {following : Option (Nat × Vault.SwapAccounts)} {payee : Vault.Payee}
    {sin sout ein imint omint : Bytes32}
    (hin : a.input = addr sin) (hout : a.output = addr sout) (hmint : p.input = addr imint)
    (hpo : p.output = addr omint)
    (hto : payee.account = addr ein) (hamt : p.amount ≤ Spec.max64)
    (vin : VS sin) (vout : VS sout) (nein : ¬ VS ein) (hsm : W.mint sin = imint)
    (inv : VaultLinked VS addr s W)
    (ops : Runs [.token (isNativeKey imint) payee.fee sin ein p.amount] W W')
    (out : Outside d s (.beginSwap signer p a following payee)) :
    Vault.balancesOK d s (.beginSwap signer p a following payee) ∧
      VaultLinked VS addr (Vault.after d now s (.beginSwap signer p a following payee)) W' ∧
      (W'.amt ein : Int) = W.amt ein + p.amount - Vault.charge d p.input payee.fee p.amount ∧
      (W'.lam ein : Int) = W.lam ein + (if Vault.isNative d p.input then p.amount else 0) := by
  have sp : TokenTransferSpec _ _ sin ein p.amount W W' := ops.single
  have hsd : sin ≠ ein := fun h => nein (h ▸ vin)
  have hsw : addr sin ≠ addr ein := fun h => hsd (inj h)
  have hnat : isNativeKey imint = true ↔ Vault.isNative d p.input := by
    rw [hmint]; exact hnk.iff inj
  have hfee : withheldBy (isNativeKey imint) payee.fee p.amount = Vault.charge d p.input payee.fee p.amount := by
    unfold withheldBy Vault.charge; by_cases hn : Vault.isNative d p.input <;> simp [hn, hnat]
  obtain ⟨il, it⟩ := inv sin vin
  have hts : s.tokens p.input (addr sin) = W.amt sin := by rw [hmint, it imint]; simp [hsm]
  have hdst_amt : (W'.amt ein : Int) = W.amt ein + p.amount - Vault.charge d p.input payee.fee p.amount := by
    rw [sp.amt ein, hfee]; simp [moved, hsd.symm]
  have hdst_lam : (W'.lam ein : Int) = W.lam ein + (if Vault.isNative d p.input then p.amount else 0) := by
    rw [sp.lam ein]; by_cases hn : Vault.isNative d p.input <;> simp [moved, hsd.symm, hn, hnat]
  have hsrc_amt := sp.amt sin
  have hsrc_lam := sp.lam sin
  simp only [moved, hsd, ↓reduceIte] at hsrc_amt hsrc_lam
  have u := W.u64 sin
  have u' := W'.u64 sin
  obtain ⟨o1, o2⟩ := out
  rw [hto] at o1 o2
  refine ⟨⟨?_, ?_, trivial, ?_⟩, ?_, hdst_amt, hdst_lam⟩
  · simp only [Vault.moves]
    split
    · rename_i hn
      rw [hin, hto, funded_one _ hsw]
      have hl : (W'.lam sin : Int) = W.lam sin - p.amount := by
        rw [hsrc_lam]; simp [hnat.mpr hn]; omega
      obtain ⟨d1, d2⟩ := o2 hn
      refine ⟨hamt, ?_, d1, ?_, d2⟩ <;> rw [il] <;> omega
    · trivial
  · simp only [Vault.tokenTransfer]
    rw [hin, hto, funded_one _ hsw]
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
    refine ⟨?_, fun m => ?_⟩
    · simp only [Vault.after, Vault.moves]
      split
      · rename_i hn
        rw [hin, hto]
        refine lam_after_move inj (.inl rfl) hk pl ?_
        rw [sp.lam k]; simp [hnat.mpr hn]
      · rename_i hn
        rw [Spec.applyMoves, pl]
        have := sp.lam k
        simp only [show isNativeKey imint = false from Bool.eq_false_iff.mpr fun h => hn (hnat.mp h)] at this
        simp [Spec.net, this]
    · simp only [Vault.after, Vault.tokenAfter, Vault.tokenTransfer]
      rw [hin, hto, hmint, ite_apply]
      exact tok_after_move_fee inj nein hsm hk pt (sp.amt k) sp.mint m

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
    {d : Vault.Deployment} (hnk : NativeKeys addr d) (now : Int) {s : Vault.State}
    {W W' : Bal} {p : Vault.Proposal} {a : Vault.SwapAccounts} {route : Spec.Address} {n : Nat}
    {sout omint : Bytes32}
    (hout : a.output = addr sout) (hmint : p.output = addr omint)
    (vout : VS sout) (hroute : ∀ k, VS k → addr k ≠ route) (hsm : W.mint sout = omint)
    (inv : VaultLinked VS addr s W)
    (rt : RouteSpec VS (isNativeKey omint) sout n W W')
    (out : Outside d s (.finishSwap p a route n)) :
    Vault.balancesOK d s (.finishSwap p a route n) ∧
      VaultLinked VS addr (Vault.after d now s (.finishSwap p a route n)) W' := by
  have hnat : isNativeKey omint = true ↔ Vault.isNative d p.output := by
    rw [hmint]; exact hnk.iff inj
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
      simp only [hnat.mpr hn, ↓reduceIte] at rl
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
          simp only [hnat.mpr hn, ↓reduceIte] at rl
          simp [Spec.applyMoves, Spec.net, hout, hro, pl, rl]
        · rename_i hn
          simp only [show isNativeKey omint = false from Bool.eq_false_iff.mpr fun h => hn (hnat.mp h),
            Bool.false_eq_true, ↓reduceIte, add_zero] at rl
          simp [Spec.applyMoves, Spec.net, pl, rl]
      · simp only [Vault.after, Vault.tokenAfter, Vault.tokenTransfer]
        rw [hmint, ite_apply, rt.mint, hsm]
        by_cases hm : omint = m
        · subst hm
          simp [Spec.applyMoves, Spec.net, Vault.withheld, hout, hro, pt, hsm, ra]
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
        · rename_i hx; rw [hx]; simp [Spec.applyMoves, Spec.net, Vault.withheld, hout, hks.symm, hrk.symm, pt, oa, om]
        · simp [pt, oa, om]


/-! ## Calls change only their own accounts -/

/-- The accounts a call names. -/
def Op.keys : Op → List Bytes32
  | .system s d _ | .token _ _ s d _ | .close _ s d | .direct s d _ => [s, d]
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
  | token nat f s d n =>
    simp only [Op.keys, List.mem_cons, List.not_mem_nil, or_false, not_or] at hk
    have hl := h.lam k
    have ha := h.amt k
    simp only [moved, hk.1, hk.2, ↓reduceIte, sub_self, add_zero, sub_zero, Nat.cast_inj, ite_self] at hl ha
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
    any (with the mint's transfer fee `fee`), then close the account to the
    wallet if asked. -/
def sweepOps (plan : sweep.Plan) (native : Bool) (fee : Vault.TransferFee) (acct dst wallet : Bytes32) :
    List Op :=
  if plan.unwrap then [.close true acct wallet]
  else (if plan.transfer.val = 0 then [] else [.token native fee acct dst plan.transfer.val]) ++
    (if plan.close then [.close native acct wallet] else [])

theorem sweepOps_keys {plan : sweep.Plan} {native : Bool} {fee : Vault.TransferFee} {acct dst wallet k : Bytes32}
    (h1 : k ≠ acct) (h2 : k ≠ dst) (h3 : k ≠ wallet) :
    ∀ op ∈ sweepOps plan native fee acct dst wallet, k ∉ op.keys := by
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
    lost `sweptLam`. `close` says whether the account is closed, so it is true
    for an unwrap (`hcl`). -/
theorem sweep_effect {W W' : Bal} {mint program acct dst wallet : Bytes32} {amount : U64} {close : Bool}
    {native : Bool} {fee : Vault.TransferFee}
    (hcl : closes mint program close = close)
    (hda : acct ≠ dst) (hwa : acct ≠ wallet) (hamt : W.amt acct = amount.val)
    (ops : Runs (sweepOps (planOf mint program amount close) native fee acct dst wallet)
      W W') :
    W'.amt acct = 0 ∧
      (W'.lam acct : Int) = W.lam acct - sweptLam W acct native close amount.val ∧
      sweptLam W acct native close amount.val ≤ W.lam acct := by
  unfold sweepOps planOf at ops
  split at ops
  · rename_i hu
    have hc : close = true := by rw [← hcl]; simp [closes, hu]
    have sp : CloseAccountSpec _ acct wallet W W' := ops.single
    have hl := sp.lam acct
    simp only [moved, hwa, ↓reduceIte, zero_sub] at hl
    refine ⟨by rw [sp.amt acct]; simp, ?_, ?_⟩
    · simp [sweptLam, hc]; omega
    · simp [sweptLam, hc]
  · obtain ⟨W1, r1, r2⟩ := ops.append
    have e1 : W1.amt acct = 0 ∧ (W1.lam acct : Int) =
        W.lam acct - (if native = true then amount.val else 0) := by
      by_cases h0 : amount.val = 0
      · simp only [h0, ↓reduceIte] at r1
        cases r1
        simp [h0, hamt]
      · simp only [h0, ↓reduceIte] at r1
        have sp : TokenTransferSpec _ _ acct dst amount.val W W1 := r1.single
        have ha := sp.amt acct
        have hl := sp.lam acct
        simp only [moved, hda, ↓reduceIte, zero_sub, sub_zero] at ha hl
        refine ⟨by omega, ?_⟩
        rw [hl]; by_cases hn : native = true <;> simp only [hn, ↓reduceIte, Bool.false_eq_true] <;> push_cast <;> omega
    cases close
    · simp only [Bool.false_eq_true, ↓reduceIte] at r2
      cases r2
      refine ⟨e1.1, ?_, ?_⟩ <;> simp only [sweptLam, Bool.false_eq_true, ↓reduceIte]
      · exact e1.2
      · have := e1.2; by_cases hn : native = true <;> simp only [hn, ↓reduceIte, Bool.false_eq_true] at this ⊢ <;> omega
    · simp only [↓reduceIte] at r2
      have sp : CloseAccountSpec _ acct wallet W1 W' := r2.single
      have hl := sp.lam acct
      simp only [moved, hwa, ↓reduceIte, zero_sub] at hl
      refine ⟨by rw [sp.amt acct]; simp, ?_, by simp [sweptLam]⟩
      simp only [sweptLam, ↓reduceIte]; omega

/-- The model's lamports after a sweep event, at any account it does not pay:
    the swept account loses `sweepPaid`, and no other changes. -/
theorem sweep_lamports_after {d : Vault.Deployment} {now : Int} {s : Vault.State} {w : Vault.Sweep}
    {e : Vault.Event} (he : e = .sweep w ∨ ∃ kind, e = .stray kind w) {a : Spec.Address}
    (hd : w.dest ≠ a) (hw : w.wallet ≠ a) :
    (Vault.after d now s e).lamports a =
      s.lamports a - (if w.tokenAccount = a then (sweepPaid d w : Int) else 0) := by
  have h : (Vault.after d now s e).lamports = Spec.applyMoves s.lamports (Vault.sweepMoves d w) := by
    rcases he with rfl | ⟨kind, rfl⟩ <;> rfl
  rw [h]
  unfold Vault.sweepMoves
  split
  · rename_i hu
    simp only [Bool.and_eq_true, beq_iff_eq] at hu
    have hn : Vault.isNative d w.mint := .inl hu.2
    simp only [Spec.applyMoves, Spec.net, List.map_cons, List.map_nil, List.sum_cons, List.sum_nil,
      beq_iff_eq, hw, ↓reduceIte, sweepPaid, hn, hu.1]
    split <;> omega
  · simp only [Spec.applyMoves, Spec.net, List.map_cons, List.map_nil, List.sum_cons, List.sum_nil,
      beq_iff_eq, hd, hw, ↓reduceIte, sweepPaid]
    split <;> push_cast <;> omega

/-- Two moves out of `a`, funded with checked `u64` endpoints. -/
theorem funded_two {l : Spec.Ledger} {a b c : Spec.Address} {n r : Nat} (hab : a ≠ b) (hac : a ≠ c)
    (hl : (n : Int) + r ≤ l a) (hu : l a ≤ Spec.max64) (h1 : DstOK l b n)
    (h2 : DstOK (Spec.applyMoves l [⟨a, b, n⟩]) c r) : Vault.funded l [⟨a, b, n⟩, ⟨a, c, r⟩] := by
  have ea : Spec.applyMoves l [⟨a, b, n⟩] a = l a - n := by
    simp only [Spec.applyMoves, Spec.net, List.map_cons, List.map_nil, List.sum_cons, List.sum_nil,
      beq_iff_eq, hab.symm, ↓reduceIte]
    omega
  have f1 := (funded_one l (n := n) hab).mpr ⟨by omega, by omega, h1.1, hu, h1.2⟩
  have f2 := (funded_one (Spec.applyMoves l [⟨a, b, n⟩]) (n := r) hac).mpr
    ⟨by omega, by omega, h2.1, by omega, h2.2⟩
  exact ⟨f1.1, f1.2.1, f1.2.2.1, f1.2.2.2.1, f1.2.2.2.2.1, f2⟩

/-- The model's units after a sweep event: with an unwrap, the account's
    units are gone; otherwise they move to the destination token account,
    which keeps them less the fee. -/
theorem sweep_tokens_after {d : Vault.Deployment} {now : Int} {s : Vault.State} {w : Vault.Sweep}
    {e : Vault.Event} (he : e = .sweep w ∨ ∃ kind, e = .stray kind w) (m a : Spec.Address) :
    (Vault.after d now s e).tokens m a =
      if (w.close && w.mint == d.nativeMint) = true then
        (if m = w.mint ∧ a = w.tokenAccount then 0 else s.tokens m a)
      else if w.mint = m then Spec.applyMoves (s.tokens w.mint) [⟨w.tokenAccount, w.dest, w.tokens⟩] a -
        (if a = w.dest then (Vault.charge d w.mint w.fee w.tokens : Int) else 0)
      else s.tokens m a := by
  by_cases hc : (w.close && w.mint == d.nativeMint) = true <;>
    rcases he with rfl | ⟨kind, rfl⟩ <;>
    simp only [Vault.after, Vault.tokenAfter, Vault.tokenTransfer, Vault.withheld, hc, ↓reduceIte,
      Bool.false_eq_true, Vault.wrappedCredit] <;> split <;> rfl

/-- The model's balance conditions for a sweep event. -/
theorem sweep_balancesOK {d : Vault.Deployment} {s : Vault.State} {w : Vault.Sweep} {e : Vault.Event}
    (he : e = .sweep w ∨ ∃ kind, e = .stray kind w)
    (h1 : Vault.funded s.lamports (Vault.sweepMoves d w))
    (h2 : ¬ (w.close && w.mint == d.nativeMint) = true →
      Vault.funded (s.tokens w.mint) [⟨w.tokenAccount, w.dest, w.tokens⟩] ∧ w.tokenAccount ≠ w.dest)
    (h3 : s.tokens w.mint w.tokenAccount = w.tokens)
    (h4 : w.close = true → s.lamports w.tokenAccount =
      (w.rent : Int) + (if Vault.isNative d w.mint then (w.tokens : Int) else 0)) :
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
    real balances on `VS`; the lamports the model takes from the account (paid
    to the wallet, or to `dst` with the units of a native mint) are what the account
    lost (`sweptLam`), and no account other than the swept one, the
    wallet and `dst` changes. The model's `rent` is the account's lamports
    beyond its wrapped-SOL units when it is closed. -/
theorem sweep_ledger {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {d : Vault.Deployment} (hnk : NativeKeys addr d) (now : Int) {s : Vault.State}
    {W W' : Bal} {w : Vault.Sweep} {e : Vault.Event} (he : e = .sweep w ∨ ∃ kind, e = .stray kind w)
    {acct dst wallet mint program : Bytes32} {amount : U64}
    (hwal : w.wallet = addr wallet) (hacct : w.tokenAccount = addr acct) (hdst : w.dest = addr dst)
    (hmint : w.mint = addr mint) (htok : w.tokens = amount.val)
    (hcl : closes mint program w.close = w.close)
    (hrent : w.close = true → w.rent + (if Vault.isNative d w.mint then w.tokens else 0) = W.lam acct)
    (vacct : VS acct) (ndst : ¬ VS dst) (nwal : ¬ VS wallet) (hsm : W.mint acct = mint)
    (hamt : W.amt acct = amount.val)
    (inv : VaultLinked VS addr s W)
    (ops : Runs (sweepOps (planOf mint program amount w.close) (isNativeKey mint) w.fee
      acct dst wallet) W W')
    (out : Outside d s e) :
    Vault.balancesOK d s e ∧ VaultLinked VS addr (Vault.after d now s e) W' ∧
      sweepPaid d w = sweptLam W acct (isNativeKey mint) w.close amount.val ∧
      (∀ k, k ≠ acct → k ≠ dst → k ≠ wallet → W'.lam k = W.lam k ∧ W'.amt k = W.amt k) := by
  have hda : acct ≠ dst := fun h => ndst (h ▸ vacct)
  have hwa : acct ≠ wallet := fun h => nwal (h ▸ vacct)
  have haw : addr acct ≠ addr wallet := fun h => hwa (inj h)
  have had : addr acct ≠ addr dst := fun h => hda (inj h)
  have hnat : isNativeKey mint = true ↔ Vault.isNative d w.mint := by
    rw [hmint]; exact hnk.iff inj
  have hdec : isNativeKey mint = decide (Vault.isNative d w.mint) := by rw [Bool.eq_iff_iff, hnat, decide_eq_true_eq]
  obtain ⟨ea, el, ele⟩ := sweep_effect hcl hda hwa hamt ops
  rw [hdec] at el ele
  have pm := ops.mint
  obtain ⟨il, it⟩ := inv acct vacct
  have hts : s.tokens w.mint (addr acct) = W.amt acct := by rw [hmint, it mint]; simp [hsm]
  have hpaid : sweepPaid d w = sweptLam W acct (decide (Vault.isNative d w.mint)) w.close amount.val := by
    unfold sweepPaid sweptLam
    cases hc : w.close
    · by_cases hn : Vault.isNative d w.mint <;> simp [hn, htok]
    · have := hrent hc
      simp only [↓reduceIte] at this ⊢
      omega
  have u := W.u64 acct
  have fr : ∀ k, k ≠ acct → k ≠ dst → k ≠ wallet →
      W'.lam k = W.lam k ∧ W'.amt k = W.amt k ∧ W'.mint k = W.mint k :=
    fun k h1 h2 h3 => ops.frame (sweepOps_keys h1 h2 h3)
  obtain ⟨o1, o2⟩ : SweepPayOK d s.lamports w ∧
      (¬ (w.close = true ∧ w.mint = d.nativeMint) → DstOK (s.tokens w.mint) w.dest w.tokens) := by
    rcases he with rfl | ⟨kind, rfl⟩ <;> exact out
  have hp : (sweepPaid d w : Int) ≤ W.lam acct := by rw [hpaid]; exact_mod_cast ele
  have bal : Vault.balancesOK d s e := by
    refine sweep_balancesOK he ?_ (fun hc => ?_) (by rw [hacct, hts, hamt, htok]) (fun hc => ?_)
    · unfold SweepPayOK at o1
      unfold Vault.sweepMoves
      unfold sweepPaid at hp
      split
      · rename_i hu
        rw [ite_eq_left hu, hwal] at o1
        simp only [Bool.and_eq_true, beq_iff_eq] at hu
        have hn : Vault.isNative d w.mint := .inl hu.2
        simp only [hn, hu.1, ↓reduceIte] at hp
        rw [hacct, hwal, funded_one _ haw]
        exact ⟨by omega, by rw [il]; exact hp, o1.1, by rw [il]; omega, o1.2⟩
      · rename_i hu
        rw [ite_eq_right hu, hacct, hdst, hwal] at o1
        rw [hacct, hdst, hwal]
        exact funded_two had haw (by rw [il]; exact_mod_cast hp) (by rw [il]; omega) o1.1 o1.2
    · simp only [Bool.and_eq_true, beq_iff_eq] at hc
      refine ⟨?_, by rw [hacct, hdst]; exact had⟩
      rw [hacct, hdst, funded_one _ had]
      obtain ⟨d1, d2⟩ := o2 hc
      rw [hdst] at d1 d2
      refine ⟨by rw [htok]; unfold Spec.max64; scalar_tac, by rw [hts, hamt, htok], d1, by rw [hts]; omega, d2⟩
    · rw [hacct, il, ← hrent hc]; split <;> simp
  refine ⟨bal, ?_, hpaid.trans (by rw [hdec]), fun k h1 h2 h3 => ⟨(fr k h1 h2 h3).1, (fr k h1 h2 h3).2.1⟩⟩
  intro k hk
  obtain ⟨pl, pt⟩ := inv k hk
  have hkw : k ≠ wallet := fun h => nwal (h ▸ hk)
  have hkd : k ≠ dst := fun h => ndst (h ▸ hk)
  have hk2 : addr wallet ≠ addr k := fun h => hkw (inj h).symm
  have hk3 : addr dst ≠ addr k := fun h => hkd (inj h).symm
  rw [sweep_lamports_after he (by rw [hdst]; exact hk3) (by rw [hwal]; exact hk2)]
  refine ⟨?_, fun m => ?_⟩
  · rw [hacct, pl]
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
        · simp [Spec.applyMoves, Spec.net, hacct, hdst, had, had.symm, pt, hsm, hamt, htok, hmint]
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
        · rename_i hx; rw [hx]; simp [Spec.applyMoves, Spec.net, hacct, hdst, hk1, hk3, hk3.symm, pt]
        · simp [pt]


/-! ## `sweep_sol` -/

/-- The calls `sweep_sol` makes for a sleeve (`ix/exit.rs`): the sleeve's
    lamports to the wallet if there are any, then the vault's lamports above
    its rent-exempt minimum, which the wrapper moves itself. The program
    makes the second one only for sleeve 0. -/
def sweepSolOps (held excess : Nat) (sleeve vault wallet : Bytes32) : List Op :=
  (if held = 0 then [] else [.system sleeve wallet held]) ++
    (if excess = 0 then [] else [.direct vault wallet excess])

/-- `sweep_sol`: with `held` the sleeve's lamports and `excess` the vault's
    above `minimum` for sleeve 0 (none for another), if the model's ledgers are the real balances on
    `VS` before and the moves behave as specified, the model's balance
    conditions hold (given `Outside`), its ledgers after are the real
    balances on `VS`, and the wallet gained exactly `held + excess`. -/
theorem sweep_sol_ledger {VS : Bytes32 → Prop} {addr : Bytes32 → Spec.Address} (inj : Function.Injective addr)
    {d : Vault.Deployment} (now : Int) {s : Vault.State} {W W' : Bal} {w : Spec.Address} {held excess minimum i : Nat}
    {sleeve vault wallet : Bytes32}
    (hsl : addr sleeve = d.sleeveAt i) (hvt : addr vault = d.vault) (hw : w = addr wallet)
    (hheld : held = W.lam sleeve)
    (hex : excess = if i = 0 then W.lam vault - minimum else 0)
    (vsl : VS sleeve) (vvt : VS vault) (hsv : sleeve ≠ vault) (nwal : ¬ VS wallet)
    (inv : VaultLinked VS addr s W) (ops : Runs (sweepSolOps held excess sleeve vault wallet) W W')
    (out : Outside d s (.sweepSol w held excess i)) :
    Vault.balancesOK d s (.sweepSol w held excess i) ∧
      VaultLinked VS addr (Vault.after d now s (.sweepSol w held excess i)) W' ∧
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
  have hle : excess ≤ W.lam vault := by rw [hex]; split <;> omega
  have usl := W.u64 sleeve
  have uvt := W.u64 vault
  have uw := W'.u64 wallet
  have hwal : (W'.lam wallet : Int) = W.lam wallet + held + excess := by
    rw [e2, e1]; simp [moved, hsw.symm, hvw.symm]
  refine ⟨⟨?_, trivial, trivial, ?_, ?_⟩, ?_, hwal⟩
  · simp only [Vault.moves, Vault.funded, Spec.applyMoves, Spec.net, List.map_cons, List.map_nil,
      List.sum_cons, List.sum_nil, beq_iff_eq, ← hsl, ← hvt, hw, asw, avw, avw.symm, asv,
      ↓reduceIte, and_true]
    obtain ⟨d1, d2⟩ := out
    rw [hw] at d1 d2
    rw [sl, vl]
    and_intros <;> omega
  · show s.lamports (d.sleeveAt i) = held
    rw [← hsl, sl, hheld]
  · show ∃ minimum : Nat, excess = if i = 0 then (s.lamports d.vault).toNat - minimum else 0
    refine ⟨minimum, ?_⟩
    rw [← hvt, vl, hex]; simp
  · intro k hk
    obtain ⟨pl, pt⟩ := inv k hk
    have hkw : k ≠ wallet := fun h => nwal (h ▸ hk)
    have akw : addr wallet ≠ addr k := fun h => hkw (inj h).symm
    refine ⟨?_, fun m => ?_⟩
    · show Spec.applyMoves s.lamports [⟨d.sleeveAt i, w, held⟩, ⟨d.vault, w, excess⟩] (addr k) = W'.lam k
      rw [e2, e1]
      simp only [Spec.applyMoves, Spec.net, List.map_cons, List.map_nil, List.sum_cons, List.sum_nil,
        beq_iff_eq, ← hsl, ← hvt, hw, akw, ↓reduceIte, pl, moved, hkw, inj.eq_iff]
      by_cases h1 : sleeve = k <;> by_cases h2 : vault = k <;> simp [h1, h2, eq_comm] ; omega
    · show s.tokens (addr m) (addr k) = _
      rw [(amt k).1, (amt k).2]; exact pt m

/-! ## `wrap_sol` and `sweep_in` -/

/-- The calls `wrap_sol` and `sweep_in` make (`ix/housekeeping.rs`,
    `ix/open.rs`): the source's lamports to the wrapped-SOL account if there
    are any, then `SyncNative` on it. -/
def wrapOps (held reserve : Nat) (src wsol : Bytes32) : List Op :=
  (if held = 0 then [] else [.system src wsol held]) ++ [.sync wsol reserve]

/-- SOL sent straight to the wrapped-SOL account since its last
    `SyncNative` (a deposit of lamports) is wrapped by the next `wrap_sol`
    or `sweep_in`. Such an instruction is a deposit of the extra units
    (what `SyncNative` would have credited at once), then the same calls
    from the synced account `Ws`: the account's lamports, mints and
    everything else stay as in `W`. Assumes the token program's invariant
    that a wrapped-SOL account's lamports cover its units and its rent
    reserve (`backed`). -/
theorem wrap_unsynced {VS : Bytes32 → Prop} {W W' : Bal} {held reserve : Nat} {src wsol : Bytes32}
    (hne : src ≠ wsol) (backed : W.amt wsol + reserve ≤ W.lam wsol)
    (ops : Runs (wrapOps held reserve src wsol) W W') :
    ∃ Ws : Bal, DepositSpec VS wsol W Ws ∧ Ws.lam = W.lam ∧ Ws.mint = W.mint ∧
      Ws.lam wsol = Ws.amt wsol + reserve ∧ Runs (wrapOps held reserve src wsol) Ws W' := by
  let amtS : Bytes32 → Nat := fun k => if k = wsol then W.lam wsol - reserve else W.amt k
  have amtS_le : ∀ k, amtS k ≤ Spec.max64 := fun k => by
    have := (W.u64 k).2; have := (W.u64 wsol).1
    simp only [amtS]; split <;> omega
  let Ws : Bal := ⟨W.lam, amtS, W.mint, fun k => ⟨(W.u64 k).1, amtS_le k⟩⟩
  have dep : DepositSpec VS wsol W Ws := by
    refine ⟨le_refl _, by simp [Ws, amtS]; omega, .inl rfl, fun j _ hj => ⟨rfl, by simp [Ws, amtS, hj], rfl⟩⟩
  refine ⟨Ws, dep, rfl, rfl, by simp [Ws, amtS]; omega, ?_⟩
  obtain ⟨W1, r1, r2⟩ := ops.append
  have sp2 : SyncNativeSpec wsol reserve W1 W' := r2.single
  unfold wrapOps
  by_cases h0 : held = 0
  · simp only [h0, ↓reduceIte] at r1 ⊢
    cases r1
    refine .cons (op := .sync wsol reserve) ?_ (.nil _)
    refine ⟨by simp [Ws, amtS]; omega, sp2.lam, fun k => ?_, sp2.mint⟩
    rw [sp2.amt k]; by_cases hk : k = wsol <;> simp [Ws, amtS, hk]
  · simp only [h0, ↓reduceIte] at r1 ⊢
    have sp1 : SystemTransferSpec src wsol held W W1 := r1.single
    let W1s : Bal := ⟨W1.lam, amtS, W1.mint, fun k => ⟨(W1.u64 k).1, amtS_le k⟩⟩
    have l1 := sp1.lam wsol
    simp only [moved, hne.symm, ↓reduceIte, sub_zero] at l1
    refine .cons (W1 := W1s) (op := .system src wsol held) ⟨sp1.funded, sp1.lam, rfl, sp1.mint⟩
      (.cons (op := .sync wsol reserve) ⟨?_, sp2.lam, fun k => ?_, sp2.mint⟩ (.nil _))
    · simp [W1s, amtS]; omega
    · rw [sp2.amt k]; by_cases hk : k = wsol <;> simp [W1s, amtS, hk, sp1.amt]

/-- `wrap_sol` (the sleeve's lamports) and `sweep_in` (the deposit
    address's): if the model's ledgers are the real balances on `VS`
    before, the wrapped-SOL account is synced (its lamports are its units
    plus its rent reserve: SOL sent to it directly is first a deposit, by
    `wrap_unsynced`), and the calls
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
