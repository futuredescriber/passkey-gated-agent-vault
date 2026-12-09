import Proofs.Basic

/-!
# The message every passkey signs (`vault_core::message`)

The WebAuthn challenge is SHA-256 of `header(...) ++ payload`, computed by
the program (`programs/vault/src/message.rs`). `header_spec` gives the exact
129 bytes: the domain `solana-vault/v1\0`, the network, the program id, the
vault, the kind, the action counter and the expiry, little-endian.
`header_injective` shows that the header fixes every one of them, so (with
SHA-256 collision resistance, assumed) an approval names one network, one
program, one vault, one kind, one counter value and one expiry.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- The loop of `put` copies `bytes` into `out` from `at`, one byte at a time. -/
theorem put_loop_spec (out : Array U8 129#usize) (k : Usize) (bytes : Slice U8) (i : Usize)
    (hk : k.val + bytes.length ≤ 129) (hi : i.val ≤ bytes.length) (o : Array U8 129#usize)
    (ho : o.val = out.val.take k.val ++ bytes.val.take i.val ++ out.val.drop (k.val + i.val)) :
    message.put_loop o k bytes i ⦃ r =>
      r.val = out.val.take k.val ++ bytes.val ++ out.val.drop (k.val + bytes.length) ⦄ := by
  unfold message.put_loop
  apply loop.spec_decr_nat (fun x : Array U8 129#usize × Usize => bytes.length - x.2.val)
    (fun x => x.2.val ≤ bytes.length ∧
      x.1.val = out.val.take k.val ++ bytes.val.take x.2.val ++ out.val.drop (k.val + x.2.val))
  · rintro ⟨o1, j⟩ ⟨hj, ho1⟩
    dsimp only at hj ho1 ⊢
    unfold message.put_loop.body
    simp only [Slice.len]
    split
    · rename_i hlt
      step as ⟨ x, hx ⟩
      step as ⟨ a, ha ⟩
      step as ⟨ o2, ho2 ⟩
      step as ⟨ j1, hj1 ⟩
      refine ⟨by scalar_tac, ?_, by scalar_tac⟩
      have hlen : (out.val.take k.val ++ bytes.val.take j.val).length = a.val := by
        simp only [List.length_append, List.length_take]; scalar_tac
      have hd : out.val.drop (k.val + j.val) = out.val[k.val + j.val]'(by scalar_tac) ::
          out.val.drop (k.val + j.val + 1) := List.drop_eq_getElem_cons (by scalar_tac)
      rw [ho2, Array.set_val_eq, ho1, hd, List.set_append_right _ _ (le_of_eq hlen), hlen, Nat.sub_self,
        List.set_cons_zero, hj1, show k.val + (j.val + 1) = k.val + j.val + 1 by omega,
        hx]
      simp only [List.append_assoc, List.append_cancel_left_eq]
      rw [List.take_succ_eq_append_getElem (by scalar_tac), List.append_assoc]
      rfl
    · rename_i hge
      simp only [WP.spec_ok]
      have : j.val = bytes.length := by scalar_tac
      rw [ho1, this, List.take_of_length_le (l := bytes.val) (le_refl _)]
  · exact ⟨hi, ho⟩

/-- `put out at bytes` (with room for `bytes`) writes them at `at` and returns
    the index after them. -/
theorem put_spec (out : Array U8 129#usize) (k : Usize) (bytes : Slice U8)
    (hk : k.val + bytes.length ≤ 129) :
    message.put out k bytes ⦃ r => r.1.val = k.val + bytes.length ∧
      r.2.val = out.val.take k.val ++ bytes.val ++ out.val.drop (k.val + bytes.length) ⦄ := by
  unfold message.put
  step with put_loop_spec out k bytes 0#usize hk (by simp) out (by simp) as ⟨ o, ho ⟩
  step*

/-- Writing `bytes` after the `P` already written into a zeroed buffer. -/
theorem put_after (out : Array U8 129#usize) (k : Usize) (bytes : Slice U8) (P : List U8)
    (hP : out.val = P ++ List.replicate (129 - P.length) 0#u8) (hk : k.val = P.length)
    (h : P.length + bytes.length ≤ 129) :
    message.put out k bytes ⦃ r => r.1.val = (P ++ bytes.val).length ∧
      r.2.val = (P ++ bytes.val) ++ List.replicate (129 - (P ++ bytes.val).length) 0#u8 ⦄ := by
  apply WP.spec_mono (put_spec out k bytes (by omega))
  rintro ⟨a, o⟩ ⟨ha, ho⟩
  dsimp only at ha ho ⊢
  refine ⟨by simp [ha, hk], ?_⟩
  rw [ho, hP, hk, List.take_left, List.drop_append, List.drop_replicate, List.length_append,
    Nat.sub_sub, List.drop_of_length_le (by omega), List.nil_append,
    show P.length + (P.length + bytes.length - P.length) = P.length + bytes.length by omega]

/-- The signed message before the payload. -/
def Header (network program vault : Bytes32) (kind : U8) (counter : U64) (expires : I64) : List U8 :=
  message.DOMAIN.val ++ network.val ++ program.val ++ vault.val ++ [kind] ++
    (core.num.U64.to_le_bytes counter).val ++ (core.num.I64.to_le_bytes expires).val

/-- `header` never fails and returns exactly `Header`: 129 bytes. -/
@[step]
theorem header_spec (n p v : Bytes32) (kind : U8) (c : U64) (e : I64) :
    message.header n p v kind c e ⦃ out => out.val = Header n p v kind c e ⦄ := by
  unfold message.header Header
  simp only [lift, bind_ok]
  refine WP.spec_bind (put_after _ _ _ [] ?_ ?_ ?_) ?_
  · simp
  · simp
  · simp
  rintro ⟨a1, o1⟩ ⟨ha1, ho1⟩
  refine WP.spec_bind (put_after o1 a1 _ _ ho1 ha1 ?_) ?_
  · simp
  rintro ⟨a2, o2⟩ ⟨ha2, ho2⟩
  refine WP.spec_bind (put_after o2 a2 _ _ ho2 ha2 ?_) ?_
  · simp
  rintro ⟨a3, o3⟩ ⟨ha3, ho3⟩
  refine WP.spec_bind (put_after o3 a3 _ _ ho3 ha3 ?_) ?_
  · simp
  rintro ⟨a4, o4⟩ ⟨ha4, ho4⟩
  refine WP.spec_bind (put_after o4 a4 _ _ ho4 ha4 ?_) ?_
  · simp
  rintro ⟨a5, o5⟩ ⟨ha5, ho5⟩
  refine WP.spec_bind (put_after o5 a5 _ _ ho5 ha5 ?_) ?_
  · simp
  rintro ⟨a6, o6⟩ ⟨ha6, ho6⟩
  refine WP.spec_bind (put_after o6 a6 _ _ ho6 ha6 ?_) ?_
  · simp
  rintro ⟨a7, o7⟩ ⟨ha7, ho7⟩
  dsimp only at ho7
  exact (WP.spec_ok (p := fun out : Array U8 129#usize => out.val = _) o7).mpr (by rw [ho7]; simp)

/-- The header fixes every field it carries. -/
theorem header_injective (n p v n' p' v' : Bytes32) (kind kind' : U8) (c c' : U64) (e e' : I64)
    (h : Header n p v kind c e = Header n' p' v' kind' c' e') :
    n = n' ∧ p = p' ∧ v = v' ∧ kind = kind' ∧ c = c' ∧ e = e' := by
  unfold Header at h
  simp only [List.append_assoc] at h
  obtain ⟨-, h⟩ := List.append_inj h (by simp)
  obtain ⟨hn, h⟩ := List.append_inj h (by simp)
  obtain ⟨hp, h⟩ := List.append_inj h (by simp)
  obtain ⟨hv, h⟩ := List.append_inj h (by simp)
  obtain ⟨hk, h⟩ := List.append_inj h (by simp)
  obtain ⟨hc, he⟩ := List.append_inj h (by simp)
  refine ⟨Aeneas.Std.Array.ext _ _ hn, Aeneas.Std.Array.ext _ _ hp, Aeneas.Std.Array.ext _ _ hv,
    by simpa using hk, ?_, ?_⟩
  · rw [← from_to_le c, ← from_to_le c', Aeneas.Std.Array.ext _ _ hc]
  · rw [← from_to_le_i64 e, ← from_to_le_i64 e', Aeneas.Std.Array.ext _ _ he]

/-- Two `header` calls that produce the same bytes had the same network,
    program, vault, kind, action counter and expiry. -/
theorem header_binds (n p v n' p' v' : Bytes32) (kind kind' : U8) (c c' : U64) (e e' : I64)
    (out : Array U8 129#usize)
    (h1 : message.header n p v kind c e = ok out) (h2 : message.header n' p' v' kind' c' e' = ok out) :
    n = n' ∧ p = p' ∧ v = v' ∧ kind = kind' ∧ c = c' ∧ e = e' := by
  have s1 := header_spec n p v kind c e
  have s2 := header_spec n' p' v' kind' c' e'
  rw [h1, WP.spec_ok] at s1
  rw [h2, WP.spec_ok] at s2
  exact header_injective _ _ _ _ _ _ _ _ _ _ _ _ (s1.symm.trans s2)

end Proofs
