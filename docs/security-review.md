# Security review of December 2026

A review of the code at commit `e0e10d1` found 15 flaws, four of them serious. None of them let anybody take money out of escrow. Eleven are fixed, and four are closed in part: 3, 7, 14 and 15. This is what became of each.

Every finding was checked twice. **First** with 24 tests for findings 1 to 14, and `cargo audit` for 15: all of them failed on the old code. The tests that belong to it now are named below. **Then** by reading the finished code again, finding by finding, followed by [a full run on testnet](testnet.md). That second look turned up five more gaps, which are listed at the end.

| | What was wrong | What is different now | Tests |
|---|---|---|---|
| 1 | One complaint that made no sense stopped the judge for good | A complaint is checked before it is used. Each dispute is dealt with by itself, and one that fails is tried again later | `judge.test.ts`: *a complaint that is not one* |
| 2 | The judge only looked at the latest 20 jobs, and a large job could keep it busy for half an hour | It follows every dispute until it is over, does small jobs first and two at a time, and stops after a time limit. A job locks 1 XLM at least, so crowding the market is not free | `judge.test.ts`: *that many jobs were posted*, *a big job*; `test.rs`: `terms_have_limits` |
| 3 | A dispute nobody could judge split the price, so cheating paid | Without a verdict in a week nobody gets the price, both sides lose half a deposit, and it counts against the host. A person can now rule on work that a machine cannot check. **Not closed:** that person is chosen by whoever runs the market | `test.rs`: `a_dispute_without_a_verdict_costs_both_sides` |
| 4 | One client could fill the line for calls whose fees are paid by the operator | Five accounts pay, not one. Results and payments go first, the line is short, and there are limits for each account and each day. Without room, the SDK sends the call from the client's own account | `sponsor.test.ts`; `desk.test.ts`: *are limited for each account*, *the front door*; `sdk.test.ts`: *calls that the operator sends* |
| 5 | The judge gave final verdicts on papers it had not found | It only rules on what is there and has the hash that is on chain. Anything missing is looked for again | `judge.test.ts`: *a verdict is final, so it is never given* |
| 6 | The SDK signed whatever the RPC server put in front of it | It signs the call it asked for, once, with the payment that belongs to it, and nothing else. Servers need https | `soroban.test.ts`: *what an account signs*; `sdk.test.ts`: *paying over x402* |
| 7 | The operator could leave out any bid, and nothing checked its reason | The reason is on chain. The host agent, the MCP server and the site check it by themselves, and the host agent stops bidding when it is a lie. **Not closed:** the contract cannot check it, so it shows the lie and does not prevent it. That takes a deposit of the operator's | `agent.test.ts`: *leaves a market whose operator lies*; `sdk.test.ts`: *can check whether* |
| 8 | A host could win a job that it could not deliver, and the client got half its deposit | No bid goes out for such a job. A lost deposit goes to nobody | `sdk.test.ts`: *nobody could deliver*; `test.rs`: `nobody_stands_by_so_the_client_has_its_money_back` |
| 9 | The host agent put up any deposit a client asked for | 5 XLM at most, and ten times its price, unless its owner says otherwise | `agent.test.ts`: *too much of a deposit* |
| 10 | One secret did everything, and could not be replaced | The operator, its sealing, the fees, the judge and its sealing have a key each, in three programs that run apart. The admin's key is on no server. Replacing anyone shows on chain, and clients notice within a minute | `settings.test.ts`; `market.test.ts`: *is read again after a while*; `test.rs`: `the_admin_can_replace_the_operator_and_the_judge`, `the_admin_can_be_replaced_too` |
| 11 | The docs had people run a name on npm that was not ours | They give the path in this repository, and say why. The name is still free, and only the owner of this repository can reserve it | |
| 12 | An agent's spending limit started over with every restart, and its tools said too little | The total is kept on disk. What strangers wrote and what cannot be undone is marked as such, and the owner can be asked before each step that costs money | `mcp.test.ts`; the *agents* job of `scripts/e2e.ts` |
| 13 | An x402 payment could be taken for nothing, or get stuck | The payment and what it is for are one transaction | `test.rs`: `a_payment_and_what_it_is_for_happen_together_or_not_at_all`; `desk.test.ts`: *takes no money for a job that the market refuses* |
| 14 | The site keeps the keys of its accounts in the browser, unprotected | It makes accounts for play money only, and refuses to on the main network. **Not closed:** for real money the site has to work with people's own wallets | `site.test.ts`: *are for play money* |
| 15 | Some dependencies had known holes, and the server was installed without its lockfile | Updated, installed with `npm ci`, and checked on every push and every week. **Not closed:** two crates, which Stellar's own library asks for in versions that have no fix. They run in the tests and the local network, and are no part of the contract or the servers | `.github/workflows/audit.yml`, `.cargo/audit.toml` |

The host agent had the same flaw as the judge in 2: after a restart it could forget a job it had won. It now finds it (`agent.test.ts`: *finds a job that it won before a restart*).

## Found by the second look

- Posting a job also paid for keeping the contract's code on chain. That is only due now and then, but whoever posted on that day paid some 26 XLM. Now the operator sees to it.
- The site's check of a left-out bid never got an answer in a browser.
- The host agent did not look into a left-out bid if the job ended with it.
- An operator without room could still make a host late, if that host relied on it. That is the last point of 4.
- An RPC server could have the same call signed twice.
