use std::{string::ToString, sync::OnceLock, vec::Vec as StdVec};

use ark_std::rand::SeedableRng;
use auction_circuit::{fr_from_be, fr_to_be, groth16, Auction as Cleared, Bid, Outcome, Slot, NO_WINNER};
use ed25519_dalek::{Signer, SigningKey};
use rand_chacha::ChaCha20Rng;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger, MockAuth, MockAuthInvoke},
    token::StellarAssetClient,
    vec, Address, Bytes, BytesN, Env, IntoVal, String, Vec,
};

use super::*;

extern crate std;

const STAKE: i128 = 10_000;
const START: u64 = 1_800_000_000;
const WINDOW_S: u32 = 20;
/// drand's quicknet.
const GENESIS: u64 = 1_692_803_367;

struct Setup<'a> {
    env: Env,
    client: MarketClient<'a>,
    token: TokenClient<'a>,
    admin: Address,
    relay: Address,
    owner: Address,
}

fn setup<'a>() -> Setup<'a> {
    // Snapshots of every test would be megabytes, and say little.
    let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    env.mock_all_auths();
    env.ledger().set_timestamp(START);
    let [admin, relay, owner] = core::array::from_fn(|_| Address::generate(&env));
    let token = env.register_stellar_asset_contract_v2(admin.clone()).address();
    for who in [&relay, &owner] {
        StellarAssetClient::new(&env, &token).mint(who, &1_000_000_000);
    }
    let config = Config {
        admin: admin.clone(),
        relay: relay.clone(),
        token: token.clone(),
        seal_key: BytesN::from_array(&env, &[5; 32]),
        stake: STAKE,
        beacon_genesis: GENESIS,
        beacon_period: 3,
    };
    let id = env.register(Market, (config,));
    Setup { client: MarketClient::new(&env, &id), token: TokenClient::new(&env, &token), env, admin, relay, owner }
}

fn err(e: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(e as u32)
}

macro_rules! refused {
    ($call:expr, $error:ident) => {
        assert_eq!($call.err(), Some(Ok(err(Error::$error))))
    };
}

fn signer(n: u32) -> SigningKey {
    let mut seed = [7u8; 32];
    seed[..4].copy_from_slice(&n.to_be_bytes());
    SigningKey::from_bytes(&seed)
}

fn salt(host_id: u32) -> [u8; 32] {
    let mut s = [9u8; 32];
    s[0] = 0;
    s[28..].copy_from_slice(&host_id.to_be_bytes());
    s
}

