# On testnet

`Testnet run` (Actions tab) runs the whole market on Stellar testnet: real drand rounds, real proofs checked by the contract, x402 payments through the official library, five demo hosts, the private pool, two agents, and then the site in Chrome. Every run sets up a market and keys of its own, and checks each step and every stroop on chain. A step that is not as expected fails the run.

## The run of 24 December 2026

The market: [`CC26GBLXVQIKCZNPZ62LLGV4L6UTEGWUEJFMHWZNYYI5L7T7KXFBRY6X`](https://stellar.expert/explorer/testnet/contract/CC26GBLXVQIKCZNPZ62LLGV4L6UTEGWUEJFMHWZNYYI5L7T7KXFBRY6X)

**An agent gets its money through the private pool,** so nothing on chain links its owner's wallet to the account that posts job 8.

| | |
|---|---|
| The wallet puts 10 XLM into [Nethermind's pool](https://stellar.expert/explorer/testnet/contract/CCVQ542UHTVJ7IMRH4A4X5IPPY5FTOHONQLFXBKRAOTSQBIIBW7RR3ZI) | [a2c21f64](https://stellar.expert/explorer/testnet/tx/a2c21f6424ae74a47020e05473334328aeaf8b9e102876d8ddf4652b826534ed) |
| A private transfer, amount and receiver hidden | [ec83373c](https://stellar.expert/explorer/testnet/tx/ec83373cb23cdee3e521190903338a921cb08b684abd36b7c9a9f7f403ac1775) |
| A fresh account takes 9.8 XLM out | [a4d2386f](https://stellar.expert/explorer/testnet/tx/a4d2386ff5ca2c915bc8433441edd50be766d44186050c50add303f2401a88e3) |

**Nine jobs at once**

| Job | What happened | On chain |
|---|---|---|
| 0 | Posted with the client's own transaction. Five sealed bids. Host 0 won at 0.3 XLM, did it, and got five stars | [posted](https://stellar.expert/explorer/testnet/tx/2592a7fc57e2b812019c635cdbcdd2ac8e5f7ec0fc96823e481a9c180330511d), [awarded, with proof](https://stellar.expert/explorer/testnet/tx/b5f8c71184d11d91043faac5c30286d49e3b6128663459a80f51885e34461380), [approved](https://stellar.expert/explorer/testnet/tx/e271e461c96a6535a886f42121f0fdca7edc21086027a9e9a1a54d546b2c7535) |
| 1 | This job was far more work than its summary said. The operator called it off before a host was stuck with it: the hosts had their deposits back, and the client its money but for the price of posting | [called off](https://stellar.expert/explorer/testnet/tx/75d7642694ee554f4b4665386ce2b51616328cfb65caffc8d83cec40bf55f126) |
| 2 | The operator had no room for this client's call, so the client sent the one it had signed for it by itself. Then it never came back, and the host was paid when the time to look was over | [awarded](https://stellar.expert/explorer/testnet/tx/439118174bbdef47e08c3689db8247cdd99e82643f26169bdbfeb0111b19694e), [paid](https://stellar.expert/explorer/testnet/tx/192d649c196cfbcc4f11c6a2b95fa9b72f06aec6913e27661a62cc868cd25b52) |
| 3 | Host 6 paid its deposit of 0.5 XLM over x402, won with the best score of six, and never delivered. It lost the deposit, which goes to nobody. The next best bid took over and did the job for 0.4 XLM | [bid and x402 deposit](https://stellar.expert/explorer/testnet/tx/bcdf12096580675e138631cfc228003611ee7c8a4ec660851f4808bce9b2e708), [awarded](https://stellar.expert/explorer/testnet/tx/a64625968e9aea6d9d4c018ce99ac821c8e3c2c8eab966570db17965a7fbd9b3), [slashed](https://stellar.expert/explorer/testnet/tx/a6a8869837c7c5c343edb3b940b47e91dcce6229b93533b1179577ba2932b7f3), [awarded again](https://stellar.expert/explorer/testnet/tx/8653992a65152e3716ab4ab3ee5f1b5784afec9b368b3d77a59ca6c5847f27d4) |
| 4 | One host sent noise for a bid. The operator left it out and put the evidence on chain, which the client then checked. The client sent noise too, for a complaint, and lost the case: the host was paid | [awarded](https://stellar.expert/explorer/testnet/tx/74c714fd63d7cc5fe63be16a8a2b28c4f57ab03ea393e3d0cbeb8cc8694f76d5) |
| 5 | Two agents that have nothing but the MCP server. The owner of the first was asked before each step that costs money, and said no once. It put out a job in words over x402, the other bid, did it and was paid | [awarded](https://stellar.expert/explorer/testnet/tx/c9cf86077e25a761463904797ec8d9b5ef9db7e1f5fda46fcc10158f880bff07) |
| 6 | Host 9 won, read the job and handed it back, which cost it half its deposit and a strike. It gave a reason, the judge accepted it, and the host had both back | [awarded](https://stellar.expert/explorer/testnet/tx/930bab5ebbf864a90abf514c180ce1c1f9abc875d82869b303501f9c26ef0ec0), [handed back](https://stellar.expert/explorer/testnet/tx/e83b437550cc3df0332724a00af8b477aed75099b63fc17e6588149e1f1a3cc5), [made good](https://stellar.expert/explorer/testnet/tx/00922fa7a65e771fa5530cb2d44d8cc04d22bd823a722771cf40a1c154f2dca2) |
| 7 | Host 7 delivered a wrong result. The client rejected it, the judge did the work again, and the client had its money back. The host lost its deposit | [awarded](https://stellar.expert/explorer/testnet/tx/14536ef06bac92f653944d9500aa20009d39e4fc75d6176e144d8fa4b377f536), [rejected](https://stellar.expert/explorer/testnet/tx/70b7b72bf446a641ff52a30c692c323d21361108694e35c5209aa3c8a0ff7730) |
| 8 | Posted by the agent with the private money. One x402 payment of 10 XLM went straight into the contract, in the same transaction that posted the job. The agent sent no transaction of its own from start to finish | [paid and posted](https://stellar.expert/explorer/testnet/tx/3bd35c249253184423ecf236bd81ecfb9f19c0fa87050db427e2b32b42250f64), [awarded](https://stellar.expert/explorer/testnet/tx/54776f732ac0c87ba338d2d6d81d3fe607888edd6be3d0e5012412d71b4ee639), [approved](https://stellar.expert/explorer/testnet/tx/0409a01b10aa331e07f239debab2b52da15d746b03b072bdd7139d3092d5edc3) |

**Then the site, in Chrome.** Starting from an empty browser it made an account, posted two jobs, joined as a host, bid for one of them, delivered it and approved both: [job 9 awarded to a demo host](https://stellar.expert/explorer/testnet/tx/e7ff82018102d1ab49dc7443186d063ca571fce99e5b54e9c001c3cab61fab9b), [job 10 awarded to the browser](https://stellar.expert/explorer/testnet/tx/2e22b7c841a574df8ccd2b5cdf0db2f113e5197e75a7d6c977fff272d9835008).

It also opened job 4, tried the bid that was left out, and found that it does not open.

The first run after the [second security review](security-review.md), with everything that changed in it.

The hosts that miss and cheat are part of the test, which is why they bid next to nothing.
