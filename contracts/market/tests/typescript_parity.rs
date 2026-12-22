//! Checks that the TypeScript side (packages/core) builds the exact bytes the
//! market contract does, for a host's proof of its key and for an auction's tag.
//! The fixture is written by `npx tsx scripts/gen-fixtures.ts`.

use market::{Config, Market, MarketClient};
use soroban_sdk::{testutils::Address as _, testutils::Ledger, Address, Bytes, BytesN, Env, String};

const FIXTURE: &str = include_str!("../../../packages/core/test-fixtures/host-proof.json");

fn field<'a>(name: &str) -> &'a str {
    let key = format!("\"{}\": \"", name);
    let start = FIXTURE.find(&key).expect("field") + key.len();
    let end = FIXTURE[start..].find('"').unwrap() + start;
    &FIXTURE[start..end]
}

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

#[test]
fn ts_builds_the_same_bytes() {
    let env = Env::default();
    env.mock_all_auths();

    // Network id = sha256(passphrase), as on testnet.
    let passphrase = Bytes::from_slice(&env, field("passphrase").as_bytes());
    env.ledger().set_network_id(env.crypto().sha256(&passphrase).to_array());

    let id = Address::from_string(&String::from_str(&env, field("market")));
    let someone = Address::generate(&env);
    let config = Config {
        admin: someone.clone(),
        relay: someone.clone(),
        token: someone,
        seal_key: BytesN::from_array(&env, &[0; 32]),
        stake: 1,
        beacon_genesis: 0,
        beacon_period: 3,
    };
    env.register_at(&id, Market, (config,));
    let client = MarketClient::new(&env, &id);

    let owner = Address::from_string(&String::from_str(&env, field("owner")));
    let host_key = BytesN::from_array(&env, &unhex(field("hostKeyHex")).try_into().unwrap());
    let bytes = client.prepare_host_proof(&owner, &host_key);
    assert_eq!(bytes.iter().collect::<Vec<u8>>(), unhex(field("xdrHex")));
    let sig = BytesN::from_array(&env, &unhex(field("sigHex")).try_into().unwrap());
    assert_eq!(client.register_host(&owner, &host_key, &String::from_str(&env, "made in TypeScript"), &0, &sig), 0);

    let auction: u32 = field("auction").parse().unwrap();
    assert_eq!(client.tag(&auction).to_array().to_vec(), unhex(field("tagHex")));
}
