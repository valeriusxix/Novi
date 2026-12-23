//! # The compute market
//!
//! A client, a person or an agent, puts up a job with money in escrow. Hosts,
//! again people or agents, send sealed bids. The best one gets the job, and is
//! paid when the client approves the result.
//!
//! 1. `post`: the client locks a sum and says what the work is, how long
//!    bidding stays open and what matters to it. Its budget is sealed.
//! 2. `bid`: a host locks a tenth of that sum as its deposit, and sends a
//!    commitment to its price and the time it needs, with both in a box that
//!    nobody can open before bidding ends and only the operator can open after
//!    that (packages/core/src/seal.ts).
//! 3. `award`: the operator names the winner, with a zero-knowledge proof that
//!    it has the best score by the client's weights: price against the budget,
//!    rating, and time. The contract checks the proof, so the operator cannot
//!    favour a host, and the losing bids are never shown.
//! 4. `deliver`: the winner hands in its result before the time it promised is
//!    up. If it does not, anyone may call `expire`: it loses its deposit, and
//!    the job goes to the next best bid.
//! 5. `approve`: the client is content, the host is paid and rated. A client
//!    that says nothing in time has approved (`settle`). One that is not
//!    content puts up a deposit of its own and calls `reject`, and the judge
//!    decides.
//!
//! A winner that cannot do the job after all may hand it back at once
//! (`hand_back`). That costs half its deposit, or anyone could win jobs just to
//! read them. If what it was handed was not the job, the judge gives that back.
//!
//! No step can hold the money for ever: wherever somebody has to act, there is
//! a time after which anyone may move the job on.
//!
//! Money that somebody loses goes to nobody, and never to the other side. If a
//! client had a share of a lost deposit, it would pay to post jobs that cannot
//! be done; if a dispute without a verdict gave either side something back, it
//! would pay to start one.
//!
//! `post_paid` and `bid_paid` are for x402. There the money comes as a transfer
//! that its owner signed by itself, and it is made and put to use in one call:
//! either both happen or neither does.
#![no_std]

use soroban_sdk::{
    assert_with_error, contract, contractimpl, crypto::bn254::Fr, panic_with_error, symbol_short, token::TokenClient, xdr::ToXdr,
    Address, Bytes, BytesN, Env, IntoVal, String, Val, Vec,
};

mod events;
mod types;
mod verifier;
mod vk;

pub use events::*;
pub use types::*;

/// Ledgers in roughly 30 days at 5 seconds a ledger. (What lasts this long can
/// be restored once it has run out. What `keep` keeps cannot.)
const TTL_EXTEND_TO: u32 = 518_400;
/// Extend storage once less than roughly 15 days remain.
const TTL_THRESHOLD: u32 = 259_200;
const DAY: u64 = 86_400;

/// Bids one job takes. The proof is made for this many.
pub const SLOTS: u32 = 16;
/// "No host", and in `award` "no winner".
pub const NOBODY: u32 = u32::MAX;
/// Bytes in a sealed box (see packages/core/src/seal.ts).
pub const BOX_BYTES: u32 = 251;
pub const MAX_SUMMARY: u32 = 500;
/// The most one party can hand another through the market. What does not fit can go behind a link in it.
pub const MAX_PAPER: u32 = 8_192;
/// The most a job takes up. Less than the above, because a complaint has the
/// whole job in it: a client has to be able to reject the result of any job.
pub const MAX_JOB: u32 = 5_000;
pub const MAX_LABEL: u32 = 64;

/// Seconds bidding may stay open: up to a day (and a little, for clocks that differ), and short enough at the other end for agents in a hurry.
pub const WINDOW: core::ops::RangeInclusive<u64> = 10..=DAY + 60;
/// Seconds a host may be given for the work, and a client to look at it: up to a week.
pub const WORK: core::ops::RangeInclusive<u32> = 10..=604_800;
/// Seconds between the end of bidding and the moment the seals can be opened,
/// so that a bid which is still on its way into a ledger is not open already.
pub const OPENING_DELAY: u64 = 6;
/// Seconds the operator has to award a job. After that it cannot, and anyone may call the job off.
pub const AWARD_WITHIN: u64 = 3_600;
/// Seconds the judge has, who may be a person. After that nobody gets the price (`close`).
pub const JUDGE_WITHIN: u64 = 7 * DAY;
/// A host may give a job back within a tenth of its time, and at least this many seconds.
pub const HAND_BACK_WITHIN: u64 = 60;

/// A bidder locks this part of what the client locked.
pub const DEPOSIT_PART: i128 = 10;
/// A new host's rating, and how many full jobs that counts for.
pub const FIRST_RATING: i128 = 300;
pub const FIRST_WEIGHT: i128 = 2;
/// The rating of five stars.
pub const STAR: i128 = 200;
/// Letting a job down counts as this many jobs with no stars at all.
pub const MISS_WEIGHT: i128 = 2;
/// Handing it back at once counts as this many, and costs one part in `HAND_BACK_PART` of the deposit.
pub const HAND_BACK_WEIGHT: i128 = 1;
pub const HAND_BACK_PART: i128 = 2;
/// Finished jobs after which a host in good standing has its bond back.
pub const BOND_JOBS: u32 = 3;
/// A job that was still in dispute when the judge's time was up counts as one with this many stars.
pub const UNDECIDED_STARS: i128 = 2;
pub const STRIKES: u32 = 3;
pub const SUSPENDED_FOR: u64 = 30 * DAY;

#[contract]
pub struct Market;

#[contractimpl]
impl Market {
    pub fn __constructor(env: &Env, config: Config) {
        let money_fits = config.min_lock >= DEPOSIT_PART && (0..config.min_lock).contains(&config.post_fee) && config.host_bond >= 0;
        let fits = config.fee_bps <= 1_000 && config.rating_unit > 0 && config.beacon_period > 0 && money_fits;
        assert_with_error!(env, fits, Error::InvalidConfig);
        env.storage().instance().set(&DataKey::Config, &config);
        env.storage().instance().set(&DataKey::PeopleSince, &env.ledger().timestamp());
    }

