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
- Bounded loss. A stolen agent key can run up debt only to its company's credit limit, and
  the limit itself is public on chain.
- Fewer payments. Twelve purchases between three agents settle with two payments.

## How it works

1. Members are companies holding an approved HSK Chain KYC SBT. Each member authorizes its
   agents (EOA keys or ERC-1271 wallets).
2. A seller agent quotes a price; the buyer agent signs an EIP-712 `Tab`; the seller submits
   it with `recordCharge`. The ledger checks signature, nonce, KYC status of both sides, the
   freeze flag and the buyer's credit limit, and records a payable and a receivable.
3. Credit limit = KYC level base (BASIC 100, ADVANCED 250, PREMIUM 500, ULTIMATE 1,000 in the
   demo deployment) x (1 + 10% per on-time settlement, up to +100%) x (1 - 25% per late
   settlement), halved per overdue flag. Exposure counts unpaid settlements plus the net
   debit of the open cycle, so sales raise buying power inside a cycle.
4. `closeCycle` nets every participant multilaterally and opens at most `participants - 1`
   settlement legs. Each leg has its own deposit address (a CREATE2 `SettlementBox`) known
   before deployment.
5. The debtor pays the leg's deposit address through HSP. `collect` reads the box balance,
   forwards it to the creditor and records an on-time or late settlement. Nobody has to be
   trusted to report the payment.
6. `flagOverdue` after the due time freezes the debtor: its next purchase reverts on chain
   until the leg is paid.

There is no admin key and no upgrade path. Exact rules: [docs/rules.md](docs/rules.md).
What can go wrong and what bounds it: [docs/threat-model.md](docs/threat-model.md).

## Agents

- `agents/src/agent.ts` an agent sells over HTTP (`/quote`, `/purchase`) and buys from other
  agents. The seller records the buyer's signed Tab on the ledger and delivers only if the
  ledger accepted it.
- `agents/src/mcp-server.ts` a Tabula MCP server, so any MCP client (Claude Code, Cursor, Codex)
  can act as a company's buying agent: `tabula_credit`, `tabula_catalog`,
  `tabula_buy_on_credit`, `tabula_obligations`, `tabula_settle`.
- `agents/src/hsp.ts` the HSP rail: creates an HSP order whose `pay_to` is the leg's deposit
  address, checks the returned EIP-712 authorization against the ledger leg (recipient, payer,
  token, chain, amount) before signing, then finalizes, submits and polls to `payment-finalized`.
- `agents/src/gateway.ts` an offline rail that signs the same EIP-3009 authorization, for local runs.
- `dashboard/` a static page that reads the ledger and the explorer directly.

## Layout

- `contracts/src/TabulaLedger.sol` ledger, netting, settlement, limits
- `contracts/src/SettlementBox.sol` per-leg deposit address
- `contracts/src/mocks/` testnet stand-ins: `MockKycSBT` (same read interface as the official
  KYC SBT) and `MockUSDC` (EIP-3009, as the HSP USDC)
- `contracts/test/` Foundry tests
- `agents/` three HTTP agents that trade on credit, the clearing keeper and the payment rails

## Run locally

```
forge test
anvil
DEPLOYER_KEY=$(cast wallet private-key --mnemonic "test test test test test test test test test test test junk" --mnemonic-index 0) \
  forge script contracts/script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
cd agents && npm install && npm run abi && TABULA_CHAIN=local npm run demo
```

The demo asserts its own outcome (8 checks): twelve purchases accepted, an over-limit
purchase rejected on chain, the cycle netted to two payments, both legs verified settled,
agent wallets at $0, an overdue company frozen and its next purchase rejected, and the
freeze lifted after a late payment with a smaller line.

MCP agent against the local sellers:

```
cd agents && TABULA_CHAIN=local node src/sellers.ts &
TABULA_CHAIN=local node scripts/mcp-smoke.mjs
```

## License

MIT
