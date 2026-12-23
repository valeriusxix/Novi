//! The prover as WebAssembly, so the operator needs nothing but Node to run it.
//!
//! Plain exports and a fixed byte layout instead of generated bindings; the
//! other side is packages/prover/src/prover.ts. Numbers are highest byte first.
//!
//! `prove` takes: a random seed (32), the job's tag (32), the client's budget (8)
//! and its salt (32), the time limit (4) and the weights of price, rating and
//! time (3). Then for each of the 16 slots a kind (0 empty, 1 opened, 2 out),
//! the host's id (4) and rating (2), the price (8), the time (4), the salt (32)
//! and the commitment (32). The last four only count where the kind needs them.
//! It answers: the winner's slot (1; 16 for none), its price (8) and time (4),
//! and the proof (256).
#![no_std]

extern crate alloc;

use alloc::{boxed::Box, vec, vec::Vec};
use ark_bn254::Bn254;
use ark_groth16::ProvingKey;
use ark_std::rand::SeedableRng;
use auction_circuit::{fr_from_be, groth16, Award, Bid, Offer, Slot, Terms, SLOTS};
use rand_chacha::ChaCha20Rng;

const HEAD: usize = 32 + 32 + 8 + 32 + 4 + 3;
const PER_SLOT: usize = 1 + 4 + 2 + 8 + 4 + 32 + 32;
const INPUT: usize = HEAD + SLOTS * PER_SLOT;
const OUTPUT: usize = 1 + 8 + 4 + groth16::PROOF_BYTES;

/// Room for `len` bytes, for the caller to fill and hand to `load_key` or `prove`, which free it.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}

/// # Safety
/// `ptr` and `len` must come from one call of `alloc`, and be used only once.
unsafe fn take(ptr: *mut u8, len: usize) -> Vec<u8> {
    unsafe { Box::from_raw(core::ptr::slice_from_raw_parts_mut(ptr, len)) }.into_vec()
}

/// Read the proving key. Returns a handle for `prove`, or 0 if this is not a key.
///
/// # Safety
/// See `take`.
#[no_mangle]
pub unsafe extern "C" fn load_key(ptr: *mut u8, len: usize) -> *const ProvingKey<Bn254> {
    match groth16::read_key(&unsafe { take(ptr, len) }) {
        Ok(key) => Box::into_raw(Box::new(key)),
        Err(_) => core::ptr::null(),
    }
}

/// Award a job by the rules and prove it. Returns where the answer is, or 0 if the input makes no sense.
///
/// # Safety
/// See `take`; `key` must come from `load_key`.
#[no_mangle]
pub unsafe extern "C" fn prove(key: *const ProvingKey<Bn254>, ptr: *mut u8, len: usize) -> *const u8 {
    let input = unsafe { take(ptr, len) };
    match run(unsafe { &*key }, &input) {
        Some(out) => Box::into_raw(Box::new(out)) as *const u8,
        None => core::ptr::null(),
    }
}

fn run(key: &ProvingKey<Bn254>, input: &[u8]) -> Option<[u8; OUTPUT]> {
    if input.len() != INPUT {
        return None;
    }
    let bytes32 = |at: usize| -> [u8; 32] { input[at..at + 32].try_into().unwrap() };
    let u64_at = |at: usize| u64::from_be_bytes(input[at..at + 8].try_into().unwrap());
    let u32_at = |at: usize| u32::from_be_bytes(input[at..at + 4].try_into().unwrap());
    let terms = Terms {
        budget: u64_at(64),
        budget_salt: fr_from_be(&bytes32(72))?,
        max_time: u32_at(104),
        weights: input[108..111].try_into().unwrap(),
    };
    let mut slots = [Slot::Empty; SLOTS];
    for (i, slot) in slots.iter_mut().enumerate() {
        let at = HEAD + i * PER_SLOT;
        let host_id = u32_at(at + 1);
        let rating = u16::from_be_bytes(input[at + 5..at + 7].try_into().unwrap());
        *slot = match input[at] {
            0 => Slot::Empty,
            1 => {
                let offer = Offer { price: u64_at(at + 7), time: u32_at(at + 15) };
                Slot::Opened(Bid { host_id, rating, offer, salt: fr_from_be(&bytes32(at + 19))? })
            }
            2 => Slot::Out { host_id, rating, commitment: fr_from_be(&bytes32(at + 51))? },
            _ => return None,
        };
    }
    let award = Award::by_the_rules(fr_from_be(&bytes32(32))?, terms, slots);
    let proof = groth16::prove(key, &award, &mut ChaCha20Rng::from_seed(bytes32(0))).ok()?;
    let mut out = [0u8; OUTPUT];
    out[0] = award.winner as u8;
    out[1..9].copy_from_slice(&award.offer.price.to_be_bytes());
    out[9..13].copy_from_slice(&award.offer.time.to_be_bytes());
    out[13..].copy_from_slice(&proof);
    Some(out)
}

#[global_allocator]
static ALLOC: dlmalloc::GlobalDlmalloc = dlmalloc::GlobalDlmalloc;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}
