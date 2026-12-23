//! # The award proof
//!
//! Shows that a job went to the best of its sealed bids, without showing the
//! others.
//!
//! A bid is a price for the whole job and the time the host promises to take.
//! The client's budget is sealed in the same way until bidding ends. The
//! operator then opens everything and names a winner. This circuit proves,
//! about the commitments that are on chain:
//!
//! - the budget it shows is the one the client committed to;
//! - the winner's price is within the budget, and its time within the client's
//!   limit;
//! - no other bid that is within both has a better score, and none that came
//!   earlier has the same one;
//! - the price and time it shows are the ones the winner committed to;
//! - or, if it names no winner, that no bid was within both.
//!
//! The proof gives away nothing else about the losing bids.
//!
//! A bid's commitment is `Poseidon(tag, host id, offer, salt)`, where the offer
//! is the price and the time in one number. The tag stands for one job in one
//! contract on one network, so a commitment copied from another host or another
//! job does not open.
//!
//! ## The score
//!
//! Three shares, each from 0 to 1, weighed as the client asked:
//!
//! - price: how far under the budget, `(budget - price) / budget`;
//! - rating: the host's rating on chain, out of 1000;
//! - time: how far under the limit, `(max_time - time) / max_time`.
//!
//! The circuit compares the sum multiplied by `1000 * budget * max_time`, so
//! that there is nothing to divide and nothing to round.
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

/// The most bids one job takes. The market contract has the same limit.
pub const SLOTS: usize = 16;
/// What the operator names as the winner when no bid was within the client's limits.
pub const NO_WINNER: u32 = SLOTS as u32;
/// The best rating there is.
pub const MAX_RATING: u16 = 1000;
/// In a budget's commitment, this stands where a bid has its host's id.
pub const CLIENT: u32 = u32::MAX;
/// How many numbers the contract passes to the verifier.
pub const PUBLIC_INPUTS: usize = 1 + SLOTS / 4 + SLOTS + 6;

/// A score is below this many bits: 100 (weights) * 1000 * 2^64 (budget) * 2^32 (time).
const SCORE_BITS: usize = 113;

/// What a host offers: the job for this price, within this many seconds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Offer {
    pub price: u64,
    pub time: u32,
}

impl Offer {
    fn packed(&self) -> Fr {
        Fr::from(self.price as u128 | (self.time as u128) << 64)
    }
}

/// An opened bid.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bid {
    pub host_id: u32,
    /// The host's rating when it bid, out of `MAX_RATING`.
    pub rating: u16,
    pub offer: Offer,
    pub salt: Fr,
}

impl Bid {
    pub fn commitment(&self, tag: Fr) -> Fr {
        poseidon::hash4([tag, Fr::from(self.host_id), self.offer.packed(), self.salt])
    }
}

/// One of the job's places. The contract fills them in the order bids arrive.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Slot {
    /// Nobody bid here.
    #[default]
    Empty,
    Opened(Bid),
    /// A bid that takes no part: it could not be opened, or its host has had
    /// its chance at this job, or does not stand by for it.
    Out { host_id: u32, rating: u16, commitment: Fr },
}

/// What the client said, and its budget opened.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Terms {
    pub budget: u64,
    pub budget_salt: Fr,
    /// The most time the client gives, in seconds.
    pub max_time: u32,
    /// What counts for how much: price, rating, time. They add up to 100.
    pub weights: [u8; 3],
}

impl Terms {
    pub fn budget_commitment(&self) -> Fr {
        poseidon::hash4([Fr::zero(), Fr::from(CLIENT), Fr::from(self.budget), self.budget_salt])
    }

    fn allows(&self, o: Offer) -> bool {
        o.price <= self.budget && o.time <= self.max_time
    }

