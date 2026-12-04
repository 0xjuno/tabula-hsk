// Attacks on our own settlement path, each one expected to be stopped. Runs on a local chain
// against the HSP stand-in (agents/scripts/attacks-local.sh), in receipt mode, where the
// payer cannot see the money arrive and has to rely on its own records:
//
//  1. the company owed a leg is paid, does not book it, and sends new terms for the same leg
//  2. it books the leg with an HSP order that is not the payment of that leg
//  3. a Tab the ledger refused is replayed after the buyer's company paid for it another way
//  4. the paying company is asked to pay for a refused purchase whose Tab is still live
//  5. settlement terms arrive over A2A with ids that would climb out of the evidence folder
//  6. a seller quotes more than its listed price
//  7. a seller agent whose company is frozen asks the buyer to pay now past the agent's cap
import { formatUnits, toHex } from 'viem';
import { randomBytes } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { loadDeployment, loadKeys, makeClients, pickChain, type Role } from '../src/chain.ts';
import { Agent } from '../src/agent.ts';
import { a2aSend } from '../src/a2a.ts';
import { BINDING_TYPES, chainTime, decodeRevert, kycAbi, LedgerView, ledgerAbi, send, tabDomain, tokenAbi, usd } from '../src/ledger.ts';
import { HspGateway, TermsRefused, type Terms } from '../src/hsp.ts';

const chain = pickChain();
const c = makeClients(chain);
const d = loadDeployment(chain);
const keys = loadKeys(chain);
const L = new LedgerView(c, d);
const addr = (r: Role) => privateKeyToAccount(keys[r]).address;
const results: { name: string; ok: boolean; detail: string }[] = [];
const expectBlocked = async (name: string, attempt: () => Promise<unknown>, match: RegExp) => {
  try {
    await attempt();
    results.push({ name, ok: false, detail: 'went through' });
  } catch (e) {
    const m = (e as Error).message;
    results.push({ name, ok: match.test(m), detail: m.slice(0, 160) });
  }
};

// ---------------------------------------------------------------- setup
const port = Number(process.env.TABULA_PORT ?? 4871);
const A = new Agent('research-agent', keys.AGENT_A, [{ id: 'market-brief', title: 'Market brief', priceUsd: 10 }], c, d);
const B = new Agent('translate-agent', keys.AGENT_B, [{ id: 'translate', title: 'Translation', priceUsd: 10 }], c, d);
const C = new Agent('compute-agent', keys.AGENT_C, [{ id: 'gpu-minutes', title: 'GPU minutes', priceUsd: 10 }], c, d);
const cast = [
  { owner: 'OWNER_A', agent: 'AGENT_A', kyc: 3, a: A },
  { owner: 'OWNER_B', agent: 'AGENT_B', kyc: 2, a: B },
  { owner: 'OWNER_C', agent: 'AGENT_C', kyc: 1, a: C },
] as const;
for (const co of cast) {
  await send(c, keys.DEPLOYER, d.kycSbt, kycAbi, 'setKyc', [addr(co.owner), '', co.kyc, 1]);
  await send(c, keys[co.owner], d.ledger, ledgerAbi, 'join', []);
  const agent = privateKeyToAccount(keys[co.agent]);
  const consent = await agent.signTypedData({
    domain: tabDomain(chain.id, d.ledger),
    types: BINDING_TYPES,
    primaryType: 'AgentBinding',
    message: { member: addr(co.owner), agent: agent.address, nonce: 0n },
  });
  await send(c, keys[co.owner], d.ledger, ledgerAbi, 'authorizeAgent', [agent.address, usd(600), consent]);
  await send(c, keys[co.owner], d.token, tokenAbi, 'mint', [addr(co.owner), usd(1000)]);
}
const hsp = await HspGateway.connect(c, d);
if (hsp.hsp.mode !== 'receipt') throw new Error('run with TABULA_SETTLE=receipt');
let p = port;
for (const co of cast) {
  await co.a.listen(p++);
  const pay = hsp.paymentAgent(keys[co.owner]);
  co.a.treasury = { company: co.owner, payTerms: (t) => pay.payTerms(t) };
}
const { SellerDesk } = await import('../src/hsp.ts');
for (const co of cast) co.a.desk = new SellerDesk(hsp.hsp, L, co.a.address);

