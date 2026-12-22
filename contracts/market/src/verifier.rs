//! Checks the clearing proof (Groth16 over BN254) with Stellar's host functions.
//!
//! What the proof shows, and what each number means, is in zk/circuit/src/lib.rs.
use soroban_sdk::{
    crypto::bn254::{Bn254G1Affine, Bn254G2Affine, Fr},
    vec, BytesN, Env,
};

use crate::vk;

pub const PUBLIC_INPUTS: usize = vk::IC.len() - 1;

/// True if `proof` (A, B and C, 256 bytes) holds for these public inputs.
/// Fails the whole call if one of its points is not on the curve.
pub fn holds(env: &Env, inputs: &[Fr; PUBLIC_INPUTS], proof: &BytesN<256>) -> bool {
    let bn = env.crypto().bn254();
    let proof = proof.to_array();
    let a = Bn254G1Affine::from_array(env, proof[..64].try_into().unwrap());
    let b = Bn254G2Affine::from_array(env, proof[64..192].try_into().unwrap());
    let c = Bn254G1Affine::from_array(env, proof[192..].try_into().unwrap());

    let mut statement = Bn254G1Affine::from_array(env, &vk::IC[0]);
    for (point, input) in vk::IC[1..].iter().zip(inputs) {
        statement = bn.g1_add(&statement, &bn.g1_mul(&Bn254G1Affine::from_array(env, point), input));
    }
    // e(A, B) = e(alpha, beta) * e(statement, gamma) * e(C, delta)
    bn.pairing_check(
        vec![env, -a, Bn254G1Affine::from_array(env, &vk::ALPHA), statement, c],
        vec![env, b, Bn254G2Affine::from_array(env, &vk::BETA), Bn254G2Affine::from_array(env, &vk::GAMMA), Bn254G2Affine::from_array(env, &vk::DELTA)],
    )
}
