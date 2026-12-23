//! A Stellar network on one machine, for development and tests.
//!
//!     localnet [port] [milliseconds between ledgers]
//!
//! Answers the JSON-RPC calls this project makes (the same ones as
//! soroban-testnet.stellar.org) and funds accounts at `/friendbot?addr=G...`.
//! Everything is in memory and gone when it stops. It uses testnet's
//! passphrase, so the same code runs against both.
mod ledger;

use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ledger::{hex, tx_hash, xdr, EventRecord, Ledger, PASSPHRASE};
use serde_json::{json, Value};
use soroban_env_host::xdr::*;
use tiny_http::{Header, Method, Response, Server};

struct Network {
    ledger: Ledger,
    waiting: VecDeque<TransactionEnvelope>,
}

type Answer = Result<Value, String>;

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()
}

fn b64(v: &impl WriteXdr) -> String {
    B64.encode(xdr(v))
}

fn read<T: ReadXdr>(v: &Value) -> Result<T, String> {
    let text = v.as_str().ok_or("expected base64 text")?;
    T::from_xdr_base64(text, Limits::none()).map_err(|e| format!("not the XDR expected here: {e}"))
}

fn main() {
    let mut args = std::env::args().skip(1).map(|a| a.parse::<u64>().expect("a number"));
    let port = args.next().unwrap_or(8000) as u16;
    let every = Duration::from_millis(args.next().unwrap_or(1000));
    let net = Arc::new(Mutex::new(Network { ledger: Ledger::new(now()), waiting: VecDeque::new() }));

    let closing = net.clone();
    thread::spawn(move || loop {
        thread::sleep(every);
        closing.lock().unwrap().close();
    });

    let server = Arc::new(Server::http(("127.0.0.1", port)).expect("cannot listen there"));
    println!("localnet: http://127.0.0.1:{port}, a ledger every {} ms", every.as_millis());
    let workers: Vec<_> = (0..4)
        .map(|_| {
            let (server, net) = (server.clone(), net.clone());
            thread::spawn(move || {
                while let Ok(request) = server.recv() {
                    serve(request, &net);
                }
            })
        })
        .collect();
    workers.into_iter().for_each(|w| w.join().unwrap());
}

fn serve(mut request: tiny_http::Request, net: &Mutex<Network>) {
    let mut body = String::new();
    let _ = request.as_reader().read_to_string(&mut body);
    let (code, answer) = match (request.method(), request.url()) {
        (Method::Options, _) => (204, Value::Null),
        (_, url) if url.contains("friendbot") || url.contains("?addr=") => match net.lock().unwrap().fund(url) {
            Ok(v) => (200, v),
            Err(e) => (400, json!({ "detail": e })),
        },
        // What Horizon says of an account that it knows nothing about. There is no history here to look things up in.
        (Method::Get, url) if url.starts_with("/accounts/") => (404, json!({ "status": 404 })),
        (Method::Post, _) => {
            let call: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let answer = net.lock().unwrap().call(call["method"].as_str().unwrap_or(""), &call["params"]);
            (200, match answer {
                Ok(result) => json!({ "jsonrpc": "2.0", "id": call["id"], "result": result }),
                Err(message) => json!({ "jsonrpc": "2.0", "id": call["id"], "error": { "code": -32602, "message": message } }),
            })
        }
        _ => (200, json!({ "ok": true })),
    };
    let mut response = Response::from_string(if answer.is_null() { String::new() } else { answer.to_string() }).with_status_code(code);
    for (name, value) in [("content-type", "application/json"), ("access-control-allow-origin", "*"), ("access-control-allow-headers", "*"), ("access-control-allow-methods", "*")] {
        response.add_header(Header::from_bytes(name, value).unwrap());
    }
    let _ = request.respond(response);
}

impl Network {
    /// Close a ledger with everything that is waiting. Like the real network, it takes one transaction an account.
    fn close(&mut self) {
        self.ledger.sequence += 1;
        self.ledger.closed_at = now().max(self.ledger.closed_at);
        self.ledger.expire();
        for tx in std::mem::take(&mut self.waiting) {
            self.ledger.apply(tx);
        }
    }

