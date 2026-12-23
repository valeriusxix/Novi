use std::{string::ToString, sync::OnceLock, vec::Vec as StdVec};

use ark_std::rand::SeedableRng;
use auction_circuit::{fr_from_be, fr_to_be, groth16, Award, Bid, Offer, Slot, Terms as SealedTerms};
use rand_chacha::ChaCha20Rng;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, EnvTestConfig, Events as _, IssuerFlags, Ledger, MockAuth, MockAuthInvoke},
    token::StellarAssetClient,
    vec, Event as _, IntoVal,
};

use super::*;

extern crate std;

const START: u64 = 1_800_000_000;
/// drand's quicknet.
const GENESIS: u64 = 1_692_803_367;
const PURSE: i128 = 1_000_000;
/// What jobs in these tests lock, and so the deposit is 1000.
const LOCK: i128 = 10_000;
const DEPOSIT: i128 = LOCK / 10;
const BUDGET: u64 = 8_000;
const UNIT: i128 = 1_000;
const MIN_LOCK: i128 = 5_000;
const POST_FEE: i128 = 100;
const BOND: i128 = 300;

struct Setup<'a> {
    env: Env,
    admin: Address,
    market: MarketClient<'a>,
    token: TokenClient<'a>,
    operator: Address,
    judge: Address,
    client: Address,
    accounts: StdVec<Address>,
}

/// A market with a client and hosts with ids 0 to `hosts - 1`.
fn setup<'a>(hosts: u32) -> Setup<'a> {
    // Snapshots of every test would be megabytes, and say little.
    let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    env.mock_all_auths();
    env.ledger().set_timestamp(START);
    let [admin, operator, judge, client] = core::array::from_fn(|_| Address::generate(&env));
    let asset = env.register_stellar_asset_contract_v2(admin.clone());
    asset.issuer().set_flag(IssuerFlags::RevocableFlag);
    let token = asset.address();
    let config = Config {
        admin: admin.clone(),
        operator: operator.clone(),
        judge: judge.clone(),
        token: token.clone(),
        seal_key: BytesN::from_array(&env, &[5; 32]),
        judge_key: BytesN::from_array(&env, &[6; 32]),
        fee_bps: 100,
        rating_unit: UNIT,
        min_lock: MIN_LOCK,
        post_fee: POST_FEE,
        host_bond: BOND,
        beacon_genesis: GENESIS,
        beacon_period: 3,
    };
    let market = MarketClient::new(&env, &env.register(Market, (config,)));
    let mut s = Setup { token: TokenClient::new(&env, &token), market, admin, operator, judge, client, accounts: std::vec![], env };
    s.give(&s.client, PURSE);
    for id in 0..hosts {
        let account = Address::generate(&s.env);
        s.give(&account, PURSE);
        assert_eq!(s.market.register(&account, &BytesN::from_array(&s.env, &[8; 32]), &s.text("host"), &s.text("a laptop")), id);
        s.accounts.push(account);
    }
    s
}

macro_rules! refused {
    ($call:expr, $error:ident) => {
        assert_eq!($call.err(), Some(Ok(soroban_sdk::Error::from_contract_error(Error::$error as u32))))
    };
}

fn salt(host_id: u32) -> [u8; 32] {
    let mut s = [9u8; 32];
    s[0] = 0;
    s[28..].copy_from_slice(&host_id.to_be_bytes());
    s
}

fn fr(bytes: &BytesN<32>) -> ark_bn254::Fr {
    fr_from_be(&bytes.to_array()).unwrap()
}

/// The budget and the time limit, as the circuit takes them.
fn sealed_terms(budget: u64, t: &Terms) -> SealedTerms {
    let w = &t.weights;
    SealedTerms { budget, budget_salt: fr_from_be(&salt(NOBODY)).unwrap(), max_time: t.max_time, weights: [w.price as u8, w.rating as u8, w.time as u8] }
}

impl Setup<'_> {
    fn text(&self, s: &str) -> String {
        String::from_str(&self.env, s)
    }

    fn give(&self, who: &Address, amount: i128) {
        StellarAssetClient::new(&self.env, &self.token.address).mint(who, &amount);
    }

    fn hash(&self, n: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[n; 32])
    }

    fn a_box(&self) -> Bytes {
        Bytes::from_array(&self.env, &[3; BOX_BYTES as usize])
    }

    /// Something sealed for somebody.
    fn note(&self, n: u8) -> Bytes {
        Bytes::from_array(&self.env, &[n; 100])
    }

    fn terms(&self) -> Terms {
        let mut t = Terms {
            kind: symbol_short!("primes"),
            summary: self.text("Count primes below 30 million. One CPU core will do."),
            details: self.hash(1),
            reply_key: self.hash(2),
            lock: LOCK,
            budget: self.hash(0),
            weights: Weights { price: 50, rating: 30, time: 20 },
            closes_at: self.env.ledger().timestamp() + 60,
            max_time: 1_000,
            review_time: 600,
            fallback: true,
            min_rating: 0,
        };
        t.details.set(0, self.market.job_count() as u8 + 1); // salted, so no two jobs have the same
        t.budget = BytesN::from_array(&self.env, &fr_to_be(sealed_terms(BUDGET, &t).budget_commitment()));
        t
    }

    fn post_as(&self, t: &Terms) -> u32 {
        self.market.post(&self.client, t, &self.a_box(), &self.note(1))
    }

    fn post(&self) -> u32 {
        self.post_as(&self.terms())
    }

    fn commitment(&self, job: u32, host_id: u32, offer: Offer) -> BytesN<32> {
        let bid = Bid { host_id, rating: 0, offer, salt: fr_from_be(&salt(host_id)).unwrap() };
        BytesN::from_array(&self.env, &fr_to_be(bid.commitment(fr(&self.market.tag(&job)))))
    }

    fn bid(&self, job: u32, host_id: u32, price: u64, time: u32, standby: bool) {
        self.market.bid(&job, &host_id, &self.commitment(job, host_id, Offer { price, time }), &self.a_box(), &standby);
    }

    fn pass(&self, seconds: u64) {
        self.env.ledger().with_mut(|l| l.timestamp += seconds);
    }

    /// The award by the rules, given what the operator knows once the boxes are open. `None` stands for a bid that is left out.
    fn by_the_rules(&self, job: u32, budget: u64, offers: &[Option<(u64, u32)>]) -> Award {
        let j = self.market.job(&job);
        let mut slots = [Slot::Empty; SLOTS as usize];
        for (i, offer) in offers.iter().enumerate() {
            let at = i as u32;
            let (host_id, rating) = (j.hosts.get_unchecked(at), j.ratings.get_unchecked(at) as u16);
            slots[i] = match *offer {
                Some((price, time)) => Slot::Opened(Bid { host_id, rating, offer: Offer { price, time }, salt: fr_from_be(&salt(host_id)).unwrap() }),
                None => Slot::Out { host_id, rating, commitment: fr(&j.commitments.get_unchecked(at)) },
            };
        }
        Award::by_the_rules(fr(&self.market.tag(&job)), sealed_terms(budget, &j.terms), slots)
    }

    fn prove(&self, award: &Award) -> BytesN<256> {
        // The key the operator uses: this also checks that vk.rs belongs to it.
        static KEY: OnceLock<ark_groth16::ProvingKey<ark_bn254::Bn254>> = OnceLock::new();
        let key = KEY.get_or_init(|| groth16::read_key(include_bytes!("../../../packages/prover/auction.pk")).unwrap());
        BytesN::from_array(&self.env, &groth16::prove(key, award, &mut ChaCha20Rng::from_seed([1; 32])).unwrap())
    }

    fn award(&self, job: u32, offers: &[Option<(u64, u32)>], unreadable: &[u32]) -> u32 {
        let a = self.by_the_rules(job, BUDGET, offers);
        let winner = if a.winner == SLOTS { NOBODY } else { a.winner };
        self.market.award(&job, &winner, &a.offer.price, &a.offer.time, &BUDGET, &self.evidence(unreadable), &self.prove(&a), &self.note(2));
        winner
    }

    fn evidence(&self, slots: &[u32]) -> Vec<Unreadable> {
        let mut out = vec![&self.env];
        for slot in slots {
            out.push_back(Unreadable { slot: *slot, shared: self.hash(6), proof: BytesN::from_array(&self.env, &[7; 64]) });
        }
        out
    }

    /// A job with bids by hosts 0, 1, 2…, awarded by the rules. All stand by if the winner lets it down.
    fn awarded(&self, offers: &[(u64, u32)]) -> u32 {
        let job = self.post();
        for (host, (price, time)) in offers.iter().enumerate() {
            self.bid(job, host as u32, *price, *time, true);
        }
        self.pass(60);
        self.award(job, &offers.iter().map(|o| Some(*o)).collect::<StdVec<_>>(), &[]);
        job
    }

    /// The same with one bid, whose result is in.
    fn delivered(&self) -> u32 {
        let job = self.awarded(&[(5_000, 100)]);
        self.market.deliver(&job, &self.note(3));
        job
    }

    fn state(&self, job: u32) -> State {
        self.market.job(&job).state
    }

    /// How much more somebody has than at the start, what the client paid for posting aside.
    fn gained(&self, who: &Address) -> i128 {
        let posting = if *who == self.client { POST_FEE * self.market.job_count() as i128 } else { 0 };
        self.token.balance(who) - PURSE + posting
    }

    /// What a host has gained, with its money in the market.
    fn host_gained(&self, id: u32) -> i128 {
        let h = self.market.host(&id);
        self.gained(&h.account) + h.balance + h.locked + h.bond
    }

    /// Every coin in the contract is somebody's, or nobody's for good.
    fn books_balance(&self) {
        let hosts: i128 = (0..self.market.host_count()).map(|id| self.market.host(&id)).map(|h| h.balance + h.locked + h.bond).sum();
        let jobs: i128 = (0..self.market.job_count())
            .map(|id| self.market.job(&id))
            .map(|j| j.escrow + if j.state == State::Disputed { j.deposit } else { 0 })
            .sum();
        let (held, sunk) = self.market.held();
        assert_eq!(held, hosts + jobs + sunk);
        assert_eq!(held, self.token.balance(&self.market.address));
    }
}