impl Setup<'_> {
    fn public(&self, n: u32) -> BytesN<32> {
        BytesN::from_array(&self.env, &signer(n).verifying_key().to_bytes())
    }

    fn proof_by(&self, owner: &Address, host_key: &BytesN<32>, with: &SigningKey) -> BytesN<64> {
        let payload = self.client.prepare_host_proof(owner, host_key).to_buffer::<512>();
        BytesN::from_array(&self.env, &with.sign(payload.as_slice()).to_bytes())
    }

    /// Register the host with the nth key, with a bond of two stakes.
    fn register(&self, n: u32) -> u32 {
        let key = self.public(n);
        let proof = self.proof_by(&self.owner, &key, &signer(n));
        self.client.register_host(&self.owner, &key, &String::from_str(&self.env, "test"), &(2 * STAKE), &proof)
    }

    /// `n` verified hosts, with ids from 0.
    fn hosts(&self, n: u32) {
        for i in 0..n {
            let id = self.register(i);
            assert_eq!(id, i);
            self.client.set_verified(&id, &true);
        }
    }

    fn open(&self, max_price: u64) -> u32 {
        self.client.open(&symbol_short!("primes"), &BytesN::from_array(&self.env, &[1; 32]), &max_price, &60, &WINDOW_S)
    }

    fn commitment(&self, auction: u32, host_id: u32, price: u64) -> BytesN<32> {
        let tag = fr_from_be(&self.client.tag(&auction).to_array()).unwrap();
        let bid = Bid { host_id, price, salt: fr_from_be(&salt(host_id)).unwrap() };
        BytesN::from_array(&self.env, &fr_to_be(bid.commitment(tag)))
    }

    fn a_box(&self) -> Bytes {
        Bytes::from_array(&self.env, &[3; BOX_BYTES as usize])
    }

    fn bid(&self, auction: u32, host_id: u32, price: u64) {
        self.client.bid(&auction, &host_id, &self.commitment(auction, host_id, price), &self.a_box());
    }

    fn pass(&self, seconds: u64) {
        self.env.ledger().with_mut(|l| l.timestamp += seconds);
    }

    /// What the relay knows once the boxes are open. `None` stands for a box it could not open.
    fn opened(&self, auction: u32, prices: &[Option<u64>]) -> Cleared {
        let a = self.client.auction(&auction);
        let mut slots = [Slot::Empty; SLOTS as usize];
        for (i, price) in prices.iter().enumerate() {
            let host_id = a.hosts.get_unchecked(i as u32);
            slots[i] = match price {
                Some(price) => Slot::Opened(Bid { host_id, price: *price, salt: fr_from_be(&salt(host_id)).unwrap() }),
                None => Slot::Unreadable { host_id, commitment: fr_from_be(&a.commitments.get_unchecked(i as u32).to_array()).unwrap() },
            };
        }
        Cleared::cleared(fr_from_be(&self.client.tag(&auction).to_array()).unwrap(), a.max_price, slots)
    }

    fn prove(&self, cleared: &Cleared) -> BytesN<256> {
        // The key the relay uses: this also checks that vk.rs belongs to it.
        static KEY: OnceLock<ark_groth16_key::Key> = OnceLock::new();
        let key = KEY.get_or_init(ark_groth16_key::load);
        BytesN::from_array(&self.env, &groth16::prove(key, cleared, &mut ChaCha20Rng::from_seed([1; 32])).unwrap())
    }

    fn evidence(&self, slots: &[u32]) -> Vec<Unreadable> {
        let mut out = vec![&self.env];
        for slot in slots {
            out.push_back(Unreadable { slot: *slot, shared: BytesN::from_array(&self.env, &[6; 32]), proof: BytesN::from_array(&self.env, &[7; 64]) });
        }
        out
    }

    /// Bids by hosts 0, 1, 2… then an award by the rules.
    fn run(&self, max_price: u64, prices: &[u64]) -> u32 {
        let auction = self.open(max_price);
        for (host, price) in prices.iter().enumerate() {
            self.bid(auction, host as u32, *price);
        }
        self.pass(WINDOW_S as u64);
        let opened: StdVec<_> = prices.iter().map(|p| Some(*p)).collect();
        let cleared = self.opened(auction, &opened);
        let Outcome { winner, price } = cleared.outcome;
        self.client.award(&auction, &if winner == NO_WINNER { NOBODY } else { winner }, &price, &vec![&self.env], &Some(self.prove(&cleared)));
        auction
    }
}

mod ark_groth16_key {
    pub type Key = ark_groth16::ProvingKey<ark_bn254::Bn254>;
    pub fn load() -> Key {
        auction_circuit::groth16::read_key(include_bytes!("../../../packages/prover/auction.pk")).unwrap()
    }
}

// ── Hosts ────────────────────────────────────────────────────────────────────

