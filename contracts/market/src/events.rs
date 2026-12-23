//! What the market tells anyone who listens.
use soroban_sdk::{contractevent, Address, BytesN, Symbol};

use crate::types::State;

/// The market has another operator or judge, or other keys to seal for. What is
/// sealed from now on has to be sealed for these.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PeopleChanged {
    pub operator: Address,
    pub seal_key: BytesN<32>,
    pub judge: Address,
    pub judge_key: BytesN<32>,
}

/// Somebody is to become the admin, and has to accept it first.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminProposed {
    pub admin: Address,
}

/// This judge decides nothing any more, for example because its key leaked.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JudgeDismissed {
    pub judge: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminChanged {
    pub admin: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostRegistered {
    #[topic]
    pub host_id: u32,
    pub account: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobPosted {
    #[topic]
    pub job: u32,
    pub kind: Symbol,
    pub lock: i128,
    pub closes_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BidSealed {
    #[topic]
    pub job: u32,
    pub host_id: u32,
    pub slot: u32,
}

/// A bid the operator left out because it could not be opened, with its evidence.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BidUnreadable {
    #[topic]
    pub job: u32,
    pub host_id: u32,
    pub shared: BytesN<32>,
    pub proof: BytesN<64>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobAwarded {
    #[topic]
    pub job: u32,
    pub host_id: u32,
    pub price: u64,
    pub budget: u64,
    pub due_at: u64,
}

/// The winner did not deliver in time, or gave the job back (and then half is lost).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostLetDown {
    #[topic]
    pub job: u32,
    pub host_id: u32,
    pub lost: i128,
    pub handed_back: bool,
}

/// The judge has answered a host that handed a job back and said it was not its
/// fault. `back` is what the host has back, and 0 if the judge did not agree.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ClaimAnswered {
    #[topic]
    pub job: u32,
    pub host_id: u32,
    pub back: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResultDelivered {
    #[topic]
    pub job: u32,
    pub host_id: u32,
    pub result: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResultRejected {
    #[topic]
    pub job: u32,
    pub host_id: u32,
}

/// The job is over. `stars` is 0 if the client gave none.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobEnded {
    #[topic]
    pub job: u32,
    pub how: State,
    pub paid: i128,
    pub stars: u32,
}
