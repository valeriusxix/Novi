//! The ledger: accounts, contracts and their data, and applying transactions to it.
//!
//! Contracts run in Stellar's own host (the code validators run), held to the
//! footprint, authorization and resources of each transaction as on a real
//! network. What is left out: consensus, any classic operation besides payments
//! and new accounts, fees by resource (every transaction costs the base fee) and
//! multisig.
use std::time::{SystemTime, UNIX_EPOCH};
use std::{collections::BTreeMap, rc::Rc};

use ed25519_dalek::{Signature, VerifyingKey};
use sha2::{Digest, Sha256};
use soroban_env_host::{
    budget::Budget,
    e2e_invoke::{invoke_host_function, invoke_host_function_in_recording_mode, RecordingInvocationAuthMode},
    storage::{EntryWithLiveUntil, SnapshotSource, Storage},
    vm::VersionedContractCodeCostInputs,
    xdr::*,
    Host, HostError, LedgerInfo, ModuleCache,
};

pub const PASSPHRASE: &str = "Test SDF Network ; September 2015";
/// What the public network allows one transaction (December 2026).
const MAX_INSTRUCTIONS: u64 = 400_000_000;
const MAX_MEMORY: u64 = 128 * 1024 * 1024;
const FEE: i64 = 100;
const PROTOCOL: u32 = 25;

pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

pub fn xdr(v: &impl WriteXdr) -> Vec<u8> {
    v.to_xdr(Limits::none()).expect("writing to memory")
}

pub struct Outcome {
    pub ledger: u32,
    pub closed_at: u64,
    pub envelope: TransactionEnvelope,
    pub result: TransactionResult,
    pub meta: Option<TransactionMeta>,
}

pub struct EventRecord {
    pub ledger: u32,
    pub closed_at: u64,
    pub tx: [u8; 32],
    pub index: usize,
    pub event: ContractEvent,
}

pub struct Ledger {
    pub sequence: u32,
    pub closed_at: u64,
    entries: BTreeMap<LedgerKey, (LedgerEntry, Option<u32>)>,
    pub outcomes: BTreeMap<[u8; 32], Outcome>,
    pub events: Vec<EventRecord>,
    /// Contract code as validators keep it, parsed: running a contract is priced on the assumption that they do.
    modules: ModuleCache,
}

struct Snapshot(BTreeMap<LedgerKey, (LedgerEntry, Option<u32>)>);

impl SnapshotSource for Snapshot {
    fn get(&self, key: &Rc<LedgerKey>) -> Result<Option<EntryWithLiveUntil>, HostError> {
        Ok(self.0.get(key).map(|(e, ttl)| (Rc::new(e.clone()), *ttl)))
    }
}

pub struct Simulated {
    pub result: ScVal,
    pub auth: Vec<SorobanAuthorizationEntry>,
    pub data: SorobanTransactionData,
    pub events: Vec<ContractEvent>,
}

