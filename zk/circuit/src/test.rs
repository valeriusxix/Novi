use super::*;
use ark_relations::r1cs::ConstraintSystem;
use ark_std::rand::{rngs::StdRng, Rng, SeedableRng};

const TAG: u64 = 77;
const EVEN: [u8; 3] = [50, 30, 20];

fn rated(host_id: u32, rating: u16, price: u64, time: u32) -> Slot {
    Slot::Opened(Bid { host_id, rating, offer: Offer { price, time }, salt: Fr::from(1000 + host_id as u64) })
}

fn bid(host_id: u32, price: u64, time: u32) -> Slot {
    rated(host_id, 500, price, time)
}

fn slots(bids: &[Slot]) -> [Slot; SLOTS] {
    core::array::from_fn(|i| bids.get(i).copied().unwrap_or_default())
}

fn terms(budget: u64, max_time: u32, weights: [u8; 3]) -> Terms {
    Terms { budget, budget_salt: Fr::from(9u64), max_time, weights }
}

fn holds(award: Award) -> bool {
    let cs = ConstraintSystem::<Fr>::new_ref();
    award.generate_constraints(cs.clone()).unwrap();
    cs.is_satisfied().unwrap()
}

fn award(terms: Terms, bids: &[Slot]) -> Award {
    Award::by_the_rules(Fr::from(TAG), terms, slots(bids))
}

/// The same job with the operator claiming something else.
fn claims(mut a: Award, winner: u32, offer: Offer) -> Award {
    a.winner = winner;
    a.offer = offer;
    a
}

fn offer_of(a: &Award, slot: u32) -> Offer {
    match a.slots.get(slot as usize) {
        Some(Slot::Opened(b)) => b.offer,
        _ => Offer::default(),
    }
}

#[test]
fn poseidon_is_circomlibs() {
    let h = poseidon::hash4([1u64, 2, 3, 4].map(Fr::from));
    let hex: String = fr_to_be(h).iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(hex, "299c867db6c1fdd79dcefa40e4510b9837e60ebb1ce0663dbaa525df65250465");
    assert_eq!(fr_from_be(&fr_to_be(h)), Some(h));
    assert_eq!(fr_from_be(&[0xff; 32]), None);
}

#[test]
fn each_part_of_the_score_can_decide() {
    let bids = [rated(1, 500, 40, 600), rated(2, 900, 60, 600), rated(3, 500, 60, 60)];
    for (weights, winner) in [([100, 0, 0], 0), ([0, 100, 0], 1), ([0, 0, 100], 2), ([90, 5, 5], 0), ([10, 80, 10], 1), ([10, 10, 80], 2)] {
        let a = award(terms(100, 1000, weights), &bids);
        assert_eq!(a.winner, winner, "{weights:?}");
        assert_eq!(a.offer, offer_of(&a, winner));
        assert!(holds(a), "{weights:?}");
    }
}

#[test]
fn rules_at_the_edges() {
    let big = u64::MAX;
    for (t, bids, winner) in [
        (terms(100, 60, EVEN), vec![], NO_WINNER),
        (terms(100, 60, EVEN), vec![bid(1, 100, 60)], 0),                    // exactly at both limits
        (terms(100, 60, EVEN), vec![bid(1, 101, 1)], NO_WINNER),             // over the budget
        (terms(100, 60, EVEN), vec![bid(1, 1, 61)], NO_WINNER),              // over the time
        (terms(100, 60, EVEN), vec![bid(1, 1, 61), bid(2, 100, 60)], 1),     // a better offer that does not qualify
        (terms(100, 60, EVEN), vec![bid(1, 50, 30), bid(2, 50, 30)], 0),     // the same: the earlier one
        (terms(100, 60, EVEN), vec![bid(1, 70, 30), bid(2, 50, 30), bid(3, 50, 30)], 1),
        (terms(0, 60, EVEN), vec![bid(1, 0, 30), bid(2, 0, 20)], 0),         // no budget, so nothing to tell them apart
        (terms(big, u32::MAX, EVEN), vec![bid(1, big, u32::MAX), bid(u32::MAX - 1, big - 1, u32::MAX)], 1),
        (terms(big, u32::MAX, [100, 0, 0]), vec![rated(1, 1000, 0, 0), rated(2, 0, 1, u32::MAX)], 0),
    ] {
        let a = award(t, &bids);
        assert_eq!(a.winner, winner, "{t:?} {bids:?}");
        assert!(holds(a), "{t:?} {bids:?}");
    }
    let full: Vec<Slot> = (0..SLOTS as u32).map(|i| bid(i, 90 - i as u64, 50)).collect();
    let a = award(terms(100, 60, EVEN), &full);
    assert_eq!(a.winner, 15);
    assert!(holds(a));
}

#[test]
fn bids_that_are_out_take_no_part() {
    let out = Slot::Out { host_id: 5, rating: 1000, commitment: Fr::from(123u64) };
    let a = award(terms(100, 60, EVEN), &[out, bid(1, 60, 30), bid(2, 70, 30)]);
    assert_eq!(a.winner, 1);
    assert!(holds(a.clone()));
    assert!(!holds(claims(a, 0, Offer::default())));
    assert!(holds(award(terms(100, 60, EVEN), &[out])));
}