// ── The way it should go ─────────────────────────────────────────────────────

#[test]
fn from_a_post_to_a_paid_host() {
    let s = setup(3);
    let job = s.post();
    assert_eq!(s.gained(&s.client), POST_FEE - LOCK);
    let j = s.market.job(&job);
    assert_eq!((j.state, j.deposit, j.escrow, j.budget, j.terms.closes_at), (State::Open, DEPOSIT, LOCK - POST_FEE, 0, START + 60));

    // Host 1 is a little dearer than host 0 but much faster. Host 2 is over the budget.
    let offers = [(4_000, 900), (4_500, 100), (8_001, 10)];
    for (id, (price, time)) in offers.iter().enumerate() {
        s.bid(job, id as u32, *price, *time, id == 0);
    }
    assert_eq!(s.gained(&s.accounts[1]), -BOND - DEPOSIT);
    assert_eq!(s.market.host(&1).locked, DEPOSIT);
    s.books_balance();

    s.pass(60);
    assert_eq!(s.award(job, &offers.map(Some), &[]), 1);
    let j = s.market.job(&job);
    assert_eq!((j.state, j.winner, j.price, j.time, j.budget, j.due_at), (State::Working, 1, 4_500, 100, BUDGET, START + 160));
    // Host 0 stands by, so the client has the lock back but not yet the rest of its budget. Host 2 is out of it.
    assert_eq!(j.escrow, BUDGET as i128);
    assert_eq!(s.gained(&s.client), -(BUDGET as i128));
    assert_eq!([0, 1, 2].map(|id| s.market.host(&id).locked), [DEPOSIT, DEPOSIT, 0]);
    s.books_balance();

    s.pass(90);
    s.market.deliver(&job, &s.note(3));
    assert_eq!([0, 1, 2].map(|id| s.market.host(&id).locked), [0, DEPOSIT, 0]);
    assert_eq!(s.gained(&s.client), -4_500);
    s.books_balance();

    s.market.approve(&job, &5);
    assert_eq!(s.state(job), State::Paid);
    let h = s.market.host(&1);
    assert_eq!((h.won, h.done, h.missed, h.earned, h.locked, h.balance), (1, 1, 0, 4_455, 0, DEPOSIT));
    assert_eq!(h.rating, 533); // (300 * 2 + 1000) / 3
    assert_eq!([0, 1, 2].map(|id| s.host_gained(id)), [0, 4_455, 0]);
    assert_eq!(s.market.held().1, 45); // the fee, which nobody gets
    s.books_balance();

    // The deposit is still here, so the next bid takes nothing from the host's account. Or it can be taken out.
    s.market.withdraw(&1, &DEPOSIT);
    assert_eq!(s.gained(&h.account), 4_455 - BOND);
    refused!(s.market.try_withdraw(&1, &1), InvalidAmount);
    s.books_balance();
}

#[test]
fn a_silent_client_has_approved() {
    let s = setup(1);
    let job = s.delivered();
    s.pass(600);
    refused!(s.market.try_settle(&job), TooEarly);
    s.pass(1);
    s.market.settle(&job);
    assert_eq!(s.state(job), State::Paid);
    assert_eq!(s.host_gained(0), 4_950);
    assert_eq!(s.market.host(&0).rating, 300);
    refused!(s.market.try_approve(&job, &5), WrongState);
    s.books_balance();
}

// ── Letting a job down ───────────────────────────────────────────────────────

#[test]
fn a_miss_counts_in_full_however_little_the_host_asked() {
    let s = setup(1);
    let job = s.post();
    s.bid(job, 0, 1, 10, false);
    s.pass(60);
    assert_eq!(s.award(job, &[Some((1, 10))], &[]), 0);
    s.pass(11);
    s.market.expire(&job);
    assert_eq!(s.market.host(&0).rating, 150); // 300 * 2 / 4
    assert_eq!(s.state(job), State::Missed);
}

