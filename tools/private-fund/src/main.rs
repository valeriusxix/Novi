//! Funds a session account from Nethermind's Stellar private payments pool.
//!
//! The renter's public account never pays the relay or the host. Instead:
//!
//! 1. the renter deposits XLM into the shielded pool (public: "renter put X into the pool"),
//! 2. the renter privately transfers that note to the session account's privacy keys
//!    (public: "someone made a private transfer"; recipient and amount are hidden),
//! 3. the session account withdraws to itself (public: "session got Y from the pool").
//!
//! The session account then opens the payment channel (scripts/private-fund.ts).
//! On chain nothing links the renter to the session account except timing and amount,
//! which is why real use should wait between steps (MARKET_STEP_DELAY_SECONDS) and use
//! amounts that many others use too.
//!
//! Only what this run deposits is moved. Anything the renter already had in the pool, for
//! example from a run that stopped halfway, stays the renter's.
//!
//! TESTNET ONLY. The pool is Nethermind's unaudited reference implementation.
//!
//! Environment:
//!   MARKET_RENTER_SECRET   renter's Stellar secret key (S...)
//!   MARKET_SESSION_SECRET  session account's Stellar secret key (S...); the account must exist
//!   MARKET_DEPOSIT_STROOPS amount the renter deposits (default 100000000 = 10 XLM)
//!   MARKET_STEP_DELAY_SECONDS  wait a random time of up to this long before step 2 and before
//!                         step 3 (default 0, which is fine for a test but easy to link)
//!   MARKET_WALLET_DIR      where the two encrypted wallet databases live (default .market/wallets)
//!   SPP_RPC_URL           default https://soroban-testnet.stellar.org
//!   SPP_BOOTNODE_URL      default https://bootnode.dev-nethermind.xyz ("" disables it)
//!   SPP_POOL_CONTRACT_ID  default: first enabled pool in deployment/deployments.json
//!
//! Prints one JSON object per step on stdout. Progress goes to stderr.

use std::hash::{BuildHasher, Hasher, RandomState};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::json;
use sha2::{Digest, Sha256};
use stellar_private_payments::{
    CircuitStore, LocalProver, LocalSigner, LocalStorage, ProverHandle, SignerHandle,
    blocking::{Account, Client, PrivatePool},
    chain::LocalSigner as StellarSigner,
    state::database_key::{DatabaseKey, OpenPurpose},
    types::{
        ContractConfig, GvkMode, NoteAmount, NoteOwnerAddress, PoolConfigEntry, SignerAddress,
        TransferRecipient,
    },
};

const PASSPHRASE: &str = "Test SDF Network ; September 2015";
const DEPLOYMENT: &str = include_str!("../deployment/deployments.json");
const CIRCUITS_LOCK: &str = include_str!("../circuits.json");

type Res<T> = Result<T, Box<dyn std::error::Error>>;

fn env_or(name: &str, default: &str) -> String {
    match std::env::var(name) {
        Ok(v) if !v.is_empty() => v,
        _ => default.to_string(),
    }
}

fn step(name: &str, data: serde_json::Value) {
    println!("{}", json!({ "step": name, "data": data }));
}

fn log(msg: impl AsRef<str>) {
    eprintln!("{}", msg.as_ref());
}

fn bootnode() -> Option<String> {
    match std::env::var("SPP_BOOTNODE_URL") {
        Ok(v) if v.is_empty() => None,
        Ok(v) => Some(v),
        Err(_) => Some("https://bootnode.dev-nethermind.xyz".to_string()),
    }
}

/// Picks the pool: SPP_POOL_CONTRACT_ID, or the first enabled pool without a global view key.
fn select_pool(config: &ContractConfig) -> Res<PoolConfigEntry> {
    let id = env_or("SPP_POOL_CONTRACT_ID", "");
    if !id.is_empty() {
        return Ok(config.pool(&id)?.clone());
    }
    config
        .enabled_pools()
        .find(|p| p.gvk_mode == GvkMode::Off)
        .or_else(|| config.enabled_pools().next())
        .cloned()
        .ok_or_else(|| "no enabled pool in the deployment".into())
}

/// One encrypted wallet database per Stellar account. The key is derived from the
/// account's secret, so the same secret always reopens (or rebuilds) the same wallet.
fn open_wallet(dir: &Path, label: &str, secret: &str) -> Res<LocalStorage> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(format!("{label}.sqlite"));
    let key: [u8; 32] = Sha256::new()
        .chain_update(b"market-spp-wallet-v1:")
        .chain_update(secret.as_bytes())
        .finalize()
        .into();
    let purpose = if std::fs::metadata(&path).is_ok_and(|m| m.len() > 0) {
        OpenPurpose::OpenExisting
    } else {
        OpenPurpose::CreateNew
    };
    Ok(LocalStorage::open_encrypted(
        path.to_str().ok_or("wallet path is not UTF-8")?,
        DatabaseKey::new(key),
        purpose,
    )?)
}

struct Wallet {
    _client: Client,
    account: Account,
    pool: PrivatePool,
    address: String,
}