    /// The score of an offer that is within the limits, times `1000 * budget * max_time`.
    pub fn score(&self, o: Offer, rating: u16) -> u128 {
        let [price, trust, time] = self.weights.map(u128::from);
        let (budget, max_time) = (self.budget as u128, self.max_time as u128);
        1000 * (price * (budget - o.price as u128) * max_time + time * (max_time - o.time as u128) * budget) + trust * rating as u128 * budget * max_time
    }
}

/// The market's rules, in the clear: the winner's slot, or `NO_WINNER`. The
/// circuit proves that this was followed.
pub fn best(terms: &Terms, slots: &[Slot; SLOTS]) -> u32 {
    let mut best = (NO_WINNER, 0);
    for (i, slot) in slots.iter().enumerate() {
        let Slot::Opened(b) = slot else { continue };
        if terms.allows(b.offer) {
            let score = terms.score(b.offer, b.rating);
            if best.0 == NO_WINNER || score > best.1 {
                best = (i as u32, score);
            }
        }
    }
    best.0
}

/// Everything about one award: what the contract knows, and the opened bids.
#[derive(Clone, Debug)]
pub struct Award {
    pub tag: Fr,
    pub terms: Terms,
    pub slots: [Slot; SLOTS],
    pub winner: u32,
    /// The winner's offer. Zeros without a winner.
    pub offer: Offer,
}

impl Award {
    /// A job awarded by the rules.
    pub fn by_the_rules(tag: Fr, terms: Terms, slots: [Slot; SLOTS]) -> Self {
        let winner = best(&terms, &slots);
        let offer = match slots.get(winner as usize) {
            Some(Slot::Opened(b)) => b.offer,
            _ => Offer::default(),
        };
        Award { tag, terms, slots, winner, offer }
    }

    /// The numbers the contract passes to the verifier, in this order. It works them out itself.
    ///
    /// - 0: the job's tag
    /// - 1 to 4: the bidders, four to a number, each a host id (32 bits) and its rating (16)
    /// - 5 to 20: the commitments (0 in an empty slot)
    /// - 21: which slots take part, one bit each
    /// - 22, 23: the budget's commitment, and the budget
    /// - 24: the client's time limit (32 bits) and three weights (8 bits each)
    /// - 25, 26: the winner's slot, and its offer: price (64 bits) and time (32)
    pub fn public_inputs(&self) -> Vec<Fr> {
        let mut out = Vec::with_capacity(PUBLIC_INPUTS);
        out.push(self.tag);
        for four in self.slots.chunks(4) {
            let packed = four.iter().rev().map(who).fold([0u64; 4], |n, (id, rating)| shl48(n, id as u64 | (rating as u64) << 32));
            out.push(Fr::from_bigint(ark_ff::BigInt(packed)).expect("192 bits"));
        }
        let mut mask = 0u64;
        for (i, slot) in self.slots.iter().enumerate() {
            out.push(match slot {
                Slot::Empty => Fr::zero(),
                Slot::Opened(b) => {
                    mask |= 1 << i;
                    b.commitment(self.tag)
                }
                Slot::Out { commitment, .. } => *commitment,
            });
        }
        let [price, rating, time] = self.terms.weights.map(u64::from);
        out.push(Fr::from(mask));
        out.push(self.terms.budget_commitment());
        out.push(Fr::from(self.terms.budget));
        out.push(Fr::from(self.terms.max_time as u64 | price << 32 | rating << 40 | time << 48));
        out.push(Fr::from(self.winner));
        out.push(self.offer.packed());
        out
    }
}

fn who(slot: &Slot) -> (u32, u16) {
    match slot {
        Slot::Empty => (0, 0),
        Slot::Opened(b) => (b.host_id, b.rating),
        Slot::Out { host_id, rating, .. } => (*host_id, *rating),
    }
}