#[test]
fn a_host_that_misses_its_time_loses_its_deposit_and_the_next_one_takes_over() {
    let s = setup(3);
    let offers = [(4_000, 100), (6_000, 200), (7_000, 100)];
    let job = s.post();
    s.bid(job, 0, 4_000, 100, true);
    s.bid(job, 1, 6_000, 200, true);
    s.bid(job, 2, 7_000, 100, false);
    s.pass(60);
    assert_eq!(s.award(job, &offers.map(Some), &[]), 0);
    s.pass(100);
    refused!(s.market.try_expire(&job), TooEarly);
    s.pass(1);
    refused!(s.market.try_deliver(&job, &s.note(3)), TooLate);
    s.market.expire(&job);
    let h = s.market.host(&0);
    assert_eq!((h.missed, h.strikes, h.rating, h.locked, h.balance), (1, 1, 150, 0, 0));
    assert_eq!(s.host_gained(0), -DEPOSIT);
    // The deposit goes to nobody. If the client had a share, it would pay to post jobs that cannot be done.
    assert_eq!(s.gained(&s.client), -(BUDGET as i128));
    assert_eq!(s.market.held().1, DEPOSIT);
    assert_eq!(s.state(job), State::Rematch);
    s.books_balance();

    // Only host 1 stood by. The first winner cannot win again, nor can host 2, who did not.
    let cheat = s.by_the_rules(job, BUDGET, &[Some(offers[0]), Some(offers[1]), None]);
    refused!(s.market.try_award(&job, &0, &4_000, &100, &BUDGET, &s.evidence(&[]), &s.prove(&cheat), &s.note(2)), ProofFailed);
    assert_eq!(s.award(job, &[None, Some(offers[1]), None], &[]), 1);
    let j = s.market.job(&job);
    assert_eq!((j.state, j.price, j.due_at, j.escrow), (State::Working, 6_000, START + 161 + 200, 6_000));
    s.market.deliver(&job, &s.note(3));
    s.market.approve(&job, &4);
    assert_eq!([0, 1, 2].map(|id| s.host_gained(id)), [-DEPOSIT, 5_940, 0]);
    assert_eq!(s.gained(&s.client), -6_000);
    s.books_balance();
}

#[test]
fn nobody_stands_by_so_the_client_has_its_money_back() {
    let s = setup(2);
    let mut t = s.terms();
    t.fallback = false; // so standing by does not count
    let job = s.post_as(&t);
    s.bid(job, 0, 4_000, 100, true);
    s.bid(job, 1, 6_000, 200, true);
    s.pass(60);
    s.award(job, &[Some((4_000, 100)), Some((6_000, 200))], &[]);
    assert_eq!((s.market.host(&1).locked, s.market.job(&job).escrow), (0, 4_000));
    s.pass(101);
    s.market.expire(&job);
    assert_eq!(s.state(job), State::Missed);
    assert_eq!(s.gained(&s.client), 0);
    s.books_balance();
}

/// Whoever wins a job gets to read it. If it could then hand it back for nothing, anyone could read them all.
#[test]
fn handing_a_job_back_costs_half_the_deposit_and_a_strike() {
    let s = setup(3);
    let offers = [(0, 1_000), (6_000, 1_000), (7_000, 1_000)];
    let job = s.awarded(&offers);
    assert!(s.market.paper(&job, &Paper::Handover).is_some());
    s.pass(100);
    s.market.hand_back(&job, &None);
    let told = HostLetDown { job, host_id: 0, lost: DEPOSIT / 2, handed_back: true };
    assert!(s.env.events().all().events().contains(&told.to_xdr(&s.env, &s.market.address)));
    let h = s.market.host(&0);
    // It counts as one job without stars, however little it asked: 300 * 2 / 3.
    assert_eq!((h.handed_back, h.missed, h.strikes, h.rating, h.balance, h.locked), (1, 0, 1, 200, DEPOSIT / 2, 0));
    assert_eq!((s.host_gained(0), s.gained(&s.client), s.market.held().1), (-DEPOSIT / 2, -(BUDGET as i128), DEPOSIT / 2));
    assert_eq!((s.state(job), s.market.job(&job).claims), (State::Rematch, 0));
    s.books_balance();
    s.award(job, &[None, Some(offers[1]), Some(offers[2])], &[]);
    s.pass(101);
    refused!(s.market.try_hand_back(&job, &None), TooLate);
}

#[test]
fn three_jobs_handed_back_suspend_a_host() {
    let s = setup(1);
    for _ in 0..3 {
        s.market.hand_back(&s.awarded(&[(0, 100)]), &None);
    }
    refused!(s.market.try_bid(&s.post(), &0, &s.hash(1), &s.a_box(), &true), Suspended);
    assert_eq!((s.market.host(&0).rating, s.host_gained(0)), (120, -3 * DEPOSIT / 2)); // 300 * 2 / 5
    s.books_balance();
}

#[test]
fn a_host_that_was_not_handed_the_job_has_everything_back() {
    let s = setup(2);
    let before = s.market.host(&0);
    let job = s.awarded(&[(4_000, 1_000), (6_000, 1_000)]);
    s.market.hand_back(&job, &Some(s.note(5)));
    assert_eq!((s.host_gained(0), s.market.job(&job).claims), (-DEPOSIT / 2, 1));
    // The next award takes the place of what this host was handed, but not in its claim.
    s.award(job, &[None, Some((6_000, 1_000))], &[]);
    let claim = s.market.claim(&job, &0).unwrap();
    assert_eq!((claim.handover, claim.sealed, claim.lost), (Some(s.note(2)), s.note(5), DEPOSIT / 2));

    refused!(s.market.try_answer_claim(&job, &1, &true), NoClaim);
    refused!(s.market.try_answer_claim(&job, &NOBODY, &true), NoClaim);
    s.market.answer_claim(&job, &0, &true);
    assert_eq!(s.env.auths()[0].0, s.judge);
    let h = s.market.host(&0);
    assert_eq!((h.rating, h.weight, h.strikes, h.handed_back), (before.rating, 0, 0, 0));
    assert_eq!((s.host_gained(0), s.market.held().1, s.market.job(&job).claims), (0, 0, 0));
    refused!(s.market.try_answer_claim(&job, &0, &true), NoClaim);
    s.books_balance();

    // The job went on in the meantime, and the judge can say no.
    s.market.hand_back(&job, &Some(s.note(5)));
    assert_eq!((s.state(job), s.market.job(&job).claims), (State::Missed, 2));
    s.market.answer_claim(&job, &1, &false);
    assert_eq!((s.host_gained(1), s.market.host(&1).strikes, s.market.job(&job).claims), (-DEPOSIT / 2, 1, 0));
    // Or say nothing.
    let job = s.awarded(&[(4_000, 1_000)]);
    s.market.hand_back(&job, &Some(s.note(5)));
    s.pass(JUDGE_WITHIN + 1);
    refused!(s.market.try_answer_claim(&job, &0, &true), TooLate);
    s.books_balance();
}

