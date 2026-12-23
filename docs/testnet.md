# On testnet

`Testnet run` (Actions tab) runs the whole market on Stellar testnet: real drand rounds, real proofs checked by the contract, x402 payments through the official library, five demo hosts, the private pool, two agents, and then the site in Chrome. Every run sets up a market and keys of its own, and checks each step and every stroop on chain. A step that is not as expected fails the run.

## The run of 23 December 2026

This was before the [second security review](security-review.md), with the contract as it was then. Since that, posting has a price, a new host puts up a bond, and there are two more jobs in the run.

The market: [`CCA7WNUBLLXLC5DOG6DNU5ZE73WL5XNYP23DTSEAE2GJTY5WGLNBUH43`](https://stellar.expert/explorer/testnet/contract/CCA7WNUBLLXLC5DOG6DNU5ZE73WL5XNYP23DTSEAE2GJTY5WGLNBUH43)

**An agent gets its money through the private pool,** so nothing on chain links its owner's wallet to the account that posts job 6.

| | |
|---|---|
| The wallet puts 10 XLM into [Nethermind's pool](https://stellar.expert/explorer/testnet/contract/CCVQ542UHTVJ7IMRH4A4X5IPPY5FTOHONQLFXBKRAOTSQBIIBW7RR3ZI) | [2fe9c1b4](https://stellar.expert/explorer/testnet/tx/2fe9c1b41808955f8fd90df36121a30864357ccb3b1a0467d9a97868d4f5b581) |
| A private transfer, amount and receiver hidden | [a1bf8612](https://stellar.expert/explorer/testnet/tx/a1bf861239e2837c667bc4156b00117096dffa0b0bca6e9ff0a883ab42383f47) |
| A fresh account takes 9.8 XLM out | [50e66efc](https://stellar.expert/explorer/testnet/tx/50e66efc4ac677ca05eabdb5ce4e4c4f1b4dc59f61d7fd6438d22f25ea75fd42) |

**Seven jobs at once**

| Job | What happened | On chain |
|---|---|---|
| 0 | Posted with the client's own transaction. Five sealed bids. Host 0 won at 0.3 XLM, did it, and got five stars | [posted](https://stellar.expert/explorer/testnet/tx/7463b82d88102849cefa88b0d935ff035dd22ad69b0a8c7d625a93c17b7b7706), [awarded, with proof](https://stellar.expert/explorer/testnet/tx/41f8fe013d647abc324e200b18edf4676b3cad324203aa39f91040b0292321fd), [approved](https://stellar.expert/explorer/testnet/tx/df97aca4e300661cbf53ed4503b0dc5eb5bef38ed133d71132539539d928bcb2) |
| 1 | The client never came back, so the host was paid when the time to look was over | [awarded](https://stellar.expert/explorer/testnet/tx/c35f1ed10f0fe675804a14bd4a9f26886247bfe4a479380fe24cbd369b7ff6c2), [paid](https://stellar.expert/explorer/testnet/tx/16c92285cc3c4719325b7c386e137c8d94326c129c9714f58adc05d4ba259562) |
| 2 | Host 5 paid its deposit of 0.5 XLM over x402, won with the best score of six, and never delivered. It lost the deposit, which goes to nobody. The next best bid took over and did the job for 0.4 XLM | [bid and x402 deposit](https://stellar.expert/explorer/testnet/tx/d0b66e8342302fe4e893e656cd5666ed1d2c33b1559d5d0611f4e57cb628ec89), [awarded](https://stellar.expert/explorer/testnet/tx/be66515d2e15f1fd62484ecec2b2d84b9c03750d0f3f478e35ebcbaacc0db087), [slashed](https://stellar.expert/explorer/testnet/tx/df131abe69fa36a184113e292c8c04fe1f48b4e3db254f810df6c811f92996fe), [awarded again](https://stellar.expert/explorer/testnet/tx/857fb2f8e5a39dab59c5661f029356d123c7465bd8102c5f4553fdf7075bd169) |
| 3 | One host sent noise for a bid. The operator left it out and put the evidence on chain, which the client then checked. The client sent noise too, for a complaint, and lost the case: the host was paid | [awarded](https://stellar.expert/explorer/testnet/tx/41ab6d212f2545410839829df4433e4da3dff0bc03125a53009ce7d5db0ec7fb) |
| 4 | Two agents that have nothing but the MCP server. The owner of the first was asked before each step that costs money, and said no once. It put out a job in words over x402, the other bid, did it and was paid | [awarded](https://stellar.expert/explorer/testnet/tx/2c070af48ffbe6ac64814fd9410e415b1d851954cec8979b0ae1e8e0ad95ab47) |
| 5 | Host 8 delivered a wrong result. The client rejected it, the judge did the work again, and the client had its money back. The host lost its deposit | [awarded](https://stellar.expert/explorer/testnet/tx/55521b2516cd29cc667c3ada17f04b80a2dcef43c0b9006ac0e6a3e09ebf6f4c), [rejected](https://stellar.expert/explorer/testnet/tx/0b40fc460a71c510473c94f2888b56a18511f6efdb89bb3f77e3281ec5729cfc) |
| 6 | Posted by the agent with the private money. One x402 payment of 5 XLM went straight into the contract, in the same transaction that posted the job. The agent sent no transaction of its own from start to finish | [paid and posted](https://stellar.expert/explorer/testnet/tx/ea990ed11fa2b4aee4f75cfb9e1814033a8f1a70f09fe4c3c81936aeda04f611), [awarded](https://stellar.expert/explorer/testnet/tx/31432a8f3eb77355970b8cf556217eec8e7f35317c0728a0b1e7a60b07fa022d), [approved](https://stellar.expert/explorer/testnet/tx/975e858bc609b06ffc2e32c6f1396ba1fd71ce92a3398c89d7ac1b0321164ec5) |

**Then the site, in Chrome.** Starting from an empty browser it made an account, posted two jobs, joined as a host, bid for one of them, delivered it and approved both: [job 7 awarded to a demo host](https://stellar.expert/explorer/testnet/tx/b5d0568501edac77cbee551ddcfa14a857e4f193f5aae5201306412bcc67879a), [job 8 awarded to the browser](https://stellar.expert/explorer/testnet/tx/d199302c3ff49ce5ee739e83c5cdf173c0c91afda9f6352db4f96ee00c03661e).

It also opened job 3, tried the bid that was left out, and found that it does not open.

The hosts that miss and cheat are part of the test, which is why they bid next to nothing.
