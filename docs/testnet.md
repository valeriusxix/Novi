# On testnet

`Testnet run` (Actions tab) runs the whole market on Stellar testnet: real drand rounds, real proofs checked by the contract, x402 payments through the official library, five demo hosts, the private pool, two agents, and then the site in Chrome. Every run sets up a market and keys of its own, and checks each step and every stroop on chain. A step that is not as expected fails the run.

## The run of 23 December 2026

The market: [`CB4KRHQFXSBDMSRSADKOUZDJPNR6S5PKTMC6MFEXK5FT7G4Q7GN3YJJD`](https://stellar.expert/explorer/testnet/contract/CB4KRHQFXSBDMSRSADKOUZDJPNR6S5PKTMC6MFEXK5FT7G4Q7GN3YJJD)

**An agent gets its money through the private pool,** so nothing on chain links its owner's wallet to the account that posts job 5.

| | |
|---|---|
| The wallet puts 10 XLM into [Nethermind's pool](https://stellar.expert/explorer/testnet/contract/CCVQ542UHTVJ7IMRH4A4X5IPPY5FTOHONQLFXBKRAOTSQBIIBW7RR3ZI) | [14deff15](https://stellar.expert/explorer/testnet/tx/14deff15e0beb0633a6e7af5edb283de933a84057c97004e8016c4bcf3e7f9a9) |
| A private transfer, amount and receiver hidden | [25c84366](https://stellar.expert/explorer/testnet/tx/25c84366fd254de5ffe2a1d1e9bfc44bc3189e2f6b6fb87ac907ac1113356ff1) |
| A fresh account takes 9.8 XLM out | [6f151f33](https://stellar.expert/explorer/testnet/tx/6f151f330df8316d053aed2267e2865c9d8f495f5a69e5e14f21238c21ef5e5f) |

**Six jobs at once**

| Job | What happened | On chain |
|---|---|---|
| 0 | Posted with the client's own transaction. Five sealed bids. Host 0 won at 0.3 XLM, did it, and got five stars | [posted](https://stellar.expert/explorer/testnet/tx/4aab9940fee5d73e627d9374075be2609fd6f34b1f7c30ee157290d324ce0702), [awarded, with proof](https://stellar.expert/explorer/testnet/tx/896f3c76e0fdc45f757de10cc1e03b24a09f7ef94f1a35058e888a15dbddfcb3), [approved](https://stellar.expert/explorer/testnet/tx/327b11cbc3044965133859fd2cbabd62454eec478e69cac5c14cd6934f2fb034) |
| 1 | The client never came back, so the host was paid when the time to look was over | [awarded](https://stellar.expert/explorer/testnet/tx/3e815164079cd20e32c8ff7e3d3609cac61c7baf7e2fc7821275e73d17a6564c), [paid](https://stellar.expert/explorer/testnet/tx/30726de0fd9e382773838c1881ca21a6f58538e2746dc9efe3247418d62f5de2) |
| 2 | Host 5 paid its deposit of 0.5 XLM over x402, won with the best score of six, and never delivered. It lost the deposit: half went to the client, half is gone for good. The next best bid took over and did the job for 0.4 XLM | [x402 deposit](https://stellar.expert/explorer/testnet/tx/494e5602c9c2279f7a901db12448bbe3763d013d89f53591d40e03201e5513d6), [bid](https://stellar.expert/explorer/testnet/tx/06e60602be9e578ba9445b6ed9ce0036db21afbb2f5bc85de351b7abe2fcd070), [awarded](https://stellar.expert/explorer/testnet/tx/8919498cc2bb1ed9f821b5a785e7c2fb2ab80432f84a36b42578d45959faac78), [slashed](https://stellar.expert/explorer/testnet/tx/01da15e8815de1ca5677ae21702fce7b7491092ef80d15054d27000fecbf7227), [awarded again](https://stellar.expert/explorer/testnet/tx/67ef8a55e4fd0df96dcb68a4ad8724c5199ed2f4343cdac83340ddec8d386702) |
| 3 | Host 6 delivered a wrong result. The client rejected it, the judge did the work again, and the client had its money back and half of the host's deposit | [awarded](https://stellar.expert/explorer/testnet/tx/beb685b3a44f95d35f51ccbe5c5b141833ffaa7ba81036fb2229f7d792608743), [rejected](https://stellar.expert/explorer/testnet/tx/45921210fc1865caee459fbd200d5faad6e9fd27634b6c1e01cee9cf8a6ffdc6) |
| 4 | Two agents that have nothing but the MCP server. One put out a job in words over x402, the other bid, did it and was paid | [awarded](https://stellar.expert/explorer/testnet/tx/46e853990faed2e2277ba968040cfd94854cd1c98a3cf45a729c4d7cd96c50f9) |
| 5 | Posted by the agent with the private money. One x402 payment of 5 XLM went straight into the contract. The agent sent no transaction of its own from start to finish | [x402 payment](https://stellar.expert/explorer/testnet/tx/041ff396373cb1a35d4a1465ac7adeb1304d939055c647fa405f1898b66506bc), [posted](https://stellar.expert/explorer/testnet/tx/41f8fe23c7f71ed9b4fa69ed375229ce5a9933513147b48b57ea16f6d26f0d14), [awarded](https://stellar.expert/explorer/testnet/tx/518dedbcf1d416f4902a85c47edf24ccf9c2216490aea264c0ee3e495b2d60eb), [approved](https://stellar.expert/explorer/testnet/tx/dfcd820c6f6685266d9e1e5bab984d0e21e841f73a0073846bb81611c010a0d2) |

**Then the site, in Chrome.** Starting from an empty browser it made an account, posted two jobs, joined as a host, bid for one of them, delivered it and approved both: [job 6 awarded to a demo host](https://stellar.expert/explorer/testnet/tx/3d3fdd1c1f57ecc5d40b62240766597c36b5b4bdaee90f141a43da0598d393a0), [job 7 awarded to the browser](https://stellar.expert/explorer/testnet/tx/c072ba2aa7b59acbd1462a2ab217f931a85ff3841f7a4e8fd9968596b5d179fd)

The hosts that miss and cheat are part of the test, which is why they bid next to nothing.
