//! # The compute market
//!
//! Every job is put up for auction. Hosts send sealed prices, the lowest wins,
//! and it is paid what the runner-up asked.
//!
//! 1. `open`: the relay puts a job up, for a renter it does not name. The chain
//!    learns what kind of work it is, the most the renter pays per second and
//!    for how many seconds, and when bidding ends.
//! 2. `bid`: hosts send a commitment to their price, and the price itself in a
//!    box that nobody can open before bidding ends and only the relay can open
//!    after that (packages/core/src/seal.ts).
//! 3. `award`: the relay names the winner and the price, with a zero-knowledge
//!    proof that both follow from the commitments. The contract checks it, so
//!    the relay cannot favour a host, and the other prices are never shown.
//! 4. `accept`: the winner confirms. If it has not done so in time, anyone may
//!    call `forfeit`, which takes part of its bond and suspends it.
//! 5. `complete`: the relay pays the host for the seconds that ran, at the
//!    price the auction set. Payment and record are one step.
//!
//! The relay also anchors a Merkle root of its signed receipts for each payment
//! channel, so a renter's auditor can check them against the chain.
//!
//! `verified` is set by the admin. In this hackathon build it stands in for a
//! real hardware attestation check, which is mocked (see the README).
#![no_std]

use soroban_sdk::{
    address_payload::AddressPayload, assert_with_error, contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::bn254::Fr, panic_with_error, symbol_short, token::TokenClient, xdr::ToXdr, Address, Bytes, BytesN, Env, String, Symbol, Vec,
};

mod verifier;
mod vk;

/// Ledgers in roughly 30 days at 5 seconds a ledger.
const TTL_EXTEND_TO: u32 = 518_400;
/// Extend storage once less than roughly 15 days remain.
const TTL_THRESHOLD: u32 = 259_200;
/// Sealed boxes are only needed until the auction is awarded. They are kept for about a day.
const BOX_TTL: u32 = 17_280;

/// Upper bound on listed (verified) hosts, to keep `list_active` cheap.
pub const MAX_HOSTS: u32 = 200;
/// Bids one auction takes. The proof is made for this many.
pub const SLOTS: u32 = 8;
/// "No host" and, in `award`, "no winner".
pub const NOBODY: u32 = u32::MAX;
/// Bytes in a sealed box (see packages/core/src/seal.ts).
pub const BOX_BYTES: u32 = 183;
/// Seconds bidding may stay open.
pub const WINDOW: core::ops::RangeInclusive<u32> = 10..=3600;
/// Seconds between the end of bidding and the moment the boxes can be opened,
/// so that a bid which is still on its way into a ledger is not open already.
pub const OPENING_DELAY: u64 = 6;
/// Seconds the winner has to accept.
pub const ACCEPT_WITHIN: u64 = 120;
/// A host's bond stays put for this long after bidding ends on an auction it bid in.
const BOND_HELD: u64 = 900;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    HostNotFound = 1,
    TooManyHosts = 2,
    TooManyRegistrations = 3,
    HostKeyInUse = 4,
    LabelTooLong = 5,
    InvalidAmount = 6,
    BondInUse = 7,
    HostNotListed = 8,
    BondTooSmall = 9,

    AuctionNotFound = 20,
    InvalidTerms = 21,
    BiddingClosed = 22,
    BiddingOpen = 23,
    AuctionFull = 24,
    AlreadyBid = 25,
    InvalidBid = 26,
    WrongState = 27,
    InvalidOutcome = 28,
    ProofFailed = 29,
    TooEarly = 30,
    TooLate = 31,

    StaleAnchor = 40,
}

