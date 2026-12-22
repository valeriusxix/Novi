//! Checks that the TypeScript commitment builder (packages/core) produces the
//! exact bytes the one-way-channel contract signs over. The fixture is written
//! by `npx tsx scripts/gen-fixtures.ts`.

use soroban_sdk::{testutils::Address as _, testutils::Ledger, token::StellarAssetClient, Address, BytesN, Env, String};

const FIXTURE: &str = include_str!("../../../packages/core/test-fixtures/commitment.json");

fn field<'a>(name: &str) -> &'a str {
    let key = format!("\"{}\": \"", name);
    let start = FIXTURE.find(&key).expect("field") + key.len();
    let end = FIXTURE[start..].find('"').unwrap() + start;
    &FIXTURE[start..end]
}

#[test]
fn ts_commitment_bytes_match_contract() {
    let env = Env::default();
    env.mock_all_auths();

    // Network id = sha256(passphrase), as on testnet.
    let passphrase = field("passphrase");
    let net: [u8; 32] = env.crypto().sha256(&soroban_sdk::Bytes::from_slice(&env, passphrase.as_bytes())).to_array();
    env.ledger().set_network_id(net);

    let admin = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(admin).address();
    let funder = Address::generate(&env);
    StellarAssetClient::new(&env, &token).mint(&funder, &10_000_000);
    let to = Address::generate(&env);

    let channel_addr = Address::from_string(&String::from_str(&env, field("channel")));
    env.register_at(
        &channel_addr,
        channel::Contract,
        (token, funder, BytesN::from_array(&env, &[7u8; 32]), to, 1_000_000i128, 100u32),
    );
    let client = channel::ContractClient::new(&env, &channel_addr);

    let amount: i128 = field("amount").parse().unwrap();
    let bytes = client.prepare_commitment(&amount);

    let mut hex = std::string::String::new();
    for b in bytes.iter() {
        hex.push_str(&format!("{:02x}", b));
    }
    assert_eq!(hex, field("xdrHex"));
}