fn open_session(
    label: &str,
    secret: &str,
    dir: &Path,
    config: &ContractConfig,
    pool_cfg: &PoolConfigEntry,
    prover: ProverHandle,
) -> Res<Wallet> {
    let rpc = env_or("SPP_RPC_URL", "https://soroban-testnet.stellar.org");
    let address = StellarSigner::from_secret(secret)?.public_key().to_string();
    let storage = open_wallet(dir, label, secret)?;
    let client = Client::init(&rpc, storage, prover, config.clone(), bootnode())?;
    let signer = SignerHandle::from(LocalSigner::new(
        secret,
        PASSPHRASE,
        SignerAddress::new(address.as_str()),
    )?);
    let account = client.account(NoteOwnerAddress::new(address.as_str()), signer)?;
    account.derive_privacy_keys()?;
    let pool = account.pool(&pool_cfg.pool_contract_id)?;
    Ok(Wallet { _client: client, account, pool, address })
}

/// What the account has in the pool, as of now.
fn balance(w: &Wallet) -> Res<u128> {
    w.account.sync()?;
    Ok(w.pool.balance()?.into())
}

/// Syncs until `amount` more than `before` has arrived, or gives up. An error along the way
/// (the RPC being busy) is not the end: the money is on its way.
fn wait_arrival(w: &Wallet, before: u128, amount: u128, label: &str) -> Res<()> {
    let mut last = String::new();
    for attempt in 1..=24 {
        match balance(w) {
            Ok(now) if now >= before + amount => return Ok(()),
            Ok(_) => last.clear(),
            Err(e) => last = format!(": {e}"),
        }
        log(format!("  {label}: waiting for the note to show up (try {attempt}/24{last})"));
        std::thread::sleep(Duration::from_secs(5));
    }
    Err(format!("{label}: the note did not show up in 2 minutes{last}").into())
}

/// Waits a random time of up to `max` seconds.
fn delay(max: u64) {
    if max > 0 {
        let secs = RandomState::new().build_hasher().finish() % (max + 1); // seeded by the system's random numbers
        log(format!("  waiting {secs} seconds, so that the steps are harder to link"));
        std::thread::sleep(Duration::from_secs(secs));
    }
}

fn main() -> Res<()> {
    let renter_secret = std::env::var("MARKET_RENTER_SECRET").map_err(|_| "MARKET_RENTER_SECRET is required")?;
    let session_secret = std::env::var("MARKET_SESSION_SECRET").map_err(|_| "MARKET_SESSION_SECRET is required")?;
    let deposit: u128 = env_or("MARKET_DEPOSIT_STROOPS", "100000000").parse()?;
    let max_delay: u64 = env_or("MARKET_STEP_DELAY_SECONDS", "0").parse()?;
    let dir = PathBuf::from(env_or("MARKET_WALLET_DIR", ".market/wallets"));

    let config: ContractConfig = serde_json::from_str(DEPLOYMENT)?;
    let pool_cfg = select_pool(&config)?;
    log(format!("Pool {} ({})", pool_cfg.pool_contract_id, pool_cfg.token_label()));

    log("Loading circuit artifacts (first run downloads them)...");
    let lock = stellar_private_payments::circuit_lock(CIRCUITS_LOCK)?;
    let store = CircuitStore::open(dir.join("circuits"), lock);
    store.ensure_blocking()?;
    let stem = pool_cfg.circuit_stem();
    let artifacts = store.artifacts(&stem.to_string())?;
    let prover = ProverHandle::from(LocalProver::from_artifacts(&[(stem, artifacts)])?);

    // 1. Renter deposits into the shielded pool. The note is worth `deposit`; the fee comes on top.
    let renter = open_session("renter", &renter_secret, &dir, &config, &pool_cfg, prover.clone())?;
    let fee = u128::from(renter.pool.fee()?);
    // Steps 2 and 3 each pay the fee out of what they move.
    let sent = deposit.checked_sub(fee).filter(|v| *v > fee).ok_or("the deposit does not cover the pool fees")?;
    let out = sent - fee;
    let had = balance(&renter)?;
    if had > 0 {
        log(format!("The renter already has {had} stroops in the pool. They stay there."));
    }
    log(format!("Renter {} deposits {deposit} stroops (pool fee {fee})", renter.address));
    let dep = renter.pool.deposit(NoteAmount::from(deposit))?;
    step("deposit", json!({ "from": renter.address, "amount": deposit.to_string(), "fee": fee.to_string(), "tx": dep.tx_hash }));

    // 2. Renter privately transfers the note to the session account's privacy keys.
    let session = open_session("session", &session_secret, &dir, &config, &pool_cfg, prover)?;
    let (note_key, enc_key) = session.account.privacy_keys()?;
    let session_had = balance(&session)?;
    wait_arrival(&renter, had, deposit, "renter")?;
    delay(max_delay);
    log(format!("Renter transfers {sent} stroops privately to the session account"));
    let txs = renter.pool.transfer(TransferRecipient::keys(note_key, enc_key), NoteAmount::from(sent))?;
    step("transfer", json!({ "amount": sent.to_string(), "txs": txs.iter().map(|t| t.tx_hash.clone()).collect::<Vec<_>>() }));

    // 3. Session account withdraws to itself.
    wait_arrival(&session, session_had, sent, "session")?;
    delay(max_delay);
    log(format!("Session {} withdraws {out} stroops", session.address));
    let txs = session.pool.withdraw(NoteAmount::from(out), session.address.clone())?;
    step("withdraw", json!({ "to": session.address, "amount": out.to_string(), "txs": txs.iter().map(|t| t.tx_hash.clone()).collect::<Vec<_>>() }));

    step("done", json!({ "pool": pool_cfg.pool_contract_id, "session": session.address, "withdrawn": out.to_string() }));
    Ok(())
}
