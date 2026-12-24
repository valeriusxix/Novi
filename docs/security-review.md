# Security reviews

## The fourth review, December 2026

A fourth review, of the code at commit `70ffdb3`, found 4 more flaws: two of medium weight and two small ones. None of them is in the contract or the circuit, and none lets anybody take money out of escrow. All 4 are fixed. The contract is the same, so the market that is live can stay. Its programs and the site have to be deployed again.

Each has a test that failed before the fix was made.

| | What was wrong | What is different now | Tests |
|---|---|---|---|
| 1 | A host that relied on the operator sent its result itself only if the operator said that it had no room. If the operator was down, answered with any other error or said no, the result was not sent, and the host could miss its deadline and lose its deposit | Whatever the reason, the account sends the same signed call itself, if it has money for the fee. If the market is against the call, the account hears that from the market. A signature counts once, so it cannot happen twice | `sdk.test.ts`: *whenever the operator does not send them*, *say what the market has against them* |
| 2 | The SDK believed an operator that said it had sent a call. So a dishonest one could keep a result to itself, and the host only found out when its deposit was gone. The same went for approving and rejecting a result | The SDK looks for the mark that the network keeps of a signature that has counted. If it is not there, the account sends the call itself, or says that the network does not show it | `sdk.test.ts`: *go by the network* |
| 3 | The limit on what a transaction may pay in fees looked at a price that the RPC names, and not at the fee in the transaction, which the RPC also decides. With a wrong answer a transaction could offer some 429 XLM, whatever the limit was | The limit goes by the fee in the transaction that gets signed | `soroban.test.ts`: *costs no more than is allowed* |
| 4 | The servers were built with `npm install` again, and no longer with `npm ci` (15 of the first review). If `package.json` and the lockfile had ever disagreed, the programs that hold the keys would have been built with versions that nobody had looked at | The build first checks that the two agree, and stops if not. It is still `npm install` that installs, because `npm ci` wants to delete a folder that Railway holds on to | `settings.test.ts`: *what is in the lockfile, or not at all* |

Not changed: over x402 the operator holds a payment and a call that are good for about five minutes. If it says no and sends them after all, the SDK reports a refusal, and a client that posts again has two jobs. Both are its own, with its money in escrow, and an agent's limits count both. And a judge can still decide a case after its week is over, as long as nobody has closed the job.

## The third review, December 2026

A third review, of the code at commit `07e2389`, found 7 more flaws: one of medium weight and six small ones. None of them is in the contract or the circuit, and none lets anybody take money out of escrow. All 7 are fixed. The contract is the same, so the market that is live can stay. Its programs and the site have to be deployed again.

Each has a test. To see that they notice, each fix was undone in a copy, some in several ways, and a test failed each time.

| | What was wrong | What is different now | Tests |
|---|---|---|---|
| 1 | The operator limits the calls that it sends for an account, but only read the name in a signature and did not check it. So anybody could use up what another account may send, and a host that relied on the operator could miss its deadline and lose its deposit | A signature has to be real, for this very call to this market, and still good. It counts once, however often it is sent, as anybody can read it on chain afterwards. **It has to be the account's own key.** Contract accounts, and other signers of an account, send their calls themselves | `desk.test.ts`: *do not count against an account that did not sign them*, *count once*; `soroban.test.ts`: *is the call it wants* |
| 2 | Calls that were waiting when the day's money for fees ran out were still paid for | They are turned away, and their accounts can send them themselves | `sponsor.test.ts`: *also for the calls that were in line* |
| 3 | A job could have more in it than the site shows to its winner. The judge would have seen it, and gone by it | A job holds what belongs to its kind and nothing else. The operator calls any other off | `work.test.ts`: *hold a job and nothing besides* |
| 4 | A result of a few kilobytes that was nested thousands deep could not be shown to its client, by the site or by the MCP server. The client would have paid for it once its time to look was up | A result nested more than 32 deep is shown as the text that it is | `work.test.ts`: *nested very deep* |
| 5 | A job with a word like `constructor` for its kind stopped its own page on the site | Such a word is shown like any other | `site.test.ts`: *whatever a stranger writes* |
| 6 | A new host that joined through the operator took its number from the operator's answer. With a wrong one, what it paid in later went to another host | The SDK asks the market for the number | `sdk.test.ts`: *goes by the number that the market has for it* |
| 7 | An agent could hand back a job without its owner being asked, although that costs half the deposit | The owner is asked, and told what it costs | `mcp.test.ts`: *asks the owner before it hands a job back* |

