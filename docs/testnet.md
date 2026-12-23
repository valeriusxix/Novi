# On testnet

`Testnet run` (Actions tab) runs the whole market on Stellar testnet: real drand rounds, real proofs checked by the contract, x402 payments through the official library, five demo hosts, the private pool, two agents, and then the site in Chrome. Every run sets up a market and keys of its own, and checks each step and every stroop on chain. A step that is not as expected fails the run.

## The run of 23 December 2026

The market: [`CBNEWGLQTZCQAD5GXTRXPHGXZQPRR3TKUVS7GM7YS5WIZ5DMVHLGQHTX`](https://stellar.expert/explorer/testnet/contract/CBNEWGLQTZCQAD5GXTRXPHGXZQPRR3TKUVS7GM7YS5WIZ5DMVHLGQHTX)

**An agent gets its money through the private pool,** so nothing on chain links its owner's wallet to the account that posts job 5.

| | |
|---|---|
| The wallet puts 10 XLM into [Nethermind's pool](https://stellar.expert/explorer/testnet/contract/CCVQ542UHTVJ7IMRH4A4X5IPPY5FTOHONQLFXBKRAOTSQBIIBW7RR3ZI) | [e349b976](https://stellar.expert/explorer/testnet/tx/e349b9763cc8602311fcce2078e5a7394b9c985d76d3af57fca88fe51267fca5) |
| A private transfer, amount and receiver hidden | [01c45176](https://stellar.expert/explorer/testnet/tx/01c451765b4cfebda33088ca399d9e5704e27a17bd25d89302fd362a0e60c576) |
| A fresh account takes 9.8 XLM out | [38d530c3](https://stellar.expert/explorer/testnet/tx/38d530c32f90d4532d3482fd61f41993005e9763ce8b7a43283c45168de4e998) |

**Six jobs at once**

| Job | What happened | On chain |
|---|---|---|
| 0 | Posted with the client's own transaction. Five sealed bids. Host 0 won at 0.3 XLM, did it, and got five stars | [posted](https://stellar.expert/explorer/testnet/tx/c3d7b38d02aad81724cc4c8d632762b21b5eb9e7ef2f5b5c590fb98763149761), [awarded, with proof](https://stellar.expert/explorer/testnet/tx/e39ffdabe098e5aaecfbeef60b344df9b45b0db216d7242d3caad0c8e6e7c8a3), [approved](https://stellar.expert/explorer/testnet/tx/00e0ac424256c9649c6d862dba86a158470d8b3e0c5a30ed8cbdde25e6db6e54) |
| 1 | The client never came back, so the host was paid when the time to look was over | [awarded](https://stellar.expert/explorer/testnet/tx/59f55ba5a96d1891a77aae6e47a1bfbb473da46bf797700634c5ee8857de7835), [paid](https://stellar.expert/explorer/testnet/tx/43fd7c24f460c092eb9e0783abfb3c8e1ba46f82746253226b9e218263c427d6) |
| 2 | Host 5 paid its deposit of 0.5 XLM over x402, won with the best score of six, and never delivered. It lost the deposit: half went to the client, half is gone for good. The next best bid took over and did the job for 0.4 XLM | [x402 deposit](https://stellar.expert/explorer/testnet/tx/705a9b7725d0d2790b9041e6b5e7e075647804126afe9be64fe9daf70e22c4cd), [bid](https://stellar.expert/explorer/testnet/tx/62ac2f687e5ff85e462ea17af077cd683d618ef19a8449886bc15c00c6dfb105), [awarded](https://stellar.expert/explorer/testnet/tx/2e2493fa4bbe93278e11659f6834c0a3efcef339bd505ab47260165a067a0151), [slashed](https://stellar.expert/explorer/testnet/tx/4754c5bc7e73aed6f029401a9a0e30fab7053ad0303ceab7f5e847369aac3186), [awarded again](https://stellar.expert/explorer/testnet/tx/d452182cd29e8ad941d1ade58992dbc4b9fa51d454ca34704d6ba83997abed4f) |
| 3 | Host 7 delivered a wrong result. The client rejected it, the judge did the work again, and the client had its money back and half of the host's deposit | [awarded](https://stellar.expert/explorer/testnet/tx/64d96f74f3ea9f7d73108e616d81f6ca49e8ef1ea93fb71676ff490e54aeb9ff), [rejected](https://stellar.expert/explorer/testnet/tx/33d3ebca5437a8ea8235f2c37110f19fa669cd305f27ead0dfea71342bdfdfac) |
| 4 | Two agents that have nothing but the MCP server. One put out a job in words over x402, the other bid, did it and was paid | [awarded](https://stellar.expert/explorer/testnet/tx/3530b2d21b8d479e9e010643f0ef02f3ebf5b48736e679620e804bd5d35e8e96) |
| 5 | Posted by the agent with the private money. One x402 payment of 5 XLM went straight into the contract. The agent sent no transaction of its own from start to finish | [x402 payment](https://stellar.expert/explorer/testnet/tx/07906259e6dd511c00618ee0736c233754edaf095977137e91e01a4e10b130af), [posted](https://stellar.expert/explorer/testnet/tx/5bc5caafea6ac6e593a3b16d64e55b43fa42a6f1d31385d55f97a3eeb5781d83), [awarded](https://stellar.expert/explorer/testnet/tx/fd90361cdc628c4d5069c3c9e9617350a3ce3c56ba6646bf6d7e0e459e87fe27), [approved](https://stellar.expert/explorer/testnet/tx/238bf772116f9802cdf08d86a69e7700f58323e64c97fd7249a30e6008c40679) |

**Then the site, in Chrome.** Starting from an empty browser it made an account, posted two jobs, joined as a host, bid for one of them, delivered it and approved both: [job 6 awarded to a demo host](https://stellar.expert/explorer/testnet/tx/02b5febfe05f83ec0d3f21f96a0d2c09389cdf24373aecc1bb5e5c449ce38e5d), [job 7 awarded to the browser](https://stellar.expert/explorer/testnet/tx/9d023d5c34b2aa269d54c23b6d199be5905e2bbada19a6cfd6d2ccc35e31a132).

The hosts that miss and cheat are part of the test, which is why they bid next to nothing.