#[test]
fn registering_puts_up_the_bond_and_takes_the_hosts_own_signature() {
    let s = setup();
    let before = s.token.balance(&s.owner);
    let id = s.register(1);
    assert_eq!(s.token.balance(&s.owner), before - 2 * STAKE);
    assert_eq!(s.token.balance(&s.client.address), 2 * STAKE);
    let h = s.client.get_host(&id);
    assert!(h.active && !h.verified && h.bond == 2 * STAKE);
    assert_eq!(s.client.host_by_key(&s.public(1)), Some(h));
    assert_eq!(s.client.host_by_key(&s.public(2)), None);

    let label = String::from_str(&s.env, "x");
    // A key cannot be registered again, nor by somebody who does not hold it, nor with a proof made for another owner.
    let good = s.proof_by(&s.owner, &s.public(1), &signer(1));
    refused!(s.client.try_register_host(&s.owner, &s.public(1), &label, &0, &good), HostKeyInUse);
    let forged = s.proof_by(&s.owner, &s.public(2), &signer(3));
    assert!(s.client.try_register_host(&s.owner, &s.public(2), &label, &0, &forged).is_err());
    let for_owner = s.proof_by(&s.owner, &s.public(2), &signer(2));
    assert!(s.client.try_register_host(&s.relay, &s.public(2), &label, &0, &for_owner).is_err());
    let long = String::from_str(&s.env, &"x".repeat(65));
    refused!(s.client.try_register_host(&s.owner, &s.public(2), &long, &0, &for_owner), LabelTooLong);
    refused!(s.client.try_register_host(&s.owner, &s.public(2), &label, &-1, &for_owner), InvalidAmount);
}

#[test]
fn only_verified_hosts_are_listed() {
    let s = setup();
    let id = s.register(1);
    assert_eq!(s.client.list_active().len(), 0);
    s.client.set_verified(&id, &true);
    s.client.set_verified(&id, &true);
    assert_eq!(s.client.listed(), vec![&s.env, id]);
    s.client.set_active(&id, &false);
    assert_eq!(s.client.list_active().len(), 0);
    s.client.set_active(&id, &true);
    assert_eq!(s.client.list_active().len(), 1);
    s.client.set_verified(&id, &false);
    assert_eq!(s.client.listed().len(), 0);
    refused!(s.client.try_get_host(&9), HostNotFound);
}

#[test]
fn listing_is_capped() {
    let s = setup();
    s.env.cost_estimate().budget().reset_unlimited();
    s.hosts(MAX_HOSTS);
    let id = s.register(MAX_HOSTS);
    refused!(s.client.try_set_verified(&id, &true), TooManyHosts);
    s.client.set_verified(&3, &false);
    s.client.set_verified(&id, &true);
}

#[test]
fn a_bond_stays_put_while_it_is_at_stake() {
    let s = setup();
    s.hosts(2);
    let before = s.token.balance(&s.owner);
    let auction = s.run(100, &[40, 50]);
    // The loser too: when it bid, nobody could know who would win.
    refused!(s.client.try_withdraw_bond(&1), BondInUse);
    refused!(s.client.try_withdraw_bond(&0), BondInUse);
    s.pass(BOND_HELD);
    assert_eq!(s.client.withdraw_bond(&1), 2 * STAKE);
    assert_eq!(s.token.balance(&s.owner), before + 2 * STAKE);
    refused!(s.client.try_withdraw_bond(&0), BondInUse); // it has not accepted yet
    s.client.forfeit(&auction);
    assert_eq!(s.client.withdraw_bond(&0), STAKE);
    assert_eq!(s.client.withdraw_bond(&0), 0);
    // Without a bond there is no bidding, even after coming back.
    let next = s.open(100);
    s.client.set_active(&1, &true);
    refused!(s.client.try_bid(&next, &1, &s.commitment(next, 1, 5), &s.a_box()), BondTooSmall);
    s.client.add_bond(&s.relay, &1, &STAKE);
    s.bid(next, 1, 5);
    refused!(s.client.try_add_bond(&s.relay, &1, &0), InvalidAmount);
}

// ── Auctions ─────────────────────────────────────────────────────────────────

