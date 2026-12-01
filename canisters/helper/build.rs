use std::env;
use std::fs;
use std::path::Path;

fn main() {
    println!("cargo:rerun-if-env-changed=AGENT_VAULT_PROGRAM_ID");
    let raw = env::var("AGENT_VAULT_PROGRAM_ID").unwrap_or_else(|_| {
        panic!(
            "set AGENT_VAULT_PROGRAM_ID to the vault program address (see canisters/helper/README.md)"
        )
    });
    let decoded = bs58::decode(raw.trim()).into_vec().unwrap_or_else(|e| {
        panic!("AGENT_VAULT_PROGRAM_ID is not valid base58: {e}");
    });
    if decoded.len() != 32 {
        panic!(
            "AGENT_VAULT_PROGRAM_ID must decode to 32 bytes (got {})",
            decoded.len()
        );
    }
    let canonical = bs58::encode(&decoded).into_string();
    if canonical != raw.trim() {
        panic!("AGENT_VAULT_PROGRAM_ID is not canonical base58");
    }
    let out_dir = env::var("OUT_DIR").expect("OUT_DIR missing");
    let dest = Path::new(&out_dir).join("compiled_program.rs");
    let code = format!(
        "pub const COMPILED_PROGRAM_ID: [u8; 32] = {:?};\npub const COMPILED_PROGRAM_ID_STR: &str = {:?};\n",
        decoded, canonical
    );
    fs::write(dest, code).expect("failed to write compiled_program.rs");
}
