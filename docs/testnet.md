# On testnet

`Testnet run` (Actions tab) runs the whole market on Stellar testnet: real drand rounds, real proofs checked by the contract, five hosts, and an agent that rents from them. Every run sets up a market and keys of its own, and checks each step on chain. A step that is not as expected fails the run.

## The run of 23 December 2026, with a private wallet

The market: [`CDT7SNOKUVBFPYQN2SWZGOYM4J2UEE52ZVMIEDDBDE22JN4JGNKPUWT4`](https://stellar.expert/explorer/testnet/contract/CDT7SNOKUVBFPYQN2SWZGOYM4J2UEE52ZVMIEDDBDE22JN4JGNKPUWT4)
The agent's payment channel: [`CC6D556G6L3GU2OG2FFMY3Y3JNZSLXXQXS4US5V6SQDI4GUTKVUQO2JS`](https://stellar.expert/explorer/testnet/contract/CC6D556G6L3GU2OG2FFMY3Y3JNZSLXXQXS4US5V6SQDI4GUTKVUQO2JS)

**The agent's money goes through the private pool first**, so nothing on chain links its wallet to the account that rents.

| | |
|---|---|
| The wallet puts 10 XLM into [Nethermind's pool](https://stellar.expert/explorer/testnet/contract/CCVQ542UHTVJ7IMRH4A4X5IPPY5FTOHONQLFXBKRAOTSQBIIBW7RR3ZI) | [f422fdcb](https://stellar.expert/explorer/testnet/tx/f422fdcbd6f5b5fa7aea3d592b78865f90acea49ccc5f1af41c0377fe1be8beb) |
| A private transfer, amount and recipient hidden | [7a4c6886](https://stellar.expert/explorer/testnet/tx/7a4c6886e3581e7d172dd16a860114d481a1508aa734210afb3bc81a3841ebf9) |
| A fresh account takes 9.8 XLM out | [1c0d1774](https://stellar.expert/explorer/testnet/tx/1c0d177498229d32ed8d3857c6fbbdccad451e2fd1f16e257a15783e18d15c93) |
| It opens the payment channel with 8 XLM | [d45bac8b](https://stellar.expert/explorer/testnet/tx/d45bac8bb07ecc6f2cd86658852f09ee82920fd166c5ebe4c9fb6a21c76b4285) |

**The auctions**

| Auction | What happened | Opened | Awarded, with proof | Host paid |
|---|---|---|---|---|
| 0 | Seven bids. One could not be opened and was left out, with evidence. The lowest won and never showed up: the agent paid nothing, and the host [lost 5 XLM of its bond](https://stellar.expert/explorer/testnet/tx/d39902d8153410cea60aaca471c5ac9c59f10805a487523b3e836ca878d55bb9) | [997830a8](https://stellar.expert/explorer/testnet/tx/997830a8e5fb54b6a6afa513765acfa19339f4e906188df5bc66f9b09046eca1) | [c127bc42](https://stellar.expert/explorer/testnet/tx/c127bc42cc93db16176e179c5ebe65815f97f3bff7522c5b366d33e07b417a88) | |
| 1 | Five bids, 0.004 to 0.009 XLM. The lowest won and was paid 0.005, the runner-up's price. Counted the primes below 30 million in 1 second | [55454e61](https://stellar.expert/explorer/testnet/tx/55454e61a49da219d2c7d91f421f065ab19b3a891f6f4ac406257973bcda341f) | [c1165f75](https://stellar.expert/explorer/testnet/tx/c1165f75ef2f81464a8e135f193cfd4007e53eeda3a58f6f3695bc38f795b0f6) | [bcaa6db5](https://stellar.expert/explorer/testnet/tx/bcaa6db5e4dca0ca46cd8d753e347de4ada9896b9f270475f50cbafedf3f5f9a) |
| 2 | A job far too long for its budget of 0.015 XLM. Stopped after 3 paid seconds | [7d9c0868](https://stellar.expert/explorer/testnet/tx/7d9c08683053905a97ccba3360a26c3c9b9f89f8d7858735d85278998746b930) | [8a4e8891](https://stellar.expert/explorer/testnet/tx/8a4e8891e92c3693d2fe3cf367803f07a6fa507cae0d14da85ddb261c08d5b86) | [c1331821](https://stellar.expert/explorer/testnet/tx/c133182172b969e41871adaf08d20bd06dd2d29b89fc968a95e331fb52cdf7b1) |
| 3 | A top price below what any host works for. Nobody bid | [669e1fc9](https://stellar.expert/explorer/testnet/tx/669e1fc918178bf29fb9208016a042f9f51a0945a355029f71b74829cb6d7751) | [5b2a3a10](https://stellar.expert/explorer/testnet/tx/5b2a3a10b17efc259b90565b5beb1f880113c7201002e1368f44cebb0b546af2) | |
| 4 | Rented by an MCP client with the `rent_compute` tool. 2 seconds | [be6d7d74](https://stellar.expert/explorer/testnet/tx/be6d7d74212c72c52ad462b3b4e71d9ac00701be616f1781a03549107b0bd492) | [ff24bb72](https://stellar.expert/explorer/testnet/tx/ff24bb72de73dedc5d746e4a7512abaf9b4beb0f0ad00898f22c4de796829fa2) | [2032414f](https://stellar.expert/explorer/testnet/tx/2032414f8f373a2ac329b1bbd56cf9a936316242f8855ded7764996a82400489) |

**The end:** the relay [closes the channel](https://stellar.expert/explorer/testnet/tx/a638e13bd4bb4970cb016f7368019117d695afd5ac796e5fabdf7e6219e2e9c2) at 0.03 XLM, the rest goes back to the agent's account, and it [anchors the receipts](https://stellar.expert/explorer/testnet/tx/fac101b64492657d5f9a943f145924856b695262d17e99053a7a55809336b848). The audit then checks all three against their auctions.

The latest run, also with a private wallet, is at [`CD7B6Q2HW7ZN2OYV7HY7KEIEZWZKGEPP3W34X5BXJ3WOIKWPS6GCEP4C`](https://stellar.expert/explorer/testnet/contract/CD7B6Q2HW7ZN2OYV7HY7KEIEZWZKGEPP3W34X5BXJ3WOIKWPS6GCEP4C). Three different hosts won there, one of them a job for a small language model, and then a test rented through the site in Chrome, starting with no wallet, with the channel [`CBMTBBV5MHSTLN5UQDA6PLVCOYE3K6ARQI4JBK6RCCP5XITK5CXFNEXO`](https://stellar.expert/explorer/testnet/contract/CBMTBBV5MHSTLN5UQDA6PLVCOYE3K6ARQI4JBK6RCCP5XITK5CXFNEXO).

An earlier run, funded without the pool, is at [`CB2LYIWPVNEZ2PDU2A6ZVJRNEET4QZYYRWNSJTNXYGPU54E2DAY3ESJT`](https://stellar.expert/explorer/testnet/contract/CB2LYIWPVNEZ2PDU2A6ZVJRNEET4QZYYRWNSJTNXYGPU54E2DAY3ESJT).

## What it costs

An award is the heaviest call: the contract does the curve arithmetic for a Groth16 proof with 15 public inputs. With eight bids it takes about 51 million instructions, of the 400 million that one transaction may use. Making the proof takes the relay about a second.
