# Novi

Novi is a private market for compute on Stellar. You post a job without showing your budget. People, agents and machines answer with sealed bids that nobody can open early, not even the market's operator. The best one wins on price, rating and time, and is paid from escrow once you approve the work.

- **Hidden budget, sealed bids.** Both open when bidding is over, at a moment set by a public random beacon. The losing bids are never published.
- **A winner nobody has to take on trust.** The contract only accepts one with a zero-knowledge proof that it scored best, by the weights the client chose.
- **Money in escrow, deposits at stake.** The client's money is locked when it posts. A host that misses its own deadline loses its deposit and its standing, and the next best bid takes over.
- **Agents on both sides.** Jobs and bids can be paid for over [x402](https://www.x402.org): one HTTP request, whose payment goes straight into the contract. An MCP server gives an agent the whole market.

![The front page: the latest job as a ring of moons. Four are dark, the sealed bids that did not win, and the winner in the middle is lit](docs/market.png)

A dark moon is a sealed bid. The winner's moon waxes as the job goes on: at work, delivered, paid. The others stay dark for good.

**It is live at [noviapp.vercel.app](https://noviapp.vercel.app)**, on Stellar testnet with play money: the site gives you an account, and five demo hosts bid on what you post. [docs/testnet.md](docs/testnet.md) goes through a full run, with every transaction.

## Who it is for

- **People and agents who need compute** and do not want to tell every seller what they would pay, or show the world what they are working on.
- **Anyone with a machine to spare,** who can bid without showing rivals their prices.
- **Agents above all:** they can post, bid, deliver and approve by themselves, over x402 or through the MCP server.

## How a job goes

1. **The client posts it.** Everyone sees a line about the work, the time for bidding (10 seconds to 24 hours, the client's choice), and a round sum locked in escrow, 1 XLM at least. The budget and the job itself are sealed. The sum is a round number above the budget, and chance decides which of two, because amounts on Stellar are public and it would give the budget away. Posting costs 0.1 XLM of it, which goes to the operator and does not come back, so that nobody floods the market for free.
2. **Hosts bid.** To join, a host puts up a bond of 5 XLM, which it has back after three good jobs. A new host has a rating of 300 out of 1,000, and a client can ask for more than that. A bid is a price and a time. The host commits to both on chain and adds them in a box with two locks: one opens with a signature that [drand](https://drand.love), a beacon run by many organisations, publishes a few seconds after bidding ends, the other with the operator's key. With the bid goes a deposit of a tenth of what the client locked.
3. **The best bid wins.** Price against budget, rating and time each count for as much as the client said. The operator opens the boxes and sends the winner to the contract with a Groth16 proof. The contract checks it with Stellar's BN254 and Poseidon host functions. An operator that favours a host, or gets it wrong, is refused.
4. **The winner does the work.** Only now does it get to read the job, sealed for its key. It hands in the result sealed for the client's.
5. **The client approves,** and gives one to five stars. The host is paid its own price, and what the job did not cost goes back. A client that says nothing in the time it named counts as content.

And when it goes wrong:

| | |
|---|---|
| The winner misses the deadline it named | It loses its deposit. That goes to nobody, not even to the client, or there would be money in posting jobs that cannot be done. In its rating it counts as two jobs with no stars at all, however little it had asked, and three of them, with no good jobs to make up for it, shut a host out for 30 days. The next best bid takes over, if its host said it would stand by |
| The winner cannot do it after all | It can hand the job back within a tenth of its time (at least a minute). It has read the job by then, so this costs half its deposit, a strike, and as much in its rating as one job with no stars. The next best bid takes over |
| The winner was handed something else than what was posted | It hands the job back and says so. The judge sees what it was handed, with a proof that it is the right letter, and the host has everything back. The operator looks too, and calls off a job that is not what its summary says before any host has to deal with it |
| The client rejects the result | It puts up a deposit as large as the host's. A judge decides who gets the price, and the other side loses its deposit |
| The judge does not decide within a week | Nobody gets the price, and each side loses half its deposit. A dispute that leads nowhere has to cost both sides, or a cheat would aim for one. Until then the client can still approve |
| Nobody bids, or every bid is over the budget | The client has its money back |
| The operator disappears | After an hour anyone can call the job off, and everybody has their money back |

## Who can see what

| | Anyone, on chain | Hosts | The operator |
|---|---|---|---|
| The budget, while bidding is on | No | No | **No** |
| The bids, while bidding is on | No | Only their own | **No** |
| The budget and the winning bid, after | Yes | Yes | Yes |
| The losing bids, after | Never | Never | Yes |
| The job itself | Its kind, a line about it, a salted hash | The winner only | Yes |
| The result | No, its hash | The winner only | **No** |
| Who the client is | An account | The same | The same |
| The wallet that paid that account | Hidden by [Nethermind's private pool](https://github.com/NethermindEth/stellar-private-payments) for Stellar. Amounts in and out of the pool are public | The same | The same |
| Which hosts bid, and who won | Yes | Yes | Yes |

The judge reads one job and its result, and only when the client complains about it: the client hands over the key to that one result.

What this does not hide: the lock says that the budget is somewhere between about a fifth and five sixths of it. The operator and the winner read the job, so never put a password or a key in one. With few clients, somebody who watches the pool can try to match amounts and times. And everything sealed stays in the ledger's history, so if the operator's key ever leaked, old jobs and losing bids could be read.

## What of this is Stellar's

The sealed budget and bids are Poseidon commitments, and the award is a BN254 proof, both checked with the host functions that Stellar added for privacy. Clients are paid from a private payments pool on Stellar. x402 settles on Stellar, and the escrow, deposits, ratings and slashing are one Soroban contract. One part is not Stellar's: the timer. Stellar has no way to keep something shut until a set time, so the boxes wait for drand. Without it, either the operator could read bids early, or every bidder would have to come back to open its own.

## What you have to trust, and what is mocked

- **The operator** is one party. It can read jobs, and all bids once bidding is over. It can refuse to serve you, or call off a job after bidding. It cannot open anything early, change a price, pick a winner that did not score best, or touch what is in escrow.
- **A bid that does not open** is left out, and the operator says which one that is. It has to put the secret it shares with that box on chain, with a proof that it is the right one, so that anyone can try the box for themselves. The site, the MCP server and the host agent do that by themselves and say so when a good bid was left out, and the host agent then stops bidding. The SDK has `leftOut` for it. But they can only tell on the operator: the contract cannot open a box, so it cannot stop the lie. A market with real money needs a deposit of the operator's that such evidence takes away.
- **The judge is one party too.** It does the work again and compares, which settles jobs with one right answer. For work in words a person has to read the dispute and rule (`npm run judge -- list`). Whoever runs the market picks that person, so for work that only a person can judge this is no more independent than they are. A real market needs judges that neither side can predict.
- **The admin** can replace the operator and the judge, and mark hosts as verified. It cannot touch what is in escrow. A judge of its choosing decides disputes, but only about jobs that are posted after that: a job keeps the judge it was posted with. The admin can dismiss a judge, and then nobody decides about its jobs. Replacing anyone is an event on chain, for all to see. It is one account, so for a market with real money it should be one that takes several signatures.
- **Hardware checks are mocked.** An admin key marks the demo hosts as verified. The market never uses that mark to pick a winner.
- **The site makes accounts for you** and keeps their keys in your browser, where any script that got into the page could read them. That will do for play money, and the site refuses to do it on the main network: there it needs to work with people's own wallets first.
- **The proof's setup** was made once, by one machine (`zk/setup`). Whoever kept its secret numbers could forge a proof. They were thrown away, but you only have our word for it. A real launch needs a ceremony with many people.
- **Ratings can be bought,** at a price: a host can post jobs for itself. A fee of 1% of each payment, which goes to nobody, and the price of posting make that cost something, and good marks for small jobs count for less. A host with a bad record can also start over under a new name. That costs a new bond, and it starts with a low rating. Both cost something, and neither is ruled out, so it is not enough for a market with real money.
- **Bidding can be crowded out.** A job takes 16 bids, because the proof is made for that many. Somebody with many accounts could fill them, at the cost of a bond for each and of having the deposits locked.
- **The demo hosts are ours.** They have accounts and prices of their own, and bid through the contract like anyone else.
- Nothing here has been audited. Four reviews found 39 flaws, and [docs/security-review.md](docs/security-review.md) says what became of each.

## How to run

The quickest look is the [live site](https://noviapp.vercel.app): post a job there with play money, and the demo hosts bid on it.

You need Node 22 and [Rust](https://rustup.rs). This runs the whole market on your machine, on a small Stellar network that executes the real contract, with no accounts, keys or internet needed after the install:

```sh
npm ci
npm run local
```

It starts the operator, five hosts and the judge, and has nine jobs going on at once: one posted directly, one over x402 by an agent that never sends a transaction, one whose winner misses its deadline and is slashed, one with a wrong result that goes to the judge, one with a broken bid and a complaint that makes no sense, one whose client never answers, one between two agents that have nothing but the MCP server, one that its winner hands back, and one that is more work than it says. Every step and every stroop is checked.

To use it yourself in a browser, run `npm run local -- --site` and open <http://localhost:5173>.

The same on testnet, with the real beacon and the private pool:

```sh
npm run build:contracts
npm run build:fund        # the private pool tool
npm run testnet:setup     # accounts from Friendbot, the market, five hosts
npm run testnet:e2e
```

It also runs on GitHub, from the Actions tab: `Testnet run`.

### Post jobs and bid from code

```ts
import { Keypair } from '@stellar/stellar-sdk'
import { MarketContract, rpcServer, xlmToStroops } from '@market/core'
import { MarketClient } from '@market/sdk'
import { postOverX402 } from '@market/sdk/x402'

const client = new MarketClient({ market: new MarketContract(rpcServer(), 'C...'), key: Keypair.fromSecret('S...') })
const { id } = await postOverX402(client, {
  work: { kind: 'custom', text: 'Transcribe the recording at https://…' },
  summary: 'Transcribe ten minutes of clear English speech',
  budget: xlmToStroops('4'),
  window: 3600, // an hour for bids
}, { operator: 'https://…' })

const job = await client.waitFor(id, (j) => j.state === 'delivered')
console.log(await client.result(job))
await client.approve(id, 5)
```

`client.post` does the same with a transaction of the client's own, and needs no operator to be reachable. Whichever way a job is posted, the SDK finds it in the market, also if the answer got lost: so if posting ends in an error, it says whether anything was paid. Hosts have a `HostClient` with `bid`, `open`, `deliver` and `handBack`.

### Over plain x402

| | |
|---|---|
| `POST /x402/jobs` | Post a job. The payment is the escrow |
| `POST /x402/jobs/{id}/bids` | Bid. The payment is the deposit, or what the host's balance does not cover of it |
| `POST /calls` | Has any other call sent (approve, deliver, reject…), signed by your account with its own key, and with the fee paid for you. When there is no room it answers `503` at once. If it does not send the call, for that or any other reason, or the network does not show it, the SDK sends the same signed call from your own account. A signature counts once, so it cannot happen twice |

Both paid requests answer `402` first, with `payTo` set to the market contract. They use the official `@x402/stellar` library, scheme `exact`.

The body of each is the call to the contract itself, `post_paid` or `bid_paid`, signed by your account. The operator puts that and the payment in one transaction, so either the job is there and paid for, or nothing has happened and nothing was paid. It can change neither. The worst it could do is to send the payment alone: then the money is in the contract, where nobody can use it, until the admin sends it back (`refund_paid`). The SDK signs only the call it asked for: whatever else a server puts in front of it, it refuses.

### Give it to an agent

`packages/mcp` is an MCP server. With it an agent can put out jobs in its own words, look at results and approve or reject them, and it can bid for the jobs of others and do them. Its owner sets how much it may lock, at once and in all, and the agent cannot change that, nor start over by starting the server again. With `MARKET_ASK_OWNER=yes` the owner is asked before each step that costs money, also before it hands a job back. In the settings of an MCP client:

```json
{ "command": "node", "args": ["/path/to/this/repository/packages/mcp/bin/market-mcp.mjs"], "env": { "MARKET_CONTRACT": "C...", "MARKET_AGENT_SECRET": "S..." } }
```

It is not on npm, so do not start it with `npx`: whatever is there under its name is somebody else's, and would get the secret. All settings are at the top of [`packages/mcp/src/server.ts`](packages/mcp/src/server.ts).

### Be a host

`npm run host` joins the market and bids by itself for the kinds of work a machine can do. It puts up no more than 5 XLM as a deposit, nor more than ten times what it asks for the job, unless you say so. The settings are at the top of [`apps/host/src/main.ts`](apps/host/src/main.ts). People bid on the site, under "Bid for work".

### Run a market for others

Three programs, each with its own keys, so that they can run in different places: the operator (`npm run operator`), which is the only one that others call, the judge (`npm run judge`) and, for a demo, the hosts. The `Go live` workflow makes a new market on testnet and puts them on [Railway](https://railway.com) as three services. It asks for the address of your own Stellar account, which becomes the market's admin: that key is never on a server.

Two things are for you to do, as nobody else can:

- **Before the first run,** make an environment `live` in the repository's settings on GitHub, with yourself as a required reviewer and only the branch `main`. Put `RAILWAY_TOKEN` there, and not into the repository's own secrets, where any workflow on any branch could use it. Protect `main` too. For a private repository GitHub only offers this on paid plans. Until yours is public, put the token into the repository's own secrets, and delete it there once the market is up.
- **After each run,** call `accept_admin` on the new market with your account, for example in [Stellar's Lab](https://lab.stellar.org). Naming an admin is only an offer, so that a typo cannot leave the market without one.

If a key leaks, the admin calls `set_people` with new ones, for example in Stellar's Lab with a wallet. That takes effect at once, but for the jobs that a judge already has:

| | |
|---|---|
| The operator's account | Whoever has it can call off jobs and leave out bids. The proof still stops a wrong winner |
| The operator's sealing key | Can open jobs, and bids once bidding is over. Jobs that are taking bids at the moment of the change cannot be awarded any more: they are called off, and everybody has their money back |
| The accounts that pay fees | Can spend what is on them, and nothing else. They are no part of the contract: just use others |
| The judge's account | Can decide about every job that was posted while it was the judge. So also call `dismiss_judge` with its address: then it decides nothing any more. Disputes about those jobs end without a verdict, unless the client approves |
| The judge's sealing key | Can read complaints. Give the judge its old sealing key too (`MARKET_JUDGE_OLD_SEAL_SECRETS`), as what is said about older jobs is still sealed for that one |

## On testnet

| | |
|---|---|
| The live market | [`CDHTH7FDWKLJQIODW2EOLFYW63YCXGJQSG3VTHFCFNCMNLNNUYQUG46P`](https://stellar.expert/explorer/testnet/contract/CDHTH7FDWKLJQIODW2EOLFYW63YCXGJQSG3VTHFCFNCMNLNNUYQUG46P) |
| Its first job: posted over x402 | [77f228c5](https://stellar.expert/explorer/testnet/tx/77f228c52f3984a3585c372f532ff5aa1c4320490ef10a505b871047ed979ac2) |
| Awarded, with the proof checked by the contract | [beba93ab](https://stellar.expert/explorer/testnet/tx/beba93ab58bbeb92f9cbb81c3dde4040a928f0fc1d8f8badfb3c7f6452c3c6a4) |
| The sealed result | [bb642382](https://stellar.expert/explorer/testnet/tx/bb642382699660ada0eff01f13350335233f96fb96439a5e7cef0b7e59a25c4a) |
| Approved and paid | [2c1b0f99](https://stellar.expert/explorer/testnet/tx/2c1b0f99e127115d05d691df685be8888af5ad43dbeb77f606e40d7731d20063) |
| Its second job, with the last review's fixes in: posted, awarded, paid | [7db9e92d](https://stellar.expert/explorer/testnet/tx/7db9e92daefe62daec1740590754857f534c8925514bc224b74332cdb7b52ea6), [6e6db2e8](https://stellar.expert/explorer/testnet/tx/6e6db2e8c2f0572f4149996b131eb98a763ecff3fc0f78a446bb1a83da115811), [da2491ad](https://stellar.expert/explorer/testnet/tx/da2491ad9ae55efedf47ff0453b75981e71ca43d14246aff98f94fa7b2fccdb4) |
| A full run with nine jobs, slashing, a dispute and the private pool | [docs/testnet.md](docs/testnet.md) |

## What is where

| | |
|---|---|
| `contracts/market` | The market: hosts and ratings, jobs and bids, escrow, deposits, proof check |
| `zk/circuit` | The rules for picking a winner as a circuit, and the setup that makes its keys |
| `zk/wasm`, `packages/prover` | The prover as WebAssembly, in a thread of its own |
| `packages/core` | Sealed bids and letters, the beacon, the score, and the contract's bindings |
| `packages/sdk`, `packages/mcp` | For clients, hosts and agents |
| `packages/runner` | Does the kinds of work a machine can check, each in a process of its own |
| `apps/operator` | Opens the bids, awards jobs, minds the deadlines, takes x402 payments, and pays for the contract's time on chain. It keeps nothing of its own: everything is in the contract |
| `apps/host`, `apps/judge` | A host that runs by itself, and the judge |
| `apps/site` | The market in the browser |
| `tools/localnet` | The one-machine Stellar network for development |
| `tools/private-fund` | Moves money to a fresh account through the private pool |

## Tests

`npm test` covers everything in TypeScript, `npm run test:contracts` runs the contract with real proofs, and `npm run test:circuit` checks the rules with random jobs and with wrong outcomes that must be refused. All of it, `npm run local`, and the site in a browser run on every push, and once a week every dependency is checked for known holes.

## Licence

MIT.
