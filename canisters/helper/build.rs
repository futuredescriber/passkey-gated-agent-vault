use std::env;
use std::fs;
use std::path::Path;

/// Reads a required base58 address from the environment. There is no default.
fn address(name: &str, why: &str) -> (Vec<u8>, String) {
    println!("cargo:rerun-if-env-changed={name}");
    let raw = env::var(name).unwrap_or_else(|_| panic!("set {name} to {why} (see canisters/helper/README.md)"));
    let decoded = bs58::decode(raw.trim()).into_vec().unwrap_or_else(|e| {
        panic!("{name} is not valid base58: {e}");
    });
    if decoded.len() != 32 {
        panic!("{name} must decode to 32 bytes (got {})", decoded.len());
    }
    let canonical = bs58::encode(&decoded).into_string();
    if canonical != raw.trim() {
        panic!("{name} is not canonical base58");
    }
    (decoded, canonical)
}

fn main() {
    let (program, program_str) = address("AGENT_VAULT_PROGRAM_ID", "the vault program address");
    // The address the vault program was built with, which `open` pays the cycles contribution to.
    let (recipient, recipient_str) = address(
        "AGENT_VAULT_CYCLES_RECIPIENT",
        "the cycles recipient the vault program was built with",
    );
    if recipient == [0u8; 32] {
        panic!("AGENT_VAULT_CYCLES_RECIPIENT cannot be the System Program");
    }
    if recipient == program {
        panic!("AGENT_VAULT_CYCLES_RECIPIENT cannot be the vault program");
    }
    let out_dir = env::var("OUT_DIR").expect("OUT_DIR missing");
    let dest = Path::new(&out_dir).join("compiled_program.rs");
    let code = format!(
        "pub const COMPILED_PROGRAM_ID: [u8; 32] = {:?};\npub const COMPILED_PROGRAM_ID_STR: &str = {:?};\n\
         pub const COMPILED_CYCLES_RECIPIENT: [u8; 32] = {:?};\npub const COMPILED_CYCLES_RECIPIENT_STR: &str = {:?};\n",
        program, program_str, recipient, recipient_str
    );
    fs::write(dest, code).expect("failed to write compiled_program.rs");
}
