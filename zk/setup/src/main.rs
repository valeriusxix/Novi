//! Makes the keys for the clearing proof:
//!
//! - `packages/prover/auction.pk`, which the relay proves with;
//! - `contracts/market/src/vk.rs`, which the market contract checks with.
//!
//! Whoever makes a pair of Groth16 keys could keep the random numbers behind it
//! and fake proofs with them. This program throws them away, but nobody else can
//! check that, so for real money the keys have to come from a ceremony with many
//! parties. Running it again makes a new pair, and then the contract has to be
//! deployed again.
use std::{fmt::Write, fs, path::Path};

use ark_bn254::G1Affine;
use auction_circuit::groth16::{g1_bytes, g2_bytes, setup, write_key};
use rand::rngs::OsRng;

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let key = setup(&mut OsRng);
    let pk = write_key(&key);
    fs::write(root.join("packages/prover/auction.pk"), &pk).unwrap();
    fs::write(root.join("contracts/market/src/vk.rs"), vk_source(&key.vk)).unwrap();
    println!("proving key: {} bytes, verifying key for {} public inputs", pk.len(), key.vk.gamma_abc_g1.len() - 1);
}

fn vk_source(vk: &ark_groth16::VerifyingKey<ark_bn254::Bn254>) -> String {
    let mut s = String::from("//! The verifying key of the clearing proof. Made by zk/setup, together with packages/prover/auction.pk.\nuse hex_literal::hex;\n\n");
    let g1 = |p: &G1Affine| hex(&g1_bytes(p));
    writeln!(s, "pub const ALPHA: [u8; 64] = {};", g1(&vk.alpha_g1)).unwrap();
    for (name, p) in [("BETA", &vk.beta_g2), ("GAMMA", &vk.gamma_g2), ("DELTA", &vk.delta_g2)] {
        writeln!(s, "pub const {name}: [u8; 128] = {};", hex(&g2_bytes(p))).unwrap();
    }
    writeln!(s, "/// One point for the constant term, then one for each public input.").unwrap();
    writeln!(s, "pub const IC: [[u8; 64]; {}] = [", vk.gamma_abc_g1.len()).unwrap();
    for p in &vk.gamma_abc_g1 {
        writeln!(s, "    {},", g1(p)).unwrap();
    }
    s.push_str("];\n");
    s
}

/// Bytes as a constant that takes up one line: `hex!` runs while the contract is compiled.
fn hex(bytes: &[u8]) -> String {
    format!("hex!(\"{}\")", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>())
}