/// What the market is set up with.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// Verifies hosts, can replace the relay, and holds what no-shows forfeit.
    pub admin: Address,
    /// Opens auctions, awards them, pays hosts and anchors receipts.
    pub relay: Address,
    /// Hosts are paid, and post their bonds, in this token.
    pub token: Address,
    /// The relay's key (ristretto255) that hosts seal their prices for.
    pub seal_key: BytesN<32>,
    /// What a no-show costs a host. Its bond must be at least this much to bid.
    pub stake: i128,
    /// The public random beacon (drand) whose rounds open the boxes: the time of its first round, and seconds between rounds.
    pub beacon_genesis: u64,
    pub beacon_period: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Host {
    pub id: u32,
    /// The account that listed the host and receives its earnings.
    pub owner: Address,
    /// The host's own ed25519 key. It signs job results, and its account sends the host's bids.
    pub host_key: BytesN<32>,
    /// Free-text hardware label, for example "RTX 4090 24GB".
    pub hardware: String,
    pub active: bool,
    /// Set by the admin. Stands in for hardware attestation (mocked in this build).
    pub verified: bool,
    pub bond: i128,
    /// The bond cannot be taken out before this time.
    pub bond_held_until: u64,
    /// Auctions won that wait for the host to accept.
    pub pending: u32,
    pub won: u32,
    /// Auctions won but not accepted in time.
    pub missed: u32,
    pub jobs: u32,
    pub seconds: u64,
    pub earned: i128,
}

/// What a host key signs (as XDR) to show that whoever registers it holds it.
///
/// It names the owner, this contract and the network, so a signature copied
/// from one registration cannot be used by another account, in another market
/// or on another network. The domain keeps it apart from everything else the
/// key signs. `prepare_host_proof` returns the bytes to sign.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostKeyProof {
    pub domain: Symbol,
    pub host_key: BytesN<32>,
    pub market: Address,
    pub network: BytesN<32>,
    pub owner: Address,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum State {
    /// Taking bids, or waiting for the relay to award it.
    Open = 0,
    /// There is a winner, which has yet to accept.
    Awarded = 1,
    Accepted = 2,
    /// The host was paid.
    Paid = 3,
    /// The job ended without anything to pay: it failed, or the renter went away.
    Unpaid = 4,
    /// Nobody bid, or every bid was above the renter's maximum.
    NoWinner = 5,
    /// The winner did not accept in time.
    Forfeited = 6,
}

/// One auction. Its size does not change as bids come in, so bids that arrive
/// together do not outgrow the resources each was sent with.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Auction {
    pub id: u32,
    pub state: State,
    /// The kind of work, which hosts need to know to price it.
    pub kind: Symbol,
    /// Salted hash of the job. The winner checks that it was given the job it bid on.
    pub job: BytesN<32>,
    /// The most the renter pays per second, in the token's smallest unit.
    pub max_price: u64,
    pub max_seconds: u32,
    pub opened_at: u64,
    /// Bids are taken before this time.
    pub closes_at: u64,
    /// The beacon round that opens the boxes.
    pub round: u64,
    /// Bids so far.
    pub bids: u32,
    /// The bidders in the order they came, `SLOTS` long, with `NOBODY` in the empty places.
    pub hosts: Vec<u32>,
    /// Their commitments, in the same places. Zero where empty.
    pub commitments: Vec<BytesN<32>>,
    /// Bids the relay could not open, one bit for each place.
    pub unreadable: u32,
    /// The winner's host id, or `NOBODY`.
    pub winner: u32,
    /// What the winner is paid per second.
    pub price: u64,
    pub accept_by: u64,
    /// Seconds paid for.
    pub seconds: u32,
}

/// What makes an auction's tag, which its commitments are bound to.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuctionTag {
    pub auction: u32,
    pub domain: Symbol,
    pub market: Address,
    pub network: BytesN<32>,
}

/// The relay's evidence that a bid cannot be opened: the secret it shares with
/// that box, and a proof that this is the right one (packages/core/src/seal.ts).
/// With the beacon's public signature for the round, anyone can then try the
/// box themselves. Nothing on chain can do that, so it is published, not checked.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Unreadable {
    pub slot: u32,
    pub shared: BytesN<32>,
    pub proof: BytesN<64>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Anchor {
    /// Merkle root over the relay-signed receipts for one channel.
    pub root: BytesN<32>,
    /// Number of receipts under the root.
    pub count: u32,
    /// Cumulative amount the receipts add up to.
    pub total: i128,
    pub ledger: u32,
}