#[test]
fn from_bids_to_a_paid_host() {
    let s = setup();
    s.hosts(4);
    let auction = s.run(100, &[70, 41, 55, 90]);
    let a = s.client.auction(&auction);
    assert_eq!((a.state, a.winner, a.price, a.bids), (State::Awarded, 1, 55, 4));
    assert_eq!(a.accept_by, START + WINDOW_S as u64 + ACCEPT_WITHIN);

    s.client.accept(&auction);
    assert_eq!(s.client.auction(&auction).state, State::Accepted);
    assert_eq!(s.client.get_host(&1).pending, 0);

    let [relay, owner] = [&s.relay, &s.owner].map(|w| s.token.balance(w));
    assert_eq!(s.client.complete(&auction, &12), 55 * 12);
    assert_eq!(s.token.balance(&s.relay), relay - 55 * 12);
    assert_eq!(s.token.balance(&s.owner), owner + 55 * 12);
    let h = s.client.get_host(&1);
    assert_eq!((h.won, h.jobs, h.seconds, h.earned, h.missed), (1, 1, 12, 660, 0));
    let a = s.client.auction(&auction);
    assert_eq!((a.state, a.seconds), (State::Paid, 12));

    // Once only, whatever comes next.
    refused!(s.client.try_complete(&auction, &12), WrongState);
    refused!(s.client.try_close_unpaid(&auction), WrongState);
    refused!(s.client.try_forfeit(&auction), WrongState);
}

#[test]
fn the_other_prices_are_nowhere_on_chain() {
    let s = setup();
    s.hosts(3);
    let auction = s.run(1_000_000, &[704_321, 412_345, 550_123]);
    // 412345 won and is paid 550123. Neither its own price nor the third one shows in what is stored.
    let stored = std::format!("{:?}", s.client.auction(&auction));
    assert!(stored.contains("550123"));
    assert!(!stored.contains("412345") && !stored.contains("704321"));
}

#[test]
fn a_bid_takes_a_listed_host_with_a_bond_and_its_own_key() {
    let s = setup();
    s.hosts(2);
    let unverified = s.register(9);
    let auction = s.open(100);
    let c = s.commitment(auction, 0, 40);
    refused!(s.client.try_bid(&auction, &unverified, &c, &s.a_box()), HostNotListed);
    refused!(s.client.try_bid(&9, &0, &c, &s.a_box()), AuctionNotFound);
    refused!(s.client.try_bid(&auction, &0, &c, &Bytes::from_array(&s.env, &[1; 10])), InvalidBid);
    refused!(s.client.try_bid(&auction, &0, &BytesN::from_array(&s.env, &[0xff; 32]), &s.a_box()), InvalidBid);
    s.client.set_active(&1, &false);
    refused!(s.client.try_bid(&auction, &1, &c, &s.a_box()), HostNotListed);

    s.bid(auction, 0, 40);
    assert_eq!(s.client.sealed(&auction, &0), Some(s.a_box()));
    refused!(s.client.try_bid(&auction, &0, &c, &s.a_box()), AlreadyBid);

    // Not even the host's owner or the relay can bid for it.
    let next = s.open(100);
    let args = (next, 0u32, s.commitment(next, 0, 40), s.a_box());
    for who in [s.owner.clone(), s.relay.clone()] {
        let invoke = MockAuthInvoke { contract: &s.client.address, fn_name: "bid", args: args.clone().into_val(&s.env), sub_invokes: &[] };
        let auth = [MockAuth { address: &who, invoke: &invoke }];
        assert!(s.client.mock_auths(&auth).try_bid(&next, &0, &args.2, &args.3).is_err());
    }
}