#[test]
fn a_suspension_that_was_not_deserved_is_lifted() {
    let s = setup(1);
    let miss = || {
        let job = s.awarded(&[(5_000, 100)]);
        s.pass(101);
        s.market.expire(&job);
    };
    // Whether it was the last of the three strikes or the first.
    for unfair in [2, 0] {
        let mut job = 0;
        for i in 0..3 {
            if i == unfair {
                job = s.awarded(&[(5_000, 100)]);
                s.market.hand_back(&job, &Some(s.note(5)));
            } else {
                miss();
            }
        }
        assert!(s.market.host(&0).suspended_until > s.env.ledger().timestamp());
        s.market.answer_claim(&job, &0, &true);
        assert_eq!((s.market.host(&0).suspended_until, s.market.host(&0).strikes), (0, 2));
        // Two good jobs make up for the two that it did miss.
        s.market.approve(&s.delivered(), &5);
        s.market.approve(&s.delivered(), &5);
    }
    // A strike from after the suspension has nothing to do with it.
    miss();
    miss();
    let (missed, other) = (s.awarded(&[(5_000, 70)]), s.awarded(&[(5_000, 1_000)]));
    s.pass(11);
    s.market.expire(&missed);
    let until = s.market.host(&0).suspended_until;
    s.pass(1);
    s.market.hand_back(&other, &Some(s.note(5)));
    s.market.answer_claim(&other, &0, &true);
    assert_eq!((s.market.host(&0).suspended_until, s.market.host(&0).strikes), (until, 0));
    s.books_balance();
}

#[test]
fn three_misses_suspend_a_host_and_good_work_makes_up_for_one() {
    let s = setup(1);
    let miss = || {
        let job = s.awarded(&[(5_000, 100)]);
        s.pass(101);
        s.market.expire(&job);
    };
    miss();
    s.market.approve(&s.delivered(), &3);
    assert_eq!(s.market.host(&0).strikes, 0);
    s.market.approve(&s.delivered(), &5);
    miss();
    miss();
    assert_eq!(s.market.host(&0).suspended_until, 0);
    miss();
    let h = s.market.host(&0);
    assert_eq!((h.missed, h.strikes, h.suspended_until), (4, 0, s.env.ledger().timestamp() + SUSPENDED_FOR));
    let job = s.post();
    refused!(s.market.try_bid(&job, &0, &s.hash(1), &s.a_box(), &true), Suspended);
    s.pass(SUSPENDED_FOR);
    let job = s.post();
    s.bid(job, 0, 1, 10, true);
    s.books_balance();
}

#[test]
fn a_new_name_costs_a_bond_and_starts_low() {
    let s = setup(1);
    let good = || s.market.approve(&s.delivered(), &5);
    assert_eq!((s.market.host(&0).bond, s.gained(&s.accounts[0])), (BOND, -BOND));
    // Three jobs, and the bond is free, but not while there is a strike.
    good();
    s.market.hand_back(&s.awarded(&[(0, 100)]), &None);
    s.market.settle(&{
        let job = s.delivered();
        s.pass(601);
        job
    });
    s.market.settle(&{
        let job = s.delivered();
        s.pass(601);
        job
    });
    assert_eq!((s.market.host(&0).done, s.market.host(&0).strikes, s.market.host(&0).bond), (3, 1, BOND));
    let balance = s.market.host(&0).balance;
    good();
    assert_eq!((s.market.host(&0).bond, s.market.host(&0).balance), (0, balance + BOND));
    s.books_balance();

    // A new account is worth no more than one with some bad marks, and its bond is not free yet.
    let account = Address::generate(&s.env);
    let register = || s.market.try_register(&account, &s.hash(8), &s.text("new"), &s.text(""));
    assert!(register().is_err()); // it has no money
    s.give(&account, PURSE);
    let new = s.market.host(&register().unwrap().unwrap());
    assert_eq!((new.rating, new.bond, s.gained(&account)), (300, BOND, -BOND));
    refused!(s.market.try_withdraw(&new.id, &1), InvalidAmount);
    assert!(new.rating < s.market.host(&0).rating);
    s.books_balance();
}

#[test]
fn a_client_can_ask_for_a_record() {
    let s = setup(2);
    s.market.approve(&s.delivered(), &5);
    let mut t = s.terms();
    t.min_rating = 301;
    let job = s.post_as(&t);
    refused!(s.market.try_bid(&job, &1, &s.hash(1), &s.a_box(), &true), RatingTooLow);
    s.bid(job, 0, 5_000, 100, true);
    t.min_rating = 1_001;
    refused!(s.market.try_post(&s.client, &t, &s.a_box(), &s.note(1)), InvalidTerms);
}

// ── Disputes ─────────────────────────────────────────────────────────────────

#[test]
fn whoever_is_wrong_in_a_dispute_loses_a_deposit() {
    for host_is_right in [true, false] {
        let s = setup(1);
        let job = s.delivered();
        s.market.reject(&job, &s.note(4));
        assert_eq!(s.gained(&s.client), -5_000 - DEPOSIT);
        assert_eq!(s.market.paper(&job, &Paper::Complaint), Some(s.note(4)));
        s.books_balance();
        refused!(s.market.try_settle(&job), WrongState);
        s.market.judge(&job, &host_is_right);
        let h = s.market.host(&0);
        if host_is_right {
            assert_eq!(s.state(job), State::Paid);
            assert_eq!((s.host_gained(0), s.gained(&s.client)), (4_950, -5_000 - DEPOSIT));
            assert_eq!((h.missed, h.rating), (0, 300));
        } else {
            assert_eq!(s.state(job), State::Refunded);
            assert_eq!((s.host_gained(0), s.gained(&s.client)), (-DEPOSIT, 0));
            assert_eq!((h.missed, h.strikes, h.rating), (1, 1, 150));
        }
        refused!(s.market.try_judge(&job, &true), WrongState);
        s.books_balance();
    }
}

#[test]
fn a_client_can_drop_a_dispute() {
    let s = setup(1);
    let job = s.delivered();
    s.market.reject(&job, &s.note(4));
    s.market.approve(&job, &4);
    assert_eq!((s.host_gained(0), s.gained(&s.client)), (4_950, -5_000));
    s.books_balance();
}

/// Work that only a person can judge, and nobody does. Neither side may be better off than if it had been honest.
#[test]
fn a_dispute_without_a_verdict_costs_both_sides() {
    let s = setup(1);
    s.market.approve(&s.delivered(), &5);
    let (host, client) = (s.host_gained(0), s.gained(&s.client));
    assert_eq!(s.market.host(&0).rating, 533);

    let job = s.delivered();
    s.market.reject(&job, &s.note(4));
    s.pass(JUDGE_WITHIN);
    refused!(s.market.try_close(&job), TooEarly);
    s.pass(1);
    s.env.set_auths(&[]); // anyone can
    s.market.close(&job);
    s.env.mock_all_auths();
    assert_eq!(s.state(job), State::Undecided);
    // The client pays no less than if it had approved, and the host has less than if it had never bid.
    assert_eq!(s.gained(&s.client) - client, -5_000 - DEPOSIT / 2);
    assert_eq!(s.host_gained(0) - host, -DEPOSIT / 2);
    let h = s.market.host(&0);
    assert_eq!((h.rating, h.missed, h.locked), (500, 0, 0)); // (300 * 2 + 1000 + 400) / 4
    refused!(s.market.try_close(&job), WrongState);
    s.books_balance();
}

#[test]
fn a_client_cannot_reject_after_its_time() {
    let s = setup(1);
    let job = s.delivered();
    s.pass(601);
    refused!(s.market.try_reject(&job, &s.note(4)), TooLate);
    // It can still be nice about it, until somebody settles the job.
    s.market.approve(&job, &5);
}

// ── No winner ────────────────────────────────────────────────────────────────

#[test]
fn nobody_within_the_limits() {
    let s = setup(2);
    let job = s.awarded(&[(BUDGET + 1, 100), (100, 1_001)]);
    assert_eq!(s.state(job), State::NoWinner);
    assert_eq!(s.gained(&s.client), 0);
    assert_eq!([0, 1].map(|id| s.host_gained(id)), [0, 0]);
    s.books_balance();
}