    pub fn config(env: &Env) -> Config {
        env.storage().instance().get(&DataKey::Config).unwrap()
    }

    /// Replace the operator and the judge, with their keys. Auth: admin.
    ///
    /// A new operator cannot open what was sealed for the old one, so do this
    /// when no job is taking bids. A job it cannot award can be called off.
    ///
    /// A new judge is there for the jobs that are posted from now on. Those that
    /// are there already keep the one they were posted with, or the admin could
    /// choose who decides a dispute once it sees it (but see `dismiss_judge`).
    pub fn set_people(env: &Env, operator: Address, seal_key: BytesN<32>, judge: Address, judge_key: BytesN<32>) {
        let mut config = Self::config(env);
        config.admin.require_auth();
        config.operator = operator;
        config.seal_key = seal_key;
        config.judge = judge;
        config.judge_key = judge_key;
        env.storage().instance().set(&DataKey::Config, &config);
        env.storage().instance().set(&DataKey::PeopleSince, &env.ledger().timestamp());
        PeopleChanged { operator: config.operator, seal_key: config.seal_key, judge: config.judge, judge_key: config.judge_key }.publish(env);
    }

    /// When the operator, the judge and their keys were last set. What was
    /// sealed before that was sealed for other keys.
    pub fn people_since(env: &Env) -> u64 {
        env.storage().instance().get(&DataKey::PeopleSince).unwrap()
    }

    /// Take every job from a judge, for good: for when its key has leaked. It
    /// can only be stopped, and nobody decides in its place, so its disputes end
    /// without a verdict (`close`), unless the client approves. Auth: admin.
    pub fn dismiss_judge(env: &Env, judge: Address) {
        Self::config(env).admin.require_auth();
        let key = DataKey::Dismissed(judge.clone());
        env.storage().persistent().set(&key, &true);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        JudgeDismissed { judge }.publish(env);
    }

    /// Hand the market to another admin, for example an account with several
    /// signers. Nothing changes until that one accepts, so a wrong address does
    /// no harm: just name another. Auth: admin.
    pub fn set_admin(env: &Env, admin: Address) {
        Self::config(env).admin.require_auth();
        env.storage().instance().set(&DataKey::NextAdmin, &admin);
        AdminProposed { admin }.publish(env);
    }

    /// Become the admin. Auth: the one that `set_admin` named last.
    pub fn accept_admin(env: &Env) {
        let admin = Self::next_admin(env).unwrap_or_else(|| panic_with_error!(env, Error::NoNextAdmin));
        admin.require_auth();
        let mut config = Self::config(env);
        config.admin = admin.clone();
        env.storage().instance().set(&DataKey::Config, &config);
        env.storage().instance().remove(&DataKey::NextAdmin);
        AdminChanged { admin }.publish(env);
    }

