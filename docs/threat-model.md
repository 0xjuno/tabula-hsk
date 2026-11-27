# Threat model

What a participant can lose, and what bounds it.

## Bounded by design

- **Stolen agent key.** Agent wallets hold no money. A thief can only sign purchases, which the
  ledger caps at the company's credit limit minus its current exposure. The company revokes the
  agent with one call; its nonces and tabs become useless.
- **A buyer that never pays.** The most a creditor can lose to one company is that company's credit
  limit, which is public and derived from its KYC level and history. The debtor is frozen after the
  due time and its limit is halved for good.
- **Seller inventing debt.** Impossible without the buyer agent's signature over the exact amount,
  seller, deadline and nonce.
- **Replaying a purchase or a binding.** Purchase nonces are single use per agent; agent bindings
  carry a per-agent nonce that moves on every binding.
- **Hijacking another company's agent** to collect the receivables of its sales. Binding requires the
  agent's own signature.
- **Faking a settlement.** Settlement is read from the token balance of a deposit address that only
  the ledger can deploy and sweep. No oracle, no operator attestation.
- **Unbounded gas.** At most 32 participants per cycle; netting 32 participants (31 legs) costs
  under 5M gas (`test_cycleFull`).

## Accepted, documented

- **Counterparty substitution.** Multilateral netting can assign a creditor a leg from a company it
  never traded with. If that company defaults, the assigned creditor carries it, still capped by the
  defaulter's credit limit. A mutualised default fund is on the roadmap.
- **Lateness is measured at collection.** A debtor that pays on time but lets nobody call `collect`
  until after the due time is recorded as late. Debtors (or their HSP flow) call `collect` right after
  payment; it is permissionless.
- **Cycle capacity.** A cycle full of 32 KYC-verified members blocks new participants until it closes.
  Members are KYC-verified companies, which makes this expensive to abuse.
- **Collusion.** Two companies trading fake services with each other can raise each other's buying
  power inside a cycle, but each one's net debit is still capped by its own limit, so their combined
  extraction from honest sellers is at most the sum of their limits.
- **KYC source.** On testnet the KYC SBT is a stand-in with the official read interface
  (`getKycInfo`). The ledger takes the SBT address in its constructor; the official contract drops
  in without code changes.