#[test]
fn a_job_can_be_called_off_when_it_has_no_winner() {
    let s = setup(1);
    // The client, before there is a bid.
    let job = s.post();
    s.market.cancel(&job);
    assert_eq!((s.state(job), s.gained(&s.client)), (State::Cancelled, 0));
    refused!(s.market.try_cancel(&job), WrongState);
    // Not after there is one.
    let job = s.post();
    s.bid(job, 0, 5_000, 100, true);
    refused!(s.market.try_cancel(&job), BiddingOpen);
    s.pass(60);
    let as_ = |who: &Address| s.market.mock_auths(&[MockAuth { address: who, invoke: &MockAuthInvoke { contract: &s.market.address, fn_name: "cancel", args: (job,).into_val(&s.env), sub_invokes: &[] } }]).try_cancel(&job);
    // Bidding is over: the operator can. Everybody else has to give it an hour.
    assert!(as_(&s.client).is_err());
    s.pass(AWARD_WITHIN - 1);
    assert!(as_(&s.client).is_err());
    s.pass(1);
    assert!(as_(&s.client).is_ok());
    s.env.mock_all_auths();
    assert_eq!((s.gained(&s.client), s.host_gained(0), s.market.host(&0).locked), (0, 0, 0));
    s.books_balance();
    // Nobody bid at all: anyone can, right away.
    let job = s.post();
    s.pass(60);
    s.env.set_auths(&[]);
    s.market.cancel(&job);
    assert_eq!(s.state(job), State::Cancelled);
}

#[test]
fn a_job_waiting_for_its_next_host_can_be_called_off() {
    let s = setup(2);
    let job = s.awarded(&[(4_000, 100), (6_000, 100)]);
    s.pass(101);
    s.market.expire(&job);
    s.env.set_auths(&[]);
    assert!(s.market.try_cancel(&job).is_err());
    s.pass(AWARD_WITHIN);
    s.market.cancel(&job);
    s.env.mock_all_auths();
    assert_eq!((s.state(job), s.gained(&s.client), s.market.host(&1).locked), (State::Missed, 0, 0));
    s.books_balance();
}

// ── Posting ──────────────────────────────────────────────────────────────────

/// Or anyone could keep the operator busy for nothing.
#[test]
fn posting_has_a_price_that_does_not_come_back() {
    let s = setup(1);
    let paid = || PURSE - s.token.balance(&s.client);
    s.market.cancel(&s.post());
    assert_eq!((paid(), s.token.balance(&s.operator)), (POST_FEE, POST_FEE));
    assert_eq!(s.state(s.awarded(&[(BUDGET + 1, 100)])), State::NoWinner);
    assert_eq!((paid(), s.token.balance(&s.operator)), (2 * POST_FEE, 2 * POST_FEE));
    s.books_balance();
    // The budget has to fit in what is left.
    let job = s.post();
    s.bid(job, 0, 5_000, 100, true);
    s.pass(60);
    let award = |budget: i128| s.market.try_award(&job, &0, &5_000, &100, &(budget as u64), &s.evidence(&[]), &BytesN::from_array(&s.env, &[0; 256]), &s.note(2));
    refused!(award(LOCK - POST_FEE + 1), OverTheLock);
    refused!(award(LOCK - POST_FEE), ProofFailed);
}

/// Somebody who does not know whether a job was posted can send it again, and find the one that is there.
#[test]
fn the_same_job_is_not_posted_twice() {
    let s = setup(0);
    let t = s.terms();
    assert_eq!(s.market.posted(&s.client, &t.details), None);
    let job = s.post_as(&t);
    refused!(s.market.try_post(&s.client, &t, &s.a_box(), &s.note(1)), AlreadyPosted);
    assert_eq!((s.market.posted(&s.client, &t.details), s.market.job_count()), (Some(job), 1));
    // It is the same for one client only, so nobody can get in another's way by posting first.
    let other = Address::generate(&s.env);
    s.give(&other, PURSE);
    assert_eq!(s.market.posted(&other, &t.details), None);
    s.market.post(&other, &t, &s.a_box(), &s.note(1));
}

// ── What the operator can and cannot do ──────────────────────────────────────

/// By then anyone can call the job off, and a host may have turned to something else.
#[test]
fn a_job_cannot_be_awarded_late() {
    let s = setup(2);
    let offers = [Some((4_000, 100)), Some((6_000, 100))];
    let post = |passed: u64| {
        let job = s.post();
        s.bid(job, 0, 4_000, 100, true);
        s.bid(job, 1, 6_000, 100, true);
        s.pass(60 + passed);
        let a = s.by_the_rules(job, BUDGET, &offers);
        (job, s.market.try_award(&job, &0, &4_000, &100, &BUDGET, &s.evidence(&[]), &s.prove(&a), &s.note(2)))
    };
    let (job, late) = post(AWARD_WITHIN);
    refused!(late, TooLate);
    s.market.cancel(&job);
    let (job, in_time) = post(AWARD_WITHIN - 1);
    assert!(in_time.is_ok());
    // The same for the next one, when the winner has let it down.
    s.pass(101);
    s.market.expire(&job);
    let a = s.by_the_rules(job, BUDGET, &[None, offers[1]]);
    s.pass(AWARD_WITHIN);
    refused!(s.market.try_award(&job, &1, &6_000, &100, &BUDGET, &s.evidence(&[]), &s.prove(&a), &s.note(2)), TooLate);
    s.market.cancel(&job);
    s.books_balance();
}

/// Jobs that take as long as they can, on a network that has become twice as fast.
#[test]
fn what_a_job_needs_is_kept_until_its_last_host_is_through() {
    let s = setup(6);
    s.env.ledger().with_mut(|l| (l.max_entry_ttl, l.min_persistent_entry_ttl) = (3_110_400, 3_110_000));
    let pass = |seconds: u64| s.env.ledger().with_mut(|l| (l.timestamp, l.sequence_number) = (l.timestamp + seconds, l.sequence_number + (seconds * 2 / 5) as u32));
    let week = 7 * DAY as u32;
    let mut t = s.terms();
    (t.closes_at, t.max_time, t.review_time) = (START + DAY, week, week);
    let job = s.post_as(&t);
    let mut offers: StdVec<_> = (0..6).map(|i| Some((5_000 + i, week))).collect();
    for (id, offer) in offers.iter().enumerate() {
        s.bid(job, id as u32, offer.unwrap().0, week, true);
    }
    pass(DAY + AWARD_WITHIN - 1);
    for host in 0..6 {
        // This is what the operator needs to award it to the next one.
        assert!(s.market.paper(&job, &Paper::Job).is_some() && s.market.sealed(&job, &NOBODY).is_some(), "round {host}");
        assert!((host..6).all(|id| s.market.sealed(&job, &id).is_some()), "round {host}");
        assert_eq!(s.award(job, &offers, &[]), host);
        if host < 5 {
            pass(week as u64 + 1);
            s.market.expire(&job);
            offers[host as usize] = None;
            pass(AWARD_WITHIN - 1);
        }
    }
    // And this is what the judge needs.
    pass(week as u64);
    s.market.deliver(&job, &s.note(3));
    pass(week as u64);
    s.market.reject(&job, &s.note(4));
    pass(JUDGE_WITHIN);
    assert!([Paper::Result, Paper::Complaint].iter().all(|which| s.market.paper(&job, which).is_some()));
    s.market.judge(&job, &true);
    assert_eq!(s.state(job), State::Paid);
}