## The second review, December 2026

A second review, of the code at commit `baf0183`, found 13 more flaws: one serious, four of medium weight and eight small ones. Again none of them let anybody take money out of escrow. All 13 are fixed in the code. For two of them, 10 and 11, the owner of the repository also has something to do, and 4 is made costly and not impossible.

Each has tests, but for 10, which is a setting on GitHub. To see that they notice, 28 of the changes were undone in a copy, one at a time, and a test failed each time. `npm run local` also plays through 1 and 6 with the real contract, and pays the bond of 4 and the price of 5. After that everything was run [on testnet](testnet.md).

| | What was wrong | What is different now | Tests |
|---|---|---|---|
| 1 | A winner could hand a job back for free, so anybody could win jobs just to read them, and hold up their clients | It costs half the deposit, a strike, and a mark in the rating. A host that was not handed the job that was posted shows that to the judge, and has it all back. The operator calls a job off that is not what it says, before any host is stuck with it | `test.rs`: `handing_a_job_back_costs_half_the_deposit_and_a_strike`, `three_jobs_handed_back_suspend_a_host`, `a_host_that_was_not_handed_the_job_has_everything_back`; `judge.test.ts`: *a host that hands a job back*; `award.test.ts`: *more work than it said*; the *back* and *lying* jobs of `scripts/e2e.ts` |
| 2 | An honest host lost its deposit if it wrote its result as text ("168"), because the judge compared letter by letter | The judge goes by what a result says. The SDK puts it into the right form, and refuses what can be no result before it is sent | `work.test.ts`: *results that count however they are written*; `judge.test.ts`: *goes by what a result says*; `sdk.test.ts`: *in the form that the judge compares* |
| 3 | A client that lost its copy of a job, or never heard that its posting had worked, could not reject a result | The job in the market opens for its client too. The SDK asks the market which job came of a posting, whatever the operator says and also if there is no answer | `work.test.ts`: *let a client read its own job again*; `sdk.test.ts`: *a posting whose answer gets lost*, *needs no copy of the job* |
| 4 | A host with a bad record could start over for free, with a better rating than it had | A new host starts at 300 out of 1,000 and puts up a bond, which comes back after three good jobs. A client can ask for a rating. **Made costly, not impossible:** who pays another bond has another name | `test.rs`: `a_new_name_costs_a_bond_and_starts_low`, `a_client_can_ask_for_a_record` |
| 5 | A flood of small jobs could keep the operator from awarding the others in time | Posting has a price that does not come back. The operator takes awards first, and goes by the money in a job and by how long it has waited in turn. It says so when its accounts run low | `test.rs`: `posting_has_a_price_that_does_not_come_back`; `keeper.test.ts`: *is not held up by a flood of small jobs*; `ledger.test.ts` |
| 6 | If the operator's answer got lost, the same job could be posted and paid for twice | The contract takes each job once. When an account has to send a call itself, it sends the one that it had signed for the operator, of which only one can count | `test.rs`: `the_same_job_is_not_posted_twice`; `sdk.test.ts`: *happen once* |
| 7 | A long job left no room for a complaint in the 8 KB that the market passes on, so its client could not reject the result | There is a limit in bytes for a job, a reason and a result, and together they always fit. The contract has the one for the job too | `work.test.ts`: *always have room for a complaint*; `test.rs`: `papers_are_passed_on_and_not_too_long` |
| 8 | The contract let the operator award a job after its time was up | It does not | `test.rs`: `a_job_cannot_be_awarded_late` |
| 9 | With long terms, what a job needs could be gone from the chain before its last host was through | It is kept for as long as the job can go on, and longer when the next best bid takes over | `test.rs`: `what_a_job_needs_is_kept_until_its_last_host_is_through` |
| 10 | Any workflow on any branch could use the token that replaces the keys of the live market | The `Go live` workflow runs on `main` only, and takes the token from an environment of its own. **For the owner:** that environment has to be made, with a required reviewer, and the token moved into it. `main` should be protected | |
| 11 | The admin could hand a dispute that was going on to a judge of its choosing, and one typo could leave the market without an admin | A job keeps the judge it was posted with. A judge can be dismissed, and then nobody decides. A new admin has to accept. **For the owner:** call `accept_admin` after each `Go live`, and use an account with several signatures before there is real money | `test.rs`: `a_dispute_is_decided_by_the_judge_the_job_was_posted_with`, `a_dismissed_judge_decides_nothing`, `a_new_admin_has_to_accept_first`; `judge.test.ts`: *leaves the jobs of another judge alone* |
| 12 | What the operator had spent on fees in a day was forgotten with every restart | It looks that up in the history of its accounts. Until it knows, it only pays for what cannot wait, and out of a fifth of the budget | `sponsor.test.ts`: *go on with the budget of the day after a restart*; `ledger.test.ts` |
| 13 | What a client locked gave its budget away to within a factor of two | Chance decides between two round sums, so that the budget can be anything from about a fifth of the lock to five sixths | `sdk.test.ts`: *locks the same sum for budgets that are far apart* |