#[contracttype]
enum DataKey {
    Config,
    HostCount,
    AuctionCount,
    /// Ids of verified hosts, at most MAX_HOSTS. `list_active` reads only these.
    Listed,
    /// What no-shows have forfeited.
    Forfeits,
    Host(u32),
    /// The id of the host registered with this key.
    HostKey(BytesN<32>),
    Auction(u32),
    /// A host's sealed box in an auction.
    Box(u32, u32),
    Anchor(Address),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostRegistered {
    #[topic]
    pub host_id: u32,
    pub owner: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostVerified {
    #[topic]
    pub host_id: u32,
    pub verified: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuctionOpened {
    #[topic]
    pub auction: u32,
    pub kind: Symbol,
    pub max_price: u64,
    pub max_seconds: u32,
    pub closes_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BidSealed {
    #[topic]
    pub auction: u32,
    pub host_id: u32,
    pub slot: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuctionAwarded {
    #[topic]
    pub auction: u32,
    pub winner: u32,
    pub price: u64,
    pub bids: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NoWinner {
    #[topic]
    pub auction: u32,
    pub bids: u32,
}

/// A bid the relay left out because it could not be opened, with its evidence.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BidUnreadable {
    #[topic]
    pub auction: u32,
    pub host_id: u32,
    pub shared: BytesN<32>,
    pub proof: BytesN<64>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Accepted {
    #[topic]
    pub auction: u32,
    pub host_id: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Forfeited {
    #[topic]
    pub auction: u32,
    pub host_id: u32,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobPaid {
    #[topic]
    pub auction: u32,
    pub host_id: u32,
    pub seconds: u32,
    pub paid: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobUnpaid {
    #[topic]
    pub auction: u32,
    pub host_id: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReceiptsAnchored {
    #[topic]
    pub channel: Address,
    pub root: BytesN<32>,
    pub count: u32,
    pub total: i128,
}

#[contract]
pub struct Market;

#[contractimpl]
impl Market {
    pub fn __constructor(env: &Env, config: Config) {
        assert_with_error!(env, config.stake > 0 && config.beacon_period > 0, Error::InvalidTerms);
        env.storage().instance().set(&DataKey::Config, &config);
    }

    pub fn config(env: &Env) -> Config {
        env.storage().instance().get(&DataKey::Config).unwrap()
    }

    /// Replace the relay and its seal key. Auth: admin.
    ///
    /// Boxes sealed for the old key can no longer be opened by the new relay,
    /// so do this when no auction is open.
    pub fn set_relay(env: &Env, relay: Address, seal_key: BytesN<32>) {
        let mut config = Self::config(env);
        config.admin.require_auth();
        config.relay = relay;
        config.seal_key = seal_key;
        env.storage().instance().set(&DataKey::Config, &config);
        Self::bump_instance(env);
    }

    // ── Hosts ────────────────────────────────────────────────────────────────

    /// Register a host and put up its bond. Returns its id. Auth: owner, and
    /// `proof`: a signature by the host key over `prepare_host_proof(owner, host_key)`.
    ///
    /// Host keys are public, so without the proof anyone could list a host
    /// under someone else's key. Each key can be registered once. The host
    /// cannot bid until the admin has verified it, so there is no cap here for
    /// spam to use up.
    pub fn register_host(env: &Env, owner: Address, host_key: BytesN<32>, hardware: String, bond: i128, proof: BytesN<64>) -> u32 {
        owner.require_auth();
        assert_with_error!(env, hardware.len() <= 64, Error::LabelTooLong);
        assert_with_error!(env, bond >= 0, Error::InvalidAmount);
        let by_key = DataKey::HostKey(host_key.clone());
        assert_with_error!(env, !env.storage().persistent().has(&by_key), Error::HostKeyInUse);
        env.crypto().ed25519_verify(&host_key, &Self::prepare_host_proof(env, owner.clone(), host_key.clone()), &proof);
        let id = Self::host_count(env);
        assert_with_error!(env, id < NOBODY, Error::TooManyRegistrations);
        Self::pay(env, &owner, &env.current_contract_address(), bond);

        let host = Host {
            id,
            owner: owner.clone(),
            host_key,
            hardware,
            active: true,
            verified: false,
            bond,
            bond_held_until: 0,
            pending: 0,
            won: 0,
            missed: 0,
            jobs: 0,
            seconds: 0,
            earned: 0,
        };
        Self::save_host(env, &host);
        env.storage().persistent().set(&by_key, &id);
        env.storage().persistent().extend_ttl(&by_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage().instance().set(&DataKey::HostCount, &(id + 1));
        Self::bump_instance(env);
        HostRegistered { host_id: id, owner }.publish(env);
        id
    }

    /// The bytes `host_key` signs so that `owner` can register it here: the
    /// XDR of a [`HostKeyProof`].
    pub fn prepare_host_proof(env: &Env, owner: Address, host_key: BytesN<32>) -> Bytes {
        HostKeyProof {
            domain: symbol_short!("hostproof"),
            host_key,
            market: env.current_contract_address(),
            network: env.ledger().network_id(),
            owner,
        }
        .to_xdr(env)
    }

    /// Take part in auctions or not. Auth: host owner. This is also how a host
    /// that was suspended for not showing up comes back.
    pub fn set_active(env: &Env, host_id: u32, active: bool) {
        let mut host = Self::get_host(env, host_id);
        host.owner.require_auth();
        host.active = active;
        Self::save_host(env, &host);
    }

    /// Add to a host's bond. Auth: `from`, which can be anyone.
    pub fn add_bond(env: &Env, from: Address, host_id: u32, amount: i128) {
        from.require_auth();
        assert_with_error!(env, amount > 0, Error::InvalidAmount);
        let mut host = Self::get_host(env, host_id);
        Self::pay(env, &from, &env.current_contract_address(), amount);
        host.bond += amount;
        Self::save_host(env, &host);
    }

    /// Take a host's bond out, back to its owner. Auth: host owner.
    ///
    /// Not while it can still be forfeited: the host has to have accepted what
    /// it won, and some time has to pass after an auction it bid in.
    pub fn withdraw_bond(env: &Env, host_id: u32) -> i128 {
        let mut host = Self::get_host(env, host_id);
        host.owner.require_auth();
        assert_with_error!(env, host.pending == 0 && env.ledger().timestamp() >= host.bond_held_until, Error::BondInUse);
        let amount = host.bond;
        host.bond = 0;
        host.active = false;
        Self::save_host(env, &host);
        Self::pay(env, &env.current_contract_address(), &host.owner, amount);
        amount
    }

    /// Mark a host as verified or not. Auth: admin.
    ///
    /// Only verified hosts can bid. In production this would follow a hardware
    /// attestation check. In this build the check is mocked.
    pub fn set_verified(env: &Env, host_id: u32, verified: bool) {
        Self::config(env).admin.require_auth();
        let mut host = Self::get_host(env, host_id);
        let mut listed = Self::listed(env);
        match listed.first_index_of(host_id) {
            None if verified => {
                assert_with_error!(env, listed.len() < MAX_HOSTS, Error::TooManyHosts);
                listed.push_back(host_id);
            }
            Some(i) if !verified => {
                listed.remove(i);
            }
            _ => {}
        }
        env.storage().instance().set(&DataKey::Listed, &listed);
        host.verified = verified;
        Self::save_host(env, &host);
        Self::bump_instance(env);
        HostVerified { host_id, verified }.publish(env);
    }

    /// Number of hosts ever registered (listed or not). Ids run from 0 to this.
    pub fn host_count(env: &Env) -> u32 {
        env.storage().instance().get(&DataKey::HostCount).unwrap_or(0)
    }

    pub fn get_host(env: &Env, host_id: u32) -> Host {
        env.storage().persistent().get(&DataKey::Host(host_id)).unwrap_or_else(|| panic_with_error!(env, Error::HostNotFound))
    }

    /// The host registered with this key, if any.
    pub fn host_by_key(env: &Env, host_key: BytesN<32>) -> Option<Host> {
        let id: Option<u32> = env.storage().persistent().get(&DataKey::HostKey(host_key));
        id.map(|id| Self::get_host(env, id))
    }

    /// Ids of the verified hosts, in the order they were verified.
    pub fn listed(env: &Env) -> Vec<u32> {
        env.storage().instance().get(&DataKey::Listed).unwrap_or(Vec::new(env))
    }

    /// All verified hosts that currently take part.
    pub fn list_active(env: &Env) -> Vec<Host> {
        let mut out = Vec::new(env);
        for id in Self::listed(env).iter() {
            if let Some(h) = env.storage().persistent().get::<_, Host>(&DataKey::Host(id)) {
                if h.active {
                    out.push_back(h);
                }
            }
        }
        out
    }

    // ── Auctions ─────────────────────────────────────────────────────────────

    /// Put a job up for auction, with bidding open for `window` seconds. Returns its id. Auth: relay.
    ///
    /// Takes nothing about the renter on purpose.
    pub fn open(env: &Env, kind: Symbol, job: BytesN<32>, max_price: u64, max_seconds: u32, window: u32) -> u32 {
        let config = Self::config(env);
        config.relay.require_auth();
        assert_with_error!(env, max_price > 0 && max_seconds > 0 && WINDOW.contains(&window), Error::InvalidTerms);
        let id = Self::auction_count(env);
        let opened_at = env.ledger().timestamp();
        let closes_at = opened_at + window as u64;
        let mut hosts = Vec::new(env);
        let mut commitments = Vec::new(env);
        for _ in 0..SLOTS {
            hosts.push_back(NOBODY);
            commitments.push_back(BytesN::from_array(env, &[0; 32]));
        }
        let auction = Auction {
            id,
            state: State::Open,
            kind: kind.clone(),
            job,
            max_price,
            max_seconds,
            opened_at,
            closes_at,
            round: round_at(&config, closes_at + OPENING_DELAY),
            bids: 0,
            hosts,
            commitments,
            unreadable: 0,
            winner: NOBODY,
            price: 0,
            accept_by: 0,
            seconds: 0,
        };
        Self::save_auction(env, &auction);
        env.storage().instance().set(&DataKey::AuctionCount, &(id + 1));
        Self::bump_instance(env);
        AuctionOpened { auction: id, kind, max_price, max_seconds, closes_at }.publish(env);
        id
    }

    /// Send a sealed price. Auth: the account of the host's key.
    ///
    /// `commitment` is `Poseidon(tag, host id, price, salt)` and `sealed` holds
    /// the price and what the salt is made from. A bid cannot be changed or taken back.
    pub fn bid(env: &Env, auction: u32, host_id: u32, commitment: BytesN<32>, sealed: Bytes) {
        let mut a = Self::auction(env, auction);
        let mut host = Self::get_host(env, host_id);
        host_account(env, &host).require_auth();
        assert_with_error!(env, a.state == State::Open && env.ledger().timestamp() < a.closes_at, Error::BiddingClosed);
        assert_with_error!(env, host.active && host.verified, Error::HostNotListed);
        assert_with_error!(env, host.bond >= Self::config(env).stake, Error::BondTooSmall);
        assert_with_error!(env, a.bids < SLOTS, Error::AuctionFull);
        assert_with_error!(env, !a.hosts.contains(host_id), Error::AlreadyBid);
        // A number the proof can take: a larger one would come back as another number.
        assert_with_error!(env, sealed.len() == BOX_BYTES && Fr::from_bytes(commitment.clone()).to_bytes() == commitment, Error::InvalidBid);
        let slot = a.bids;
        a.hosts.set(slot, host_id);
        a.commitments.set(slot, commitment);
        a.bids += 1;
        Self::save_auction(env, &a);
        host.bond_held_until = host.bond_held_until.max(a.closes_at + BOND_HELD);
        Self::save_host(env, &host);
        let key = DataKey::Box(auction, host_id);
        env.storage().temporary().set(&key, &sealed);
        env.storage().temporary().extend_ttl(&key, BOX_TTL, BOX_TTL);
        BidSealed { auction, host_id, slot }.publish(env);
    }

    /// Say how an auction ended, and prove it. Auth: relay.
    ///
    /// `winner` is the place of the winning bid (its index in `hosts`) and
    /// `price` what it is paid per second; or `NOBODY` and 0 if every bid was
    /// above the renter's maximum. `unreadable` lists the bids that could not be
    /// opened. If that leaves none, there is nothing to prove and `proof` is None.
    pub fn award(env: &Env, auction: u32, winner: u32, price: u64, unreadable: Vec<Unreadable>, proof: Option<BytesN<256>>) {
        Self::config(env).relay.require_auth();
        let mut a = Self::auction(env, auction);
        let now = env.ledger().timestamp();
        assert_with_error!(env, a.state == State::Open, Error::WrongState);
        assert_with_error!(env, now >= a.closes_at, Error::BiddingOpen);

        for u in unreadable.iter() {
            assert_with_error!(env, u.slot < a.bids && a.unreadable & (1 << u.slot) == 0, Error::InvalidOutcome);
            a.unreadable |= 1 << u.slot;
            BidUnreadable { auction, host_id: a.hosts.get_unchecked(u.slot), shared: u.shared, proof: u.proof }.publish(env);
        }
        let taking_part = ((1u32 << a.bids) - 1) & !a.unreadable;
        match proof {
            Some(proof) => assert_with_error!(env, verifier::holds(env, &statement(env, &a, taking_part, winner, price), &proof), Error::ProofFailed),
            None => assert_with_error!(env, taking_part == 0 && winner == NOBODY && price == 0, Error::ProofFailed),
        }

        if winner == NOBODY {
            a.state = State::NoWinner;
            NoWinner { auction, bids: a.bids }.publish(env);
        } else {
            a.state = State::Awarded;
            a.winner = a.hosts.get(winner).unwrap_or_else(|| panic_with_error!(env, Error::InvalidOutcome));
            a.price = price;
            a.accept_by = now + ACCEPT_WITHIN;
            let mut host = Self::get_host(env, a.winner);
            host.pending += 1;
            host.won += 1;
            Self::save_host(env, &host);
            AuctionAwarded { auction, winner: a.winner, price, bids: a.bids }.publish(env);
        }
        Self::save_auction(env, &a);
        Self::bump_instance(env);
    }

    /// The winner confirms that it does the job. Auth: the account of the host's key.
    ///
    /// The job may start (and even end) before this is in a ledger, so
    /// confirming a job that was paid already is fine.
    pub fn accept(env: &Env, auction: u32) {
        let mut a = Self::auction(env, auction);
        assert_with_error!(env, a.winner != NOBODY, Error::WrongState);
        let mut host = Self::get_host(env, a.winner);
        host_account(env, &host).require_auth();
        if a.state == State::Paid {
            return;
        }
        assert_with_error!(env, a.state == State::Awarded, Error::WrongState);
        assert_with_error!(env, env.ledger().timestamp() <= a.accept_by, Error::TooLate);
        a.state = State::Accepted;
        Self::save_auction(env, &a);
        host.pending -= 1;
        Self::save_host(env, &host);
        Accepted { auction, host_id: a.winner }.publish(env);
    }

    /// Take the stake of a winner that did not accept in time, and suspend it
    /// until its owner sets it active again. Anyone may call this. Nobody in the
    /// auction gains from it: the stake goes to the market's admin.
    pub fn forfeit(env: &Env, auction: u32) -> i128 {
        let mut a = Self::auction(env, auction);
        assert_with_error!(env, a.state == State::Awarded, Error::WrongState);
        assert_with_error!(env, env.ledger().timestamp() > a.accept_by, Error::TooEarly);
        let mut host = Self::get_host(env, a.winner);
        let amount = Self::config(env).stake.min(host.bond);
        host.bond -= amount;
        host.pending -= 1;
        host.missed += 1;
        host.active = false;
        Self::save_host(env, &host);
        a.state = State::Forfeited;
        Self::save_auction(env, &a);
        let total: i128 = env.storage().instance().get(&DataKey::Forfeits).unwrap_or(0);
        env.storage().instance().set(&DataKey::Forfeits, &(total + amount));
        Self::bump_instance(env);
        Forfeited { auction, host_id: a.winner, amount }.publish(env);
        amount
    }

    /// Pay out what no-shows have forfeited so far. Auth: admin.
    pub fn collect_forfeits(env: &Env, to: Address) -> i128 {
        Self::config(env).admin.require_auth();
        let total: i128 = env.storage().instance().get(&DataKey::Forfeits).unwrap_or(0);
        env.storage().instance().set(&DataKey::Forfeits, &0i128);
        Self::pay(env, &env.current_contract_address(), &to, total);
        total
    }

    /// Pay the host for `seconds` of the job at the auction's price, and record it. Auth: relay.
    ///
    /// One step, and only once for an auction: a host cannot be paid twice, nor
    /// recorded as paid without the money having moved.
    pub fn complete(env: &Env, auction: u32, seconds: u32) -> i128 {
        let config = Self::config(env);
        config.relay.require_auth();
        let mut a = Self::auction(env, auction);
        assert_with_error!(env, a.state == State::Awarded || a.state == State::Accepted, Error::WrongState);
        assert_with_error!(env, seconds > 0 && seconds <= a.max_seconds, Error::InvalidAmount);
        let paid = a.price as i128 * seconds as i128;
        let mut host = Self::get_host(env, a.winner);
        if a.state == State::Awarded {
            host.pending -= 1; // it did the job before its confirmation got here
        }
        host.jobs += 1;
        host.seconds += seconds as u64;
        host.earned += paid;
        Self::save_host(env, &host);
        a.state = State::Paid;
        a.seconds = seconds;
        Self::save_auction(env, &a);
        Self::pay(env, &config.relay, &host.owner, paid);
        JobPaid { auction, host_id: a.winner, seconds, paid }.publish(env);
        paid
    }

    /// Record that an accepted job ended with nothing to pay: it failed, or the renter went away. Auth: relay.
    pub fn close_unpaid(env: &Env, auction: u32) {
        Self::config(env).relay.require_auth();
        let mut a = Self::auction(env, auction);
        assert_with_error!(env, a.state == State::Accepted, Error::WrongState);
        a.state = State::Unpaid;
        Self::save_auction(env, &a);
        JobUnpaid { auction, host_id: a.winner }.publish(env);
    }

    pub fn auction_count(env: &Env) -> u32 {
        env.storage().instance().get(&DataKey::AuctionCount).unwrap_or(0)
    }

    pub fn auction(env: &Env, auction: u32) -> Auction {
        env.storage().persistent().get(&DataKey::Auction(auction)).unwrap_or_else(|| panic_with_error!(env, Error::AuctionNotFound))
    }

    /// The latest `n` auctions (at most 20), newest first.
    pub fn recent(env: &Env, n: u32) -> Vec<Auction> {
        let count = Self::auction_count(env);
        let mut out = Vec::new(env);
        for id in (count.saturating_sub(n.min(20))..count).rev() {
            if let Some(a) = env.storage().persistent().get::<_, Auction>(&DataKey::Auction(id)) {
                out.push_back(a);
            }
        }
        out
    }

    /// A host's sealed box, while it is kept.
    pub fn sealed(env: &Env, auction: u32, host_id: u32) -> Option<Bytes> {
        env.storage().temporary().get(&DataKey::Box(auction, host_id))
    }

    /// The number that ties a commitment to one auction, in this contract, on this network.
    pub fn tag(env: &Env, auction: u32) -> BytesN<32> {
        let tag = AuctionTag {
            auction,
            domain: symbol_short!("auction"),
            market: env.current_contract_address(),
            network: env.ledger().network_id(),
        };
        let mut hash = env.crypto().sha256(&tag.to_xdr(env)).to_array();
        hash[0] = 0; // so that it always fits the proof's field
        BytesN::from_array(env, &hash)
    }

    // ── Receipts ─────────────────────────────────────────────────────────────

    /// Anchor the Merkle root of the relay's signed receipts for one payment
    /// channel. Each new anchor for a channel must cover at least as many
    /// receipts and at least the same total as the last one. Auth: relay.
    pub fn anchor_receipts(env: &Env, channel: Address, root: BytesN<32>, count: u32, total: i128) {
        Self::config(env).relay.require_auth();
        assert_with_error!(env, total >= 0, Error::InvalidAmount);
        let key = DataKey::Anchor(channel.clone());
        if let Some(prev) = env.storage().persistent().get::<_, Anchor>(&key) {
            assert_with_error!(env, count >= prev.count && total >= prev.total, Error::StaleAnchor);
        }
        let anchor = Anchor { root: root.clone(), count, total, ledger: env.ledger().sequence() };
        env.storage().persistent().set(&key, &anchor);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Self::bump_instance(env);
        ReceiptsAnchored { channel, root, count, total }.publish(env);
    }

    /// The latest receipt anchor for a channel, if any.
    pub fn anchor(env: &Env, channel: Address) -> Option<Anchor> {
        env.storage().persistent().get(&DataKey::Anchor(channel))
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    fn pay(env: &Env, from: &Address, to: &Address, amount: i128) {
        if amount > 0 {
            TokenClient::new(env, &Self::config(env).token).transfer(from, to, &amount);
        }
    }

    fn save_host(env: &Env, host: &Host) {
        let key = DataKey::Host(host.id);
        env.storage().persistent().set(&key, host);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn save_auction(env: &Env, a: &Auction) {
        let key = DataKey::Auction(a.id);
        env.storage().persistent().set(&key, a);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn bump_instance(env: &Env) {
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

/// The Stellar account that a host's key controls.
fn host_account(env: &Env, host: &Host) -> Address {
    AddressPayload::AccountIdPublicKeyEd25519(host.host_key.clone()).to_address(env)
}

/// The first beacon round that comes out at `time` or later.
fn round_at(config: &Config, time: u64) -> u64 {
    time.saturating_sub(config.beacon_genesis).div_ceil(config.beacon_period) + 1
}

/// The numbers the clearing proof is about, in the order zk/circuit expects them.
/// All but the outcome come from what is stored here.
fn statement(env: &Env, a: &Auction, taking_part: u32, winner: u32, price: u64) -> [Fr; verifier::PUBLIC_INPUTS] {
    let number = |hi: u128, lo: u128| {
        let mut bytes = [0u8; 32];
        bytes[..16].copy_from_slice(&hi.to_be_bytes());
        bytes[16..].copy_from_slice(&lo.to_be_bytes());
        Fr::from_bytes(BytesN::from_array(env, &bytes))
    };
    let small = |x: u64| number(0, x as u128);
    let four_ids = |from: u32| {
        (from..from + 4).rev().fold(0u128, |all, slot| {
            let id = a.hosts.get_unchecked(slot);
            (all << 32) | if id == NOBODY { 0 } else { id as u128 }
        })
    };
    let commitment = |slot: u32| Fr::from_bytes(a.commitments.get_unchecked(slot));
    [
        Fr::from_bytes(Market::tag(env, a.id)),
        number(0, four_ids(0)),
        number(0, four_ids(4)),
        commitment(0),
        commitment(1),
        commitment(2),
        commitment(3),
        commitment(4),
        commitment(5),
        commitment(6),
        commitment(7),
        small(taking_part as u64),
        small(if winner == NOBODY { SLOTS as u64 } else { winner as u64 }),
        small(price),
        small(a.max_price),
    ]
}

#[cfg(test)]
mod test;