#[test]
fn the_operator_cannot_award_against_the_bids() {
    let s = setup(2);
    let offers = [Some((5_000, 100)), Some((4_000, 100))];
    let job = s.post();
    s.bid(job, 0, 5_000, 100, true);
    s.bid(job, 1, 4_000, 100, true);
    let right = s.by_the_rules(job, BUDGET, &offers);
    let proof = s.prove(&right);
    let award = |winner: u32, price: u64, time: u32, budget: u64, out: &[u32], proof: &BytesN<256>| s.market.try_award(&job, &winner, &price, &time, &budget, &s.evidence(out), proof, &s.note(2));
    refused!(award(1, 4_000, 100, BUDGET, &[], &proof), BiddingOpen);
    s.pass(60);
    // A good proof, for another outcome than the one it is about.
    refused!(award(0, 5_000, 100, BUDGET, &[], &proof), ProofFailed);
    refused!(award(1, 4_001, 100, BUDGET, &[], &proof), ProofFailed);
    refused!(award(1, 4_000, 99, BUDGET, &[], &proof), ProofFailed);
    refused!(award(1, 4_000, 100, BUDGET - 1, &[], &proof), ProofFailed);
    refused!(award(NOBODY, 0, 0, BUDGET, &[], &proof), ProofFailed);
    refused!(award(1, 4_000, 100, BUDGET, &[0], &proof), ProofFailed);
    refused!(award(1, 4_000, 100, LOCK as u64, &[], &proof), OverTheLock);
    // Leaving the best bid out only works by saying so on chain, with evidence that anyone can check.
    refused!(award(1, 4_000, 100, BUDGET, &[2], &proof), InvalidOutcome);
    refused!(award(1, 4_000, 100, BUDGET, &[0, 0], &proof), InvalidOutcome);
    // The same bids on another job: its tag is another one.
    let other = s.post();
    s.bid(other, 0, 5_000, 100, true);
    s.bid(other, 1, 4_000, 100, true);
    s.pass(60);
    refused!(s.market.try_award(&other, &1, &4_000, &100, &BUDGET, &s.evidence(&[]), &proof, &s.note(2)), ProofFailed);
    award(1, 4_000, 100, BUDGET, &[], &proof).unwrap().unwrap();
    refused!(award(1, 4_000, 100, BUDGET, &[], &proof), WrongState);
    // A bid left out, with evidence. It gets its deposit back.
    assert_eq!(s.award(other, &[Some((5_000, 100)), None], &[1]), 0);
    assert_eq!(s.market.job(&other).unreadable, 2);
    // The evidence stays where the box is, so that everybody's software can check it.
    let Unreadable { shared, proof, .. } = s.evidence(&[1]).get_unchecked(0);
    assert_eq!(s.market.evidence(&other, &1), Some(Evidence { seal_key: s.hash(5), shared, proof }));
    assert_eq!((s.market.evidence(&other, &0), s.market.evidence(&job, &1)), (None, None));
    s.books_balance();
}

#[test]
fn the_losing_bids_are_nowhere_on_chain() {
    let s = setup(3);
    let job = s.awarded(&[(5_123, 100), (4_000, 100), (6_321, 100)]);
    let shown = std::format!("{:?}", s.market.job(&job));
    assert!(shown.contains("4000"));
    assert!(!shown.contains("5123") && !shown.contains("6321"));
}

// ── Payments over x402 ───────────────────────────────────────────────────────

/// An x402 payment: somebody's signature under a transfer to the market, and under nothing else.
#[test]
fn a_payment_and_what_it_is_for_happen_together_or_not_at_all() {
    let s = setup(1);
    let (e, m, host) = (&s.env, &s.market, &s.accounts[0]);
    let (t, sealed_budget, sealed_job) = (s.terms(), s.a_box(), s.note(1));
    let pays = |who: &Address, amount: i128| (who.clone(), MockAuthInvoke { contract: &s.token.address, fn_name: "transfer", args: (who, &m.address, amount).into_val(e), sub_invokes: &[] });
    let posts = |t: &Terms| (s.client.clone(), MockAuthInvoke { contract: &m.address, fn_name: "post_paid", args: (&s.client, t, &sealed_budget, &sealed_job).into_val(e), sub_invokes: &[] });
    let commitment = s.commitment(0, 0, Offer { price: 5_000, time: 100 });
    let bids = |paid: i128| (host.clone(), MockAuthInvoke { contract: &m.address, fn_name: "bid_paid", args: (0u32, 0u32, &commitment, &sealed_budget, true, paid).into_val(e), sub_invokes: &[] });
    let signed = |signatures: &[(Address, MockAuthInvoke)]| s.env.mock_auths(&signatures.iter().map(|(address, invoke)| MockAuth { address, invoke }).collect::<StdVec<_>>());
    let post = |t: &Terms| m.try_post_paid(&s.client, t, &sealed_budget, &sealed_job);
    let bid = |paid: i128| m.try_bid_paid(&0, &0, &commitment, &sealed_budget, &true, &paid);

    // The payment alone does not make a job, so whoever passes it on cannot make up the terms. Nor does the job without a payment.
    signed(&[pays(&s.client, LOCK)]);
    assert!(post(&t).is_err());
    signed(&[posts(&t)]);
    assert!(post(&t).is_err());
    // What the market refuses costs nothing: the payment is undone with it.
    let mut wrong = t.clone();
    wrong.max_time = 0;
    signed(&[pays(&s.client, LOCK), posts(&wrong)]);
    refused!(post(&wrong), InvalidTerms);
    assert_eq!((s.gained(&s.client), m.job_count()), (0, 0));

    signed(&[pays(&s.client, LOCK), posts(&t)]);
    assert_eq!(post(&t), Ok(Ok(0)));
    assert_eq!((s.gained(&s.client), m.job(&0).client), (POST_FEE - LOCK, s.client.clone()));
    s.books_balance();

    signed(&[pays(host, DEPOSIT)]);
    assert!(bid(DEPOSIT).is_err());
    signed(&[bids(DEPOSIT)]);
    assert!(bid(DEPOSIT).is_err());
    assert_eq!(s.gained(host), -BOND);
    signed(&[pays(host, DEPOSIT), bids(DEPOSIT)]);
    assert_eq!(bid(DEPOSIT), Ok(Ok(())));
    assert_eq!((s.gained(host), m.host(&0).locked, m.job(&0).bids), (-BOND - DEPOSIT, DEPOSIT, 1));
    s.books_balance();
}

#[test]
fn money_that_came_in_by_mistake_can_be_sent_back_and_nothing_else() {
    let s = setup(1);
    s.post();
    refused!(s.market.try_refund_paid(&s.client, &1), NotPaidIn);
    s.token.transfer(&s.client, &s.market.address, &77);
    refused!(s.market.try_refund_paid(&s.client, &78), NotPaidIn);
    s.market.refund_paid(&s.client, &77);
    refused!(s.market.try_refund_paid(&s.client, &1), NotPaidIn);
    assert_eq!(s.gained(&s.client), POST_FEE - LOCK);
    s.books_balance();
}

