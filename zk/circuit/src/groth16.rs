//! Groth16 over BN254: making and checking proofs, and the byte layout that
//! Stellar's BN254 host functions take (the one of Ethereum's precompiles:
//! coordinates of 32 bytes, highest first, and for G2 the imaginary part first).
use alloc::vec::Vec;
use ark_bn254::{Bn254, Fq, Fr, G1Affine, G2Affine};
use ark_ec::AffineRepr;
use ark_ff::{BigInteger, PrimeField};
use ark_groth16::{Groth16, Proof, ProvingKey, VerifyingKey};
use ark_relations::r1cs::SynthesisError;
use ark_serialize::{CanonicalDeserialize, CanonicalSerialize, SerializationError};
use ark_snark::SNARK;
use ark_std::rand::{CryptoRng, RngCore};

use crate::{blank, Auction};

/// A (64), B (128), C (64).
pub const PROOF_BYTES: usize = 256;

pub fn setup<R: RngCore + CryptoRng>(rng: &mut R) -> ProvingKey<Bn254> {
    Groth16::<Bn254>::circuit_specific_setup(blank(), rng).expect("the circuit has a fixed shape").0
}

pub fn prove<R: RngCore + CryptoRng>(key: &ProvingKey<Bn254>, auction: &Auction, rng: &mut R) -> Result<[u8; PROOF_BYTES], SynthesisError> {
    let proof = Groth16::<Bn254>::prove(key, auction.clone(), rng)?;
    Ok(proof_bytes(&proof))
}

pub fn verify(key: &VerifyingKey<Bn254>, inputs: &[Fr], proof: &Proof<Bn254>) -> bool {
    Groth16::<Bn254>::verify(key, inputs, proof).unwrap_or(false)
}

/// Keys are stored without point compression: larger, but loading one does not take a square root for each point.
pub fn write_key(key: &ProvingKey<Bn254>) -> Vec<u8> {
    let mut out = Vec::with_capacity(key.uncompressed_size());
    key.serialize_uncompressed(&mut out).expect("writing to memory");
    out
}

/// Reads a key without checking its points. A wrong key makes proofs the contract refuses, nothing worse.
pub fn read_key(bytes: &[u8]) -> Result<ProvingKey<Bn254>, SerializationError> {
    ProvingKey::deserialize_uncompressed_unchecked(bytes)
}

fn put(out: &mut [u8], x: &Fq) {
    out.copy_from_slice(&x.into_bigint().to_bytes_be());
}

pub fn g1_bytes(p: &G1Affine) -> [u8; 64] {
    let mut out = [0u8; 64];
    if let Some((x, y)) = p.xy() {
        put(&mut out[..32], &x);
        put(&mut out[32..], &y);
    }
    out
}

pub fn g2_bytes(p: &G2Affine) -> [u8; 128] {
    let mut out = [0u8; 128];
    if let Some((x, y)) = p.xy() {
        put(&mut out[..32], &x.c1);
        put(&mut out[32..64], &x.c0);
        put(&mut out[64..96], &y.c1);
        put(&mut out[96..], &y.c0);
    }
    out
}

fn proof_bytes(p: &Proof<Bn254>) -> [u8; PROOF_BYTES] {
    let mut out = [0u8; PROOF_BYTES];
    out[..64].copy_from_slice(&g1_bytes(&p.a));
    out[64..192].copy_from_slice(&g2_bytes(&p.b));
    out[192..].copy_from_slice(&g1_bytes(&p.c));
    out
}
