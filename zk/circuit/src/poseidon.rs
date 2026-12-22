//! Poseidon over BN254 with four inputs, the same function as circomlib's
//! `poseidon([a, b, c, d])` and Stellar's own Poseidon host function with
//! these parameters: width 5, 8 full and 60 partial rounds, x^5.
use alloc::vec::Vec;
use ark_bn254::Fr;
use ark_ff::Field;
use ark_r1cs_std::fields::{fp::FpVar, FieldVar};
use ark_relations::r1cs::SynthesisError;

use crate::params::{MIX, ROUND_KEYS};

pub const WIDTH: usize = 5;
const FULL_ROUNDS: usize = 8;
const PARTIAL_ROUNDS: usize = 60;

const fn is_full(round: usize) -> bool {
    round < FULL_ROUNDS / 2 || round >= FULL_ROUNDS / 2 + PARTIAL_ROUNDS
}

pub fn hash4(inputs: [Fr; 4]) -> Fr {
    let mut s = [Fr::from(0u64), inputs[0], inputs[1], inputs[2], inputs[3]];
    for (round, keys) in ROUND_KEYS.iter().enumerate() {
        for i in 0..WIDTH {
            s[i] += keys[i];
            if i == 0 || is_full(round) {
                s[i] *= s[i].square().square();
            }
        }
        s = core::array::from_fn(|row| (0..WIDTH).map(|col| MIX[row][col] * s[col]).sum());
    }
    s[0]
}

/// The same inside the circuit.
pub fn hash4_var(inputs: [&FpVar<Fr>; 4]) -> Result<FpVar<Fr>, SynthesisError> {
    let mut s: Vec<FpVar<Fr>> = core::iter::once(FpVar::zero()).chain(inputs.into_iter().cloned()).collect();
    for (round, keys) in ROUND_KEYS.iter().enumerate() {
        for i in 0..WIDTH {
            s[i] += keys[i];
            if i == 0 || is_full(round) {
                s[i] = &s[i] * s[i].square()?.square()?;
            }
        }
        s = (0..WIDTH).map(|row| (0..WIDTH).fold(FpVar::zero(), |acc, col| acc + &s[col] * MIX[row][col])).collect();
    }
    Ok(s.swap_remove(0))
}