#[test]
fn the_operator_cannot_claim_another_outcome() {
    let a = award(terms(100, 60, EVEN), &[bid(4, 40, 30), bid(1, 25, 30), bid(9, 31, 20), bid(7, 200, 1)]);
    let right = (a.winner, a.offer);
    for winner in 0..=NO_WINNER {
        for offer in [offer_of(&a, winner), right.1, Offer::default(), Offer { price: right.1.price + 1, ..right.1 }, Offer { time: right.1.time + 1, ..right.1 }] {
            if (winner, offer) != right {
                assert!(!holds(claims(a.clone(), winner, offer)), "winner {winner} with {offer:?}");
            }
        }
    }
    // The same offer twice: the later one cannot be picked.
    let level = award(terms(100, 60, EVEN), &[bid(1, 50, 30), bid(2, 50, 30)]);
    assert!(!holds(claims(level, 1, Offer { price: 50, time: 30 })));
    // Nobody qualifies: none of them can be made to win.
    let dear = award(terms(100, 60, EVEN), &[bid(1, 101, 30), bid(2, 50, 61)]);
    for i in 0..2 {
        assert!(!holds(claims(dear.clone(), i, offer_of(&dear, i))));
    }
    // Somebody qualifies: the operator cannot say that nobody does.
    assert!(!holds(claims(award(terms(100, 60, EVEN), &[bid(1, 100, 60)]), NO_WINNER, Offer::default())));
}

/// Swap what the contract passes in: the proof is about what is on chain, not about numbers of the operator's choosing.
#[test]
fn proofs_are_tied_to_what_is_on_chain() {
    let key = groth16::setup(&mut StdRng::seed_from_u64(1));
    let mut rng = StdRng::seed_from_u64(2);
    let a = award(terms(100, 60, EVEN), &[bid(4, 40, 30), bid(1, 25, 30), bid(9, 31, 20)]);
    let inputs = a.public_inputs();
    assert_eq!(inputs.len(), PUBLIC_INPUTS);
    let proof = ark_groth16::Groth16::<ark_bn254::Bn254>::create_random_proof_with_reduction(a.clone(), &key, &mut rng).unwrap();
    assert!(groth16::verify(&key.vk, &inputs, &proof));
    for i in 0..PUBLIC_INPUTS {
        let mut other = inputs.clone();
        other[i] += Fr::from(1u64);
        assert!(!groth16::verify(&key.vk, &other, &proof), "input {i}");
    }
    let again = groth16::read_key(&groth16::write_key(&key)).unwrap();
    assert!(again == key);
}

/// A commitment copied by another host does not open under that host's id, nor for another job.
#[test]
fn copied_commitments_do_not_open() {
    let theirs = Bid { host_id: 1, rating: 500, offer: Offer { price: 25, time: 9 }, salt: Fr::from(5u64) };
    let copied = Bid { host_id: 2, ..theirs };
    assert_ne!(theirs.commitment(Fr::from(TAG)), copied.commitment(Fr::from(TAG)));
    assert_ne!(theirs.commitment(Fr::from(TAG)), theirs.commitment(Fr::from(TAG + 1)));
}

/// Another budget than the one committed to: the public commitment stays, the claimed budget moves.
#[test]
fn the_budget_is_the_one_that_was_sealed() {
    let a = award(terms(100, 60, EVEN), &[bid(1, 50, 30)]);
    let commitment = a.terms.budget_commitment();
    assert_ne!(commitment, terms(101, 60, EVEN).budget_commitment());
    assert_ne!(commitment, Terms { budget_salt: Fr::from(10u64), ..a.terms }.budget_commitment());
    assert_eq!(a.public_inputs()[22], commitment);
    assert_eq!(a.public_inputs()[23], Fr::from(100u64));
}

#[test]
fn random_jobs() {
    let mut rng = StdRng::seed_from_u64(3);
    for round in 0..40 {
        // Few different numbers, so that ties and offers right at the limits turn up often.
        let price = rng.gen_range(0..=100u8);
        let rating = rng.gen_range(0..=100 - price);
        let t = terms(rng.gen_range(1..8), rng.gen_range(1..6), [price, rating, 100 - price - rating]);
        let bids: Vec<Slot> = (0..rng.gen_range(0..=SLOTS as u32))
            .map(|i| match rng.gen_range(0..8) {
                0 => Slot::Out { host_id: i, rating: 0, commitment: Fr::from(rng.gen::<u64>()) },
                _ => rated(i, 250 * rng.gen_range(0..=4), rng.gen_range(0..9), rng.gen_range(0..7)),
            })
            .collect();
        let a = award(t, &bids);
        assert!(holds(a.clone()), "{a:?}");
        // The rules again, written another way.
        let able = |i: u32| matches!(a.slots[i as usize], Slot::Opened(b) if b.offer.price <= t.budget && b.offer.time <= t.max_time);
        let score = |i: u32| if let Slot::Opened(b) = a.slots[i as usize] { t.score(b.offer, b.rating) } else { 0 };
        let expected = (0..SLOTS as u32).filter(|i| able(*i)).max_by_key(|i| (score(*i), core::cmp::Reverse(*i))).unwrap_or(NO_WINNER);
        assert_eq!(a.winner, expected);
        let wrong = (expected + 1 + round % SLOTS as u32) % (SLOTS as u32 + 1);
        assert!(!holds(claims(a.clone(), wrong, offer_of(&a, wrong))), "{a:?} claimed {wrong}");
    }
}

#[test]
fn its_shape_never_changes() {
    let size = |a: Award| {
        let cs = ConstraintSystem::<Fr>::new_ref();
        a.generate_constraints(cs.clone()).unwrap();
        (cs.num_constraints(), cs.num_witness_variables(), cs.num_instance_variables())
    };
    let shape = size(blank());
    println!("constraints, witnesses, inputs: {shape:?}");
    assert_eq!(size(award(terms(100, 60, EVEN), &[bid(4, 40, 1), bid(1, 25, 2), bid(9, 131, 3)])), shape);
    assert!(shape.0 < 16384 - PUBLIC_INPUTS, "one more doubling of the proving key");
}