// one leg: A owes B 30
const bought = await A.buy(B.url, 'translate', 3);
if (!bought.ok) throw new Error(`setup purchase failed: ${bought.error}`);
const cycle = await L.currentCycle();
const end = await L.cycleEnd(cycle);
await c.pub.request({ method: 'evm_setNextBlockTimestamp', params: [Number(end)] } as never);
await c.pub.request({ method: 'evm_mine', params: [] } as never);
await send(c, keys.DEPLOYER, d.ledger, ledgerAbi, 'closeCycle', []);
const legId = (await L.legCount()) - 1n;

const sendTerms = (terms: Terms) =>
  a2aSend(A.url, { kind: 'tabula/settlement-terms', legId: legId.toString(), flowId: terms.flowId, requestId: terms.requestId });

// honest payment of the leg, not yet booked by B
const first = await hsp.creditorAgent(keys.OWNER_B).issueTerms(legId);
const paid = await sendTerms(first);
if (paid.kind !== 'tabula/settlement-paid') throw new Error(`setup payment failed: ${JSON.stringify(paid).slice(0, 200)}`);

// 1. B sends new terms for the same leg before booking the first payment
const again = await hsp.creditorAgent(keys.OWNER_B).issueTerms(legId);
const ans1 = await sendTerms(again);
results.push({ name: 'second order for a leg already paid is refused', ok: ans1.kind === 'tabula/settlement-refused' && /already paid/.test(String(ans1.reason)), detail: String(ans1.reason ?? ans1.kind).slice(0, 160) });

// 2. B tries to book the leg with the unpaid second order, and with an order of another leg
await expectBlocked('booking a leg with an order that was never paid', () => hsp.creditorAgent(keys.OWNER_B).confirmReceipt(legId, again), /not a payment of this leg/);
await expectBlocked('booking a leg with terms of another leg', () => hsp.creditorAgent(keys.OWNER_B).confirmReceipt(legId, { ...first, legId: legId + 1n }), /not for leg/);

// 3. an order made under another merchant's name, paid for this leg's amount to B's payout:
//    B may not book it. Since 2026-12-04 HSP QA returns no merchant name from query_payment,
//    so attribution falls back to get_order, which must show our merchant name.
{
  const t = hsp.hsp.token;
  const leg = await L.getLeg(legId);
  const payTo = (await hsp.hsp.payToFor(L, legId, leg.creditor)).payTo;
  const owed = leg.amount - leg.paid;
  const value = formatUnits(owed, t.decimals);
  const id = `other-leg-${legId}-${toHex(randomBytes(4)).slice(2)}`;
  const order = await hsp.hsp.call('create_order', {
    merchant_name: 'Other Shop',
    pay_to: payTo,
    cart_mandate: {
      contents: {
        id,
        user_cart_confirmation_required: false,
        cart_expiry: new Date(Date.now() + 15 * 60_000).toISOString(),
        merchant_name: 'Other Shop',
        payment_request: {
          method_data: [
            { supported_methods: 'https://www.x402.org/', data: { x402Version: 2, network: t.network, chain_id: t.chainId, contract_address: t.address, coin: t.coin, pay_to: payTo } },
          ],
          details: {
            id,
            display_items: [{ label: 'not Tabula', amount: { currency: 'USD', value } }],
            total: { label: 'not Tabula', amount: { currency: 'USD', value } },
          },
        },
      },
    },
  });
  const other: Terms = { legId, flowId: order.flow_id, requestId: order.payment_request_id, paymentUrl: order.payment_url, issuedAt: Date.now() };
  // a payer that skips its own checks pays it (the honest PaymentAgent would refuse the name)
  await (hsp.paymentAgent(keys.OWNER_A) as unknown as { payOrder: (t: Terms, to: string, a: bigint, s: string) => Promise<unknown> }).payOrder(other, payTo, owed, 'payment');
  await expectBlocked('booking a leg with an order made under another merchant name', () => hsp.creditorAgent(keys.OWNER_B).confirmReceipt(legId, other), /not a payment of this leg/);
}
// the honest booking still works, once
const booked = await hsp.creditorAgent(keys.OWNER_B).confirmReceipt(legId, first);
results.push({ name: 'the real payment books the leg', ok: booked.ok && (await L.getLeg(legId)).status === 2, detail: booked.hash });
await expectBlocked('booking the same payment twice', () => hsp.creditorAgent(keys.OWNER_B).confirmReceipt(legId, first), /would revert|LegNotOpen|PaymentAlreadyConfirmed/);

