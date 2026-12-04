# Threat model

What a participant can lose, and what bounds it. On 2026-12-01 we attacked our own settlement
path; every finding is fixed and each one now has an attack in `agents/test/attacks.ts` that CI
runs and expects to be stopped. The suite has 13 cases: 11 attacks that must be stopped and 2
honest payments that must still go through (13 of 13 handled as intended). CI runs it twice:
against an HSP stand-in that answers as HSP QA did until 2026-12-03, and against one that, like
HSP QA since 2026-12-04, returns no merchant name from `query_payment`.

## Bounded by design

- **Stolen agent key.** Agent wallets hold no money. A thief can only sign purchases, and each agent
  has its own per-cycle cap that its company sets when it binds the agent (`authorizeAgent(agent,
  cap, consent)`, changeable with `setAgentCap`). The cap counts credit and cash together: a
  purchase the ledger refuses is offered for payment now only when the company line is the reason
  (never when the agent is over its cap), and the company's payment agent pays it only if the agent
  stays inside its cap. So one stolen key costs at most that cap per cycle until the company revokes
  it with one call. Tests: `test_agentCap_*`, attack 7.
- **A buyer that never pays.** The most a creditor can lose to one company is that company's credit
  limit, which is public and derived from its KYC level and history. The debtor is frozen after the
  due time and its limit is halved for good.
- **Seller inventing debt.** The ledger records nothing without the buyer agent's signature over the
  exact amount, seller, deadline and nonce, and the buyer agent signs only the price the seller lists
  (catalog price times units, for the agent it asked). Attack 6.
- **Replaying a purchase or a binding.** Purchase nonces are single use per agent; agent bindings
  carry a per-agent nonce that moves on every binding. A Tab the ledger refused is public in the
  failed transaction and stays valid until its deadline, so before its company pays for the same
  purchase another way the buyer agent retires the nonce with `burnNonce`, and the payment agent
  refuses to pay while the Tab is still live. Test `test_burnNonce_aRefusedTabCannotBeReplayed`,
  attacks 3 and 4.
- **Hijacking another company's agent** to collect the receivables of its sales. Binding requires the
  agent's own signature.
- **Faking a settlement.** There are two ways a leg gets marked paid, and neither has an operator:
  - When HSP settles on the ledger's own chain (HSK testnet USDC), the payment goes to the leg's
    deposit address, which only the ledger can deploy and sweep, and `collect` reads the balance
    there. A short or wrong payment cannot settle a leg.
  - When the payment cannot land in that address (HSP settled it on another chain, or on a network
    where HSP QA does not run, such as HSK mainnet today), the leg's creditor confirms it with
    `confirmPaid`. Only the creditor can call it, so a company can only mark money owed to itself as
    received. The creditor's agent books only its own HSP order for that leg: HSP must report it
    paid by the leg's debtor to the creditor's payout address, and the transfer in that transaction
    must be on chain, after the order, for the full amount. A creditor can use a payment
    transaction once, whatever chain id it names. The order must be under our merchant name: when
    `query_payment` returns no merchant name (HSP QA since 2026-12-04), HSP's order record for the
    same request id must show it, and any other merchant name is refused. This is a receipt from
    the payee, not a balance, and we say so wherever we show it. Attacks 2 and 8,
    `test_confirmPaid_*`.
- **Paying a leg twice.** The paying agent refuses terms for a leg that is already funded and
  waiting in its deposit address, that it already paid and the creditor has not booked yet, or that
  has a payment in flight. Its payments are recorded in `agents/.state/` so a restart does not
  forget them. Attack 1.
- **Tampered payment terms.** The paying company's agent never signs an HSP payment on the payee's
  word. It reads the order back with `get_order` and refuses to sign unless the recipient is the
  leg's deposit address (or, in receipt mode, the creditor's payout address), the chain and token are
  the ones legs settle in, the amount equals what is still owed, there is no surcharge, the fee on
  top stays under a cap (`TABULA_HSP_MAX_FEE`), and the authorization it signs expires within two
  hours. The merchant name is checked too, but it only shows HSP attributes the order to our team;
  every company's orders carry the same name.
- **A failed payment reported as paid.** A payment counts only when HSP reports it `payment-safe` or
  `payment-finalized`; a failed or timed-out payment raises an error and the agent replies
  `tabula/settlement-failed`.
- **Ids from another company.** Request and flow ids that arrive over A2A must be plain characters
  before they reach HSP or a file name. Attack 5.
- **Unbounded gas.** At most 32 participants per cycle; netting 32 participants (31 legs) costs
  under 5M gas (`test_cycleFull`).

## Accepted, documented

- **Counterparty substitution.** Multilateral netting can assign a creditor a leg from a company it
  never traded with. If that company defaults, the assigned creditor carries it, still capped by the
  defaulter's credit limit. A mutualised default fund is on the roadmap.
- **A creditor that will not confirm (receipt mode).** Where the payment cannot land in the deposit
  address, a creditor that is paid and does not call `confirmPaid` can let the debtor's leg go
  overdue and get it frozen. The debtor's evidence (its HSP order and the transfer) is public, but
  the ledger cannot read another chain. This is why legs settle into their deposit address wherever
  HSP pays in the ledger's own token, and why receipt mode is for networks where it does not.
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