/// A 256-bit number (lowest 64 bits first) moved up by 48 bits, with `low` in the space.
fn shl48(n: [u64; 4], low: u64) -> [u64; 4] {
    core::array::from_fn(|i| (n[i] << 48) | if i == 0 { low } else { n[i - 1] >> 16 })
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

fn witness_bits(cs: &ConstraintSystemRef<Fr>, value: u128, n: usize) -> Result<Vec<Boolean<Fr>>, SynthesisError> {
    (0..n).map(|i| Boolean::new_witness(cs.clone(), || Ok((value >> i) & 1 == 1))).collect()
}

/// Enforce 0 <= x < 2^bits. A difference that went below zero wraps round to a
/// number of about 254 bits, so this is also how the circuit compares.
fn enforce_fits(cs: &ConstraintSystemRef<Fr>, x: &FpVar<Fr>, bits: usize) -> Result<(), SynthesisError> {
    // While the keys are made there is no value yet: any will do.
    let value = x.value().map(|v| v.into_bigint().0).map(|l| l[0] as u128 | (l[1] as u128) << 64).unwrap_or(0);
    number(&witness_bits(cs, value, bits)?).enforce_equal(x)
}

/// Whether `x <= limit`, for two numbers known to be below 2^bits.
fn is_within(cs: &ConstraintSystemRef<Fr>, x: &FpVar<Fr>, limit: &FpVar<Fr>, bits: usize, value: bool) -> Result<FpVar<Fr>, SynthesisError> {
    let within: FpVar<Fr> = Boolean::new_witness(cs.clone(), || Ok(value))?.into();
    let room = limit - x;
    // within: limit - x is not below zero. Otherwise: x - limit - 1 is not.
    let shown = &within * (&room + &room + FpVar::one()) - &room - FpVar::one();
    enforce_fits(cs, &shown, bits)?;
    Ok(within)
}

fn sum<'a>(of: impl IntoIterator<Item = &'a FpVar<Fr>>) -> FpVar<Fr> {
    of.into_iter().fold(FpVar::zero(), |a, x| a + x)
}

