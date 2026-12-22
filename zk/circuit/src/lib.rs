//! # The clearing proof
//!
//! Shows that a sealed-bid auction was cleared by its own rules, without
//! showing any bid.
//!
//! Hosts commit to a price per second for a job. When bidding is over the relay
//! opens the bids and names a winner and a price. This circuit proves, about the
//! commitments that are on chain:
//!
//! - the winner is the lowest bid, and the earlier one if two are the same;
//! - that bid is no more than the renter's maximum;
//! - the clearing price is what the runner-up asked, or the renter's maximum if
//!   that is lower or there was no other bid (a second-price auction, so asking
//!   its true price is every host's best move);
//! - or, if the relay names no winner, that every bid was above the maximum.
//!
//! The proof gives away nothing else: not the winner's own price, not whose
//! price set the clearing price, and not what the others asked.
//!
//! A bid's commitment is `Poseidon(tag, host id, price, salt)`. The tag stands
//! for one auction in one contract on one network, so a commitment copied from
//! another host or another auction does not open.
#![cfg_attr(not(test), no_std)]

extern crate alloc;

use alloc::vec::Vec;
use ark_bn254::Fr;
use ark_ff::{BigInteger, PrimeField, Zero};
use ark_r1cs_std::{alloc::AllocVar, boolean::Boolean, eq::EqGadget, fields::fp::FpVar, fields::FieldVar, R1CSVar};
use ark_relations::r1cs::{ConstraintSynthesizer, ConstraintSystemRef, SynthesisError};

pub mod groth16;
mod params;
pub mod poseidon;

/// The most bids one auction takes. The market contract has the same limit.
pub const SLOTS: usize = 8;
/// What the relay names as the winner when no bid was low enough.
pub const NO_WINNER: u32 = SLOTS as u32;
/// How many numbers the contract passes to the verifier.
pub const PUBLIC_INPUTS: usize = 3 + SLOTS + 4;

/// An opened bid.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bid {
    pub host_id: u32,
    pub price: u64,
    pub salt: Fr,
}

impl Bid {
    pub fn commitment(&self, tag: Fr) -> Fr {
        poseidon::hash4([tag, Fr::from(self.host_id), Fr::from(self.price), self.salt])
    }
}

/// One of the auction's places. The contract fills them in the order bids arrive.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Slot {
    /// Nobody bid here.
    #[default]
    Empty,
    Opened(Bid),
    /// A bid the relay could not open, so it takes no part. The contract
    /// publishes which ones these are, and the relay's evidence for each.
    Unreadable { host_id: u32, commitment: Fr },
}

/// How an auction ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Outcome {
    /// The winner's slot, or `NO_WINNER`.
    pub winner: u32,
    /// What the winner is paid per second (0 without a winner).
    pub price: u64,
}

/// The auction's rules, in the clear. The circuit proves that this was followed.
pub fn clear(slots: &[Slot; SLOTS], max_price: u64) -> Outcome {
    let bids = || slots.iter().enumerate().filter_map(|(i, s)| if let Slot::Opened(b) = s { Some((i, b.price)) } else { None });
    let best = bids().filter(|(_, p)| *p <= max_price).min_by_key(|(i, p)| (*p, *i));
    match best {
        None => Outcome { winner: NO_WINNER, price: 0 },
        Some((winner, _)) => {
            let runner_up = bids().filter(|(i, _)| *i != winner).map(|(_, p)| p).min();
            Outcome { winner: winner as u32, price: runner_up.unwrap_or(max_price).min(max_price) }
        }
    }
}

/// Everything about one auction: what the contract knows, and the opened bids.
#[derive(Clone, Debug)]
pub struct Auction {
    pub tag: Fr,
    pub max_price: u64,
    pub slots: [Slot; SLOTS],
    pub outcome: Outcome,
}

impl Auction {
    /// An auction cleared by the rules.
    pub fn cleared(tag: Fr, max_price: u64, slots: [Slot; SLOTS]) -> Self {
        let outcome = clear(&slots, max_price);
        Auction { tag, max_price, slots, outcome }
    }