#[test]
fn bidding_ends_on_time_and_no_sooner() {
    let s = setup();
    s.hosts(2);
    let auction = s.open(100);
    s.bid(auction, 0, 40);
    let cleared = s.opened(auction, &[Some(40)]);
    let proof = Some(s.prove(&cleared));
    s.pass(WINDOW_S as u64 - 1);
    refused!(s.client.try_award(&auction, &0, &100, &vec![&s.env], &proof), BiddingOpen);
    s.pass(1);
    refused!(s.client.try_bid(&auction, &1, &s.commitment(auction, 1, 30), &s.a_box()), BiddingClosed);
    s.client.award(&auction, &0, &100, &vec![&s.env], &proof);
    refused!(s.client.try_award(&auction, &0, &100, &vec![&s.env], &proof), WrongState);
}

#[test]
fn the_boxes_open_after_bidding_ends() {
    let s = setup();
    let a = s.client.auction(&s.open(100));
    assert_eq!(a.closes_at, START + WINDOW_S as u64);
    let opens = GENESIS + (a.round - 1) * 3;
    assert!((a.closes_at + OPENING_DELAY..a.closes_at + OPENING_DELAY + 3).contains(&opens));
}

#[test]
fn terms_have_limits() {
    let s = setup();
    let job = BytesN::from_array(&s.env, &[1; 32]);
    for (max_price, max_seconds, window) in [(0, 60, 20), (100, 0, 20), (100, 60, 9), (100, 60, 3601)] {
        refused!(s.client.try_open(&symbol_short!("primes"), &job, &max_price, &max_seconds, &window), InvalidTerms);
    }
}

#[test]
fn an_auction_takes_eight_bids() {
    let s = setup();
    s.hosts(9);
    let auction = s.open(100);
    for i in 0..8 {
        s.bid(auction, i, 90 - i as u64);
    }
    refused!(s.client.try_bid(&auction, &8, &s.commitment(auction, 8, 1), &s.a_box()), AuctionFull);
    s.pass(WINDOW_S as u64);
    let cleared = s.opened(auction, &core::array::from_fn::<_, 8, _>(|i| Some(90 - i as u64)));
    let proof = s.prove(&cleared);
    // What a full award costs, against the network's limits for one transaction (400 million instructions today).
    s.env.cost_estimate().budget().reset_default();
    s.client.award(&auction, &7, &84, &vec![&s.env], &Some(proof));
    let cpu = s.env.cost_estimate().budget().cpu_instruction_cost();
    std::println!("award with 8 bids: {cpu} instructions");
    assert!(cpu < 100_000_000);
}

#[test]
fn the_relay_cannot_award_against_the_bids() {
    let s = setup();
    s.hosts(3);
    let auction = s.open(100);
    for (host, price) in [70, 41, 55].into_iter().enumerate() {
        s.bid(auction, host as u32, price);
    }
    s.pass(WINDOW_S as u64);
    let cleared = s.opened(auction, &[Some(70), Some(41), Some(55)]);
    let proof = s.prove(&cleared);
    let none = vec![&s.env];
    // A true proof, with something else claimed next to it.
    for (winner, price) in [(0, 55), (2, 55), (1, 41), (1, 56), (1, 100), (NOBODY, 0), (3, 55), (7, 55), (8, 55)] {
        refused!(s.client.try_award(&auction, &winner, &price, &none, &Some(proof.clone())), ProofFailed);
    }
    // Leaving a bid out has to be said out loud, and then the proof is about another auction.
    refused!(s.client.try_award(&auction, &1, &55, &s.evidence(&[0]), &Some(proof.clone())), ProofFailed);
    // No proof at all.
    refused!(s.client.try_award(&auction, &1, &55, &none, &None), ProofFailed);
    refused!(s.client.try_award(&auction, &NOBODY, &0, &none, &None), ProofFailed);
    // A proof the relay made about bids it would have liked better.
    let mut other = s.opened(auction, &[Some(70), Some(41), Some(55)]);
    other.slots[0] = Slot::Opened(Bid { host_id: 0, price: 10, salt: fr_from_be(&salt(0)).unwrap() });
    let other = Cleared::cleared(other.tag, 100, other.slots);
    refused!(s.client.try_award(&auction, &0, &41, &none, &Some(s.prove(&other))), ProofFailed);
    // And one from another auction with the same bids.
    s.env.ledger().set_timestamp(START);
    let twin = s.run(100, &[70, 41, 55]);
    s.pass(1);
    let twins = s.prove(&s.opened(twin, &[Some(70), Some(41), Some(55)]));
    refused!(s.client.try_award(&auction, &1, &55, &none, &Some(twins)), ProofFailed);

    s.client.award(&auction, &1, &55, &none, &Some(proof));
}

