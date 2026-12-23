//! What the market stores, and the ways it can refuse a call.
use soroban_sdk::{contracterror, contracttype, Address, Bytes, BytesN, String, Symbol, Vec};

/// Numbered from 100, because the token has errors up to 13 of its own and a call can fail with either.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidConfig = 100,
    InvalidAmount = 101,
    /// There is no such money here that nobody asked for.
    NotPaidIn = 102,

    HostNotFound = 110,
    AccountInUse = 111,
    LabelTooLong = 112,
    Suspended = 113,
    /// The client takes no bids from hosts that are rated this low.
    RatingTooLow = 114,

    JobNotFound = 120,
    InvalidTerms = 121,
    BiddingClosed = 122,
    BiddingOpen = 123,
    JobFull = 124,
    AlreadyBid = 125,
    InvalidBid = 126,
    OwnJob = 127,
    /// This client has posted the very same job already.
    AlreadyPosted = 128,

    WrongState = 130,
    InvalidOutcome = 131,
    OverTheLock = 132,
    ProofFailed = 133,
    TooEarly = 134,
    TooLate = 135,
    InvalidStars = 136,
    TooLong = 137,
    /// The host has not asked for its money back, or has its answer.
    NoClaim = 138,
    /// The admin has dismissed this judge, so it decides nothing any more.
    JudgeDismissed = 139,
    /// Nobody has been named as the next admin.
    NoNextAdmin = 140,
}

/// What the market is set up with.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// Can replace the operator, the judge and itself, marks hosts as verified,
    /// and sends back money that came in by mistake.
    pub admin: Address,
    /// Opens the bids once their time has come and awards each job, with a proof.
    pub operator: Address,
    /// Decides when a client rejects a result.
    pub judge: Address,
    /// Everything is paid in this token.
    pub token: Address,
    /// The operator's key (ristretto255) that jobs, budgets and bids are sealed for.
    pub seal_key: BytesN<32>,
    /// The judge's key, for what a client says when it rejects a result.
    pub judge_key: BytesN<32>,
    /// Taken from every payment to a host, in hundredths of a percent, and
    /// never paid to anyone. It is what a made-up job costs somebody who wants
    /// to buy a rating with jobs for themselves.
    pub fee_bps: u32,
    /// A job of this price counts in full towards a host's rating, and a smaller one for less.
    pub rating_unit: i128,
    /// The least a job locks.
    pub min_lock: i128,
    /// What posting a job costs. It goes to the operator, whose time every job
    /// takes, and does not come back whatever becomes of the job: or anyone
    /// could keep the operator busy for nothing.
    pub post_fee: i128,
    /// What a host puts up to join, and has back once it has done good work.
    /// It is what a new name costs somebody who has spoilt the old one.
    pub host_bond: i128,
    /// The public random beacon (drand) whose rounds open the seals: the time of its first round, and seconds between rounds.
    pub beacon_genesis: u64,
    pub beacon_period: u64,
}

/// Somebody, or some agent, with compute to offer.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Host {
    pub id: u32,
    /// Signs the host's bids and results, puts up its deposits and is paid.
    pub account: Address,
    /// Jobs are sealed for this key (ristretto255) before they are handed over.
    pub box_key: BytesN<32>,
    pub name: String,
    /// Free text, for example "RTX 4090 24GB".
    pub hardware: String,
    /// Set by the admin. Stands in for a check of the hardware (mocked in this build).
    pub verified: bool,
    /// Money it has here and may take out or bid with.
    pub balance: i128,
    /// Money that is locked as deposits.
    pub locked: i128,
    /// What it put up to join. Added to its balance after `BOND_JOBS` jobs, if it is in good standing then.
    pub bond: i128,
    /// Out of 1000.
    pub rating: u32,
    /// What the rating is made of: stars times 200, and how much each counted.
    pub points: i128,
    pub weight: i128,
    /// Misses that good work has not made up for yet. The third suspends the host.
    pub strikes: u32,
    pub suspended_until: u64,
    pub won: u32,
    pub done: u32,
    /// Jobs it won and did not deliver in time, or whose result the judge turned down.
    pub missed: u32,
    /// Jobs it gave back right after winning, but for those that were not its fault.
    pub handed_back: u32,
    pub earned: i128,
}

/// What counts for how much when the winner is picked. Adds up to 100.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Weights {
    pub price: u32,
    pub rating: u32,
    pub time: u32,
}

/// What a client asks for.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Terms {
    /// The kind of work, for hosts that bid by themselves.
    pub kind: Symbol,
    /// What everybody may know: enough to judge the job and price it.
    pub summary: String,
    /// Salted hash of the full job, which only the winner gets.
    pub details: BytesN<32>,
    /// Results are sealed for this key (ristretto255).
    pub reply_key: BytesN<32>,
    /// What the client puts in escrow, the price of posting included. Everybody
    /// can see it, so it should be a round number above the budget. What the
    /// winner does not cost goes back.
    pub lock: i128,
    /// Commitment to the budget, which stays sealed until bidding ends.
    pub budget: BytesN<32>,
    pub weights: Weights,
    /// Bids are taken before this time. The client picks the moment and not a
    /// length, because its budget is sealed until then.
    pub closes_at: u64,
    /// The most seconds a host may ask for the job.
    pub max_time: u32,
    /// Seconds the client has to look at the result. If it says nothing, the host is paid.
    pub review_time: u32,
    /// Whether the job goes to the next best bid if the winner lets it down.
    pub fallback: bool,
    /// Hosts rated below this cannot bid. The winner gets to read the job, so a
    /// client with something to hide can ask for more than a new host has.
    pub min_rating: u32,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum State {
    /// Taking bids, or waiting for the operator to award it.
    Open = 0,
    /// The winner is at work.
    Working = 1,
    /// There is a result, for the client to approve or reject.
    Delivered = 2,
    /// The client rejected the result, and the judge has to decide.
    Disputed = 3,
    /// The winner let the job down, and the next best bid takes over.
    Rematch = 4,

    // How it can end:
    /// The host was paid.
    Paid = 5,
    /// No bid was within the client's limits.
    NoWinner = 6,
    /// The winner let the job down and nobody took over. The client has its money back.
    Missed = 7,
    /// Called off before there was a winner. The client has its money back.
    Cancelled = 8,
    /// The judge sided with the client, which has its money back.
    Refunded = 9,
    /// The judge never decided, and nobody got the price.
    Undecided = 10,
}