    /// The numbers the contract passes to the verifier, in this order. It works them out itself.
    ///
    /// 0 the auction's tag, 1 and 2 the bidders' host ids (four to a number,
    /// 32 bits each), 3 to 10 the commitments (0 in an empty slot), 11 which
    /// slots take part (one bit each), 12 the winner's slot, 13 the clearing
    /// price, 14 the renter's maximum.
    pub fn public_inputs(&self) -> Vec<Fr> {
        let mut out = Vec::with_capacity(PUBLIC_INPUTS);
        out.push(self.tag);
        let ids: Vec<u32> = self.slots.iter().map(host_id_of).collect();
        for four in ids.chunks(4) {
            out.push(Fr::from(four.iter().rev().fold(0u128, |acc, id| (acc << 32) | *id as u128)));
        }
        let mut mask = 0u64;
        for (i, slot) in self.slots.iter().enumerate() {
            out.push(match slot {
                Slot::Empty => Fr::zero(),
                Slot::Opened(b) => {
                    mask |= 1 << i;
                    b.commitment(self.tag)
                }
                Slot::Unreadable { commitment, .. } => *commitment,
            });
        }
        out.push(Fr::from(mask));
        out.push(Fr::from(self.outcome.winner));
        out.push(Fr::from(self.outcome.price));
        out.push(Fr::from(self.max_price));
        out
    }
}

fn host_id_of(slot: &Slot) -> u32 {
    match slot {
        Slot::Empty => 0,
        Slot::Opened(b) => b.host_id,
        Slot::Unreadable { host_id, .. } => *host_id,
    }
}

/// `bits` as a number, lowest bit first.
fn number(bits: &[Boolean<Fr>]) -> FpVar<Fr> {
    let mut sum = FpVar::zero();
    let mut weight = Fr::from(1u64);
    for bit in bits {
        sum += FpVar::from(bit.clone()) * weight;
        weight += weight;
    }
    sum
}

fn witness_bits(cs: &ConstraintSystemRef<Fr>, value: u64, n: usize) -> Result<Vec<Boolean<Fr>>, SynthesisError> {
    (0..n).map(|i| Boolean::new_witness(cs.clone(), || Ok((value >> i) & 1 == 1))).collect()
}

/// Enforce 0 <= x < 2^64. A difference that went below zero wraps round to a
/// number of about 254 bits, so this is also how the circuit compares.
fn enforce_u64(cs: &ConstraintSystemRef<Fr>, x: &FpVar<Fr>) -> Result<(), SynthesisError> {
    // While the keys are made there is no value yet: any will do.
    let value = x.value().map(|v| v.into_bigint().0[0]).unwrap_or(0);
    number(&witness_bits(cs, value, 64)?).enforce_equal(x)
}