#[test]
fn nobody_under_the_maximum() {
    let s = setup();
    s.hosts(2);
    let auction = s.run(100, &[101, 300]);
    assert_eq!(s.client.auction(&auction).state, State::NoWinner);
    refused!(s.client.try_accept(&auction), WrongState);
    // Nobody at all: nothing to prove.
    let empty = s.open(100);
    s.pass(WINDOW_S as u64);
    refused!(s.client.try_award(&empty, &0, &0, &vec![&s.env], &None), ProofFailed);
    s.client.award(&empty, &NOBODY, &0, &vec![&s.env], &None);
    assert_eq!(s.client.auction(&empty).state, State::NoWinner);
}

#[test]
fn unreadable_bids_are_named() {
    let s = setup();
    s.hosts(3);
    let auction = s.open(100);
    for (host, price) in [10, 41, 55].into_iter().enumerate() {
        s.bid(auction, host as u32, price);
    }
    s.pass(WINDOW_S as u64);
    let cleared = s.opened(auction, &[None, Some(41), Some(55)]);
    let proof = Some(s.prove(&cleared));
    refused!(s.client.try_award(&auction, &1, &55, &s.evidence(&[3]), &proof), InvalidOutcome); // nobody bid there
    refused!(s.client.try_award(&auction, &1, &55, &s.evidence(&[0, 0]), &proof), InvalidOutcome);
    s.client.award(&auction, &1, &55, &s.evidence(&[0]), &proof);
    let a = s.client.auction(&auction);
    assert_eq!((a.unreadable, a.winner, a.price), (1, 1, 55));

    let alone = s.open(100);
    s.bid(alone, 0, 10);
    s.pass(WINDOW_S as u64);
    s.client.award(&alone, &NOBODY, &0, &s.evidence(&[0]), &None);
    assert_eq!(s.client.auction(&alone).state, State::NoWinner);
}

#[test]
fn a_no_show_loses_its_stake_and_its_place() {
    let s = setup();
    s.hosts(2);
    let auction = s.run(100, &[41, 55]);
    refused!(s.client.try_forfeit(&auction), TooEarly);
    s.pass(ACCEPT_WITHIN);
    refused!(s.client.try_forfeit(&auction), TooEarly);
    s.pass(1);
    refused!(s.client.try_accept(&auction), TooLate);
    assert_eq!(s.client.forfeit(&auction), STAKE);
    let h = s.client.get_host(&0);
    assert_eq!((h.bond, h.missed, h.active, h.pending), (STAKE, 1, false, 0));
    assert_eq!(s.client.auction(&auction).state, State::Forfeited);
    refused!(s.client.try_forfeit(&auction), WrongState);
    refused!(s.client.try_complete(&auction, &1), WrongState);
    assert_eq!(s.client.collect_forfeits(&s.admin), STAKE);
    assert_eq!(s.client.collect_forfeits(&s.admin), 0);
    assert_eq!(s.token.balance(&s.admin), STAKE);
    // Both bonds that are left are still covered.
    assert_eq!(s.token.balance(&s.client.address), 3 * STAKE);
}

#[test]
fn a_job_can_be_done_before_the_confirmation_arrives() {
    let s = setup();
    s.hosts(1);
    let auction = s.run(100, &[41]);
    s.client.complete(&auction, &3);
    assert_eq!(s.client.get_host(&0).pending, 0);
    s.client.accept(&auction);
    assert_eq!(s.client.auction(&auction).state, State::Paid);
    assert_eq!(s.client.get_host(&0).pending, 0);
}