// ── Limits ───────────────────────────────────────────────────────────────────

#[test]
fn terms_have_limits() {
    let s = setup(0);
    let refused_with = |change: &dyn Fn(&mut Terms)| {
        let mut t = s.terms();
        change(&mut t);
        s.market.try_post(&s.client, &t, &s.a_box(), &s.note(1)).err().unwrap().unwrap()
    };
    let invalid = soroban_sdk::Error::from_contract_error(Error::InvalidTerms as u32);
    let amount = soroban_sdk::Error::from_contract_error(Error::InvalidAmount as u32);
    let long = String::from_str(&s.env, &"x".repeat(501).to_string());
    assert_eq!(refused_with(&|t| t.closes_at = START + 9), invalid);
    assert_eq!(refused_with(&|t| t.closes_at = START + DAY + 61), invalid);
    assert_eq!(refused_with(&|t| t.closes_at = 5), invalid);
    assert_eq!(refused_with(&|t| t.max_time = 0), invalid);
    assert_eq!(refused_with(&|t| t.review_time = 604_801), invalid);
    assert_eq!(refused_with(&|t| t.weights.price = 51), invalid);
    assert_eq!(refused_with(&|t| t.weights = Weights { price: u32::MAX, rating: 101, time: 0 }), invalid);
    assert_eq!(refused_with(&|t| t.summary = long.clone()), invalid);
    assert_eq!(refused_with(&|t| t.budget = s.hash(0xff)), invalid);
    assert_eq!(refused_with(&|t| t.lock = MIN_LOCK - 1), amount);
    assert_eq!(refused_with(&|t| t.lock = -10), amount);
    refused!(s.market.try_post(&s.client, &s.terms(), &Bytes::from_array(&s.env, &[0; 3]), &s.note(1)), InvalidTerms);
    let mut day = s.terms();
    day.closes_at = START + DAY;
    s.post_as(&day);
    s.books_balance();
}

#[test]
fn bids_have_rules() {
    let s = setup(SLOTS + 1);
    let job = s.post();
    let bid = |host: u32, c: &BytesN<32>, b: &Bytes| s.market.try_bid(&job, &host, c, b, &true);
    refused!(bid(0, &s.hash(0xff), &s.a_box()), InvalidBid);
    refused!(bid(0, &s.hash(1), &Bytes::new(&s.env)), InvalidBid);
    refused!(bid(99, &s.hash(1), &s.a_box()), HostNotFound);
    bid(0, &s.hash(1), &s.a_box()).unwrap().unwrap();
    refused!(bid(0, &s.hash(1), &s.a_box()), AlreadyBid);
    // Nobody can bid on their own job.
    let own = s.market.register(&s.client, &s.hash(8), &s.text("me"), &s.text(""));
    refused!(bid(own, &s.hash(1), &s.a_box()), OwnJob);
    // Without the money for a deposit there is no bid.
    let poor = Address::generate(&s.env);
    s.give(&poor, BOND);
    let poor_id = s.market.register(&poor, &s.hash(8), &s.text("poor"), &s.text(""));
    assert!(bid(poor_id, &s.hash(1), &s.a_box()).is_err());
    for id in 1..SLOTS {
        bid(id, &s.hash(1), &s.a_box()).unwrap().unwrap();
    }
    refused!(bid(SLOTS, &s.hash(1), &s.a_box()), JobFull);
    s.books_balance();
    s.pass(60);
    refused!(bid(SLOTS, &s.hash(1), &s.a_box()), BiddingClosed);
}

#[test]
fn a_full_job_can_be_awarded() {
    let s = setup(SLOTS);
    let offers: StdVec<(u64, u32)> = (0..SLOTS as u64).map(|i| (7_000 - 100 * i, 100)).collect();
    let job = s.post();
    for (id, (price, time)) in offers.iter().enumerate() {
        s.bid(job, id as u32, *price, *time, id % 2 == 0);
    }
    s.pass(60);
    assert_eq!(s.award(job, &offers.iter().map(|o| Some(*o)).collect::<StdVec<_>>(), &[]), 15);
    let cost = s.env.cost_estimate();
    std::println!("award with {SLOTS} bids: {} instructions", cost.budget().cpu_instruction_cost());
    s.books_balance();
}

#[test]
fn hosts_register_once_and_can_be_found() {
    let s = setup(3);
    refused!(s.market.try_register(&s.accounts[0], &s.hash(8), &s.text("again"), &s.text("")), AccountInUse);
    refused!(s.market.try_register(&s.client, &s.hash(8), &s.text(&"x".repeat(65)), &s.text("")), LabelTooLong);
    assert_eq!(s.market.host_of(&s.accounts[2]).unwrap().id, 2);
    assert_eq!(s.market.host_of(&s.client), None);
    assert_eq!(s.market.hosts(&1, &50).len(), 2);
    assert_eq!(s.market.hosts(&7, &50).len(), 0);
    s.market.set_verified(&1, &true);
    assert!(s.market.host(&1).verified);
}

#[test]
fn papers_are_passed_on_and_not_too_long() {
    let s = setup(1);
    // A job takes up less than a complaint may, because the complaint about it has all of it in it.
    let job = |bytes: u32| s.market.try_post(&s.client, &s.terms(), &s.a_box(), &Bytes::from_slice(&s.env, &std::vec![0; bytes as usize]));
    refused!(job(MAX_JOB + 1), TooLong);
    job(MAX_JOB).unwrap().unwrap();
    let long = Bytes::from_array(&s.env, &[0; MAX_PAPER as usize + 1]);
    let job = s.awarded(&[(5_000, 100)]);
    refused!(s.market.try_deliver(&job, &long), TooLong);
    s.market.deliver(&job, &s.note(3));
    assert_eq!(s.market.job(&job).result, Some(s.env.crypto().sha256(&s.note(3)).to_bytes()));
    refused!(s.market.try_reject(&job, &long), TooLong);
    s.market.reject(&job, &s.note(4));
    for (which, n) in [(Paper::Job, 1), (Paper::Handover, 2), (Paper::Result, 3), (Paper::Complaint, 4)] {
        assert_eq!(s.market.paper(&job, &which), Some(s.note(n)));
    }
    assert_eq!(s.market.paper(&99, &Paper::Job), None);
}

#[test]
fn recent_jobs_come_newest_first() {
    let s = setup(0);
    for _ in 0..23 {
        s.post();
    }
    let ids = |before: u32, n: u32| s.market.recent(&before, &n).iter().map(|j| j.id).collect::<StdVec<_>>();
    assert_eq!(ids(0, 3), [22, 21, 20]);
    assert_eq!(ids(20, 2), [19, 18]);
    assert_eq!(ids(0, 99).len(), 20);
    assert_eq!(ids(2, 5), [1, 0]);
}

// ── Who may do what ──────────────────────────────────────────────────────────

