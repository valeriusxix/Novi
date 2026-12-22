use super::*;
use ark_relations::r1cs::ConstraintSystem;
use ark_std::rand::{rngs::StdRng, Rng, SeedableRng};

const TAG: u64 = 77;

fn bid(host_id: u32, price: u64) -> Slot {
    Slot::Opened(Bid { host_id, price, salt: Fr::from(1000 + host_id as u64) })
}

fn slots(bids: &[Slot]) -> [Slot; SLOTS] {
    core::array::from_fn(|i| bids.get(i).copied().unwrap_or_default())
}

fn holds(auction: Auction) -> bool {
    let cs = ConstraintSystem::<Fr>::new_ref();
    auction.generate_constraints(cs.clone()).unwrap();
    cs.is_satisfied().unwrap()
}

fn auction(max_price: u64, bids: &[Slot]) -> Auction {
    Auction::cleared(Fr::from(TAG), max_price, slots(bids))
}

/// The same auction with the relay claiming something else.
fn claims(mut a: Auction, winner: u32, price: u64) -> Auction {
    a.outcome = Outcome { winner, price };
    a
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
fn lowest_wins_and_is_paid_what_the_runner_up_asked() {
    let a = auction(100, &[bid(4, 40), bid(1, 25), bid(9, 31)]);
    assert_eq!(a.outcome, Outcome { winner: 1, price: 31 });
    assert!(holds(a));
}

#[test]
fn rules_at_the_edges() {
    for (max, bids, winner, price) in [
        (100, vec![bid(1, 60)], 0, 100),                                       // alone: paid the maximum
        (100, vec![bid(1, 100)], 0, 100),                                      // exactly the maximum is allowed
        (100, vec![bid(1, 60), bid(2, 400)], 0, 100),                          // a runner-up over the maximum does not lift the price past it
        (100, vec![bid(1, 50), bid(2, 50)], 0, 50),                            // level: the earlier one
        (100, vec![bid(1, 70), bid(2, 50), bid(3, 50)], 1, 50),                //
        (100, vec![bid(1, 101), bid(2, 102)], NO_WINNER, 0),                   // all too expensive
        (0, vec![bid(1, 0), bid(2, 0)], 0, 0),                                 //
        (u64::MAX, vec![bid(1, u64::MAX), bid(u32::MAX, u64::MAX - 1)], 1, u64::MAX), //
        (100, vec![], NO_WINNER, 0),
    ] {
        let a = auction(max, &bids);
        assert_eq!(a.outcome, Outcome { winner, price }, "{bids:?}");
        assert!(holds(a), "{bids:?}");
    }
    let full: Vec<Slot> = (0..SLOTS as u32).map(|i| bid(i, 90 - i as u64)).collect();
    let a = auction(100, &full);
    assert_eq!(a.outcome, Outcome { winner: 7, price: 84 });
    assert!(holds(a));
}

#[test]
fn unreadable_bids_take_no_part() {
    let bad = Slot::Unreadable { host_id: 5, commitment: Fr::from(123u64) };
    let a = auction(100, &[bad, bid(1, 60), bid(2, 70)]);
    assert_eq!(a.outcome, Outcome { winner: 1, price: 70 });
    assert!(holds(a.clone()));
    assert!(!holds(claims(a, 0, 60)));
    assert!(holds(auction(100, &[bad])));
}

#[test]
fn a_relay_cannot_claim_another_outcome() {
    let a = auction(100, &[bid(4, 40), bid(1, 25), bid(9, 31)]);
    for winner in 0..=NO_WINNER {
        for price in [0, 24, 25, 26, 30, 31, 32, 39, 40, 41, 99, 100, 101] {
            if (winner, price) != (1, 31) {
                assert!(!holds(claims(a.clone(), winner, price)), "winner {winner} at {price}");
            }
        }
    }
    // Level bids: the later one cannot be picked.
    let level = auction(100, &[bid(1, 50), bid(2, 50)]);
    assert!(!holds(claims(level.clone(), 1, 50)));
    // Nobody under the maximum: neither can be made to win, and somebody under it cannot be hidden.
    let dear = auction(100, &[bid(1, 101), bid(2, 300)]);
    assert!(!holds(claims(dear, 0, 100)));
    assert!(!holds(claims(auction(100, &[bid(1, 100), bid(2, 300)]), NO_WINNER, 0)));
    // The winner has to be somebody who bid.
    assert!(!holds(claims(level, 3, 50)));
}

/// Swap what the contract passes in: the proof is about the commitments on chain, not ones of the relay's choosing.
#[test]
fn proofs_are_tied_to_what_is_on_chain() {
    let key = groth16::setup(&mut StdRng::seed_from_u64(1));
    let mut rng = StdRng::seed_from_u64(2);
    let a = auction(100, &[bid(4, 40), bid(1, 25), bid(9, 31)]);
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

/// A commitment copied by another host does not open under that host's id.
#[test]
fn copied_commitments_do_not_open() {
    let theirs = Bid { host_id: 1, price: 25, salt: Fr::from(5u64) };
    let copied = Bid { host_id: 2, ..theirs };
    assert_ne!(theirs.commitment(Fr::from(TAG)), copied.commitment(Fr::from(TAG)));
    assert_ne!(theirs.commitment(Fr::from(TAG)), theirs.commitment(Fr::from(TAG + 1)));
}

#[test]
fn random_auctions() {
    let mut rng = StdRng::seed_from_u64(3);
    for _ in 0..60 {
        // Few different prices, so that level bids and ones at the maximum turn up often.
        let max = rng.gen_range(1..12);
        let bids: Vec<Slot> = (0..rng.gen_range(0..=SLOTS as u32))
            .map(|i| match rng.gen_range(0..8) {
                0 => Slot::Unreadable { host_id: i, commitment: Fr::from(rng.gen::<u64>()) },
                _ => Slot::Opened(Bid { host_id: i, price: rng.gen_range(0..14), salt: Fr::from(rng.gen::<u64>()) }),
            })
            .collect();
        let a = auction(max, &bids);
        assert!(holds(a.clone()), "{a:?}");
        let wrong = Outcome { winner: rng.gen_range(0..=NO_WINNER), price: rng.gen_range(0..14) };
        if wrong != a.outcome {
            assert!(!holds(claims(a.clone(), wrong.winner, wrong.price)), "{a:?} claimed {wrong:?}");
        }
    }
}

#[test]
fn its_shape_never_changes() {
    let size = |a: Auction| {
        let cs = ConstraintSystem::<Fr>::new_ref();
        a.generate_constraints(cs.clone()).unwrap();
        (cs.num_constraints(), cs.num_witness_variables(), cs.num_instance_variables())
    };
    let shape = size(blank());
    println!("constraints, witnesses, inputs: {shape:?}");
    assert_eq!(size(auction(100, &[bid(4, 40), bid(1, 25), bid(9, 31)])), shape);
    assert!(shape.0 < 8192 - PUBLIC_INPUTS, "one more doubling of the proving key");
}