    /// Who has been named as the next admin and has not accepted yet.
    pub fn next_admin(env: &Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::NextAdmin)
    }

    // ── Hosts ────────────────────────────────────────────────────────────────

    /// Join as a host. Returns its id. Auth: `account`, which can have one host,
    /// and puts up the bond.
    pub fn register(env: &Env, account: Address, box_key: BytesN<32>, name: String, hardware: String) -> u32 {
        account.require_auth();
        assert_with_error!(env, name.len() <= MAX_LABEL && hardware.len() <= MAX_LABEL, Error::LabelTooLong);
        let of = DataKey::HostOf(account.clone());
        assert_with_error!(env, !env.storage().persistent().has(&of), Error::AccountInUse);
        let id = Self::host_count(env);
        env.storage().instance().set(&DataKey::HostCount, &(id + 1));
        env.storage().persistent().set(&of, &id);
        env.storage().persistent().extend_ttl(&of, TTL_THRESHOLD, TTL_EXTEND_TO);
        let bond = Self::config(env).host_bond;
        take_in(env, &account, bond);
        save_host(
            env,
            &Host {
                id,
                account: account.clone(),
                box_key,
                name,
                hardware,
                verified: false,
                balance: 0,
                locked: 0,
                bond,
                rating: FIRST_RATING as u32,
                points: 0,
                weight: 0,
                strikes: 0,
                suspended_until: 0,
                won: 0,
                done: 0,
                missed: 0,
                handed_back: 0,
                earned: 0,
            },
        );
        HostRegistered { host_id: id, account }.publish(env);
        id
    }

    /// Mark a host's hardware as checked, or not. Auth: admin.
    pub fn set_verified(env: &Env, host_id: u32, verified: bool) {
        Self::config(env).admin.require_auth();
        let mut host = Self::host(env, host_id);
        host.verified = verified;
        save_host(env, &host);
    }

    /// Add to the money a host can bid with. Auth: `from`, which can be anyone.
    pub fn top_up(env: &Env, from: Address, host_id: u32, amount: i128) {
        from.require_auth();
        assert_with_error!(env, amount > 0, Error::InvalidAmount);
        take_in(env, &from, amount);
        Self::add_balance(env, host_id, amount);
    }

    fn add_balance(env: &Env, host_id: u32, amount: i128) {
        let mut host = Self::host(env, host_id);
        host.balance += amount;
        save_host(env, &host);
    }

    /// Take out money that is not locked. Auth: the host's account, where it goes.
    pub fn withdraw(env: &Env, host_id: u32, amount: i128) {
        let mut host = Self::host(env, host_id);
        host.account.require_auth();
        assert_with_error!(env, amount > 0 && amount <= host.balance, Error::InvalidAmount);
        host.balance -= amount;
        save_host(env, &host);
        pay_out(env, &host.account, amount);
    }

    pub fn host_count(env: &Env) -> u32 {
        env.storage().instance().get(&DataKey::HostCount).unwrap_or(0)
    }

    pub fn host(env: &Env, host_id: u32) -> Host {
        env.storage().persistent().get(&DataKey::Host(host_id)).unwrap_or_else(|| panic_with_error!(env, Error::HostNotFound))
    }

    pub fn host_of(env: &Env, account: Address) -> Option<Host> {
        env.storage().persistent().get(&DataKey::HostOf(account)).map(|id| Self::host(env, id))
    }

    /// Up to 50 hosts, from `from` on.
    pub fn hosts(env: &Env, from: u32, n: u32) -> Vec<Host> {
        let mut out = Vec::new(env);
        for id in from..Self::host_count(env).min(from.saturating_add(n.min(50))) {
            out.push_back(Self::host(env, id));
        }
        out
    }

    // ── Asking and bidding ───────────────────────────────────────────────────

    /// Put up a job, and its money. The budget and the full job are sealed for
    /// the operator, the budget also until bidding ends. Returns the job's id. Auth: client.
    pub fn post(env: &Env, client: Address, terms: Terms, sealed_budget: Bytes, sealed_job: Bytes) -> u32 {
        client.require_auth();
        take_in(env, &client, terms.lock);
        Self::open(env, client, terms, sealed_budget, sealed_job)
    }

    /// The same over x402: the client signed the transfer by itself, and not as
    /// a part of this call. So the money has to move before the client's own
    /// signature is asked for. Auth: client, and with it the terms are its own.
    pub fn post_paid(env: &Env, client: Address, terms: Terms, sealed_budget: Bytes, sealed_job: Bytes) -> u32 {
        take_in(env, &client, terms.lock);
        client.require_auth();
        Self::open(env, client, terms, sealed_budget, sealed_job)
    }

    /// Send back money that is here without a call that asked for it: a plain
    /// transfer, by mistake or because somebody took the transfer out of an
    /// x402 request and sent it alone. Whose it is can only be seen from
    /// outside. What the market owes or keeps cannot be touched. Auth: admin.
    pub fn refund_paid(env: &Env, to: Address, amount: i128) {
        Self::config(env).admin.require_auth();
        let stray = token(env).balance(&env.current_contract_address()) - total(env, &DataKey::Held);
        assert_with_error!(env, amount > 0 && amount <= stray, Error::NotPaidIn);
        token(env).transfer(&env.current_contract_address(), &to, &amount);
    }

    fn open(env: &Env, client: Address, terms: Terms, sealed_budget: Bytes, sealed_job: Bytes) -> u32 {
        let w = &terms.weights;
        let weights_add_up = w.price <= 100 && w.rating <= 100 && w.time <= 100 && w.price + w.rating + w.time == 100;
        let now = env.ledger().timestamp();
        let times_fit = WINDOW.contains(&terms.closes_at.saturating_sub(now)) && WORK.contains(&terms.max_time) && WORK.contains(&terms.review_time);
        assert_with_error!(env, weights_add_up && times_fit && terms.summary.len() <= MAX_SUMMARY && terms.min_rating <= 1_000, Error::InvalidTerms);
        // The least a job locks is what it costs to take up everybody's time.
        let config = Self::config(env);
        assert_with_error!(env, terms.lock >= config.min_lock && terms.lock <= u64::MAX as i128, Error::InvalidAmount);
        assert_with_error!(env, sealed_budget.len() == BOX_BYTES && fits_proof(&terms.budget), Error::InvalidTerms);
        assert_with_error!(env, sealed_job.len() <= MAX_JOB, Error::TooLong);
        // The hash is salted, so two jobs only have the same one if a job was sent twice.
        assert_with_error!(env, Self::posted(env, client.clone(), terms.details.clone()).is_none(), Error::AlreadyPosted);

        let id = Self::job_count(env);
        env.storage().instance().set(&DataKey::JobCount, &(id + 1));
        // The market's own entry, and not its code with it: that is large, and whoever happened
        // to post on the wrong day would pay for a month of it. The operator looks after the code.
        env.deployer().extend_ttl_for_contract_instance(env.current_contract_address(), TTL_THRESHOLD, TTL_EXTEND_TO);
        let mut hosts = Vec::new(env);
        let mut ratings = Vec::new(env);
        let mut commitments = Vec::new(env);
        for _ in 0..SLOTS {
            hosts.push_back(NOBODY);
            ratings.push_back(0);
            commitments.push_back(BytesN::from_array(env, &[0; 32]));
        }
        JobPosted { job: id, kind: terms.kind.clone(), lock: terms.lock, closes_at: terms.closes_at }.publish(env);
        let job = Job {
            id,
            state: State::Open,
            client,
            opened_at: now,
            round: round_at(&config, terms.closes_at + OPENING_DELAY),
            deposit: terms.lock / DEPOSIT_PART,
            escrow: terms.lock - config.post_fee,
            terms,
            budget: 0,
            bids: 0,
            hosts,
            ratings,
            commitments,
            standby: 0,
            unreadable: 0,
            tried: 0,
            winner: NOBODY,
            price: 0,
            time: 0,
            started_at: 0,
            due_at: 0,
            result: None,
            judge: config.judge,
            judge_key: config.judge_key,
            claims: 0,
        };
        save_job(env, &job);
        pay_out(env, &config.operator, config.post_fee);
        keep(env, &job, &DataKey::Posted(job.client.clone(), job.terms.details.clone()), &id);
        keep(env, &job, &DataKey::Sealed(id, NOBODY), &sealed_budget);
        keep_paper(env, &job, Paper::Job, &sealed_job);
        id
    }

    /// Send a sealed bid. Auth: the host's account.
    ///
    /// The deposit comes out of the host's balance, and what is missing there
    /// out of its account. With `standby` it stays locked until there is a
    /// result, and the job can still go to this host if the winner lets it down.
    pub fn bid(env: &Env, job: u32, host_id: u32, commitment: BytesN<32>, sealed: Bytes, standby: bool) {
        let host = Self::host(env, host_id);
        host.account.require_auth();
        Self::take_bid(env, job, host, commitment, sealed, standby);
    }

    /// The same over x402, with `paid` from the host's account added to its
    /// balance first. As in `post_paid`, that transfer was signed by itself.
    pub fn bid_paid(env: &Env, job: u32, host_id: u32, commitment: BytesN<32>, sealed: Bytes, standby: bool, paid: i128) {
        let mut host = Self::host(env, host_id);
        take_in(env, &host.account, paid);
        host.account.require_auth();
        host.balance += paid;
        Self::take_bid(env, job, host, commitment, sealed, standby);
    }

    fn take_bid(env: &Env, job: u32, mut host: Host, commitment: BytesN<32>, sealed: Bytes, standby: bool) {
        let host_id = host.id;
        let mut j = Self::job(env, job);
        let now = env.ledger().timestamp();
        assert_with_error!(env, j.state == State::Open && now < j.terms.closes_at, Error::BiddingClosed);
        assert_with_error!(env, now >= host.suspended_until, Error::Suspended);
        assert_with_error!(env, host.rating >= j.terms.min_rating, Error::RatingTooLow);
        assert_with_error!(env, host.account != j.client, Error::OwnJob);
        assert_with_error!(env, j.bids < SLOTS, Error::JobFull);
        assert_with_error!(env, !j.hosts.contains(host_id), Error::AlreadyBid);
        assert_with_error!(env, sealed.len() == BOX_BYTES && fits_proof(&commitment), Error::InvalidBid);

        let missing = j.deposit - host.balance;
        if missing > 0 {
            take_in(env, &host.account, missing);
            host.balance += missing;
        }
        host.balance -= j.deposit;
        host.locked += j.deposit;
        save_host(env, &host);

        let slot = j.bids;
        j.hosts.set(slot, host_id);
        j.ratings.set(slot, host.rating);
        j.commitments.set(slot, commitment);
        if standby && j.terms.fallback {
            j.standby |= 1 << slot;
        }
        j.bids += 1;
        save_job(env, &j);
        keep(env, &j, &DataKey::Sealed(job, host_id), &sealed);
        BidSealed { job, host_id, slot }.publish(env);
    }

    // ── Picking the winner ───────────────────────────────────────────────────

    /// Award a job after bidding ended, or again after the winner let it down. Auth: operator.
    ///
    /// `winner` is a place among the bids, or `NOBODY` if none is within the
    /// client's limits. The bids that take part are all that could be opened
    /// the first time, and those that stand by after that. `proof` shows that
    /// the outcome, and `budget`, follow from what was sealed. `handover` is the
    /// full job, sealed for the winner, who can check it against `terms.details`.
    #[allow(clippy::too_many_arguments)]
    pub fn award(env: &Env, job: u32, winner: u32, price: u64, time: u32, budget: u64, unreadable: Vec<Unreadable>, proof: BytesN<256>, handover: Bytes) {
        let Config { operator, seal_key, .. } = Self::config(env);
        operator.require_auth();
        let mut j = Self::job(env, job);
        let now = env.ledger().timestamp();
        assert_with_error!(env, j.state == State::Open || j.state == State::Rematch, Error::WrongState);
        assert_with_error!(env, now >= j.terms.closes_at, Error::BiddingOpen);
        assert_with_error!(env, now < j.award_before(), Error::TooLate);
        // Before the first award this is all that was locked, less the price of posting. Later it is the budget.
        assert_with_error!(env, budget as i128 <= j.escrow, Error::OverTheLock);
        for u in unreadable.iter() {
            let bit = 1u32.checked_shl(u.slot).unwrap_or(0);
            assert_with_error!(env, j.state == State::Open && u.slot < j.bids && j.unreadable & bit == 0, Error::InvalidOutcome);
            j.unreadable |= bit;
            let host_id = j.hosts.get_unchecked(u.slot);
            // Kept next to the box, for as long: whoever has the box can check the evidence.
            let evidence = Evidence { seal_key: seal_key.clone(), shared: u.shared.clone(), proof: u.proof.clone() };
            keep(env, &j, &DataKey::Evidence(job, host_id), &evidence);
            BidUnreadable { job, host_id, shared: u.shared, proof: u.proof }.publish(env);
        }
        j.budget = budget;
        j.winner = winner;
        j.price = price;
        j.time = time;
        assert_with_error!(env, verifier::holds(env, &statement(env, &j), &proof), Error::ProofFailed);

        if winner == NOBODY {
            let how = if j.state == State::Open { State::NoWinner } else { State::Missed };
            Self::end(env, &mut j, how, 0, 0);
            return;
        }
        // The proof only holds for a place that has a bid.
        let host_id = j.hosts.get_unchecked(winner);
        let mut host = Self::host(env, host_id);
        host.won += 1;
        save_host(env, &host);
        // While others stand by, the whole budget stays, as the next one may cost more.
        let others = j.waiting() & !(1 << winner);
        if j.state == State::Open {
            Self::release(env, &j, !(others | 1 << winner));
        }
        let keep = if others == 0 { price as i128 } else { budget as i128 };
        Self::refund(env, &mut j, keep);
        j.state = State::Working;
        j.started_at = now;
        j.due_at = now + time as u64;
        save_job(env, &j);
        keep_paper(env, &j, Paper::Handover, &handover);
        JobAwarded { job, host_id, price, budget, due_at: j.due_at }.publish(env);
    }

    /// Call off a job that has no winner. The client gets its money back, and the hosts their deposits.
    ///
    /// - The client can, as long as nobody has bid.
    /// - Anyone can, once bidding is over and nobody has bid.
    /// - The operator can, once bidding is over: the client's budget may not
    ///   open, or be more than it locked.
    /// - Anyone can, if the operator does not award the job in time.
    pub fn cancel(env: &Env, job: u32) {
        let mut j = Self::job(env, job);
        let now = env.ledger().timestamp();
        assert_with_error!(env, j.state == State::Open || j.state == State::Rematch, Error::WrongState);
        let (over, too_late) = (now >= j.terms.closes_at, now >= j.award_before());
        if !(too_late || over && j.bids == 0) {
            if over {
                Self::config(env).operator.require_auth();
            } else {
                assert_with_error!(env, j.bids == 0, Error::BiddingOpen);
                j.client.require_auth();
            }
        }
        let how = if j.state == State::Rematch { State::Missed } else { State::Cancelled };
        Self::end(env, &mut j, how, 0, 0);
    }

    // ── The work ─────────────────────────────────────────────────────────────

    /// Hand in the result, sealed for the client. Auth: the winner's account.
    pub fn deliver(env: &Env, job: u32, sealed_result: Bytes) {
        let mut j = Self::job(env, job);
        let now = env.ledger().timestamp();
        assert_with_error!(env, j.state == State::Working, Error::WrongState);
        let host = Self::winner(env, &j);
        host.account.require_auth();
        assert_with_error!(env, now <= j.due_at, Error::TooLate);
        // Nobody needs to stand by any more, and the client gets back what the job does not cost.
        Self::release(env, &j, j.waiting() & !(1 << j.winner));
        let price = j.price as i128;
        Self::refund(env, &mut j, price);
        j.standby = 0;
        j.state = State::Delivered;
        j.due_at = now + j.terms.review_time as u64;
        let result = env.crypto().sha256(&sealed_result).to_bytes();
        j.result = Some(result.clone());
        save_job(env, &j);
        keep_paper(env, &j, Paper::Result, &sealed_result);
        ResultDelivered { job, host_id: host.id, result }.publish(env);
    }

    /// The winner ran out of time: it loses its deposit, and the job goes on without it. Anyone may call this.
    pub fn expire(env: &Env, job: u32) {
        let j = Self::job(env, job);
        assert_with_error!(env, j.state == State::Working, Error::WrongState);
        assert_with_error!(env, env.ledger().timestamp() > j.due_at, Error::TooEarly);
        let mut host = Self::winner(env, &j);
        Self::penalise(env, &j, &mut host);
        HostLetDown { job, host_id: host.id, lost: j.deposit, handed_back: false }.publish(env);
        Self::go_on_without(env, j);
    }

    /// Give a job back right after winning it. Auth: the winner's account.
    ///
    /// The winner has read the job by now, so this is not free: it loses half
    /// its deposit, and it counts as a strike and in its rating, both for less
    /// than a deadline that is missed. With `claim` it says that this was not
    /// its fault, because it was not handed the job that was posted. The judge
    /// can check that and undo all of it (`answer_claim`).
    pub fn hand_back(env: &Env, job: u32, claim: Option<Bytes>) {
        let mut j = Self::job(env, job);
        assert_with_error!(env, j.state == State::Working, Error::WrongState);
        let mut host = Self::winner(env, &j);
        host.account.require_auth();
        let within = (j.time as u64 / 10).max(HAND_BACK_WITHIN);
        assert_with_error!(env, env.ledger().timestamp() <= j.due_at.min(j.started_at + within), Error::TooLate);
        let lost = j.deposit / HAND_BACK_PART;
        host.handed_back += 1;
        host.locked -= j.deposit;
        host.balance += j.deposit - lost;
        sink(env, lost);
        let weight = Self::mark_down(env, &mut host, HAND_BACK_WEIGHT);
        save_host(env, &host);
        if let Some(sealed) = claim {
            assert_with_error!(env, sealed.len() <= MAX_PAPER, Error::TooLong);
            j.claims |= 1 << j.winner;
            let claim = Claim { at: env.ledger().timestamp(), lost, weight, handover: Self::paper(env, job, Paper::Handover), sealed };
            keep(env, &j, &DataKey::Claim(job, host.id), &claim);
        }
        HostLetDown { job, host_id: host.id, lost, handed_back: true }.publish(env);
        Self::go_on_without(env, j);
    }

    /// Answer a host that handed a job back and says it was not its fault. If
    /// that is so, it has back what it lost, and its record is as before. A
    /// claim that is not answered in time comes to nothing. Auth: the job's judge.
    pub fn answer_claim(env: &Env, job: u32, host_id: u32, agree: bool) {
        let mut j = Self::job(env, job);
        Self::require_judge(env, &j);
        let bit = j.hosts.first_index_of(host_id).map_or(0, |slot| 1u32 << slot);
        let claim = Self::claim(env, job, host_id);
        assert_with_error!(env, j.claims & bit != 0 && claim.is_some(), Error::NoClaim);
        let claim = claim.unwrap();
        let now = env.ledger().timestamp();
        assert_with_error!(env, now <= claim.at + JUDGE_WITHIN, Error::TooLate);
        j.claims &= !bit;
        save_job(env, &j);
        if agree {
            let mut host = Self::host(env, host_id);
            host.handed_back -= 1;
            host.balance += claim.lost;
            sink(env, -claim.lost);
            count(env, &mut host, 0, -claim.weight);
            // Three strikes become a suspension, so if one of them was this one, there were only two.
            if host.suspended_until > now && host.suspended_until >= claim.at + SUSPENDED_FOR {
                host.suspended_until = 0;
                host.strikes = STRIKES - 1;
            } else {
                host.strikes = host.strikes.saturating_sub(1);
            }
            save_host(env, &host);
        }
        ClaimAnswered { job, host_id, back: if agree { claim.lost } else { 0 } }.publish(env);
    }

    /// The winner let the job down: on to the next one, if anybody stands by.
    fn go_on_without(env: &Env, mut j: Job) {
        j.tried |= 1 << j.winner;
        j.winner = NOBODY;
        if j.waiting() == 0 {
            Self::end(env, &mut j, State::Missed, 0, 0);
            return;
        }
        j.state = State::Rematch;
        j.due_at = env.ledger().timestamp() + AWARD_WITHIN;
        save_job(env, &j);
        // The job starts over from here, so what it takes to award it and to judge it has to last as long again.
        let waiting = (0..j.bids).filter(|s| j.waiting() >> s & 1 == 1).map(|s| DataKey::Sealed(j.id, j.hosts.get_unchecked(s)));
        for key in [DataKey::Paper(j.id, Paper::Job), DataKey::Sealed(j.id, NOBODY)].into_iter().chain(waiting) {
            if env.storage().temporary().has(&key) {
                keep_on(env, &j, &key);
            }
        }
    }

    // ── Paying for it ────────────────────────────────────────────────────────

    /// The client is content: the host is paid, and rated with one to five stars. Auth: client.
    ///
    /// This also ends a dispute, and then the client has its deposit back.
    pub fn approve(env: &Env, job: u32, stars: u32) {
        let mut j = Self::job(env, job);
        j.client.require_auth();
        assert_with_error!(env, (1..=5).contains(&stars), Error::InvalidStars);
        assert_with_error!(env, j.state == State::Delivered || j.state == State::Disputed, Error::WrongState);
        if j.state == State::Disputed {
            pay_out(env, &j.client, j.deposit);
        }
        let mut host = Self::winner(env, &j);
        rate(env, &mut host, j.price as i128, stars as i128 * STAR, 1);
        if stars >= 3 {
            host.strikes = host.strikes.saturating_sub(1);
        }
        Self::pay_host(env, &mut j, host, stars);
    }

    /// The client has said nothing in time, which counts as approval, without stars. Anyone may call this.
    pub fn settle(env: &Env, job: u32) {
        let mut j = Self::job(env, job);
        assert_with_error!(env, j.state == State::Delivered, Error::WrongState);
        assert_with_error!(env, env.ledger().timestamp() > j.due_at, Error::TooEarly);
        let host = Self::winner(env, &j);
        Self::pay_host(env, &mut j, host, 0);
    }

    /// The client is not content. It puts up a deposit as large as the host's,
    /// and the judge decides who loses theirs. `sealed_complaint` is for the
    /// judge: why, and what it takes to read the job and the result. Auth: client.
    pub fn reject(env: &Env, job: u32, sealed_complaint: Bytes) {
        let mut j = Self::job(env, job);
        j.client.require_auth();
        let now = env.ledger().timestamp();
        assert_with_error!(env, j.state == State::Delivered, Error::WrongState);
        assert_with_error!(env, now <= j.due_at, Error::TooLate);
        take_in(env, &j.client, j.deposit);
        j.state = State::Disputed;
        j.due_at = now + JUDGE_WITHIN;
        save_job(env, &j);
        keep_paper(env, &j, Paper::Complaint, &sealed_complaint);
        ResultRejected { job, host_id: j.hosts.get_unchecked(j.winner) }.publish(env);
    }

    /// Decide a dispute. Whoever was wrong loses its deposit. Auth: the judge there was when the job was posted.
    pub fn judge(env: &Env, job: u32, pay_host: bool) {
        let mut j = Self::job(env, job);
        Self::require_judge(env, &j);
        assert_with_error!(env, j.state == State::Disputed, Error::WrongState);
        let mut host = Self::winner(env, &j);
        if pay_host {
            sink(env, j.deposit);
            Self::pay_host(env, &mut j, host, 0);
        } else {
            pay_out(env, &j.client, j.deposit);
            Self::penalise(env, &j, &mut host);
            Self::end(env, &mut j, State::Refunded, 0, 0);
        }
    }

    /// The judge has not decided in time. Nobody gets the price, each side loses
    /// half of its deposit, and the host is rated as if it had two stars. Anyone may call this.
    ///
    /// So neither side gains by letting it come to this: rejecting good work
    /// saves the client nothing, and bad work brings the host nothing. The
    /// client can still approve until then.
    pub fn close(env: &Env, job: u32) {
        let mut j = Self::job(env, job);
        assert_with_error!(env, j.state == State::Disputed, Error::WrongState);
        assert_with_error!(env, env.ledger().timestamp() > j.due_at, Error::TooEarly);
        let back = j.deposit / 2;
        let mut host = Self::winner(env, &j);
        host.locked -= j.deposit;
        host.balance += back;
        rate(env, &mut host, j.price as i128, UNDECIDED_STARS * STAR, 1);
        save_host(env, &host);
        pay_out(env, &j.client, back);
        sink(env, 2 * (j.deposit - back) + j.escrow);
        j.escrow = 0;
        Self::end(env, &mut j, State::Undecided, 0, 0);
    }

    /// Send somebody the money that could not be sent to them before, for
    /// example because their account did not take the token. Anyone may call this.
    pub fn collect(env: &Env, who: Address) -> i128 {
        let key = DataKey::Credit(who.clone());
        let amount: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        env.storage().persistent().remove(&key);
        pay_out(env, &who, amount);
        amount
    }

    // ── Reading ──────────────────────────────────────────────────────────────

    pub fn job_count(env: &Env) -> u32 {
        env.storage().instance().get(&DataKey::JobCount).unwrap_or(0)
    }

    pub fn job(env: &Env, job: u32) -> Job {
        env.storage().persistent().get(&DataKey::Job(job)).unwrap_or_else(|| panic_with_error!(env, Error::JobNotFound))
    }

    /// The job that `client` posted with these details, if it was not long ago.
    /// So somebody who does not know whether a job was posted can find out.
    pub fn posted(env: &Env, client: Address, details: BytesN<32>) -> Option<u32> {
        env.storage().temporary().get(&DataKey::Posted(client, details))
    }

    /// The latest `n` jobs (at most 20), newest first, before job `before` if that is not 0.
    pub fn recent(env: &Env, before: u32, n: u32) -> Vec<Job> {
        let count = Self::job_count(env);
        let end = if before == 0 { count } else { before.min(count) };
        let mut out = Vec::new(env);
        for id in (end.saturating_sub(n.min(20))..end).rev() {
            if let Some(j) = env.storage().persistent().get::<_, Job>(&DataKey::Job(id)) {
                out.push_back(j);
            }
        }
        out
    }

    /// A host's sealed bid, or the client's sealed budget (`NOBODY`), while it is kept.
    pub fn sealed(env: &Env, job: u32, host_id: u32) -> Option<Bytes> {
        env.storage().temporary().get(&DataKey::Sealed(job, host_id))
    }

    /// Why the operator left this host's bid out of a job, while it is kept. `None` if it did not.
    pub fn evidence(env: &Env, job: u32, host_id: u32) -> Option<Evidence> {
        env.storage().temporary().get(&DataKey::Evidence(job, host_id))
    }

    /// What a host says about a job that it handed back, while it is kept.
    pub fn claim(env: &Env, job: u32, host_id: u32) -> Option<Claim> {
        env.storage().temporary().get(&DataKey::Claim(job, host_id))
    }

    /// Whether the admin has dismissed this judge.
    pub fn dismissed(env: &Env, judge: Address) -> bool {
        env.storage().persistent().has(&DataKey::Dismissed(judge))
    }

    /// What one party of a job handed another, while it is kept.
    pub fn paper(env: &Env, job: u32, which: Paper) -> Option<Bytes> {
        env.storage().temporary().get(&DataKey::Paper(job, which))
    }

    /// The number that ties a bid to one job, in this contract, on this network.
    pub fn tag(env: &Env, job: u32) -> BytesN<32> {
        let tag = JobTag { domain: symbol_short!("job"), job, market: env.current_contract_address(), network: env.ledger().network_id() };
        let mut hash = env.crypto().sha256(&tag.to_xdr(env)).to_array();
        hash[0] = 0; // so that it always fits the proof's field
        BytesN::from_array(env, &hash)
    }

    /// What the market owes or keeps, and the part of it that nobody will ever get.
    pub fn held(env: &Env) -> (i128, i128) {
        (total(env, &DataKey::Held), total(env, &DataKey::Sunk))
    }

    // ── Steps that several calls share ───────────────────────────────────────

    fn winner(env: &Env, j: &Job) -> Host {
        Self::host(env, j.hosts.get_unchecked(j.winner))
    }

    /// The job's own judge has to sign, unless the admin has dismissed it.
    fn require_judge(env: &Env, j: &Job) {
        assert_with_error!(env, !Self::dismissed(env, j.judge.clone()), Error::JudgeDismissed);
        j.judge.require_auth();
    }

    /// Unlock the deposits of the bids in these places.
    fn release(env: &Env, j: &Job, slots: u32) {
        for slot in (0..j.bids).filter(|s| slots >> s & 1 == 1) {
            let mut host = Self::host(env, j.hosts.get_unchecked(slot));
            host.locked -= j.deposit;
            host.balance += j.deposit;
            save_host(env, &host);
        }
    }

    /// Give the client what is in escrow beyond `keep`.
    fn refund(env: &Env, j: &mut Job, keep: i128) {
        let back = j.escrow - keep;
        j.escrow = keep;
        pay_out(env, &j.client, back);
    }

    /// Take the deposit of a host that let the job down, and mark it down for it.
    fn penalise(env: &Env, j: &Job, host: &mut Host) {
        host.locked -= j.deposit;
        host.missed += 1;
        Self::mark_down(env, host, MISS_WEIGHT);
        save_host(env, host);
        sink(env, j.deposit);
    }

    /// A strike, and as many jobs with no stars at all. Returns what that counts in its rating.
    fn mark_down(env: &Env, host: &mut Host, times: i128) -> i128 {
        host.strikes += 1;
        if host.strikes == STRIKES {
            host.strikes = 0;
            host.suspended_until = env.ledger().timestamp() + SUSPENDED_FOR;
        }
        // In full, however little it asked: or who bids next to nothing could let everyone down for free.
        rate(env, host, i128::MAX, 0, times)
    }

    /// Pay the host from the escrow and give it its deposit back. This ends the job.
    fn pay_host(env: &Env, j: &mut Job, mut host: Host, stars: u32) {
        let fee = j.escrow * Self::config(env).fee_bps as i128 / 10_000;
        let paid = j.escrow - fee;
        j.escrow = 0;
        sink(env, fee);
        host.locked -= j.deposit;
        host.balance += j.deposit;
        host.done += 1;
        host.earned += paid;
        if host.done >= BOND_JOBS && host.strikes == 0 && host.rating >= FIRST_RATING as u32 {
            host.balance += host.bond;
            host.bond = 0;
        }
        save_host(env, &host);
        pay_out(env, &host.account, paid);
        Self::end(env, j, State::Paid, paid, stars);
    }

    /// The job is over: everything that is still locked for it goes back.
    fn end(env: &Env, j: &mut Job, how: State, paid: i128, stars: u32) {
        match j.state {
            State::Open => Self::release(env, j, u32::MAX),
            State::Rematch | State::Working => Self::release(env, j, j.waiting()),
            _ => (),
        }
        Self::refund(env, j, 0);
        j.state = how;
        j.due_at = 0;
        save_job(env, j);
        JobEnded { job: j.id, how, paid, stars }.publish(env);
    }
}

