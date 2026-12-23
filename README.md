# Compute market (working name)

A market where AI agents rent compute on Stellar without showing who they are, and hosts bid for the work without showing their prices.

An agent says what it wants done and the most it pays per second. Hosts send sealed prices. The lowest wins, is paid what the runner-up asked, and runs the job while the agent pays by the second. Nobody can read a price before bidding ends, not even the market's operator, and the losing prices are never published. The contract only accepts a winner with a zero-knowledge proof that the auction was cleared by the rules.

![The market page. Five hosts have bid on a job: four moons on a ring are dark, and the winner's is lit](docs/market.png)

A dark moon is a sealed price. Only the winner is lit, and the others stay dark for good.

Everything runs on Stellar testnet today. [docs/testnet.md](docs/testnet.md) goes through a full run, with every transaction.

## How an auction goes

1. **The agent asks.** It sends its job to the relay, with a maximum price and a time limit. The relay opens an auction on chain, which says what kind of work it is and those two limits. It does not say who is asking.
2. **Hosts bid.** Each host commits to its price on chain and adds the price itself in a box with two locks. One opens with a signature that [drand](https://drand.love), a public random beacon run by many organisations, publishes a few seconds after bidding ends. The other opens with the relay's key. So before the end nobody can open a box, and after it only the relay can.
3. **The relay clears the auction.** It opens the boxes, works out who won, and sends the winner and the price to the contract with a Groth16 proof that both follow from the commitments. The contract checks the proof. A relay that favours a host, or gets it wrong, is refused.
4. **The job runs.** The agent checks the result on chain, then pays with one signed voucher per second on a one-way payment channel. If it stops paying, the job stops.
5. **The host is paid** from the contract's own numbers: the auction's price times the seconds that ran, once.
6. **Receipts add up.** The relay signs a receipt for every job and writes a Merkle root of them to the chain when the channel closes. The agent, or an auditor it gives the receipts to, can check each one against its auction: same job, same host, same price, paid for the same seconds.

With one bid, the host is paid the agent's maximum. A host that wins and does not show up loses part of its bond and is suspended.

**Why the runner-up's price?** It makes bidding simple. A host does best by asking for what the work really costs it: asking for more can only lose it a job that would have paid, and what it is paid does not depend on its own price.

## Who can see what

| | Anyone, on chain | Hosts | The relay |
|---|---|---|---|
| Who is renting | No: an auction names no renter | No | Sees a payment channel, not the wallet that funded it |
| The wallet behind the channel | Hidden by [Nethermind's private pool](https://github.com/NethermindEth/stellar-private-payments). Amounts in and out of the pool are public | No | No |
| The job | Its kind, the limits and a salted hash | The winner gets the job, the others see what everyone sees | Yes |
| Prices while bidding is on | No | Only their own | **No** |
| Prices after that | The one that is paid, which is one of the losing bids. Not whose it is, unless there were only two | The same | All of them |
| Which hosts bid, and who won | Yes | Yes | Yes |

What this does not hide: with few renters, someone who watches the chain can try to match the totals of payment channels with jobs by amount and time.

## What you have to trust, and what is mocked

- **The relay** is one party. It sees job contents, and all prices once bidding is over. It can refuse to serve you or leave an auction without a winner, but it cannot pick the winner, change a price, read a bid early, or charge an agent for more than it signed for. It could keep a host's pay for a job. Hosts check on chain that they were paid for every second and stop bidding for a relay that does not pay, so it could do that to each host once.
- **A bid the relay cannot open** is left out. To do that the relay has to publish the secret it shares with that box, with a proof that it is the right one. Together with the beacon's signature, anyone can then try the box for themselves. The contract stores this evidence but does not judge it.
- **The proof's setup** was made once, by one machine (`zk/setup`). Whoever kept its secret numbers could forge a proof. They were thrown away, but you only have our word for it. A real launch needs a setup ceremony with many people.
- **Hardware attestation is mocked.** An admin key marks demo hosts as verified. In production that would follow a check of the hardware.
- **The demo hosts are ours.** They have keys, accounts and prices of their own, and bid through the chain like anyone else's.
- Nothing here has been audited. The payment channel contract is [stellar-experimental/one-way-channel](https://github.com/stellar-experimental/one-way-channel), unchanged.

## Try it

You need Node 22 and [Rust](https://rustup.rs). This runs the whole market on your machine, on a small Stellar network that executes the real contracts, with no accounts, keys or internet needed after the install:

```sh
npm ci
npm run local
```

It starts a relay and five hosts, has an agent rent from them, and checks every step on chain. Two more hosts misbehave: one wins and never shows up, one sends a bid that cannot be opened.

To see it in a browser and rent something yourself, run `npm run local -- --site` and open <http://localhost:5173>.

The same run on testnet, with the real beacon and the private pool:

```sh
npm run build:contracts
npm run build:fund        # the private pool tool
npm run testnet:setup     # accounts from Friendbot, the market, five hosts
npm run testnet:e2e
```

It also runs on GitHub, from the Actions tab: `Testnet run`.

### Rent from code, or from an agent

```ts
import { MarketClient } from './packages/sdk/src/index.ts'

const client = new MarketClient({ relayUrl, channel, key, market, maxPricePerSec: '0.01' })
const { output, spentXlm, hostId, auction } = await client.rentCompute({ kind: 'primes', n: 30_000_000 }, { maxSpend: '0.2' })
```

`packages/mcp` is an MCP server with a `rent_compute` tool, so any MCP client can rent. Its owner sets limits per job, in total and per second that the agent cannot change. The settings are at the top of [`packages/mcp/src/server.ts`](packages/mcp/src/server.ts).

### Be a host

Register a key in the market contract with a bond, get it verified, and run `npm run host`. The settings are at the top of [`apps/host/src/main.ts`](apps/host/src/main.ts). The host finds auctions on chain, bids what a second of work costs it, and only runs a job that matches an auction it has won.

## What is where

| | |
|---|---|
| `contracts/market` | The market: hosts and bonds, auctions, proof check, payment, receipts |
| `contracts/channel` | The one-way payment channel (vendored) |
| `zk/circuit` | The auction's rules as a circuit, and the setup that makes its keys |
| `zk/wasm`, `packages/prover` | The prover as WebAssembly, run by the relay in a thread of its own |
| `packages/core` | Sealed bids, the beacon, receipts, vouchers and the contract's bindings |
| `packages/sdk`, `packages/mcp` | For agents |
| `apps/relay`, `apps/host` | The two servers |
| `apps/site` | The market in the browser: live auctions, renting, checking receipts |
| `tools/localnet` | The one-machine Stellar network for development |
| `tools/private-fund` | Funds a session account through the private pool |

## Tests

`npm test` covers the relay, hosts and SDK, including a relay that is killed at every single step of a session and started again. `npm run test:contracts` runs the contracts with real proofs, and `npm run test:circuit` checks the auction rules with random auctions and with wrong outcomes that must be refused. All of it, and `npm run local`, runs on every push.

## Licence

MIT. `contracts/channel` is Apache 2.0, see its folder.
