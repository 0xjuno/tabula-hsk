# Tabula rules, as enforced by the contract

Every rule below lives in `contracts/src/TabulaLedger.sol`. There is no admin key, no
pause switch and no upgrade path; a deployment's parameters are constructor immutables
that anyone can read in the explorer.

## Who can trade

| Rule | Where |
| --- | --- |
| A member is a company whose address holds an approved HSK Chain KYC SBT (status APPROVED, level BASIC or higher) | `join`, `kycLevel` |
| A member binds agents. The agent countersigns an EIP-712 `AgentBinding(member, agent, nonce)`, so nobody can bind someone else's agent | `authorizeAgent` |
| Each agent has a per-cycle cap on what it may buy, set by its member when binding and changeable later. The company's credit limit still applies on top | `authorizeAgent(agent, cap, sig)`, `setAgentCap` |
| Agents may be EOAs or ERC-1271 contract wallets | `SignatureChecker` |
| Both sides of a purchase must still be KYC approved at the moment of the purchase. Revoking the SBT stops new credit immediately | `_checkCredit` |
| A member cannot trade with itself | `SelfDealing` |

## A purchase on credit

The buyer agent signs an EIP-712 `Tab(buyerAgent, sellerAgent, amount, serviceRef, nonce, deadline)`.
Anyone (normally the seller) submits it with `recordCharge`. The ledger rejects it when:

- the signature is not the buyer agent's (`BadSignature`), the nonce was used (`NonceUsed`) or the deadline passed (`TabExpired`)
- the buyer's company is frozen for an overdue settlement (`MemberIsFrozen`)
- the buyer's exposure after the purchase would exceed its credit limit (`CreditLimitExceeded(member, exposure, limit)`)
- the buyer agent's purchases in this cycle would exceed its cap (`AgentCapExceeded(agent, spent, cap)`); checked after the credit limit

No money moves. The buyer's company gets a payable and the seller's company a receivable in
the current cycle.

## Credit limit

```
limit = base(KYC level)
        x (1 + 10% x min(on-time settlements, 10))
        x (1 - 25% x late settlements)        (0 after four late settlements)
        / 2^(overdue flags)
        = 0 while frozen
```

Demo deployment bases: BASIC 100, ADVANCED 250, PREMIUM 500, ULTIMATE 1,000 (dollars).

Exposure = unpaid settlement legs + net debit in the open cycle. Sales in the same cycle
offset purchases, so an agent that sells can buy more without any money changing hands.

## Clearing cycle

- Cycles have a fixed length from deployment (`cycleLength`; 120 s in the demo, a day in production).
- `closeCycle` (anyone, after the cycle ends) or the next purchase nets every participant
  multilaterally. Net debtors are matched with net creditors in join order, giving at most
  `participants - 1` legs. A cycle holds at most 32 participants, so closing always fits in a block.
- Each leg has a due time `close + paymentWindow` and its own deposit address, a CREATE2
  `SettlementBox` (salt = leg id) whose address is known before it exists.

## Settlement

- The debtor pays the leg's deposit address by any rail. In the demo that is HSP: the order's
  `pay_to` is the deposit address and the company treasury signs the EIP-3009 authorization.
- `collect` (anyone) reads the box balance, forwards up to the amount due to the creditor's payout
  address and refunds any excess to the debtor. Partial payments reduce exposure immediately.
- A leg fully collected by its due time counts as on time; after it, as late.
- No operator reports payments. The proof is the token balance at an address only the ledger controls.
- When a payment cannot reach the deposit address (HSP paid on another network, for example a
  mainnet ledger while HSP QA pays on testnet), the leg's creditor may record it with
  `confirmPaid(leg, amount, chainId, paymentTx, ref)`. Only the creditor can call it, a creditor
  can use a payment transaction once whatever chain id it names (`paymentConfirmed[creditor][paymentTx]`),
  and anything above the amount still due is ignored. It counts as on time or late exactly like
  `collect`. The comment above `paymentConfirmed` in `TabulaLedger.sol` still describes the rule
  before the 2026-12-01 fix (per chain id and transaction); the code is the reference, once per
  creditor. The comment stays as it is so the source matches the verified mainnet contract.

## Overdue

- After the due time anyone may call `flagOverdue`. Whatever already sits in the box is collected first.
- If the leg is still short, the debtor company is frozen: every new purchase by any of its agents reverts.
  It can still sell.
- When every overdue leg of the company is paid, the freeze lifts. The flag stays in its history and
  halves its limit for good.