impl Job {
    /// When the operator's time to award it is up.
    fn award_before(&self) -> u64 {
        if self.state == State::Open {
            self.terms.closes_at + AWARD_WITHIN
        } else {
            self.due_at
        }
    }

    /// The bids that still stand by for this job.
    fn waiting(&self) -> u32 {
        self.standby & !self.tried & !self.unreadable
    }

    /// The bids that take part in the award being made.
    fn taking_part(&self) -> u32 {
        if self.state == State::Open {
            ((1u32 << self.bids) - 1) & !self.unreadable
        } else {
            self.waiting()
        }
    }
}

/// Count a job towards a host's rating: `points` out of 1000, `times` as heavy as usual. Returns its weight.
fn rate(env: &Env, host: &mut Host, price: i128, points: i128, times: i128) -> i128 {
    let weight = price.min(Market::config(env).rating_unit) * times;
    count(env, host, points, weight);
    weight
}

fn count(env: &Env, host: &mut Host, points: i128, weight: i128) {
    let unit = Market::config(env).rating_unit;
    host.points += points * weight;
    host.weight += weight;
    host.rating = ((FIRST_RATING * FIRST_WEIGHT * unit + host.points) / (FIRST_WEIGHT * unit + host.weight)) as u32;
}

// ── Money ────────────────────────────────────────────────────────────────────