impl ConstraintSynthesizer<Fr> for Award {
    fn generate_constraints(self, cs: ConstraintSystemRef<Fr>) -> Result<(), SynthesisError> {
        let public: Vec<FpVar<Fr>> = self
            .public_inputs()
            .into_iter()
            .map(|v| FpVar::new_input(cs.clone(), || Ok(v)))
            .collect::<Result<_, _>>()?;
        let (tag, rest) = public.split_first().unwrap();
        let (bidders, rest) = rest.split_at(SLOTS / 4);
        let (commitments, rest) = rest.split_at(SLOTS);
        let [mask, budget_commitment, budget, terms, winner, winning_offer] = rest else { unreachable!() };

        // The client's budget opens its commitment. The contract keeps it below 2^64, like the time limit below 2^32.
        let salt = FpVar::new_witness(cs.clone(), || Ok(self.terms.budget_salt))?;
        poseidon::hash4_var([&FpVar::zero(), &FpVar::constant(Fr::from(CLIENT)), budget, &salt])?.enforce_equal(budget_commitment)?;

        // The time limit and the weights, unpacked.
        let [w_price, w_rating, w_time] = self.terms.weights.map(u128::from);
        let packed = self.terms.max_time as u128 | w_price << 32 | w_rating << 40 | w_time << 48;
        let bits = witness_bits(&cs, packed, 56)?;
        number(&bits).enforce_equal(terms)?;
        let max_time = number(&bits[..32]);
        let (w_price, w_rating, w_time) = (number(&bits[32..40]), number(&bits[40..48]), number(&bits[48..]));

        // What a unit of price, rating and time is worth in a score.
        let thousand = Fr::from(MAX_RATING);
        let per_price = &w_price * &max_time * thousand;
        let per_rating = &w_rating * (budget * &max_time);
        let per_time = &w_time * budget * thousand;

        // Which slots take part.
        let opened: Vec<Boolean<Fr>> = self
            .slots
            .iter()
            .map(|s| Boolean::new_witness(cs.clone(), || Ok(matches!(s, Slot::Opened(_)))))
            .collect::<Result<_, _>>()?;
        number(&opened).enforce_equal(mask)?;

        // The bidders' ids and ratings, unpacked.
        let mut ids = Vec::with_capacity(SLOTS);
        let mut ratings = Vec::with_capacity(SLOTS);
        for (four, packed) in self.slots.chunks(4).zip(bidders) {
            let mut all = Vec::with_capacity(192);
            for slot in four {
                let (id, rating) = who(slot);
                let bits = witness_bits(&cs, id as u128 | (rating as u128) << 32, 48)?;
                ids.push(number(&bits[..32]));
                ratings.push(number(&bits[32..]));
                all.extend(bits);
            }
            number(&all).enforce_equal(packed)?;
        }

        // Every bid that takes part opens its commitment. `able` is 1 if it is also within the client's limits.
        let mut offers = Vec::with_capacity(SLOTS);
        let mut scores = Vec::with_capacity(SLOTS);
        let mut able = Vec::with_capacity(SLOTS);
        for (i, slot) in self.slots.iter().enumerate() {
            let (offer, salt) = if let Slot::Opened(b) = slot { (b.offer, b.salt) } else { (Offer::default(), Fr::zero()) };
            let bits = witness_bits(&cs, offer.price as u128 | (offer.time as u128) << 64, 96)?;
            let (offer_n, price, time) = (number(&bits), number(&bits[..64]), number(&bits[64..]));
            let salt = FpVar::new_witness(cs.clone(), || Ok(salt))?;
            let opens_to = poseidon::hash4_var([tag, &ids[i], &offer_n, &salt])?;
            let takes_part: FpVar<Fr> = opened[i].clone().into();
            // takes_part * (opens_to - commitment) = 0
            (opens_to - &commitments[i]).mul_equals(&takes_part, &FpVar::zero())?;

            let affordable = is_within(&cs, &price, budget, 64, offer.price <= self.terms.budget)?;
            let in_time = is_within(&cs, &time, &max_time, 32, offer.time <= self.terms.max_time)?;
            able.push(&takes_part * &affordable * &in_time);
            scores.push(&per_price * (budget - &price) + &per_rating * &ratings[i] + &per_time * (&max_time - &time));
            offers.push(offer_n);
        }

        // One winner, who is able, or none.
        let wins: Vec<FpVar<Fr>> = (0..=SLOTS)
            .map(|i| Boolean::new_witness(cs.clone(), || Ok(self.winner as usize == i)).map(FpVar::from))
            .collect::<Result<_, _>>()?;
        sum(&wins).enforce_equal(&FpVar::one())?;
        wins.iter().enumerate().fold(FpVar::zero(), |a, (i, w)| a + w * Fr::from(i as u64)).enforce_equal(winner)?;
        for i in 0..SLOTS {
            wins[i].mul_equals(&(FpVar::one() - &able[i]), &FpVar::zero())?;
        }
        // "None" only if there is really nobody.
        wins[SLOTS].mul_equals(&sum(&able), &FpVar::zero())?;

        // What the operator shows is the winner's own offer (0 without a winner).
        (0..SLOTS).fold(FpVar::zero(), |a, i| a + &wins[i] * &offers[i]).enforce_equal(winning_offer)?;

        // No other able bid scores better, nor the same if it came earlier.
        let best = (0..SLOTS).fold(FpVar::zero(), |a, i| a + &wins[i] * &scores[i]);
        for i in 0..SLOTS {
            let rival = &able[i] - &wins[i];
            let earlier = sum(&wins[i + 1..SLOTS]);
            enforce_fits(&cs, &(&rival * (&best - &scores[i] - earlier)), SCORE_BITS)?;
        }
        Ok(())
    }
}

/// An award for making the keys: only its shape counts.
pub fn blank() -> Award {
    Award::by_the_rules(Fr::zero(), Terms::default(), [Slot::Empty; SLOTS])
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