    fn fund(&mut self, url: &str) -> Answer {
        let address = url.split("addr=").nth(1).unwrap_or("").split('&').next().unwrap();
        let key = stellar_strkey::ed25519::PublicKey::from_string(address).map_err(|e| format!("not an account: {e:?}"))?;
        let id = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(key.0)));
        if self.ledger.get(&ledger::account_key(&id)).is_some() {
            return Err("account already funded to starting balance".into());
        }
        self.ledger.create_account(&id, 10_000 * 10_000_000);
        Ok(json!({ "successful": true }))
    }

    fn call(&mut self, method: &str, p: &Value) -> Answer {
        let l = &mut self.ledger;
        match method {
            "getHealth" => Ok(json!({ "status": "healthy", "latestLedger": l.sequence, "oldestLedger": 1, "ledgerRetentionWindow": 120960 })),
            "getNetwork" => Ok(json!({ "passphrase": PASSPHRASE, "protocolVersion": 25 })),
            "getLatestLedger" => {
                // Nobody here looks inside these two, but the SDK wants to read them.
                let header = LedgerHeader { ledger_version: 25, ledger_seq: l.sequence, scp_value: StellarValue { close_time: TimePoint(l.closed_at), ..Default::default() }, ..Default::default() };
                let meta = LedgerCloseMeta::V0(LedgerCloseMetaV0 { ledger_header: LedgerHeaderHistoryEntry { header: header.clone(), ..Default::default() }, ..Default::default() });
                Ok(json!({ "id": format!("{:064x}", l.sequence), "protocolVersion": 25, "sequence": l.sequence, "closeTime": l.closed_at.to_string(), "headerXdr": b64(&header), "metadataXdr": b64(&meta) }))
            }
            "getLedgerEntries" => {
                let keys = p["keys"].as_array().ok_or("keys is missing")?;
                let mut entries = vec![];
                for key in keys {
                    let ledger_key: LedgerKey = read(key)?;
                    if let Some((entry, ttl)) = l.get(&ledger_key) {
                        let mut e = json!({ "key": key, "xdr": b64(&entry.data), "lastModifiedLedgerSeq": entry.last_modified_ledger_seq });
                        if let Some(ttl) = ttl {
                            e["liveUntilLedgerSeq"] = json!(ttl);
                        }
                        entries.push(e);
                    }
                }
                Ok(json!({ "entries": entries, "latestLedger": l.sequence }))
            }
            "simulateTransaction" => {
                let TransactionEnvelope::Tx(tx) = read(&p["transaction"])? else { return Err("only plain transactions".into()) };
                let [op] = tx.tx.operations.as_slice() else { return Err("one operation at a time".into()) };
                let OperationBody::InvokeHostFunction(op) = &op.body else {
                    // Only the footprint's life is extended this way, and that needs no more than it declares.
                    let TransactionExt::V1(data) = &tx.tx.ext else { return Err("nothing to simulate".into()) };
                    let data = SorobanTransactionData { resource_fee: 10_000, ..data.clone() };
                    return Ok(json!({ "transactionData": b64(&data), "minResourceFee": "10000", "latestLedger": l.sequence }));
                };
                Ok(match l.simulate(&op.host_function, &tx.tx.source_account.account_id(), Some(op.auth.to_vec())) {
                    Ok(sim) => json!({
                        "transactionData": b64(&sim.data),
                        "minResourceFee": sim.data.resource_fee.to_string(),
                        "results": [{ "auth": sim.auth.iter().map(b64).collect::<Vec<_>>(), "xdr": b64(&sim.result) }],
                        "events": sim.events.into_iter().map(|event| b64(&DiagnosticEvent { in_successful_contract_call: true, event })).collect::<Vec<_>>(),
                        "latestLedger": l.sequence,
                    }),
                    Err(error) => json!({ "error": error, "events": [], "latestLedger": l.sequence }),
                })
            }
            "sendTransaction" => {
                let envelope: TransactionEnvelope = read(&p["transaction"])?;
                let TransactionEnvelope::Tx(tx) = &envelope else { return Err("only plain transactions".into()) };
                let hash = tx_hash(&tx.tx);
                let same = |w: &TransactionEnvelope| matches!(w, TransactionEnvelope::Tx(t) if t.tx.source_account == tx.tx.source_account);
                let known = l.outcomes.contains_key(&hash) || self.waiting.iter().any(|w| matches!(w, TransactionEnvelope::Tx(t) if tx_hash(&t.tx) == hash));
                let mut answer = json!({ "hash": hex(&hash), "latestLedger": l.sequence, "latestLedgerCloseTime": l.closed_at.to_string() });
                answer["status"] = if known {
                    json!("DUPLICATE")
                } else if let Some(problem) = l.check(tx) {
                    answer["errorResultXdr"] = json!(b64(&TransactionResult { fee_charged: 0, result: problem, ext: TransactionResultExt::V0 }));
                    json!("ERROR")
                } else if self.waiting.iter().any(same) {
                    json!("TRY_AGAIN_LATER") // one transaction an account in each ledger
                } else {
                    self.waiting.push_back(envelope);
                    json!("PENDING")
                };
                Ok(answer)
            }
            "getTransaction" => {
                let hash = p["hash"].as_str().unwrap_or("");
                let mut answer = json!({
                    "latestLedger": l.sequence, "latestLedgerCloseTime": l.closed_at.to_string(),
                    "oldestLedger": 1, "oldestLedgerCloseTime": "0", "status": "NOT_FOUND",
                });
                if let Some((_, o)) = l.outcomes.iter().find(|(h, _)| hex(*h) == hash) {
                    let good = matches!(o.result.result, TransactionResultResult::TxSuccess(_));
                    let empty = TransactionMeta::V3(TransactionMetaV3 {
                        ext: ExtensionPoint::V0,
                        tx_changes_before: LedgerEntryChanges(VecM::default()),
                        operations: VecM::default(),
                        tx_changes_after: LedgerEntryChanges(VecM::default()),
                        soroban_meta: None,
                    });
                    answer["status"] = json!(if good { "SUCCESS" } else { "FAILED" });
                    answer["ledger"] = json!(o.ledger);
                    answer["createdAt"] = json!(o.closed_at.to_string());
                    answer["applicationOrder"] = json!(1);
                    answer["feeBump"] = json!(false);
                    answer["envelopeXdr"] = json!(b64(&o.envelope));
                    answer["resultXdr"] = json!(b64(&o.result));
                    answer["resultMetaXdr"] = json!(b64(o.meta.as_ref().unwrap_or(&empty)));
                }
                Ok(answer)
            }
            "getEvents" => {
                let from = p["startLedger"].as_u64().unwrap_or(0) as u32;
                let to = p["endLedger"].as_u64().unwrap_or(u32::MAX as u64) as u32;
                let limit = p["pagination"]["limit"].as_u64().unwrap_or(100) as usize;
                let after = p["pagination"]["cursor"].as_str().unwrap_or("").to_string();
                let contracts: Vec<&str> = p["filters"].as_array().into_iter().flatten().flat_map(|f| f["contractIds"].as_array().into_iter().flatten()).filter_map(|c| c.as_str()).collect();
                // Lists of topics to match, one place at a time. "*" is anything.
                let topics: Vec<&Vec<Value>> = p["filters"].as_array().into_iter().flatten().flat_map(|f| f["topics"].as_array().into_iter().flatten()).filter_map(|t| t.as_array()).collect();
                let matches = |e: &Value| {
                    let has = e["topic"].as_array().unwrap();
                    topics.is_empty() || topics.iter().any(|t| t.len() == has.len() && t.iter().zip(has).all(|(want, got)| want == "*" || want == got))
                };
                let events: Vec<Value> = l
                    .events
                    .iter()
                    .filter(|e| e.ledger >= from && e.ledger < to)
                    .map(event_json)
                    .filter(|e| contracts.is_empty() || contracts.contains(&e["contractId"].as_str().unwrap()))
                    .filter(|e| matches(e) && e["id"].as_str().unwrap() > after.as_str())
                    .take(limit)
                    .collect();
                let cursor = events.last().map(|e| e["id"].clone()).unwrap_or(json!(after));
                Ok(json!({ "events": events, "cursor": cursor, "latestLedger": l.sequence, "oldestLedger": 1, "latestLedgerCloseTime": l.closed_at.to_string(), "oldestLedgerCloseTime": "0" }))
            }
            _ => Err(format!("this network does not answer {method}")),
        }
    }
}

fn event_json(e: &EventRecord) -> Value {
    let ContractEventBody::V0(body) = &e.event.body;
    let contract = e.event.contract_id.as_ref().map(|ContractId(Hash(id))| stellar_strkey::Contract(*id).to_string()).unwrap_or_default();
    json!({
        "type": "contract",
        "ledger": e.ledger,
        "ledgerClosedAt": iso(e.closed_at),
        "contractId": contract,
        "id": format!("{:010}-{}-{:05}", e.ledger, &hex(&e.tx)[..16], e.index),
        "operationIndex": 0,
        "transactionIndex": 1,
        "inSuccessfulContractCall": true,
        "txHash": hex(&e.tx),
        "topic": body.topics.iter().map(b64).collect::<Vec<_>>(),
        "value": b64(&body.data),
    })
}

/// Unix seconds as `2026-12-23T08:00:00Z`.
fn iso(t: u64) -> String {
    let (days, s) = ((t / 86_400) as i64, t % 86_400);
    // Days since 0000-03-01, in eras of 400 years (Howard Hinnant's civil_from_days).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", s / 3600, s / 60 % 60, s % 60)
}