impl Ledger {
    /// A new network, with the contract for native XLM in place.
    pub fn new(now: u64) -> Self {
        let modules = ModuleCache::new(&compiler()).expect("an empty cache");
        let mut ledger = Ledger { sequence: 1, closed_at: now, entries: BTreeMap::new(), outcomes: BTreeMap::new(), events: vec![], modules };
        let nobody = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([0; 32])));
        let deploy = HostFunction::CreateContract(CreateContractArgs {
            contract_id_preimage: ContractIdPreimage::Asset(Asset::Native),
            executable: ContractExecutable::StellarAsset,
        });
        let sim = ledger.simulate(&deploy, &nobody, None).expect("the XLM contract");
        ledger.invoke(&deploy, &nobody, &[], &sim.data.resources, [0; 32]).expect("the XLM contract");
        ledger
    }

    fn info(&self) -> LedgerInfo {
        LedgerInfo {
            protocol_version: PROTOCOL,
            sequence_number: self.sequence,
            timestamp: self.closed_at,
            network_id: sha256(PASSPHRASE.as_bytes()),
            base_reserve: 5_000_000,
            min_temp_entry_ttl: 17_280,
            min_persistent_entry_ttl: 120_960,
            max_entry_ttl: 3_110_400,
        }
    }

    pub fn get(&self, key: &LedgerKey) -> Option<(&LedgerEntry, Option<u32>)> {
        self.entries.get(key).map(|(e, ttl)| (e, *ttl))
    }

    /// Drop temporary entries whose time is over. (Persistent ones would be archived; none lives that short here.)
    pub fn expire(&mut self) {
        let now = self.sequence;
        self.entries.retain(|k, (_, ttl)| !matches!(k, LedgerKey::ContractData(d) if d.durability == ContractDataDurability::Temporary && ttl.is_some_and(|t| t < now)));
    }

    fn account(&mut self, id: &AccountId) -> Option<&mut AccountEntry> {
        match self.entries.get_mut(&account_key(id)) {
            Some((LedgerEntry { data: LedgerEntryData::Account(a), .. }, _)) => Some(a),
            _ => None,
        }
    }

    pub fn create_account(&mut self, id: &AccountId, balance: i64) {
        let account = AccountEntry {
            account_id: id.clone(),
            balance,
            seq_num: SequenceNumber((self.sequence as i64) << 32),
            num_sub_entries: 0,
            inflation_dest: None,
            flags: 0,
            home_domain: Default::default(),
            thresholds: Thresholds([1, 0, 0, 0]),
            signers: Default::default(),
            ext: AccountEntryExt::V0,
        };
        let entry = LedgerEntry { last_modified_ledger_seq: self.sequence, data: LedgerEntryData::Account(account), ext: LedgerEntryExt::V0 };
        self.entries.insert(account_key(id), (entry, None));
    }

    /// Run a contract call without keeping what it changes, to find out what it needs.
    pub fn simulate(&self, f: &HostFunction, source: &AccountId, auth: Option<Vec<SorobanAuthorizationEntry>>) -> Result<Simulated, String> {
        let budget = Budget::default();
        budget.reset_limits(MAX_INSTRUCTIONS, MAX_MEMORY).unwrap();
        let mode = match auth {
            Some(entries) if !entries.is_empty() => RecordingInvocationAuthMode::Enforcing(entries),
            _ => RecordingInvocationAuthMode::Recording(true),
        };
        let mut diagnostics = vec![];
        // The call will run in the next ledger at the earliest.
        let info = LedgerInfo { sequence_number: self.sequence + 1, ..self.info() };
        // The nonces of what is to be signed come from this, so no two calls may have the same.
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let seed = sha256(&nanos.to_be_bytes());
        let run = invoke_host_function_in_recording_mode(&budget, true, f, source, mode, info, Rc::new(Snapshot(self.entries.clone())), seed, &mut diagnostics)
            .map_err(|e| format!("{e:?}"))?;
        let result = run.invoke_result.map_err(|e| format!("{e:?}"))?;
        let mut resources = run.resources;
        // Some margin, as the public RPC servers add.
        resources.instructions = (resources.instructions as f64 * 1.05) as u32 + 100_000;
        Ok(Simulated { result, auth: run.auth, events: run.contract_events, data: SorobanTransactionData { ext: SorobanTransactionDataExt::V0, resources, resource_fee: 10_000 } })
    }

    /// Run a contract call as it will count, held to the resources it declares.
    fn invoke(&mut self, f: &HostFunction, source: &AccountId, auth: &[SorobanAuthorizationEntry], resources: &SorobanResources, seed: [u8; 32]) -> Result<(ScVal, Vec<ContractEvent>), String> {
        let budget = Budget::default();
        budget.reset_limits(resources.instructions as u64, MAX_MEMORY).unwrap();
        let (mut entries, mut ttls) = (vec![], vec![]);
        for key in resources.footprint.read_only.iter().chain(resources.footprint.read_write.iter()) {
            let Some((entry, ttl)) = self.get(key) else { continue };
            entries.push(xdr(entry));
            let ttl = ttl.map(|t| TtlEntry { key_hash: Hash(sha256(&xdr(key))), live_until_ledger_seq: t });
            ttls.push(ttl.map(|t| xdr(&t)).unwrap_or_default());
        }
        let auth: Vec<Vec<u8>> = auth.iter().map(xdr).collect();
        let mut diagnostics = vec![];
        let run = invoke_host_function(&budget, true, xdr(f), xdr(resources), &[], xdr(source), auth.into_iter(), self.info(), entries.into_iter(), ttls.into_iter(), seed.to_vec(), &mut diagnostics, None, Some(self.modules.clone()))
            .map_err(|e| format!("{e:?}"))?;
        let result = run.encoded_invoke_result.map_err(|e| format!("{e:?}"))?;
        let written: usize = run.ledger_changes.iter().filter_map(|c| c.encoded_new_value.as_ref()).map(Vec::len).sum();
        if written > resources.write_bytes as usize {
            return Err(format!("writes {written} bytes, but declares {}", resources.write_bytes));
        }
        for change in run.ledger_changes {
            let key = LedgerKey::from_xdr(&change.encoded_key, Limits::none()).unwrap();
            let ttl = change.ttl_change.map(|t| t.new_live_until_ledger);
            if let Some(value) = change.encoded_new_value {
                let mut entry = LedgerEntry::from_xdr(&value, Limits::none()).unwrap();
                entry.last_modified_ledger_seq = self.sequence;
                if let LedgerEntryData::ContractCode(code) = &entry.data {
                    self.keep_module(code);
                }
                self.entries.insert(key, (entry, ttl));
            } else if change.read_only {
                if let Some(slot) = self.entries.get_mut(&key) {
                    slot.1 = ttl.or(slot.1);
                }
            } else {
                self.entries.remove(&key);
            }
        }
        let events = run.encoded_contract_events.iter().map(|e| ContractEvent::from_xdr(e, Limits::none()).unwrap()).collect();
        Ok((ScVal::from_xdr(&result, Limits::none()).unwrap(), events))
    }

    fn keep_module(&self, code: &ContractCodeEntry) {
        let cost = match &code.ext {
            ContractCodeEntryExt::V0 => VersionedContractCodeCostInputs::V0 { wasm_bytes: code.code.len() },
            ContractCodeEntryExt::V1(v1) => VersionedContractCodeCostInputs::V1(v1.cost_inputs.clone()),
        };
        self.modules.parse_and_cache_module(&compiler(), PROTOCOL, &code.hash, &code.code, cost).expect("code that was accepted");
    }

    /// What is wrong with a transaction before it is even tried, if anything.
    pub fn check(&mut self, tx: &TransactionV1Envelope) -> Option<TransactionResultResult> {
        if let Preconditions::Time(TimeBounds { max_time, .. }) = &tx.tx.cond {
            if max_time.0 != 0 && max_time.0 < self.closed_at {
                return Some(TransactionResultResult::TxTooLate);
            }
        }
        let signed = signed_by(tx);
        let seq = tx.tx.seq_num.0;
        let account = match self.account(&tx.tx.source_account.clone().account_id()) {
            Some(a) => a,
            None => return Some(TransactionResultResult::TxNoAccount),
        };
        if account.seq_num.0 + 1 != seq {
            return Some(TransactionResultResult::TxBadSeq);
        }
        let PublicKey::PublicKeyTypeEd25519(Uint256(key)) = &account.account_id.0;
        if !signed.contains(key) {
            return Some(TransactionResultResult::TxBadAuth);
        }
        (account.balance < FEE).then_some(TransactionResultResult::TxInsufficientBalance)
    }

    /// Take a transaction into this ledger.
    pub fn apply(&mut self, envelope: TransactionEnvelope) {
        let TransactionEnvelope::Tx(tx) = &envelope else { return };
        let hash = tx_hash(&tx.tx);
        let mut meta = None;
        let result = match self.check(tx) {
            Some(problem) => problem,
            None => {
                let source = tx.tx.source_account.clone().account_id();
                let account = self.account(&source).expect("checked");
                account.balance -= FEE;
                account.seq_num = tx.tx.seq_num.clone();
                // A failed operation keeps nothing, but the fee and the sequence number are used up.
                let before = self.entries.clone();
                match self.operation(tx, &source, hash) {
                    Ok((result, m)) => {
                        meta = m;
                        TransactionResultResult::TxSuccess(vec![result].try_into().unwrap())
                    }
                    Err((result, why)) => {
                        eprintln!("transaction {} failed: {}", hex(&hash), why.lines().next().unwrap_or_default());
                        self.entries = before;
                        TransactionResultResult::TxFailed(vec![result].try_into().unwrap())
                    }
                }
            }
        };
        let result = TransactionResult { fee_charged: FEE, result, ext: TransactionResultExt::V0 };
        self.outcomes.insert(hash, Outcome { ledger: self.sequence, closed_at: self.closed_at, envelope, result, meta });
    }

    #[allow(clippy::type_complexity)]
    fn operation(&mut self, tx: &TransactionV1Envelope, source: &AccountId, hash: [u8; 32]) -> Result<(OperationResult, Option<TransactionMeta>), (OperationResult, String)> {
        let ok = |tr| Ok((OperationResult::OpInner(tr), None));
        let data = match &tx.tx.ext {
            TransactionExt::V1(d) => Some(d),
            TransactionExt::V0 => None,
        };
        let [op] = tx.tx.operations.as_slice() else { return Err((OperationResult::OpNotSupported, "one operation at a time".into())) };
        match (&op.body, data) {
            (OperationBody::CreateAccount(o), _) => {
                let failed = |r| Err((OperationResult::OpInner(OperationResultTr::CreateAccount(r)), "create account".to_string()));
                if self.account(&o.destination).is_some() {
                    return failed(CreateAccountResult::AlreadyExist);
                }
                let from = self.account(source).expect("checked");
                if from.balance < o.starting_balance {
                    return failed(CreateAccountResult::Underfunded);
                }
                from.balance -= o.starting_balance;
                self.create_account(&o.destination, o.starting_balance);
                ok(OperationResultTr::CreateAccount(CreateAccountResult::Success))
            }
            (OperationBody::Payment(o), _) if o.asset == Asset::Native => {
                let failed = |r| Err((OperationResult::OpInner(OperationResultTr::Payment(r)), "payment".to_string()));
                let to = o.destination.clone().account_id();
                if self.account(&to).is_none() {
                    return failed(PaymentResult::NoDestination);
                }
                let from = self.account(source).expect("checked");
                if from.balance < o.amount {
                    return failed(PaymentResult::Underfunded);
                }
                from.balance -= o.amount;
                self.account(&to).unwrap().balance += o.amount;
                ok(OperationResultTr::Payment(PaymentResult::Success))
            }
            (OperationBody::ExtendFootprintTtl(o), Some(data)) => {
                for key in data.resources.footprint.read_only.iter() {
                    if let Some((_, Some(ttl))) = self.entries.get_mut(key) {
                        *ttl = (*ttl).max(self.sequence + o.extend_to);
                    }
                }
                ok(OperationResultTr::ExtendFootprintTtl(ExtendFootprintTtlResult::Success))
            }
            (OperationBody::InvokeHostFunction(o), Some(data)) => {
                let trapped = OperationResult::OpInner(OperationResultTr::InvokeHostFunction(InvokeHostFunctionResult::Trapped));
                let (value, events) = self.invoke(&o.host_function, source, &o.auth, &data.resources, hash).map_err(|e| (trapped, e))?;
                for (index, event) in events.iter().enumerate() {
                    self.events.push(EventRecord { ledger: self.sequence, closed_at: self.closed_at, tx: hash, index, event: event.clone() });
                }
                let meta = TransactionMeta::V3(TransactionMetaV3 {
                    ext: ExtensionPoint::V0,
                    tx_changes_before: LedgerEntryChanges(VecM::default()),
                    operations: VecM::default(),
                    tx_changes_after: LedgerEntryChanges(VecM::default()),
                    soroban_meta: Some(SorobanTransactionMeta { ext: SorobanTransactionMetaExt::V0, events: events.try_into().unwrap(), return_value: value, diagnostic_events: VecM::default() }),
                });
                Ok((OperationResult::OpInner(OperationResultTr::InvokeHostFunction(InvokeHostFunctionResult::Success(Hash([0; 32])))), Some(meta)))
            }
            _ => Err((OperationResult::OpNotSupported, "this network does not do that operation".into())),
        }
    }
}