/// One job, from its first bid to its end. Its size hardly changes as bids
/// come in, so bids that arrive together do not outgrow what each was sent with.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Job {
    pub id: u32,
    pub state: State,
    pub client: Address,
    pub terms: Terms,
    pub opened_at: u64,
    /// The beacon round that opens the seals.
    pub round: u64,
    /// What each bidder puts up, and what a client that rejects a result does.
    pub deposit: i128,
    /// The client's money that is here now.
    pub escrow: i128,
    /// The budget, once bidding is over (0 before that).
    pub budget: u64,

    /// Bids so far.
    pub bids: u32,
    /// The bidders in the order they came, `SLOTS` long, with `NOBODY` in the empty places.
    pub hosts: Vec<u32>,
    /// Their ratings when they bid, in the same places.
    pub ratings: Vec<u32>,
    /// Their commitments, in the same places. Zero where empty.
    pub commitments: Vec<BytesN<32>>,
    /// Bids that stand by in case the winner lets the job down. One bit for each place, like the next two.
    pub standby: u32,
    /// Bids the operator could not open.
    pub unreadable: u32,
    /// Bids that won and then let the job down.
    pub tried: u32,

    /// The winner's place among the bids, or `NOBODY`.
    pub winner: u32,
    /// What it asked, and the time it promised to take.
    pub price: u64,
    pub time: u32,
    pub started_at: u64,
    /// When the next step has to be taken: the result (working), the client's
    /// answer (delivered), the judge's (disputed) or the new award (rematch).
    pub due_at: u64,
    /// SHA-256 of the sealed result.
    pub result: Option<BytesN<32>>,

    /// Who decides if the client rejects the result, and the key to seal for it.
    /// It is the judge there was when the job was posted: both sides know it
    /// before they agree, and the admin cannot put another in its place.
    pub judge: Address,
    pub judge_key: BytesN<32>,
    /// Bids whose hosts handed the job back and say that it was not their
    /// fault, and that the judge has not answered. One bit for each place.
    pub claims: u32,
}

/// What the parties of a job hand each other, each sealed for whoever is to
/// read it. It is kept here for as long as the job can need it, so nobody has to
/// trust a server to pass it on.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Paper {
    /// The full job, from the client to the operator.
    Job = 0,
    /// The same, from the operator to the winner.
    Handover = 1,
    /// The result, from the winner to the client.
    Result = 2,
    /// Why the client rejected it, for the judge.
    Complaint = 3,
}

/// A host that handed a job back says that it was not its fault: what it was
/// handed does not open, or is not the job that was posted. The judge can tell,
/// and then what the host lost is given back.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Claim {
    pub at: u64,
    /// The part of the deposit that is at stake.
    pub lost: i128,
    /// What it counted in the host's rating.
    pub weight: i128,
    /// What the operator handed over. Kept here because the next winner's takes its place.
    pub handover: Option<Bytes>,
    /// What it takes to try to open that, sealed for the job's judge (packages/core/src/claim.ts).
    pub sealed: Bytes,
}

/// What makes a job's tag, which its bids are bound to.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobTag {
    pub domain: Symbol,
    pub job: u32,
    pub market: Address,
    pub network: BytesN<32>,
}

/// The operator's evidence that a bid cannot be opened: the secret it shares
/// with that box, and a proof that this is the right one
/// (packages/core/src/seal.ts). With the beacon's public signature for the
/// round, anyone can then try the box themselves. Nothing on chain can do that,
/// so it is kept here for others to check, as hosts, clients and the site do
/// (packages/sdk/src/audit.ts).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Unreadable {
    pub slot: u32,
    pub shared: BytesN<32>,
    pub proof: BytesN<64>,
}

/// The same as it is kept, with the operator's key at that time, which it is about.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Evidence {
    pub seal_key: BytesN<32>,
    pub shared: BytesN<32>,
    pub proof: BytesN<64>,
}

#[contracttype]
pub enum DataKey {
    Config,
    HostCount,
    JobCount,
    /// When the operator and the judge were last set.
    PeopleSince,
    /// Who becomes the admin once it says so itself.
    NextAdmin,
    /// A judge that the admin has dismissed.
    Dismissed(Address),
    /// Everything the market owes or keeps. What it has beyond this came in
    /// without a call that asked for it.
    Held,
    /// The part of it that nobody gets: lost deposits, the price of jobs that
    /// ended undecided, and the fees.
    Sunk,
    Host(u32),
    /// The id of the host with this account.
    HostOf(Address),
    Job(u32),
    /// A host's sealed bid for a job, or the client's budget (`NOBODY`).
    Sealed(u32, u32),
    /// Why the operator left a host's bid out.
    Evidence(u32, u32),
    Paper(u32, Paper),
    /// What a host says about a job that it handed back.
    Claim(u32, u32),
    /// The job that a client posted with these details.
    Posted(Address, BytesN<32>),
    /// Money that could not be sent to this address. `collect` tries again.
    Credit(Address),
}
