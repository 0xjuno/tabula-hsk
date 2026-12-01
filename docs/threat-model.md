# Threat model

What a participant can lose, and what bounds it.

## Bounded by design

- **Stolen agent key.** Agent wallets hold no money. A thief can only sign purchases, and each agent
  has its own per-cycle cap that its company sets when it binds the agent (`authorizeAgent(agent,
  cap, consent)`, changeable with `setAgentCap`). So one stolen key costs at most that cap per cycle,
  not the company's whole line; the company line still applies on top. The company revokes the agent
  with one call. Tests: `test_agentCap_limitsAStolenKeyBelowTheCompanyLine`,
  `test_agentCap_onlyItsMemberSetsItAndRevokeClearsIt`.
- **A buyer that never pays.** The most a creditor can lose to one company is that company's credit
  limit, which is public and derived from its KYC level and history. The debtor is frozen after the
  due time and its limit is halved for good.
- **Seller inventing debt.** Impossible without the buyer agent's signature over the exact amount,
  seller, deadline and nonce.
- **Replaying a purchase or a binding.** Purchase nonces are single use per agent; agent bindings
  carry a per-agent nonce that moves on every binding.
- **Hijacking another company's agent** to collect the receivables of its sales. Binding requires the
  agent's own signature.
- **Faking a settlement.** There are two ways a leg gets marked paid, and neither has an operator:
  - When HSP settles on the ledger's own chain (HSK testnet USDC today), the payment goes to the
    leg's deposit address, which only the ledger can deploy and sweep, and `collect` reads the
    balance there. A short or wrong payment cannot settle a leg.
  - When the payment cannot land in that address (HSP settled it on another chain, or on a network
    where HSP QA does not run, such as HSK mainnet today), the leg's creditor confirms it with
    `confirmPaid`. Only the creditor can call it, so a company can only mark money owed to itself as
    received; each payment transaction is booked once. This is a receipt from the payee, not a proof
    of payment, and we say so wherever we show it.
- **Tampered payment terms.** The paying company's agent never signs an HSP payment on the payee's
  word. It reads the order back with `get_order` and refuses to sign unless the recipient is the
  leg's deposit address, the chain and token are the ledger's, the amount equals the leg, the merchant
  name matches, and the fee on top stays under a cap (`TABULA_HSP_MAX_FEE`).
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
- **Creditor receipts and history.** `confirmPaid` lets a creditor settle a leg without money moving
  on this chain. A creditor colluding with a debtor could use it to give the debtor on-time history,
  which raises the debtor's limit by up to 100%. The creditor gives up a real receivable to do it,
  and the debtor's limit stays bounded by its KYC level; we accept this and show which legs were
  settled by receipt: each one emits `PaymentConfirmed` with the payment transaction and its chain.
- **KYC source.** On testnet the KYC SBT is a stand-in with the official read interface
  (`getKycInfo`). The ledger takes the SBT address in its constructor; the official contract drops
  in without code changes.
