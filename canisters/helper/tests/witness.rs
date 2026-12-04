use agent_vault_helper_canister::{constants::*, witness::*};

fn sample(v0: bool, pre: u64) -> (Vec<u8>, Meta) {
    let mut w = vec![1];
    w.extend([7; 64]);
    if v0 {
        w.push(128);
    }
    w.extend([1, 0, 1, if v0 { 2 } else { 3 }]);
    w.extend([1; 32]);
    if !v0 {
        w.extend([2; 32]);
    }
    w.extend([0; 32]);
    w.extend([9; 32]);
    w.extend([1, if v0 { 1 } else { 2 }, 2, 0, if v0 { 2 } else { 1 }, 12]);
    w.extend(2u32.to_le_bytes());
    w.extend(X.to_le_bytes());
    if v0 {
        w.push(1);
        w.extend([3; 32]);
        w.extend([1, 7, 0]);
    }
    let mut meta = Meta {
        pre: vec![0; 3],
        post: vec![0; 3],
        status: Outcome::Ok,
        inner: Some(vec![]),
        loaded: v0.then(|| Loaded {
            writable: vec![encode_address(&[2; 32])],
            readonly: vec![],
        }),
    };
    let d = if v0 { 2 } else { 1 };
    meta.pre[d] = pre;
    meta.post[d] = pre + X;
    (w, meta)
}
fn check(w: &[u8], m: &Meta) -> Result<([u8; 32], u64), String> {
    verify(w, &[7; 64], m, &[2; 32], &[])
}

#[test]
fn legacy_and_lookup_destination_at_boundary() {
    for v in [false, true] {
        let (w, m) = sample(v, X - 1);
        assert_eq!(check(&w, &m).unwrap(), ([1; 32], 2 * X - 1));
        assert!(verify(&w, &[7; 64], &m, &[2; 32], &[[1; 32]]).is_err());
        let (w, m) = sample(v, X);
        assert!(check(&w, &m).is_err());
    }
}
#[test]
fn malformed_wire_header_indices_signature_and_lookup_counts() {
    for v in [false, true] {
        let (w, m) = sample(v, 0);
        for end in 0..w.len() {
            assert!(check(&w[..end], &m).is_err());
        }
        for (i, b) in [
            (0, 0),
            (0, 2),
            (1, 5),
            (65, 129),
            (66 + usize::from(v), 1),
            (67 + usize::from(v), 3),
        ] {
            let mut bad = w.clone();
            bad[i] = b;
            assert!(check(&bad, &m).is_err());
        }
        let mut bad = w.clone();
        bad.push(0);
        assert!(check(&bad, &m).is_err());
        let mut bad = w.clone();
        bad.splice(0..1, [129, 0]);
        assert!(check(&bad, &m).is_err());
    }
    let (mut w, mut m) = sample(true, 0);
    let ix = 1 + 64 + 1 + 4 + 64 + 32 + 1;
    w[ix] = 3;
    assert!(check(&w, &m).is_err());
    w[ix] = 1;
    m.loaded.as_mut().unwrap().writable[0] = encode_address(&[1; 32]);
    assert!(check(&w, &m).is_err());
    m.loaded = None;
    assert!(check(&w, &m).is_err());
}
#[test]
fn lookup_source_must_be_a_static_signer() {
    let (mut wire, mut meta) = sample(true, 0);
    // Add a second writable LUT entry, distinct from both the intake and the payer.
    wire.truncate(wire.len() - 3);
    wire.extend([2, 7, 8, 0]);
    meta.loaded
        .as_mut()
        .unwrap()
        .writable
        .push(encode_address(&[4; 32]));
    meta.pre.push(0);
    meta.post.push(0);
    assert!(check(&wire, &meta).is_ok());
    let source_index = 1 + 64 + 1 + 4 + 64 + 32 + 1 + 2;
    wire[source_index] = 3;
    assert!(check(&wire, &meta)
        .unwrap_err()
        .contains("signed System transfer"));
}
#[test]
fn reject_multiple_touches_missing_inner_and_contradictions() {
    let (mut w, mut m) = sample(false, 0);
    m.inner = None;
    assert!(check(&w, &m).is_err());
    for (program, accounts) in [(2, vec![1]), (1, vec![]), (4, vec![]), (2, vec![7])] {
        m.inner = Some(vec![Group {
            index: 0,
            instructions: vec![Inner::Compiled(Indices { program, accounts })],
        }]);
        assert!(check(&w, &m).is_err());
    }
    m.inner = Some(vec![]);
    m.post[1] += 1;
    assert!(check(&w, &m).is_err());
    m.post[1] -= 1;
    let n = 1 + 64 + 4 + 96 + 32;
    w[n] = 2;
    let extra = w[n + 1..].to_vec();
    w.extend(extra);
    assert!(check(&w, &m).is_err());
    assert!(check_balance(X, X + 1, &[]).is_err());
    assert!(check_balance(X, X, &[X]).is_err());
    assert!(check_balance(X, X, &[u64::MAX]).is_err());
    assert!(check_balance(X, X, &[X - 1]).is_ok());
}
#[test]
fn fee_bounds_and_canonical_signatures() {
    assert_eq!(open_tx_fee(0), OPEN_FEE);
    for p in [1, 999, 1_000_000, u64::MAX] {
        assert!(open_tx_fee(p) <= 500_000);
    }
    let sig = bs58::encode([7; 64]).into_string();
    assert_eq!(signature_bytes(&sig).unwrap(), [7; 64]);
    assert!(signature_bytes(&format!("1{sig}")).is_err());
}

#[test]
fn config_is_checked_on_install_and_restore() {
    use agent_vault_helper_canister::{
        outside::Cluster,
        state::{InitArgs, PersistedState},
    };
    let valid = InitArgs {
        network: DEVNET_GENESIS.into(),
        sol_rpc: None,
        cluster: Cluster::Devnet,
        transaction_response_bytes: None,
        key_name: "test_key_1".into(),
        limits: None,
    };
    let state = PersistedState::from_init(valid.clone()).unwrap();
    assert_eq!(state.sol_rpc.to_text(), "tghme-zyaaa-aaaar-qarca-cai");
    for size in [0, 16383, 524289, u64::MAX] {
        let mut args = valid.clone();
        args.transaction_response_bytes = Some(size);
        assert!(PersistedState::from_init(args).is_err());
        let mut saved = state.clone();
        saved.transaction_response_bytes = size;
        assert!(saved.validate_after_upgrade().is_err());
    }
    let mut args = valid.clone();
    args.network = MAINNET_GENESIS.into();
    assert!(PersistedState::from_init(args).is_err());
    let mut args = valid;
    args.sol_rpc = Some(candid::Principal::anonymous());
    assert!(PersistedState::from_init(args).is_err());
}