fn total(env: &Env, key: &DataKey) -> i128 {
    env.storage().instance().get(key).unwrap_or(0)
}

fn add_to(env: &Env, key: &DataKey, amount: i128) {
    if amount != 0 {
        env.storage().instance().set(key, &(total(env, key) + amount));
    }
}

fn token(env: &Env) -> TokenClient<'_> {
    TokenClient::new(env, &Market::config(env).token)
}

fn take_in(env: &Env, from: &Address, amount: i128) {
    assert_with_error!(env, amount >= 0, Error::InvalidAmount);
    if amount > 0 {
        token(env).transfer(from, env.current_contract_address(), &amount);
        add_to(env, &DataKey::Held, amount);
    }
}

/// Send money. If the other side does not take it, it is kept for them, so
/// that nobody can hold up a job by refusing their own money.
fn pay_out(env: &Env, to: &Address, amount: i128) {
    if amount == 0 {
        return;
    }
    if let Ok(Ok(())) = token(env).try_transfer(&env.current_contract_address(), to, &amount) {
        add_to(env, &DataKey::Held, -amount);
    } else {
        let key = DataKey::Credit(to.clone());
        let before: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        env.storage().persistent().set(&key, &(before + amount));
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

/// Keep money for good. Nothing in this contract can pay it out, but for what a judge gives back in `answer_claim`.
fn sink(env: &Env, amount: i128) {
    add_to(env, &DataKey::Sunk, amount);
}

// ── Storage ──────────────────────────────────────────────────────────────────

fn save_host(env: &Env, host: &Host) {
    let key = DataKey::Host(host.id);
    env.storage().persistent().set(&key, host);
    env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn save_job(env: &Env, job: &Job) {
    let key = DataKey::Job(job.id);
    env.storage().persistent().set(&key, job);
    env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Keep something for as long as its job can need it.
fn keep(env: &Env, job: &Job, key: &DataKey, what: &impl IntoVal<Env, Val>) {
    env.storage().temporary().set(key, what);
    keep_on(env, job, key);
}

/// Until the judge would have decided if the job went on from here, and a day
/// longer. A ledger takes some 5 seconds. This counts on one every 2.5, as
/// nothing brings back what is gone too early.
fn keep_on(env: &Env, job: &Job, key: &DataKey) {
    let t = &job.terms;
    let seconds = (t.closes_at - job.opened_at) + AWARD_WITHIN + t.max_time as u64 + t.review_time as u64 + JUDGE_WITHIN + DAY;
    let ledgers = ((seconds * 2 / 5) as u32).min(env.storage().max_ttl());
    env.storage().temporary().extend_ttl(key, ledgers, ledgers);
}

fn keep_paper(env: &Env, job: &Job, which: Paper, bytes: &Bytes) {
    assert_with_error!(env, bytes.len() <= MAX_PAPER, Error::TooLong);
    keep(env, job, &DataKey::Paper(job.id, which), bytes);
}

// ── The proof ────────────────────────────────────────────────────────────────

/// Whether these bytes are a number the proof can take. A larger one would come back as another number.
fn fits_proof(commitment: &BytesN<32>) -> bool {
    Fr::from_bytes(commitment.clone()).to_bytes() == *commitment
}

/// The first beacon round that comes out at `time` or later.
fn round_at(config: &Config, time: u64) -> u64 {
    time.saturating_sub(config.beacon_genesis).div_ceil(config.beacon_period) + 1
}

/// The numbers the award proof is about, in the order zk/circuit expects them,
/// for a job with its outcome filled in.
fn statement(env: &Env, j: &Job) -> [Fr; verifier::PUBLIC_INPUTS] {
    let number = |hi: u128, lo: u128| {
        let mut bytes = [0u8; 32];
        bytes[..16].copy_from_slice(&hi.to_be_bytes());
        bytes[16..].copy_from_slice(&lo.to_be_bytes());
        Fr::from_bytes(BytesN::from_array(env, &bytes))
    };
    let small = |x: u128| number(0, x);
    let mut out = core::array::from_fn(|_| small(0));
    out[0] = Fr::from_bytes(Market::tag(env, j.id));
    // Bidders, four to a number: 48 bits each, the first one lowest.
    for four in 0..SLOTS / 4 {
        let who = |i: u32| {
            let slot = 4 * four + i;
            let id = j.hosts.get_unchecked(slot);
            if id == NOBODY { 0 } else { id as u128 | (j.ratings.get_unchecked(slot) as u128) << 32 }
        };
        let (third, fourth) = (who(2), who(3));
        out[1 + four as usize] = number(third >> 32 | fourth << 16, who(0) | who(1) << 48 | third << 96);
    }
    for slot in 0..SLOTS {
        out[5 + slot as usize] = Fr::from_bytes(j.commitments.get_unchecked(slot));
    }
    let w = &j.terms.weights;
    out[21] = small(j.taking_part() as u128);
    out[22] = Fr::from_bytes(j.terms.budget.clone());
    out[23] = small(j.budget as u128);
    out[24] = small(j.terms.max_time as u128 | (w.price as u128) << 32 | (w.rating as u128) << 40 | (w.time as u128) << 48);
    out[25] = small(if j.winner == NOBODY { SLOTS as u128 } else { j.winner as u128 });
    out[26] = small(j.price as u128 | (j.time as u128) << 64);
    out
}

#[cfg(test)]
mod test;
