//! The prover as WebAssembly, so the relay needs nothing but Node to run it.
//!
//! Plain exports and a fixed byte layout instead of generated bindings; the
//! other side is packages/prover/src/prover.ts. Numbers are highest byte first.
//!
//! `prove` takes: a random seed (32), the auction's tag (32), the renter's
//! maximum (8), then for each of the 8 slots a kind (0 empty, 1 opened,
//! 2 unreadable), the host id (4), the price (8), the salt (32) and the
//! commitment (32). The last three only count where the kind needs them.
//! It answers: the winner's slot (1; 8 for none), the clearing price (8) and
//! the proof (256).
#![no_std]

extern crate alloc;

use alloc::{boxed::Box, vec, vec::Vec};
use ark_bn254::Bn254;
use ark_groth16::ProvingKey;
use ark_std::rand::SeedableRng;
use auction_circuit::{fr_from_be, groth16, Auction, Bid, Slot, SLOTS};
use rand_chacha::ChaCha20Rng;

const HEAD: usize = 32 + 32 + 8;
const PER_SLOT: usize = 1 + 4 + 8 + 32 + 32;
const INPUT: usize = HEAD + SLOTS * PER_SLOT;
const OUTPUT: usize = 1 + 8 + groth16::PROOF_BYTES;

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

/// Clear an auction and prove it. Returns where the answer is, or 0 if the input makes no sense.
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
    let number = |at: usize| u64::from_be_bytes(input[at..at + 8].try_into().unwrap());
    let mut slots = [Slot::Empty; SLOTS];
    for (i, slot) in slots.iter_mut().enumerate() {
        let at = HEAD + i * PER_SLOT;
        let host_id = u32::from_be_bytes(input[at + 1..at + 5].try_into().unwrap());
        *slot = match input[at] {
            0 => Slot::Empty,
            1 => Slot::Opened(Bid { host_id, price: number(at + 5), salt: fr_from_be(&bytes32(at + 13))? }),
            2 => Slot::Unreadable { host_id, commitment: fr_from_be(&bytes32(at + 45))? },
            _ => return None,
        };
    }
    let auction = Auction::cleared(fr_from_be(&bytes32(32))?, number(64), slots);
    let proof = groth16::prove(key, &auction, &mut ChaCha20Rng::from_seed(bytes32(0))).ok()?;
    let mut out = [0u8; OUTPUT];
    out[0] = auction.outcome.winner as u8;
    out[1..9].copy_from_slice(&auction.outcome.price.to_be_bytes());
    out[9..].copy_from_slice(&proof);
    Some(out)
}

#[global_allocator]
static ALLOC: dlmalloc::GlobalDlmalloc = dlmalloc::GlobalDlmalloc;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}