// 3 and 4. C (limit 100) buys 150 from B: refused on chain, pay now offered
const over = await C.buy(B.url, 'translate', 15);
if (over.ok || !over.payNow) throw new Error(`setup: expected a refusal with pay-now terms, got ${JSON.stringify(over).slice(0, 200)}`);
const pn = over.payNow;
const nowTerms: Terms = { flowId: pn.flowId, requestId: pn.requestId, issuedAt: pn.issuedAt };
await expectBlocked('paying for a refused purchase while its Tab is still live', () => hsp.paymentAgent(keys.OWNER_C).payPurchase(nowTerms, pn.sellerAgent, BigInt(over.amount), { agent: C.address, tabNonce: BigInt(over.tabNonce!) }), /still live/);
await C.burnTab(BigInt(over.tabNonce!));
await hsp.paymentAgent(keys.OWNER_C).payPurchase(nowTerms, pn.sellerAgent, BigInt(over.amount), { agent: C.address, tabNonce: BigInt(over.tabNonce!) });
const delivered = await C.paid(B.url, pn.flowId);
results.push({ name: 'after the burn, the purchase is paid now and delivered', ok: delivered.ok === true, detail: String(delivered.output ?? delivered.error) });
// C sells 200 to A, so it has room again; anyone replays the refused Tab from its public call
await A.buy(C.url, 'gpu-minutes', 20);
const refusedCall = await c.pub.getTransaction({ hash: over.txHash! });
await expectBlocked(
  'replaying the refused Tab once there is room on the line',
  async () => {
    try {
      await c.pub.call({ to: d.ledger, data: refusedCall.input, account: addr('DEPLOYER') });
    } catch (e) {
      throw new Error(decodeRevert(e));
    }
  },
  /NonceUsed/,
);
await expectBlocked('asking the seller to deliver twice for one payment', async () => {
  const r = await C.paid(B.url, pn.flowId);
  if (!r.ok) throw new Error(String(r.error));
}, /no such order/);

// 5. ids that would climb out of the evidence folder
await expectBlocked(
  'terms with a path in the request id',
  () => a2aSend(A.url, { kind: 'tabula/settlement-terms', legId: legId.toString(), flowId: first.flowId, requestId: '../../../deployments/133' }),
  /malformed/,
);

// 6. a seller that quotes ten times its listed price
const honestQuote = (B as unknown as { quote: (i: unknown) => Promise<{ tab: { amount: bigint } }> }).quote.bind(B);
(B as unknown as { quote: unknown }).quote = async (i: unknown) => {
  const q = await honestQuote(i);
  q.tab.amount *= 10n;
  return q;
};
await expectBlocked('a quote above the listed price', () => A.buy(B.url, 'translate', 1), /does not match the listed price/);
(B as unknown as { quote: unknown }).quote = honestQuote;

// 7. pay now past the agent's cap: C's cap drops to 50 and it tries another refused purchase
await send(c, keys.OWNER_C, d.ledger, ledgerAbi, 'setAgentCap', [C.address, usd(50)]);
const flag = await chainTime(c); // keep the same cycle
void flag;
const big = await C.buy(B.url, 'translate', 30);
if (big.payNow) {
  await C.burnTab(BigInt(big.tabNonce!));
  await expectBlocked(
    'paying now past the agent cap',
    () => hsp.paymentAgent(keys.OWNER_C).payPurchase({ flowId: big.payNow!.flowId, requestId: big.payNow!.requestId, issuedAt: big.payNow!.issuedAt }, big.payNow!.sellerAgent, BigInt(big.amount), { agent: C.address, tabNonce: BigInt(big.tabNonce!) }),
    /over the agent's cap/,
  );
} else {
  results.push({ name: 'paying now past the agent cap', ok: /AgentCapExceeded/.test(big.error ?? ''), detail: `no pay-now offered: ${big.error}` });
}

for (const a of [A, B, C]) await a.close();
void TermsRefused;
const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`  ${r.ok ? 'ok  ' : 'FAIL'}  ${r.name}${r.ok ? '' : `: ${r.detail}`}`);
console.log(`attacks: ${results.length - failed.length}/${results.length} handled as intended`);
process.exit(failed.length ? 1 : 0);