/// A host that is only used to parse contracts, without limits.
fn compiler() -> Host {
    let budget = Budget::default();
    budget.reset_unlimited().unwrap();
    Host::with_storage_and_budget(Storage::default(), budget)
}

pub fn account_key(id: &AccountId) -> LedgerKey {
    LedgerKey::Account(LedgerKeyAccount { account_id: id.clone() })
}

/// What a transaction's signatures sign.
pub fn tx_hash(tx: &Transaction) -> [u8; 32] {
    let payload = TransactionSignaturePayload {
        network_id: Hash(sha256(PASSPHRASE.as_bytes())),
        tagged_transaction: TransactionSignaturePayloadTaggedTransaction::Tx(tx.clone()),
    };
    sha256(&xdr(&payload))
}

/// The source account's key, if it signed. (The only signer that counts here.)
fn signed_by(tx: &TransactionV1Envelope) -> Vec<[u8; 32]> {
    let AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(key))) = tx.tx.source_account.clone().account_id();
    let hash = tx_hash(&tx.tx);
    let good = |s: &DecoratedSignature| {
        let (Ok(k), Ok(sig)) = (VerifyingKey::from_bytes(&key), Signature::from_slice(s.signature.as_slice())) else { return false };
        k.verify_strict(&hash, &sig).is_ok()
    };
    if tx.signatures.iter().any(good) { vec![key] } else { vec![] }
}

pub fn hex(b: &[u8]) -> String {
    b.iter().map(|b| format!("{b:02x}")).collect()
}
