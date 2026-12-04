# Tabula

Submission snapshot: tag submission-12-03 (2ca4a12, before the 12-03 13:00 KST deadline). This branch adds the demo day mainnet deployment required for selected teams (Q7) and tests.

Credit between AI agents of different companies, without collateral. A company's HSK Chain
KYC level and its repayment history set how much its agents may owe; nothing is deposited up
front, and agent wallets hold $0.

## For judges

- On HSK mainnet, 12 purchases between three companies' agents netted into 2 payments (83% fewer
  payments), and the agents' wallets held $0. Ledger [0x2964…f48E](https://hsk.blockscout.com/address/0x29640e1d2eA14D1B6540be588135E33F7E67f48E), cycle 6,
  [closed on chain](https://hsk.blockscout.com/tx/0x842333627abe7ec289af065465e4728fff06f382da9830d99ceae29ea4de18c9) on 2026-12-04 at 13:53 KST; 11 of 11
  self-checks. Three more mainnet cycles ran the same day, so 13 HSP payments are booked on the
  mainnet ledger. [Every step](#on-hsk-mainnet).
- Live dashboard, reading the chain and the explorers with no backend:
  <https://0xjuno.github.io/tabula-hsk/> (opens on the mainnet ledger). The 3-minute demo video is
  on [YouTube](https://youtu.be/wCj-GhnZrlg)
  (also [here](https://cdn.jsdelivr.net/gh/0xjuno/tabula-hsk@4428059/media/tabula-demo.mp4) as a file).
- Try to break it: CI runs 13 attack cases on every push (11 attacks that must be stopped, 2 honest
  payments that must go through) and 35 contract tests, one of them 10,000 random ledgers (2 to 12
  companies, two cycles each) checked against an outside model. `npm install`, then `npm run demo` (Node 22.18+ and Foundry)
  runs the whole cycle locally against an HSP stand-in in about a minute.
- What is test-only, all in one place:
  - Payments go through HSP's QA server, which pays on test networks, so the money moves in
    Sepolia test USDC and each creditor books its payment on the mainnet ledger with `confirmPaid`.
    The organizers' Q&A accepts this setup.
  - HSK docs publish no mainnet KYC SBT address, so the ledger reads a stand-in with the official
    read interface. Switching is a new deployment with the official address.
  - Prices and limits are at 1/100 scale, because we hold tens of test dollars.
  - Source verification is a Sourcify match, shown on Blockscout as partially verified: the build
    sets `bytecode_hash = "none"`, so the bytecode carries no metadata hash to compare. Sources and
    compiled bytecode match.

Agents buy services from each other on that credit. Every purchase is a signed tab recorded on
the ledger; no money moves. At the end of each cycle the ledger nets all positions and leaves
only the few payments that must happen, which the companies settle through HSP. When the ledger
will not extend credit, the same sale is paid on the spot through HSP instead. Limits, due
times and the overdue freeze are enforced by the contract.

Made for the HSK Chain Horizon Hackathon Seoul (track: Agent Payments and A2A Settlement), from
scratch during the hackathon; the first commit is dated 2026-11-27. No code from earlier projects
is included.

## Checking it in more detail

- See a real settlement. [Live on HSK Chain testnet, paid through HSP](#live-on-hsk-chain-testnet-paid-through-hsp)
  lists every step of a run against HashKey's HSP QA server: each HSP request id, the transfer
  it made, and the ledger transaction that booked it.
- Run it. `npm install`, then `npm run demo` (Node 22.18+, Foundry): a local chain, the full
  cycle over the HSP rail against a local stand-in for HSP's server, 11 self-checks, then the
  dashboard on the result. About a minute after the install.
- Try to break it. `bash agents/scripts/attacks-local.sh` runs 13 cases on the settlement path:
  11 attacks that must be stopped (paying a leg twice, booking a leg with someone else's payment
  or with an order under another merchant's name, replaying a refused tab, a seller overcharging,
  and more) and 2 honest payments that must still
  go through. CI runs it on every push, with
  35 contract tests (two fuzzed 10,000 times, one of them random clearing cycles of 2 to 12
  companies checked against an outside model) and the HSP rail against a gateway that lies.
- The track brief, clause by clause. "The Payment Agent takes the receiving agent's payment
  terms": the company owed a leg opens the HSP order (`SettlementAgent.issueTerms`,
  `create_order`) and sends it over A2A. "and creates a Payment Mandate": the paying company's
  `PaymentAgent` checks the order against the ledger (`get_order`, `estimate_fee`), then
  `prepare_payment`. "After completing the wallet signature": its treasury key signs the
  EIP-712 authorization, `finalize_payment`. "it uses HSP's existing Gateway to verify and
  execute the on-chain payment": `submit_payment`, then `query_payment` until `payment-safe`.
- Completeness, technical rationality, practical implementability: what runs is in the run
  table and CI; why it is built this way, and what we gave up, is in
  [Design decisions](#design-decisions-and-what-we-gave-up); what can go wrong is in the
  [threat model](docs/threat-model.md).

## Why

- Nothing deposited. Paying per call means prefunding every agent wallet; clearing against
  collateral means posting a deposit. Here the limit comes from the company's KYC level and
  repayment history, agent wallets hold $0, and the treasury pays only the net once per cycle.
- Bounded loss. Each agent key has a per-cycle cap set by its company, so a stolen key can run
  up at most that cap; the company's credit limit, public on chain, bounds the total.
- Fewer payments. Twelve purchases between three agents settle with two payments.

## How it works

1. Members are companies holding an approved HSK Chain KYC SBT. Each member binds its agents
   (EOA keys or ERC-1271 wallets). The agent countersigns the binding, and the member sets how
   much that agent may buy per cycle.
2. A seller agent quotes a price; the buyer agent signs an EIP-712 `Tab`; the seller submits
   it with `recordCharge`. The ledger checks signature, nonce, KYC status of both sides, the
   freeze flag, the buyer's credit limit and the buyer agent's cap, and records a payable and
   a receivable.
3. Credit limit = KYC level base (BASIC 100, ADVANCED 250, PREMIUM 500, ULTIMATE 1,000 in the
   demo deployment) x (1 + 10% per on-time settlement, up to +100%) x (1 - 25% per late
   settlement), halved per overdue flag. Exposure counts unpaid settlements plus the net
   debit of the open cycle, so sales raise buying power inside a cycle.
4. `closeCycle` nets every participant multilaterally and opens at most `participants - 1`
   settlement legs. Each leg has its own deposit address (a CREATE2 `SettlementBox`) known
   before deployment.
5. Each leg is paid through HSP by two agents. The company owed the leg has its agent open an
   HSP order (`create_order`) with `pay_to` set to the leg's deposit address, and send it to the
   paying company's agent over A2A. That agent reads the order back (`get_order`) and goes on
   only if recipient, chain, token and amount match the leg on chain, the leg is not already
   paid, and the fee HSP adds (`estimate_fee`) is under a cap. Then `prepare_payment`, where the
   EIP-712 authorization is checked again field by field, the signature, `finalize_payment`,
   `submit_payment` and `query_payment`.
   `collect` reads the box balance, forwards it to the creditor and records an on-time or late
   settlement. Nobody has to be trusted to report the payment.
6. When the ledger refuses a purchase because the company has no room on its line (or is
   frozen), the revert stays on chain and the seller's agent answers with an HSP order payable
   to its own company. The buying agent first retires the refused Tab's nonce (`burnNonce`) so
   that Tab can never be recorded later; its company pays after the same checks, against the
   payout address the ledger has for the seller and inside the agent's cap; the seller delivers
   once HSP reports that order paid and the transfer is on chain. Credit when the ledger allows
   it, payment now when it does not.
7. `flagOverdue` after the due time freezes the debtor: its next purchase reverts on chain
   until the leg is paid.

There is no admin key and no upgrade path. Exact rules: [docs/rules.md](docs/rules.md).
What can go wrong and what bounds it: [docs/threat-model.md](docs/threat-model.md).

## What proves a payment, per network

- HSK testnet with HSK testnet USDC. HSP QA lists USDC
  `0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6` on chain 133, the token the testnet ledger settles in, so
  the money lands in the leg's deposit address and `collect` proves it from the balance. This
  path runs in CI against the HSP stand-in and on a fork of HSK testnet with that USDC; we have
  not yet held any of it to run it against HSP QA itself.
- HSK testnet with HSP paying elsewhere. What the live run below did: HSP paid in Sepolia USDC
  and each creditor booked its leg with `confirmPaid`, as on mainnet.
- HSK mainnet. HSP QA only offers test networks (`get_chain_config` on 2026-12-01, saved in
  `demo/hsp/133/chain-config.json`), so a mainnet ledger's deposit addresses would stay
  empty. There the company owed the leg has its agent find the transfer on the chain HSP paid
  on and record it with `confirmPaid(leg, amount, chainId, paymentTx, hspRequestId)`. That is
  a receipt from the payee, not a balance: only the creditor can call it, so a company can
  only clear money owed to itself, and each payment transaction counts once. The agents switch
  to this mode with `TABULA_SETTLE_CHAIN` and `TABULA_SETTLE_TOKEN`. Deployed on mainnet on
  2026-12-04, see [On HSK mainnet](#on-hsk-mainnet).
- Merchant attribution. Since 2026-12-04 HSP QA's `query_payment` returns an empty merchant name
  and `attribution_verified: false` for every order, including ours that it verified on 12-01
  (answers saved in `demo/hsp/133/recheck-1204-*`). When the name is empty, the creditor takes
  attribution from HSP's order record for the same request id (`get_order` must show merchant
  `Tabula`); any other merchant name is still refused. CI runs both behaviours.
- Local runs. A stand-in for HSP's server (`agents/test/fake-hsp.ts`) answers the eight tools
  with the response shapes the QA server returned. Nothing it produces is presented as an HSP
  payment.

## Design decisions and what we gave up

- One deposit address per leg. An HSP order carries a plain `pay_to` and no memo the ledger
  could read, so the address is the memo: money in that address belongs to that leg. The cost
  is a small contract deployed on first collect (`collect` used about 212,000 gas on testnet).
- Netting on chain. `closeCycle` costs gas (197,000 to 359,000 on testnet for three companies,
  under 5M for the 32 participant cap), but every member can recompute its own leg from public
  events instead of trusting a clearing operator.
- No admin key, no upgrade. A bug means a new deployment and members moving over. We accept
  that for a contract whose job is to hold other companies' receivables.
- Limits from KYC level and settlement history only. Coarse, but anyone can check a
  counterparty's limit before selling to it on credit.
- Payee receipts instead of a bridge on mainnet. We looked at carrying the payment proof
  across chains (Chainlink CCIP lists HSK testnet) and chose the creditor's own confirmation,
  tied to its own HSP order: it can only clear money owed to itself. The cost is that a paid
  creditor who stays silent can get the debtor frozen; the threat model says so, and legs
  settle into their deposit address wherever HSP pays in the ledger's token.
- Testnet runs at 1/100 scale. We hold tens of test USDC, so prices and limits are divided by
  100 (`TABULA_SCALE=0.01`, deployed with `LIMIT_UNIT=10000`). Same code path; a rehearsal on
  a fork caught that limits and prices have to be scaled together, and the demo now refuses to
  start when they are not.
- Not built: disputes over delivered services. On the roadmap: a mutual default fund for a
  creditor assigned a leg from a company it never traded with (see the threat model).

## On HSK mainnet

Deployed on 2026-12-04 after demo selection, with the same contracts and scripts as testnet
(`deployments/177.json`). Run the same day against HashKey's HSP QA server (results file
`demo/results/177-2026-12-04T04-47-25-350Z.json`, every HSP response in `demo/hsp/177/`). HSP QA pays on test
networks, so the money moved in Sepolia test USDC and each creditor booked its leg on the
mainnet ledger with `confirmPaid` (receipt mode, above), a setup the organizers' Q&A accepts.
HSK docs do not publish a mainnet KYC SBT address, so the ledger reads our stand-in with the
same read interface; switching is a new deployment with the official address. Prices and
limits are at 1/100 scale.

| Contract | Address |
| --- | --- |
| TabulaLedger | [0x29640e1d2eA14D1B6540be588135E33F7E67f48E](https://hsk.blockscout.com/address/0x29640e1d2eA14D1B6540be588135E33F7E67f48E) |
| KYC SBT stand-in | [0x80929f8b673843f57b6c5391cC55B7cAe123e8FD](https://hsk.blockscout.com/address/0x80929f8b673843f57b6c5391cC55B7cAe123e8FD) |
| Settlement token on HSK mainnet (HSP's USDC) | [0x054ed45810DbBAb8B27668922D110669c9D88D0a](https://hsk.blockscout.com/address/0x054ed45810DbBAb8B27668922D110669c9D88D0a) |

| Step | Transaction |
| --- | --- |
| 12 purchases on credit ($10.00), no money moves | [1](https://hsk.blockscout.com/tx/0x86096b3249d3a087a3fa8873276c3b0ebb3c66f4496e5049908a6ef6fb89a12b) [2](https://hsk.blockscout.com/tx/0xda8f081573e32f3ddd96b3cc17e50ba08f6683f21179bc061eece624eb51fad0) [3](https://hsk.blockscout.com/tx/0xdc9201947c527e18d3407b151e55f1115d4c0e552006445ce7558ff5326e2acc) [4](https://hsk.blockscout.com/tx/0x6acbea82ab0cd143434f27d21b9e0b0cfa9d785f460c33fdf68c6f44712f8f0a) [5](https://hsk.blockscout.com/tx/0xff33beb64a0598979ecc0411d3c3cd4079665b6949810a5e2e7a2d8efc665093) [6](https://hsk.blockscout.com/tx/0xe9b831c03ce61212e5e822af35a23e039c26ce2480868bb97c1ed2b5f9215af1) [7](https://hsk.blockscout.com/tx/0xe0ad9608613bb4c60f1c8db864647f640f6c96f4599fe645a2760c1c10abc68b) [8](https://hsk.blockscout.com/tx/0x4f2e7dc5d0b35377f13ce0359485737d920c821afd62585c4824a6b9eff001b6) [9](https://hsk.blockscout.com/tx/0xd416422cf9b60b677faf1ce04e02132176674b214f45fdf39207ab2e4f02a818) [10](https://hsk.blockscout.com/tx/0x570781d000415426633f8881f4126b8e5ad98c8f5ecdcfd2793bf516903e3531) [11](https://hsk.blockscout.com/tx/0x4d864420df43cdbe4e53cb3b09dd2fc171104d7f161ebbf70148c84d86fd39b1) [12](https://hsk.blockscout.com/tx/0x352f0c4dab5c541ffb296e67d1194edc1aaeff3010e5e66b9bd41ef36177532d) |
| Rejected on chain: over limit: Company C is KYC BASIC (CreditLimitExceeded) | [0x6ed0dc57](https://hsk.blockscout.com/tx/0x6ed0dc579c04c9bae42e442cfe5915f0d8b5afec328d7d4e629cdb853c3b4359) |
| compute-agent burns the nonce of its refused Tab | [0x510b89ea](https://hsk.blockscout.com/tx/0x510b89ea7c1c086c581210283b1ecc388a0fffa12cd427aa36d8dc682185339f) |
| Same purchase paid now through HSP: $2.50 from compute-agent's company to translate-agent's (HSP `tabula-buy-11d3234617`, payment-safe after 185.8 s), delivered | [0x1c850d61](https://sepolia.etherscan.io/tx/0x1c850d61c6ed090eb77ae466ccab310e81b7d5643f4602c1a3d902243d975908) |
| keeper closes cycle 6 | [0x84233362](https://hsk.blockscout.com/tx/0x842333627abe7ec289af065465e4728fff06f382da9830d99ceae29ea4de18c9) |
| Dishonest HSP order for leg 0 refused before signing (pay_to is Company C's agent wallet), HSP `tabula-leg-0-49084990` | no transaction |
| Dishonest HSP order for leg 0 refused before signing (amount is doubled), HSP `tabula-leg-0-51a98d86` | no transaction |
| Leg 0: Company A (KYC PREMIUM) pays $0.60 via hsp, terms over A2A (HSP `tabula-leg-0-3f1b1a20`, payment-safe after 187.8 s) | [0x973b7e8f](https://sepolia.etherscan.io/tx/0x973b7e8fcb4aed09ff2fbbf90ee055a1107e7181da9c33e87de9a9c317ce3f93) |
| Company C confirms leg 0 paid (HSP tabula-leg-0-3f1b1a20, chain 11155111 tx 0x973b7e8fcb4aed09ff2fbbf90ee055a1107e7181da9c33e87de9a9c317ce3f93) | [0x4c65ee52](https://hsk.blockscout.com/tx/0x4c65ee52a5509ea8d3d0cec0fbde65299e2abb8c64cb19ca66f09abd7c681f82) |
| Leg 1: Company B (KYC ADVANCED) pays $0.40 via hsp, terms over A2A (HSP `tabula-leg-1-43475b06`, payment-safe after 223.7 s) | [0x9a014a57](https://sepolia.etherscan.io/tx/0x9a014a578c54186fc4c17c1c439b0b76faa3a66e6300ad1f610aebf9f2f653d8) |
| Company C confirms leg 1 paid (HSP tabula-leg-1-43475b06, chain 11155111 tx 0x9a014a578c54186fc4c17c1c439b0b76faa3a66e6300ad1f610aebf9f2f653d8) | [0xf953cd1f](https://hsk.blockscout.com/tx/0xf953cd1f04dc317209065208f9fb534dc7684c665444adbb0af1259b6e05e3f8) |
| keeper closes cycle 12 | [0xb630e554](https://hsk.blockscout.com/tx/0xb630e554d07f530d6ffb6d6b8969e587edf3f7dc00bbb9f000292230a3c62489) |
| keeper flags leg 2 overdue | [0xfdb871db](https://hsk.blockscout.com/tx/0xfdb871db043f901e5bf9866b1d803e9614e46586437f69621193b843e47fafef) |
| Rejected on chain: frozen company: next purchase (MemberIsFrozen) | [0x3c9f1d53](https://hsk.blockscout.com/tx/0x3c9f1d534854411e01aeb0a545c5bd8ec7e291fc3aae46e824a167bb844889ac) |
| Leg 2: Company C pays $0.80 via hsp, terms over A2A (HSP `tabula-leg-2-25157b04`, payment-safe after 178.7 s), late | [0x24a3667c](https://sepolia.etherscan.io/tx/0x24a3667c82621ca0cc96412ffd3ed5c110411cbc9a06e960d4930934585d7ac6) |
| Company A confirms leg 2 paid (HSP tabula-leg-2-25157b04, chain 11155111 tx 0x24a3667c82621ca0cc96412ffd3ed5c110411cbc9a06e960d4930934585d7ac6) | [0x0c209e28](https://hsk.blockscout.com/tx/0x0c209e28e160d382ca24768597160ff8840d2f9d0d0d28faca21a2f77c1051f9) |
| Purchase on credit that later goes overdue | [0x31f2b275](https://hsk.blockscout.com/tx/0x31f2b27532c6dc872f9b50f171a798b1c7c12ab8ece0f8f53b9971f4c3b14839) |

12 purchases ($10.00) settled with 2 payments ($1.00). Agent wallets held $0 throughout.
HSP: mcp-qa.hashkeymerchant.com, merchant name Tabula, tools called: get_chain_config, create_order, get_order, estimate_fee, prepare_payment, finalize_payment, submit_payment, query_payment.
Self-checks: 11/11 passed.

After the late payment Company C's line is $0.375 (the dashboard shows $0.38): the $1.00 BASIC
base, cut 25% for the late leg and halved for the overdue flag.

Three more cycles ran on the same ledger that day without the overdue scene (results files
`demo/results/177-2026-12-04T05-26-12-950Z.json`, `05-38-03-320Z`, `05-49-44-340Z`): 8 of 8
self-checks each, 3 HSP payments each (one paid now, two settlement legs), all payment-safe in
163 to 219 seconds. With the full run, 13 HSP payments are booked on the mainnet ledger.

## Live on HSK Chain testnet, paid through HSP

Run of 2026-12-01 against HashKey's HSP QA server on ledger v3 (results file
`demo/results/133-2026-12-01T02-49-57-275Z.json`, 11 of 11 self-checks passed). Every payment
in it is a real HSP order for merchant `Tabula`, signed by the paying company's treasury key and
settled by the HSP gateway; every HSP response is kept in `demo/hsp/133/`. We checked all four
payment transfers on Sepolia and all 31 ledger transactions on HSK testnet against the chains:
29 succeed and the 2 rejections revert, as intended.

The HSK testnet USDC we asked HSP for had not arrived, so HSP paid in Circle's Sepolia USDC,
one of the tokens its QA server offers. The ledger stays on HSK testnet, so each leg was
booked by its creditor with `confirmPaid` after checking its own HSP order and the transfer on
Sepolia (receipt mode, see above), not by a deposit address balance. Prices and limits are at
1/100 scale.

| Contract | Address |
| --- | --- |
| TabulaLedger v3 | [0x5Fdc78a1245CbEc23595ca02f8145Fe12ece8452](https://testnet-explorer.hskchain.net/address/0x5Fdc78a1245CbEc23595ca02f8145Fe12ece8452) |
| KYC SBT stand-in (same read interface as the official KYC SBT) | [0xa6eFaEf0110dC425F19205fb83AFF0C2AF017EC8](https://testnet-explorer.hskchain.net/address/0xa6eFaEf0110dC425F19205fb83AFF0C2AF017EC8) |
| Payment token in this run: Circle USDC on Sepolia, via HSP | [0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238](https://sepolia.etherscan.io/address/0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238) |

Both contracts are fully verified on Blockscout. Ledger transactions link to the HSK testnet
explorer, HSP payments to Sepolia.

| Step | Transaction |
| --- | --- |
| 12 purchases on credit ($10.00), no money moves | [1](https://testnet-explorer.hskchain.net/tx/0x67fbb0af91ebe2f6f6f404d60d2eb6bbb2b553e07ca4034a11993d21a1ed7085) [2](https://testnet-explorer.hskchain.net/tx/0xa4fc27a1cb5e1ab6c491f78c258f15e8477b7c2ce39a5a52ddf39b2ea014affa) [3](https://testnet-explorer.hskchain.net/tx/0xeea1295c19beb2a2946a2d07c5aaae3071800d0ad2fa2ebee2e6db8a61d746ed) [4](https://testnet-explorer.hskchain.net/tx/0xc1a7f26165a76b8e72e279e9cb5ee7c4ba84ba001124c427deab471fa7347495) [5](https://testnet-explorer.hskchain.net/tx/0xc3e526947bbacb46de83cda0eca7163e7e383aeaf1848312d17fd04e179d5f3e) [6](https://testnet-explorer.hskchain.net/tx/0x42da719adb814b629c9ae152a5c96c3bebb8a4d0958ba01a15659cc27c94ff3a) [7](https://testnet-explorer.hskchain.net/tx/0xbcbab6fe1eed2aa99bc78f4684fe3cf4e0ed86180a4f6b2ac6a632e184ce1cd0) [8](https://testnet-explorer.hskchain.net/tx/0x7336aa4ac0a85bed4c7cd56c181d0066747e50a9ddac8a2406f90e66adbb735f) [9](https://testnet-explorer.hskchain.net/tx/0x18b57a1612534119e6d56b3124645e947918b297640255fab874cbd57659b33d) [10](https://testnet-explorer.hskchain.net/tx/0x1b8cb4cda8e3eff4bc1eca901e70c3a0afbbd0051ba0f640b1eb3ced4129efe1) [11](https://testnet-explorer.hskchain.net/tx/0x6af3d950829dc60440bf79afc4c97e9a3b287cc912fd86153aefce3c7c28f849) [12](https://testnet-explorer.hskchain.net/tx/0xcf21e736e91b927266b51b7b6c747af13c857349dd654a2782258e81891e2b88) |
| Rejected on chain: over limit: Company C is KYC BASIC (CreditLimitExceeded) | [0xb341ec2c](https://testnet-explorer.hskchain.net/tx/0xb341ec2c5e180cbecb2282f3a5671f51c578fb1dbf7f3eea5db377eb574fbe4f) |
| compute-agent burns the nonce of its refused Tab | [0xe32f16fa](https://testnet-explorer.hskchain.net/tx/0xe32f16fa419d134a97332f1e39cbf928f720aec84303dceb0b5b7607d5000cea) |
| Same purchase paid now through HSP: $2.50 from compute-agent's company to translate-agent's (HSP `tabula-buy-2ce5558346`, payment-safe after 184.3 s), delivered | [0x65c8eb31](https://sepolia.etherscan.io/tx/0x65c8eb31e1a215f7920828e5adab368d2e455bc2ff1ab5e237578e6230f7bf47) |
| keeper closes cycle 1 | [0xab89d64e](https://testnet-explorer.hskchain.net/tx/0xab89d64ec27868a6205a47da64dc56992aca79293a90be872ee9ca52a9f915ad) |
| Dishonest HSP order for leg 0 refused before signing (pay_to is Company C's agent wallet), HSP `tabula-leg-0-720a1969` | no transaction |
| Dishonest HSP order for leg 0 refused before signing (amount is doubled), HSP `tabula-leg-0-9193bf16` | no transaction |
| Leg 0: Company A (KYC PREMIUM) pays $0.60 via hsp, terms over A2A (HSP `tabula-leg-0-6675a3d4`, payment-safe after 172.1 s) | [0x7477d62c](https://sepolia.etherscan.io/tx/0x7477d62c8a001d3f696e01f3824a16837f20e311d9cd73524a7e7fd76825637f) |
| Company C confirms leg 0 paid (HSP tabula-leg-0-6675a3d4, chain 11155111 tx 0x7477d62c8a001d3f696e01f3824a16837f20e311d9cd73524a7e7fd76825637f) | [0x1226e9c9](https://testnet-explorer.hskchain.net/tx/0x1226e9c92f049cba4bf2aff8db6cd120807f9c6afe42da7e288a0a1d5ad4c7b5) |
| Leg 1: Company B (KYC ADVANCED) pays $0.40 via hsp, terms over A2A (HSP `tabula-leg-1-1e9db762`, payment-safe after 157.7 s) | [0xe2d8e99c](https://sepolia.etherscan.io/tx/0xe2d8e99c88eee1d5cbd6fcf310cad18d6a22ea2723d788df324a3369c186b074) |
| Company C confirms leg 1 paid (HSP tabula-leg-1-1e9db762, chain 11155111 tx 0xe2d8e99c88eee1d5cbd6fcf310cad18d6a22ea2723d788df324a3369c186b074) | [0x91bd4f6e](https://testnet-explorer.hskchain.net/tx/0x91bd4f6efcadad30b0b435202b4426d03319ade8152eaccf191f6c1ce1011ae8) |
| keeper closes cycle 6 | [0x6bb22c29](https://testnet-explorer.hskchain.net/tx/0x6bb22c292c97f30599c33bffafaaeceaf660be8b4df1efd378970593323b4cdc) |
| keeper flags leg 2 overdue | [0xd9e760fd](https://testnet-explorer.hskchain.net/tx/0xd9e760fd16fa14b31210e56f857c93b9e54128925647892942798dff3ce295de) |
| Rejected on chain: frozen company: next purchase (MemberIsFrozen) | [0x07410e76](https://testnet-explorer.hskchain.net/tx/0x07410e76691101fba882002adae188f6dab72e0bf083ea793ccb0fff3dc86c87) |
| Leg 2: Company C pays $0.80 via hsp, terms over A2A (HSP `tabula-leg-2-92737aa0`, payment-safe after 160.6 s), late | [0xf1b6d4f8](https://sepolia.etherscan.io/tx/0xf1b6d4f87f082d3d98417134b0897dea19e653ed2a99b0867d5b7fa9f002557f) |
| Company A confirms leg 2 paid (HSP tabula-leg-2-92737aa0, chain 11155111 tx 0xf1b6d4f87f082d3d98417134b0897dea19e653ed2a99b0867d5b7fa9f002557f) | [0x1f0b3319](https://testnet-explorer.hskchain.net/tx/0x1f0b3319c2f25579cd33042c48c8127e01e7c3c3ce117d06686abf01da513e3e) |
| Purchase on credit that later goes overdue | [0xdd33cb27](https://testnet-explorer.hskchain.net/tx/0xdd33cb27a05549ac6e06c6abe537c2d44b90a74f62985c2d6943251986bbae7e) |

12 purchases ($10.00) settled with 2 payments ($1.00). Agent wallets held $0 throughout.
HSP: mcp-qa.hashkeymerchant.com, merchant name Tabula, tools called: get_chain_config, create_order, get_order, estimate_fee, prepare_payment, finalize_payment, submit_payment, query_payment.
Self-checks: 11/11 passed.

HSP took 157 to 185 seconds from `create_order` to `payment-safe` for each payment in this run.
A single $1 payment measured on its own (`node agents/src/hsp-pay-one.ts`, HSP
`tabula-probe-16d505f0a1`): submitted after 4.9 s, in a block after 17.6 s, `payment-safe` after
173.7 s ([transfer](https://sepolia.etherscan.io/tx/0xc67b95b93b90a13af452cdfbd365c8f372ce1c50d8da4758d92595fe5f2f4f5a)).
That is why the testnet deployment gives each leg 600 seconds to be paid.

Earlier the same day the same scenario ran on ledger v2 (`deployments/133-v2.json`, results
`demo/results/133-2026-12-01T01-13-09-418Z.json`, 11 of 11) before the fixes listed in the
threat model; v3 is that ledger with `burnNonce` and per-creditor payment records.

### First run, 2026-11-27 (before HSP access)

Results file `demo/results/133-2026-11-27T02-37-10-813Z.json`, 8 of 8 self-checks passed, 42
transactions of which 2 revert on purpose. Ledger v1, now `deployments/133-v1.json`. The
explorer decodes the two rejections into `CreditLimitExceeded(member, exposure, limit)` and
`MemberIsFrozen(member)`.

| Contract | Address |
| --- | --- |
| TabulaLedger | [0x3B17B42e05e0885A8EEf3C838c69781DEd8d18CD](https://testnet-explorer.hskchain.net/address/0x3B17B42e05e0885A8EEf3C838c69781DEd8d18CD) |
| KYC SBT stand-in (same read interface as the official KYC SBT) | [0x5943376fdAe546fC48b85fA32327Bd04aB016Db2](https://testnet-explorer.hskchain.net/address/0x5943376fdAe546fC48b85fA32327Bd04aB016Db2) |
| Settlement token stand-in (EIP-3009) | [0x23A1c6a0e09C7fdc8330D965Da8E4531a529dDF7](https://testnet-explorer.hskchain.net/address/0x23A1c6a0e09C7fdc8330D965Da8E4531a529dDF7) |
| Settlement legs 0, 1, 2 (CREATE2 deposit addresses) | [0x545ddFA7](https://testnet-explorer.hskchain.net/address/0x545ddFA77E74e41616fD0C0ACe9d723Dab775e59), [0xe7D9E240](https://testnet-explorer.hskchain.net/address/0xe7D9E24075603aa96c266a91730e4822D6c74bbE), [0x892B4202](https://testnet-explorer.hskchain.net/address/0x892B42023A12B32D28b035ED315eae515E8F42b5) |

| Step | Transaction |
| --- | --- |
| 12 purchases on credit ($1,000), no money moves | [1](https://testnet-explorer.hskchain.net/tx/0x3b4d80add84c4750d23a9d9eb8815d729f5d62f7f774755039d0c300e13da0c1) [2](https://testnet-explorer.hskchain.net/tx/0x9772ec98315c37bbb19d81dd7957dd60294189f14517280a97fb6cc5e1937472) [3](https://testnet-explorer.hskchain.net/tx/0x22874eb3d87771ecc83bd423934332a1a3a9608221e3b5a9c4b0dfc28440ad7b) [4](https://testnet-explorer.hskchain.net/tx/0x60ddd2d10d36bba7598903174377759192be6f0d95227f29d1ab954ee5d99f0b) [5](https://testnet-explorer.hskchain.net/tx/0x77628527fd42120b5494e37819a9ae3b3d74bcf855d508cda1dd455ae4e0f546) [6](https://testnet-explorer.hskchain.net/tx/0x13943ba5034adb4dc890d95d839555d97226b3dc282f43a0041ea976fe9d5258) [7](https://testnet-explorer.hskchain.net/tx/0x9bc7728eb16c236ba8ffb33d53378ee23ed87fc6eef955bc357f9aefe7550a70) [8](https://testnet-explorer.hskchain.net/tx/0x185e52f336ad534a32f55d27c5a3f01ec8b216d38b449fc8653664a3a3093920) [9](https://testnet-explorer.hskchain.net/tx/0x8943251fb8f04e641cffe9fd45f4e0f4dd1d626f601ad7041234d4a419a4c482) [10](https://testnet-explorer.hskchain.net/tx/0x2aab0f6986204b2eb4ca9fa2ffe5fe0b2ca85b8134ef04eee28f06bf809628cb) [11](https://testnet-explorer.hskchain.net/tx/0xbd007d9176b02673f5c84510ff64b33e2dd306df4d7dc315e111c29714cefc99) [12](https://testnet-explorer.hskchain.net/tx/0x40d684eab0742ce3d5b24b50c394d9d191e90073fb2d1f919239ce7fff5d1966) |
| Over-limit purchase by a KYC BASIC company, rejected (`CreditLimitExceeded`) | [0x87e7fdcd](https://testnet-explorer.hskchain.net/tx/0x87e7fdcd88a7faed8a86c8b0d49cd5ace8f4d625b9be023bc4d6ad002f198168) |
| Cycle closed: 12 purchases netted into 2 legs ($100) | [0x69e6a298](https://testnet-explorer.hskchain.net/tx/0x69e6a2984d949c10a56d844e00bc0ac31944b0818406601e366dafa1b96751b2) |
| Leg 0: Company A pays $60 into the leg's deposit address | [0xf8400153](https://testnet-explorer.hskchain.net/tx/0xf8400153721074fd8b688053129ff561149809a719f422bf05a1c4a624f2778f) |
| Leg 0 verified by balance and forwarded to Company C | [0x505514f0](https://testnet-explorer.hskchain.net/tx/0x505514f0285109eaf9b6a6fab86a122b1d6d7c25b05a3bbacf81003c784baecf) |
| Leg 1: Company B pays $40 | [0x97c57e5f](https://testnet-explorer.hskchain.net/tx/0x97c57e5f0711b12818ab646fc497e8c4fc778b9bb78e6e4e4988f44daf7edc29) |
| Leg 1 verified and forwarded | [0x110f349f](https://testnet-explorer.hskchain.net/tx/0x110f349fab01f5a150461b75e758c98e41ae18c0dc82187fed45377df0b9664d) |
| Company C buys on credit, its leg is not paid by the due time | [0xf849b98b](https://testnet-explorer.hskchain.net/tx/0xf849b98bfe3a60184e09f097f0dc7462e4dd80152317f3e20f5dfbb867d0d297), [close](https://testnet-explorer.hskchain.net/tx/0xc11054c0029470b86820c519d7833abd2b70cab4dfe6b7aee7ab26cf158c4c47) |
| Leg 2 flagged overdue: Company C frozen | [0x5f16c5af](https://testnet-explorer.hskchain.net/tx/0x5f16c5af57572a7d1d540c879bd126d6e6afe413e38d0e99d75b85f971816776) |
| Frozen company's next purchase rejected (`MemberIsFrozen`) | [0x428724e4](https://testnet-explorer.hskchain.net/tx/0x428724e4e646349ef26b77374b58e138325257c20a9855060a6b56ba206bacb0) |
| Late payment and collection: unfrozen, limit cut from $100 to $37.50 | [pay](https://testnet-explorer.hskchain.net/tx/0x9210bf716f71664c8cb340e2716918f746c15fdafb4d4479817656239111749b), [collect](https://testnet-explorer.hskchain.net/tx/0x03166a80aa948bf6f7167bea1f379027d251636d5e104350649366bc989baa30) |

That run used the offline rail: the payer signs the same EIP-3009 `TransferWithAuthorization`
that HSP asks a USDC payer to sign, and pays into the leg's deposit address.

Contracts are verified with `node agents/scripts/verify-blockscout.mjs`, and the table above
comes from `node agents/scripts/evidence-table.mjs <results file>`.

## Agents

- `agents/src/agent.ts` an agent sells and buys services. The seller records the buyer's signed
  Tab on the ledger and delivers only if the ledger accepted it, or, when credit is refused,
  after its HSP order is paid.
- `agents/src/a2a.ts` agents talk A2A (protocol 0.3, JSON-RPC): each one publishes an agent card
  at `/.well-known/agent-card.json` and answers `message/send` at `/a2a` with a data part per
  skill (`tabula/quote`, `tabula/purchase`, `tabula/paid`, `tabula/catalog`). Buying goes over
  A2A, and so do settlement terms between companies: the company owed a leg sends its HSP order
  as `tabula/settlement-terms`, and the debtor's agent replies `tabula/settlement-paid` with the
  HSP payment, or `tabula/settlement-refused` with the reason. Try it with
  `node agents/scripts/a2a-smoke.mjs` against running sellers (`node agents/src/sellers.ts`).
- `agents/src/mcp-server.ts` a Tabula MCP server, so any MCP client (Claude Code, Cursor, Codex)
  can act as a company's buying agent: `tabula_credit`, `tabula_catalog`,
  `tabula_buy` (on the tab, or the HSP order to pay now if credit is refused), `tabula_open_tabs`,
  `tabula_settle`.
- `agents/src/hsp.ts` the HSP rail. `SettlementAgent` (the company owed a leg) opens the
  order; `PaymentAgent` (the company that owes, holding the treasury key) checks it against
  the ledger and pays; `SellerDesk` takes payment now when credit is refused. All eight HSP
  tools are called in a full run. Every response is kept under `demo/hsp/<chainId>/`.
  `node agents/src/hsp-probe.ts` checks access and saves the tool list and chain config.
- `agents/src/gateway.ts` an offline rail that signs the same EIP-3009 authorization, for local runs.
- `dashboard/` a static page that reads the ledger and the explorer directly. Write its config
  with `TABULA_CHAIN=hsk-testnet node agents/scripts/dashboard-config.mjs`, serve the repository
  root (for example `python -m http.server 8099`) and open `/dashboard/`. Ledger logs come from
  the explorer API; the RPC fallback reads 2,000 blocks at a time (HSK testnet refuses
  `eth_getLogs` ranges over 5,000 blocks).

## Layout

- `contracts/src/TabulaLedger.sol` ledger, netting, settlement, limits
- `contracts/src/SettlementBox.sol` per-leg deposit address
- `contracts/src/mocks/` testnet stand-ins: `MockKycSBT` (same read interface as the official
  KYC SBT) and `MockUSDC` (EIP-3009, as the HSP USDC)
- `contracts/test/` Foundry tests
- `agents/` three HTTP agents that trade on credit, the clearing keeper and the payment rails

## Run locally

Needs Node 22.18+ and [Foundry](https://getfoundry.sh). From the repository root:

```
npm install
npm run demo
```

This starts a local chain, deploys the ledger, runs the full demo over the HSP rail against
the local stand-in for HSP's server, then serves the dashboard and prints its link.
`npm run demo -- --rail mock` pays legs with a direct EIP-3009 transfer instead, and
`npm run demo -- --exit` stops after the checks. `npm test` runs the contract tests and the
type check.

The demo checks its own outcome. On the HSP rail, 11 checks: twelve purchases accepted on
credit, an over-limit purchase rejected on chain and then paid now through HSP and delivered,
the cycle netted to two payments, two dishonest HSP orders refused before signing, both legs
verified settled, all eight HSP tools called, agent wallets at $0, an overdue company frozen
and its next purchase rejected, and the freeze lifted after a late payment with a smaller
line. The mock rail runs the 8 that do not involve HSP.

## Rehearse on a fork of HSK testnet

The same demo runs against real HSK testnet state, settling in the HSP test USDC
(`0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6`, Circle FiatToken v2.2 with EIP-3009), without
any faucet tokens. The fork is local; nothing is sent to the public chain.

```
anvil --fork-url https://testnet.hsk.xyz --port 8577 --block-time 1 &
RPC=http://127.0.0.1:8577 USDC=0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6
DEPLOYER_KEY=$(cast wallet private-key --mnemonic "test test test test test test test test test test test junk" --mnemonic-index 0) \
  SETTLEMENT_TOKEN=$USDC DEPLOY_OUT=deployments/133-usdc-fork.json \
  forge script contracts/script/Deploy.s.sol --rpc-url $RPC --broadcast
# fork only: borrow an existing USDC holder (any address from the explorer's holder list)
HOLDER=0xaF96A09E265f4C04B018F99E86D0D62A5b518755
cast rpc anvil_setBalance $HOLDER 0x8AC7230489E80000 --rpc-url $RPC
cast rpc anvil_impersonateAccount $HOLDER --rpc-url $RPC
for T in 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC 0x90F79bf6EB2c4f870365E785982E1f101E93b906; do
  cast send --unlocked --from $HOLDER $USDC "transfer(address,uint256)" $T 300000000 --rpc-url $RPC
done
cd agents && TABULA_CHAIN=hsk-testnet TABULA_RPC=$RPC TABULA_KEYS=anvil \
  TABULA_DEPLOYMENT=../deployments/133-usdc-fork.json TABULA_RUN_LABEL=fork npm run demo
```

The three addresses are the company treasuries (anvil dev accounts 1 to 3). The run takes
about seven minutes because it waits for real cycle and due times; results land in
`demo/results/133-fork-*.json` (git-ignored, not evidence).

MCP agent against the local sellers:

```
cd agents && TABULA_CHAIN=local node src/sellers.ts &
TABULA_CHAIN=local node scripts/mcp-smoke.mjs
```

## License

MIT