The contract has changed with this, so none of it holds for a market that was made before. A market cannot be updated: a new one has to be made (`Go live`), and the site pointed at it.

## The first review, December 2026

A review of the code at commit `f800f95` found 15 flaws, four of them serious. None of them let anybody take money out of escrow. Eleven are fixed, and four are closed in part: 3, 7, 14 and 15. This is what became of each.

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
| 10 | One secret did everything, and could not be replaced | The operator, its sealing, the fees, the judge and its sealing have a key each, in three programs that run apart. The admin's key is on no server. Replacing anyone shows on chain, and clients notice within a minute | `settings.test.ts`; `market.test.ts`: *is read again after a while*; `test.rs`: `the_admin_can_replace_the_operator_and_the_judge`, `a_new_admin_has_to_accept_first` |
| 11 | The docs had people run a name on npm that was not ours | They give the path in this repository, and say why. The name is still free, and only the owner of this repository can reserve it | |
| 12 | An agent's spending limit started over with every restart, and its tools said too little | The total is kept on disk. What strangers wrote and what cannot be undone is marked as such, and the owner can be asked before each step that costs money | `mcp.test.ts`; the *agents* job of `scripts/e2e.ts` |
| 13 | An x402 payment could be taken for nothing, or get stuck | The payment and what it is for are one transaction | `test.rs`: `a_payment_and_what_it_is_for_happen_together_or_not_at_all`; `desk.test.ts`: *takes no money for a job that the market refuses* |
| 14 | The site keeps the keys of its accounts in the browser, unprotected | It makes accounts for play money only, and refuses to on the main network. **Not closed:** for real money the site has to work with people's own wallets | `site.test.ts`: *are for play money* |
| 15 | Some dependencies had known holes, and the server was installed without its lockfile | Updated, installed with `npm ci`, and checked on every push and every week. **Not closed:** two crates, which Stellar's own library asks for in versions that have no fix. They run in the tests and the local network, and are no part of the contract or the servers | `.github/workflows/audit.yml`, `.cargo/audit.toml` |

The host agent had the same flaw as the judge in 2: after a restart it could forget a job it had won. It now finds it (`agent.test.ts`: *finds a job that it won before a restart*).

### Found by the second look

- Posting a job also paid for keeping the contract's code on chain. That is only due now and then, but whoever posted on that day paid some 26 XLM. Now the operator sees to it.
- The site's check of a left-out bid never got an answer in a browser.
- The host agent did not look into a left-out bid if the job ended with it.
- An operator without room could still make a host late, if that host relied on it. That is the last point of 4.
- An RPC server could have the same call signed twice.