impl ConstraintSynthesizer<Fr> for Auction {
    fn generate_constraints(self, cs: ConstraintSystemRef<Fr>) -> Result<(), SynthesisError> {
        let public: Vec<FpVar<Fr>> = self
            .public_inputs()
            .into_iter()
            .map(|v| FpVar::new_input(cs.clone(), || Ok(v)))
            .collect::<Result<_, _>>()?;
        let tag = &public[0];
        let commitments = &public[3..3 + SLOTS];
        let [mask, winner, clearing, max_price] = &public[3 + SLOTS..] else { unreachable!() };

        // Which slots take part.
        let opened: Vec<Boolean<Fr>> = self
            .slots
            .iter()
            .map(|s| Boolean::new_witness(cs.clone(), || Ok(matches!(s, Slot::Opened(_)))))
            .collect::<Result<_, _>>()?;
        number(&opened).enforce_equal(mask)?;

        // The bidders' ids, unpacked.
        let mut ids = Vec::with_capacity(SLOTS);
        for (half, packed) in self.slots.chunks(4).zip(&public[1..3]) {
            let mut all = Vec::with_capacity(128);
            for slot in half {
                let bits = witness_bits(&cs, host_id_of(slot) as u64, 32)?;
                ids.push(number(&bits));
                all.extend(bits);
            }
            number(&all).enforce_equal(packed)?;
        }

        // Every bid that takes part opens its commitment, to a price of 64 bits.
        let mut prices = Vec::with_capacity(SLOTS);
        for (i, slot) in self.slots.iter().enumerate() {
            let (price, salt) = if let Slot::Opened(b) = slot { (b.price, b.salt) } else { (0, Fr::zero()) };
            let price = number(&witness_bits(&cs, price, 64)?);
            let salt = FpVar::new_witness(cs.clone(), || Ok(salt))?;
            let opens_to = poseidon::hash4_var([tag, &ids[i], &price, &salt])?;
            // opened * (opens_to - commitment) = 0
            (opens_to - &commitments[i]).mul_equals(&opened[i].clone().into(), &FpVar::zero())?;
            prices.push(price);
        }

        // One winner, who takes part, or none.
        let wins: Vec<Boolean<Fr>> = (0..=SLOTS)
            .map(|i| Boolean::new_witness(cs.clone(), || Ok(self.outcome.winner as usize == i)))
            .collect::<Result<_, _>>()?;
        let wins_n: Vec<FpVar<Fr>> = wins.iter().map(|b| b.clone().into()).collect();
        let nobody = &wins_n[SLOTS];
        wins_n.iter().fold(FpVar::zero(), |a, w| a + w).enforce_equal(&FpVar::one())?;
        wins_n.iter().enumerate().fold(FpVar::zero(), |a, (i, w)| a + w * Fr::from(i as u64)).enforce_equal(winner)?;
        for i in 0..SLOTS {
            // wins * (1 - opened) = 0
            let left_out: FpVar<Fr> = FpVar::one() - FpVar::from(opened[i].clone());
            wins_n[i].mul_equals(&left_out, &FpVar::zero())?;
        }

        // What the others are compared with: the winning price, or the maximum if nobody won.
        let mut base = nobody * max_price;
        for i in 0..SLOTS {
            base += &wins_n[i] * &prices[i];
        }
        enforce_u64(&cs, &(max_price - &base))?;

        // `rivals[i]` is 1 for a bid that takes part and did not win.
        let rivals: Vec<FpVar<Fr>> = (0..SLOTS).map(|i| FpVar::from(opened[i].clone()) - &wins_n[i]).collect();
        for i in 0..SLOTS {
            // A rival is above the winner, or level with it if it came later. If nobody won, all are above the maximum.
            let must_beat_ties = wins_n[i + 1..].iter().fold(FpVar::zero(), |a, w| a + w);
            enforce_u64(&cs, &(&rivals[i] * (&prices[i] - &base - must_beat_ties)))?;
            // And no rival asked for less than the clearing price.
            enforce_u64(&cs, &(&rivals[i] * (&prices[i] - clearing)))?;
        }
        enforce_u64(&cs, &(max_price - clearing))?;

        // The clearing price is a real one: some rival's, or the maximum. Without a winner it is 0.
        let source = self.price_source();
        let from: Vec<Boolean<Fr>> = (0..=SLOTS).map(|i| Boolean::new_witness(cs.clone(), || Ok(source == Some(i)))).collect::<Result<_, _>>()?;
        let from_n: Vec<FpVar<Fr>> = from.iter().map(|b| b.clone().into()).collect();
        from_n.iter().fold(FpVar::zero(), |a, s| a + s).enforce_equal(&(FpVar::one() - nobody))?;
        let mut price = &from_n[SLOTS] * max_price;
        for i in 0..SLOTS {
            from_n[i].mul_equals(&(FpVar::one() - &rivals[i]), &FpVar::zero())?;
            price += &from_n[i] * &prices[i];
        }
        price.enforce_equal(clearing)
    }
}

impl Auction {
    /// Where the clearing price came from: a rival's slot, or `SLOTS` for the maximum.
    fn price_source(&self) -> Option<usize> {
        if self.outcome.winner == NO_WINNER {
            return None;
        }
        let rival = self.slots.iter().enumerate().find(|(i, s)| *i != self.outcome.winner as usize && matches!(s, Slot::Opened(b) if b.price == self.outcome.price));
        Some(rival.map_or(SLOTS, |(i, _)| i))
    }
}

/// An auction for making the keys: only its shape counts.
pub fn blank() -> Auction {
    Auction::cleared(Fr::zero(), 0, [Slot::Empty; SLOTS])
}

/// 32 bytes, highest first, as a field element. None if they stand for a number that is too large.
pub fn fr_from_be(bytes: &[u8; 32]) -> Option<Fr> {
    let mut limbs = [0u64; 4];
    for (i, limb) in limbs.iter_mut().enumerate() {
        *limb = u64::from_be_bytes(bytes[24 - 8 * i..32 - 8 * i].try_into().unwrap());
    }
    Fr::from_bigint(ark_ff::BigInt(limbs))
}

pub fn fr_to_be(x: Fr) -> [u8; 32] {
    x.into_bigint().to_bytes_be().try_into().unwrap()
}

#[cfg(test)]
mod test;