#[test]
fn jobs_that_fail_pay_nothing() {
    let s = setup();
    s.hosts(1);
    let auction = s.run(100, &[41]);
    refused!(s.client.try_close_unpaid(&auction), WrongState); // a no-show is for `forfeit`
    s.client.accept(&auction);
    refused!(s.client.try_complete(&auction, &0), InvalidAmount);
    refused!(s.client.try_complete(&auction, &61), InvalidAmount);
    s.client.close_unpaid(&auction);
    assert_eq!(s.client.auction(&auction).state, State::Unpaid);
    refused!(s.client.try_complete(&auction, &1), WrongState);
}

#[test]
fn recent_auctions_come_newest_first() {
    let s = setup();
    for _ in 0..23 {
        s.open(100);
    }
    let ids: StdVec<u32> = s.client.recent(&3).iter().map(|a| a.id).collect();
    assert_eq!(ids, [22, 21, 20]);
    assert_eq!(s.client.recent(&100).len(), 20);
    assert_ne!(s.client.tag(&0), s.client.tag(&1));
    assert_eq!(s.client.tag(&0).to_array()[0], 0);
}

/// Each of these belongs to one party. With nobody's authorization, none of them goes through.
#[test]
fn calls_need_their_partys_authorization() {
    let s = setup();
    s.hosts(1);
    let auction = s.run(100, &[41]);
    let (c, env) = (&s.client, &s.env);
    env.set_auths(&[]);
    let some = Address::generate(env);
    let b32 = BytesN::from_array(env, &[1; 32]);
    assert!(c.try_set_relay(&some, &b32).is_err());
    assert!(c.try_set_verified(&0, &false).is_err());
    assert!(c.try_collect_forfeits(&some).is_err());
    assert!(c.try_set_active(&0, &false).is_err());
    assert!(c.try_add_bond(&s.owner, &0, &1).is_err());
    assert!(c.try_withdraw_bond(&0).is_err());
    assert!(c.try_open(&symbol_short!("primes"), &b32, &1, &1, &20).is_err());
    assert!(c.try_award(&auction, &0, &1, &vec![env], &None).is_err());
    assert!(c.try_accept(&auction).is_err());
    assert!(c.try_complete(&auction, &1).is_err());
    assert!(c.try_close_unpaid(&auction).is_err());
    assert!(c.try_anchor_receipts(&some, &b32, &1, &1).is_err());
    assert_eq!(c.auction(&auction).state, State::Awarded);
}

#[test]
fn anchors_must_grow() {
    let s = setup();
    let channel = Address::generate(&s.env);
    let root = |b: u8| BytesN::from_array(&s.env, &[b; 32]);
    assert_eq!(s.client.anchor(&channel), None);
    s.client.anchor_receipts(&channel, &root(1), &2, &100);
    refused!(s.client.try_anchor_receipts(&channel, &root(2), &1, &200), StaleAnchor);
    refused!(s.client.try_anchor_receipts(&channel, &root(2), &3, &99), StaleAnchor);
    refused!(s.client.try_anchor_receipts(&channel, &root(2), &3, &-1), InvalidAmount);
    s.client.anchor_receipts(&channel, &root(3), &3, &100);
    let a = s.client.anchor(&channel).unwrap();
    assert_eq!((a.root, a.count, a.total), (root(3), 3, 100));
}

#[test]
fn the_admin_can_replace_the_relay() {
    let s = setup();
    let next = Address::generate(&s.env);
    s.client.set_relay(&next, &BytesN::from_array(&s.env, &[8; 32]));
    let config = s.client.config();
    assert_eq!((config.relay, config.seal_key.to_array()), (next, [8; 32]));
    assert_eq!(config.stake.to_string(), STAKE.to_string());
}