#[test]
fn calls_need_their_partys_authorization() {
    let s = setup(1);
    let (open, working, delivered) = (s.post(), s.awarded(&[(5_000, 500)]), s.delivered());
    let disputed = s.delivered();
    s.market.reject(&disputed, &s.note(4));
    let claimed = s.awarded(&[(5_000, 500)]);
    s.market.hand_back(&claimed, &Some(s.note(5)));
    s.market.set_admin(&s.client);
    s.env.set_auths(&[]);
    let m = &s.market;
    let paid_in = s.gained(&s.market.address);
    assert!(m.try_post(&s.client, &s.terms(), &s.a_box(), &s.note(1)).is_err());
    assert!(m.try_post_paid(&s.client, &s.terms(), &s.a_box(), &s.note(1)).is_err());
    assert!(m.try_bid(&open, &0, &s.hash(1), &s.a_box(), &true).is_err());
    assert!(m.try_top_up(&s.client, &0, &1).is_err());
    assert!(m.try_bid_paid(&open, &0, &s.hash(1), &s.a_box(), &true, &0).is_err());
    assert!(m.try_refund_paid(&s.client, &1).is_err());
    assert!(m.try_withdraw(&0, &1).is_err());
    assert!(m.try_deliver(&working, &s.note(3)).is_err());
    assert!(m.try_hand_back(&working, &None).is_err());
    assert!(m.try_answer_claim(&claimed, &0, &true).is_err());
    assert!(m.try_dismiss_judge(&s.judge).is_err());
    assert!(m.try_accept_admin().is_err());
    assert!(m.try_approve(&delivered, &5).is_err());
    assert!(m.try_reject(&delivered, &s.note(4)).is_err());
    assert!(m.try_judge(&disputed, &true).is_err());
    assert!(m.try_set_verified(&0, &true).is_err());
    assert!(m.try_set_people(&s.client, &s.hash(1), &s.client, &s.hash(1)).is_err());
    assert!(m.try_set_admin(&s.client).is_err());
    assert!(m.try_register(&s.client, &s.hash(8), &s.text(""), &s.text("")).is_err());
    let none = s.by_the_rules(open, BUDGET, &[]);
    s.pass(61);
    assert!(m.try_award(&open, &NOBODY, &0, &0, &BUDGET, &s.evidence(&[]), &s.prove(&none), &s.note(2)).is_err());
    assert_eq!(s.gained(&s.market.address), paid_in);
}

/// Somebody whose account cannot take the money does not hold up the other side.
#[test]
fn money_that_is_refused_is_kept_for_its_owner() {
    let s = setup(1);
    let job = s.delivered();
    let asset = StellarAssetClient::new(&s.env, &s.token.address);
    asset.set_authorized(&s.accounts[0], &false);
    s.market.approve(&job, &5);
    assert_eq!(s.state(job), State::Paid);
    asset.set_authorized(&s.accounts[0], &true);
    assert_eq!(s.host_gained(0), 0);
    assert_eq!(s.market.collect(&s.accounts[0]), 4_950);
    assert_eq!(s.market.collect(&s.accounts[0]), 0);
    assert_eq!(s.host_gained(0), 4_950);
    s.books_balance();
}

#[test]
fn the_admin_can_replace_the_operator_and_the_judge() {
    let s = setup(1);
    assert_eq!(s.market.people_since(), START);
    let [operator, judge] = core::array::from_fn(|_| Address::generate(&s.env));
    s.pass(5);
    s.market.set_people(&operator, &s.hash(3), &judge, &s.hash(4));
    let told = PeopleChanged { operator: operator.clone(), seal_key: s.hash(3), judge: judge.clone(), judge_key: s.hash(4) };
    assert_eq!(s.env.events().all(), std::vec![told.to_xdr(&s.env, &s.market.address)]);
    let c = s.market.config();
    assert_eq!((c.operator, c.seal_key, c.judge, c.judge_key), (operator, s.hash(3), judge, s.hash(4)));
    assert_eq!(s.market.people_since(), START + 5);
    assert_ne!(s.operator, s.judge);
}

/// Both sides knew the judge when they agreed. An admin that could put in another could decide any dispute.
#[test]
fn a_dispute_is_decided_by_the_judge_the_job_was_posted_with() {
    let s = setup(1);
    let (first, second) = (s.delivered(), s.delivered());
    s.market.reject(&first, &s.note(4));
    let new = Address::generate(&s.env);
    s.market.set_people(&s.operator, &s.hash(5), &new, &s.hash(4));
    s.market.reject(&second, &s.note(4));
    let j = s.market.job(&second);
    assert_eq!((j.judge, j.judge_key), (s.judge.clone(), s.hash(6)));
    let as_ = |who: &Address, job: u32| s.market.mock_auths(&[MockAuth { address: who, invoke: &MockAuthInvoke { contract: &s.market.address, fn_name: "judge", args: (job, true).into_val(&s.env), sub_invokes: &[] } }]).try_judge(&job, &true);
    for job in [first, second] {
        assert!(as_(&new, job).is_err() && as_(&s.admin, job).is_err());
        assert!(as_(&s.judge, job).is_ok());
    }
    s.env.mock_all_auths();
    assert_eq!(s.market.job(&s.post()).judge, new);
}

/// For when its key has leaked. The admin can stop it, and still not decide anything itself.
#[test]
fn a_dismissed_judge_decides_nothing() {
    let s = setup(1);
    let job = s.delivered();
    s.market.reject(&job, &s.note(4));
    let claimed = s.awarded(&[(5_000, 500)]);
    s.market.hand_back(&claimed, &Some(s.note(5)));
    assert!(!s.market.dismissed(&s.judge));
    s.market.dismiss_judge(&s.judge);
    assert!(s.market.dismissed(&s.judge));
    refused!(s.market.try_judge(&job, &true), JudgeDismissed);
    refused!(s.market.try_answer_claim(&claimed, &0, &true), JudgeDismissed);
    s.pass(JUDGE_WITHIN + 1);
    s.market.close(&job);
    assert_eq!(s.state(job), State::Undecided);
    s.books_balance();
}

#[test]
fn a_new_admin_has_to_accept_first() {
    let s = setup(1);
    let [wrong, next] = core::array::from_fn(|_| Address::generate(&s.env));
    refused!(s.market.try_accept_admin(), NoNextAdmin);
    let as_ = |who: &Address| s.market.mock_auths(&[MockAuth { address: who, invoke: &MockAuthInvoke { contract: &s.market.address, fn_name: "set_verified", args: (0u32, true).into_val(&s.env), sub_invokes: &[] } }]).try_set_verified(&0, &true);
    let accept = |who: &Address| s.market.mock_auths(&[MockAuth { address: who, invoke: &MockAuthInvoke { contract: &s.market.address, fn_name: "accept_admin", args: ().into_val(&s.env), sub_invokes: &[] } }]).try_accept_admin();
    // An address that nobody has the key to does no harm.
    s.market.set_admin(&wrong);
    assert_eq!((s.market.config().admin, s.market.next_admin()), (s.admin.clone(), Some(wrong.clone())));
    assert!(as_(&s.admin).is_ok());
    s.env.mock_all_auths();
    s.market.set_admin(&next);
    assert!(accept(&wrong).is_err() && accept(&s.admin).is_err());
    assert!(as_(&next).is_err());
    assert!(accept(&next).is_ok());
    assert_eq!((s.market.config().admin, s.market.next_admin()), (next.clone(), None));
    assert!(as_(&s.admin).is_err());
    assert!(as_(&next).is_ok());
    refused!(s.market.try_accept_admin(), NoNextAdmin);
}
