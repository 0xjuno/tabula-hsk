# Tabula

Clearing for agent to agent commerce on HSK Chain.

Agents buy services from each other on credit. Every purchase is a signed IOU recorded on
the Tabula ledger; no money moves. At the end of each clearing cycle the ledger nets all
positions and leaves only the few payments that must actually happen, which are settled
through HSP. Credit limits, due times and the overdue freeze are enforced by the contract.

Status: work in progress for the HSK Chain Horizon Hackathon Seoul (track: Agent Payments
and A2A Settlement). Built from scratch during the hackathon; the first commit is dated
2026-11-27. No code from earlier projects is included.

## Why

- No float in agent wallets. Without credit every agent wallet has to be prefunded for
  what it might spend. With Tabula agent wallets hold $0; the company treasury pays only the
  net amount once per cycle.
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
   only if recipient, chain, token,
   amount and merchant name match the leg on chain and the fee HSP adds (`estimate_fee`) is
   under a cap. Then `prepare_payment`, where the EIP-712 authorization is checked again field
   by field, the signature, `finalize_payment`, `submit_payment` and `query_payment`.
   `collect` reads the box balance, forwards it to the creditor and records an on-time or late
   settlement. Nobody has to be trusted to report the payment.
6. When the ledger refuses a purchase (over the limit, frozen, agent cap), the revert stays on
   chain and the seller's agent answers with an HSP order payable to its own company. The
   buyer's company pays it after the same checks, against the payout address the ledger has
   for the seller, and the seller delivers once HSP reports it paid and the transfer is on
   chain. Credit when the ledger allows it, payment now when it does not.
7. `flagOverdue` after the due time freezes the debtor: its next purchase reverts on chain
   until the leg is paid.

There is no admin key and no upgrade path. Exact rules: [docs/rules.md](docs/rules.md).
What can go wrong and what bounds it: [docs/threat-model.md](docs/threat-model.md).

## What proves a payment, per network

- HSK testnet. HSP QA pays in USDC `0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6` on chain
  133, the token the ledger settles in, so the money lands in the leg's deposit address and
  `collect` proves it from the balance.
- HSK mainnet. HSP QA only offers test networks (`get_chain_config` on 2026-12-01, saved in
  `demo/hsp/133/chain-config.json`), so a mainnet ledger's deposit addresses would stay
  empty. There the company owed the leg has its agent find the transfer on the chain HSP paid
  on and record it with `confirmPaid(leg, amount, chainId, paymentTx, hspRequestId)`. That is
  a receipt from the payee, not a balance: only the creditor can call it, so a company can
  only clear money owed to itself, and each payment transaction counts once. The agents switch
  to this mode with `TABULA_SETTLE_CHAIN` and `TABULA_SETTLE_TOKEN`. Not deployed on mainnet
  yet.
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
  across chains (Chainlink CCIP lists HSK testnet) and chose the creditor's own confirmation:
  the only party that could lie is the one that loses by lying.
- Testnet runs at 1/100 scale. We hold tens of test USDC, so prices and limits are divided by
  100 (`TABULA_SCALE=0.01`, deployed with `LIMIT_UNIT=10000`). Same code path; a rehearsal on
  a fork caught that limits and prices have to be scaled together, and the demo now refuses to
  start when they are not.
- Not built: a mutual default fund for creditors assigned a leg from a company they never
  traded with (see the threat model), and disputes over delivered services.

## Live on HSK Chain testnet

Run of 2026-11-27 (results file `demo/results/133-2026-11-27T02-37-10-813Z.json`, 8 of 8
self-checks passed, 42 transactions of which 2 revert on purpose). All contracts are
verified on Blockscout, and the explorer decodes the two rejections into
`CreditLimitExceeded(member, exposure, limit)` and `MemberIsFrozen(member)`.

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

In this run the payments use the offline rail: the payer signs the same EIP-3009
`TransferWithAuthorization` that HSP asks a USDC payer to sign. The HSP rail (`agents/src/hsp.ts`)
replaces it once HSP QA access is granted. The full flow also passes on a fork of HSK testnet
settling in the HSP test USDC itself (see below).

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
