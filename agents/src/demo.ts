// End-to-end demo: three agents trade on credit, the ledger nets the cycle, the net debtors
// settle through the payment gateway, and the rules (limit, overdue freeze) reject trades on
// chain. Writes every transaction to demo/results/<chain>-<time>.json.
//
//   TABULA_CHAIN=local|hsk-testnet   (default local, needs anvil + forge Deploy)
//   TABULA_RAIL=mock|hsp             (default mock)
//   TABULA_SCALE=1                   (price multiplier; 0.01 turns $1,000 into $10)
//   TABULA_SKIP_OVERDUE=1            (stop after the first settlement)
//   TABULA_RPC=<url>                 (override the chain RPC, e.g. a local fork)
//   TABULA_RUN_LABEL=fork            (tag the results file of a rehearsal)
//   TABULA_PORT=4801                 (first of the three agent ports)
//   TABULA_GAS_TOPUP=0.02 TABULA_GAS_MIN=0.005  (HSK the deployer sends each role wallet below MIN)
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatEther, parseEther, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  explorerAddress,
  explorerTx,
  loadDeployment,
  loadKeys,
  makeClients,
  pickChain,
  repoRoot,
  type Role,
} from './chain.ts';
import { Agent, type PurchaseOutcome } from './agent.ts';
import { MockGateway, type Payment, type SettlementGateway } from './gateway.ts';
import { a2aSend } from './a2a.ts';
import { BINDING_TYPES, chainTime, fmt, kycAbi, LedgerView, ledgerAbi, send, tabDomain, tokenAbi, usd } from './ledger.ts';

const chain = pickChain();
const c = makeClients(chain);
const d = loadDeployment(chain);
const keys = loadKeys(chain);
const L = new LedgerView(c, d);
const scale = Number(process.env.TABULA_SCALE ?? '1');
let hspGw: import('./hsp.ts').HspGateway | undefined;
const isLocal = chain.id === 31337;
const addr = (r: Role) => privateKeyToAccount(keys[r]).address;

const log = (s: string) => console.log(s);
const result: Record<string, unknown> = {
  chain: chain.name,
  chainId: chain.id,
  ledger: d.ledger,
  token: d.token,
  kycSbt: d.kycSbt,
  tokenIsMock: d.tokenIsMock,
  kycSbtIsMock: d.kycSbtIsMock,
  startedAt: new Date().toISOString(),
  runLabel: process.env.TABULA_RUN_LABEL ?? null,
  steps: [] as unknown[],
};
const steps = result.steps as unknown[];
const checks: { name: string; ok: boolean; detail: string }[] = [];
const expect = (name: string, ok: boolean, detail: string) => {
  checks.push({ name, ok, detail });
  if (!ok) console.log(`  CHECK FAILED: ${name} (${detail})`);
};
const step = (kind: string, data: Record<string, unknown>) => {
  const entry: Record<string, unknown> = { kind, ...data };
  if (typeof entry.txHash === 'string') entry.explorer = explorerTx(chain, entry.txHash as Hex);
  steps.push(entry);
};

// ----------------------------------------------------------------- the cast

const COMPANIES = [
  { owner: 'OWNER_A', agent: 'AGENT_A', name: 'research-agent', kyc: 3, label: 'Company A (KYC PREMIUM)' },
  { owner: 'OWNER_B', agent: 'AGENT_B', name: 'translate-agent', kyc: 2, label: 'Company B (KYC ADVANCED)' },
  { owner: 'OWNER_C', agent: 'AGENT_C', name: 'compute-agent', kyc: 1, label: 'Company C (KYC BASIC)' },
] as const;

const unit = 10 * scale; // dollars per unit
// Most one agent key may spend per cycle, on credit and paid now together. The busiest demo
// agent spends $520 in one cycle (compute-agent: $270 on credit, then $250 paid now).
const AGENT_CAP_USD = 600;
const agents = [
  new Agent('research-agent', keys.AGENT_A, [{ id: 'market-brief', title: 'Market brief', priceUsd: unit }], c, d),
  new Agent('translate-agent', keys.AGENT_B, [{ id: 'translate', title: 'Translation', priceUsd: unit }], c, d),
  new Agent('compute-agent', keys.AGENT_C, [{ id: 'gpu-minutes', title: 'GPU minutes', priceUsd: unit }], c, d),
];
const [A, B, C] = agents;
const svc = (a: Agent) => a.services[0].id;

// buyer, seller, units. Gross $1,000 at scale 1. Buyers pay A 370, B 360, C 270.
const TWELVE: [Agent, Agent, number][] = [
  [A, B, 12], [B, C, 13], [C, A, 8], [A, C, 9], [B, A, 7], [C, B, 6],
  [A, B, 5], [B, C, 4], [C, A, 4], [A, C, 11], [B, A, 12], [C, B, 9],
];

// ------------------------------------------------------------------ helpers

async function waitUntil(ts: bigint, why: string) {
  const now = await chainTime(c);
  if (now >= ts) return;
  if (isLocal) {
    await c.pub.request({ method: 'evm_setNextBlockTimestamp', params: [Number(ts)] } as never);
    await c.pub.request({ method: 'evm_mine', params: [] } as never);
    log(`  (local chain: jumped ${ts - now}s, ${why})`);
    return;
  }
  log(`  waiting ${ts - now}s on chain time: ${why}`);
  while ((await chainTime(c)) < ts) await new Promise((r) => setTimeout(r, 3000));
}

async function tx(role: Role, to: Address, abi: typeof ledgerAbi, fn: string, args: readonly unknown[], label: string) {
  const r = await send(c, keys[role], to, abi, fn, args);
  step('tx', { label, from: role, fn, txHash: r.hash, ok: r.ok, gasUsed: r.receipt.gasUsed.toString() });
  return r;
}

// ------------------------------------------------------------------- phases

async function setup() {
  log('\n[setup] members, KYC, agents, gas');
  // the scenes assume limits of $100, $250, $500 at scale 1; a run at another scale needs a
  // deployment with LIMIT_UNIT scaled the same way (scale 0.01: LIMIT_UNIT=10000)
  const basic = await L.read<bigint>('limitBasic');
  if (basic !== usd(100 * scale)) {
    throw new Error(`ledger KYC BASIC limit is ${fmt(basic)} but TABULA_SCALE=${scale} expects ${fmt(usd(100 * scale))}; deploy with LIMIT_UNIT=${Math.round(1e6 * scale)}`);
  }
  if (!isLocal) {
    // One full run burns under 0.001 HSK per role wallet (measured on a fork of HSK testnet).
    const topUp = process.env.TABULA_GAS_TOPUP ?? '0.02';
    const floor = parseEther(process.env.TABULA_GAS_MIN ?? '0.005');
    for (const r of ['OWNER_A', 'OWNER_B', 'OWNER_C', 'AGENT_A', 'AGENT_B', 'AGENT_C'] as Role[]) {
      const bal = await c.pub.getBalance({ address: addr(r) });
      if (bal < floor) {
        const w = c.wallet(keys.DEPLOYER);
        const hash = await w.sendTransaction({ to: addr(r), value: parseEther(topUp), chain });
        await c.pub.waitForTransactionReceipt({ hash });
        step('gas', { to: r, amount: topUp, txHash: hash });
      }
    }
  }
  for (const co of COMPANIES) {
    const owner = addr(co.owner);
    if (d.kycSbtIsMock) {
      const info = (await c.pub.readContract({ address: d.kycSbt, abi: kycAbi, functionName: 'getKycInfo', args: [owner] })) as readonly [string, number, number, bigint];
      if (info[1] !== co.kyc || info[2] !== 1) {
        await tx('DEPLOYER', d.kycSbt, kycAbi, 'setKyc', [owner, '', co.kyc, 1], `mock KYC SBT: ${co.label}`);
      }
    }
    const m = await L.member(owner);
    if (!m.joined) await tx(co.owner, d.ledger, ledgerAbi, 'join', [], `${co.label} joins`);
    if ((await L.agentOf(addr(co.agent))) !== owner) {
      // the agent countersigns its binding to the company
      const agentAcct = privateKeyToAccount(keys[co.agent]);
      const nonce = await L.read<bigint>('bindingNonce', [agentAcct.address]);
      const consent = await agentAcct.signTypedData({
        domain: tabDomain(chain.id, d.ledger),
        types: BINDING_TYPES,
        primaryType: 'AgentBinding',
        message: { member: owner, agent: agentAcct.address, nonce },
      });
      // per-cycle cap for this agent key, above what any demo agent buys in one cycle
      const cap = usd(AGENT_CAP_USD * scale);
      await tx(co.owner, d.ledger, ledgerAbi, 'authorizeAgent', [agentAcct.address, cap, consent], `${co.label} binds ${co.name}, cap ${fmt(cap)} per cycle`);
    }
    if (d.tokenIsMock && (await L.tokenBalance(owner)) < usd(200 * scale)) {
      await tx(co.owner, d.token, tokenAbi, 'mint', [owner, usd(300 * scale)], `${co.label} treasury gets test dollars`);
    }
  }
  if (!d.tokenIsMock || hspGw?.hsp.mode === 'receipt') await spreadTestDollars();
  for (const co of COMPANIES) {
    log(`  ${co.label}: limit ${fmt(await L.creditLimit(addr(co.owner)))}, ${co.name} wallet ${fmt(await L.tokenBalance(addr(co.agent)))}`);
  }
}

// Real test USDC (HSP's token) cannot be minted. Each treasury needs enough for its part of the
// run (Company C pays an over-limit purchase now and a late leg), so the treasuries that hold
// test dollars pass some to those that do not. Plain ERC-20 transfers between our own wallets.
async function spreadTestDollars() {
  const need = usd(300 * scale);
  const sc = hspGw?.hsp.mode === 'receipt' ? hspGw.hsp.settle : c;
  const bal = new Map<Role, bigint>();
  for (const co of COMPANIES) bal.set(co.owner, await moneyOf(addr(co.owner)));
  for (const co of COMPANIES) {
    const short = need - bal.get(co.owner)!;
    if (short <= 0n) continue;
    const donor = COMPANIES.map((x) => x.owner).filter((r) => r !== co.owner).sort((a, b) => (bal.get(b)! > bal.get(a)! ? 1 : -1))[0];
    if (bal.get(donor)! - short < need) {
      throw new Error(`not enough test dollars: ${COMPANIES.map((x) => `${company(x.owner)} ${fmt(bal.get(x.owner)!)}`).join(', ')}; each treasury needs ${fmt(need)} of ${moneyToken()}`);
    }
    const r = await send(sc, keys[donor], moneyToken(), tokenAbi, 'transfer', [addr(co.owner), short]);
    if (!r.ok) throw new Error(`test dollar transfer failed: ${r.error}`);
    step('tx', { label: `${company(donor)} passes ${fmt(short)} test USDC to ${company(co.owner)}`, from: donor, fn: 'transfer', txHash: r.hash, ok: r.ok, gasUsed: r.receipt.gasUsed.toString() });
    log(`  ${company(donor)} passes ${fmt(short)} test USDC to ${company(co.owner)}`);
    bal.set(donor, bal.get(donor)! - short);
    bal.set(co.owner, need);
  }
}

async function freshCycle(needSeconds: bigint) {
  const cur = await L.currentCycle();
  const end = await L.cycleEnd(cur);
  const now = await chainTime(c);
  if (end - now < needSeconds) await waitUntil(end, 'start trading at the top of a fresh cycle');
}

// Terminal output is read on screen and in the demo video: short hashes, company names instead
// of addresses, dollars instead of raw units, lines under 90 columns. The results file keeps
// every full value.
const sh = (h?: string) => (h ? `${h.slice(0, 6)}…${h.slice(-4)}` : '');
const company = (role: Role) => COMPANIES.find((x) => x.owner === role)!.label.split(' (')[0];
function nameOf(a: string): string {
  for (const co of COMPANIES) if (addr(co.owner).toLowerCase() === a.toLowerCase()) return company(co.owner);
  return sh(a);
}
function readable(err?: string): string {
  const m = err?.match(/^(\w+)\((.*)\)$/);
  if (!m) return (err ?? '').slice(0, 60);
  const a = m[2].split(',').map((s) => s.trim()).map((s) => (/^0x[0-9a-fA-F]{40}$/.test(s) ? nameOf(s) : /^\d{6,}$/.test(s) ? fmt(BigInt(s)) : s));
  if (m[1] === 'CreditLimitExceeded') return `over the limit: ${a[0]} would owe ${a[1]}, limit ${a[2]}`;
  if (m[1] === 'MemberIsFrozen') return `${a[0]} is frozen for an overdue payment`;
  return `${m[1]}(${a.join(', ')})`;
}

async function trade(buyer: Agent, seller: Agent, units: number, note = ''): Promise<PurchaseOutcome> {
  const out = await buyer.buy(seller.url, svc(seller), units);
  const line = `${`${buyer.name} → ${seller.name}`.padEnd(32)} ${`${svc(seller)} x${units}`.padEnd(16)} ${fmt(BigInt(out.amount)).padStart(8)}`;
  if (out.ok) log(`  ok  ${line}  ${sh(out.txHash)}`);
  else log(`  NO  ${line}  ${sh(out.txHash)}\n      rejected on chain: ${readable(out.error)}`);
  step(out.ok ? 'charge' : 'rejected', { note, buyer: buyer.name, seller: seller.name, service: svc(seller), units, amount: out.amount, ok: out.ok, error: out.error, txHash: out.txHash });
  return out;
}

// Money balances live where payments land: the ledger token, or in receipt mode the token HSP
// pays with on the chain it pays on.
const moneyToken = () => (hspGw?.hsp.mode === 'receipt' ? hspGw.hsp.token.address : d.token);
async function moneyOf(a: Address): Promise<bigint> {
  if (hspGw?.hsp.mode !== 'receipt') return L.tokenBalance(a);
  const s = hspGw.hsp.settle;
  return (await s.pub.readContract({ address: hspGw.hsp.token.address, abi: tokenAbi, functionName: 'balanceOf', args: [a] })) as bigint;
}

// Book a payment on the ledger. Box mode: anyone (here the keeper) calls collect and the ledger
// reads the deposit address. Receipt mode: the creditor's agent looks up its own HSP order (the
// terms it issued), checks the transfer on the chain HSP paid on and confirms it; nobody else can.
async function book(legId: bigint, creditor: Role, terms?: import('./hsp.ts').Terms) {
  if (hspGw?.hsp.mode !== 'receipt') {
    await tx('DEPLOYER', d.ledger, ledgerAbi, 'collect', [legId], `collect leg ${legId} into ${company(creditor)}`);
    return;
  }
  if (!terms) throw new Error(`leg ${legId}: receipt mode needs the creditor's own HSP terms`);
  const r = await hspGw.creditorAgent(keys[creditor]).confirmReceipt(legId, terms);
  step('tx', {
    label: `${company(creditor)} confirms leg ${legId} paid (HSP ${terms.requestId}, chain ${hspGw.hsp.settle.chain.id} tx ${r.paymentTx})`,
    from: creditor, fn: 'confirmPaid', txHash: r.hash, ok: r.ok, gasUsed: r.receipt.gasUsed.toString(),
    paymentChainId: hspGw.hsp.settle.chain.id, paymentTx: r.paymentTx, paymentExplorer: explorerTx(hspGw.hsp.settle.chain, r.paymentTx),
  });
  log(`        ${company(creditor)} confirms receipt on the ledger  ${sh(r.hash)}`);
  if (!r.ok) throw new Error(`confirmPaid for leg ${legId} failed: ${r.error}`);
}

// HSP rail: the company owed a leg has its agent open the HSP order and send it to the debtor
// company's agent over A2A (message/send, kind tabula/settlement-terms). The debtor's payment
// agent checks it against the ledger and pays it, or refuses with the reason.
async function termsOverA2A(legId: bigint, override?: { payTo?: Address; amount?: bigint; note?: string }) {
  const leg = await L.getLeg(legId);
  const debtor = COMPANIES.findIndex((x) => addr(x.owner) === leg.debtor);
  const creditor = COMPANIES.find((x) => addr(x.owner) === leg.creditor)!;
  const terms = await hspGw!.creditorAgent(keys[creditor.owner]).issueTerms(legId, override);
  const ans = await a2aSend(agents[debtor].url, {
    kind: 'tabula/settlement-terms',
    legId: legId.toString(),
    flowId: terms.flowId,
    requestId: terms.requestId,
    paymentUrl: terms.paymentUrl,
    issuedAt: terms.issuedAt,
    from: company(creditor.owner),
  });
  if (ans.kind === 'tabula/settlement-refused') return { terms, refused: String(ans.reason) };
  if (ans.kind === 'tabula/settlement-failed') throw new Error(`leg ${legId}: payment failed: ${String(ans.reason)}`);
  if (ans.kind !== 'tabula/settlement-paid') throw new Error(`leg ${legId}: unexpected A2A reply ${String(ans.kind)}`);
  const p = ans.payment as Payment;
  return { terms, payment: { ...p, amount: BigInt(String(p.amount)) } as Payment };
}

// HSP rail only: the company owed a leg sends dishonest terms (its own wallet instead of the
// leg's deposit address, then double the amount). The paying company's agent must refuse
// both before it signs anything, and the deposit address must stay empty.
async function tamperedTerms(legId: bigint) {
  const leg = await L.getLeg(legId);
  const debtor = COMPANIES.find((x) => addr(x.owner) === leg.debtor)!;
  const creditor = COMPANIES.find((x) => addr(x.owner) === leg.creditor)!;
  const { payTo: box } = await hspGw!.hsp.payToFor(L, legId, leg.creditor);
  const before = await moneyOf(box);
  const attempts = [
    // box mode: the creditor's own wallet instead of the deposit address; receipt mode, where
    // the creditor's payout is correct: its selling agent's wallet instead
    hspGw!.hsp.mode === 'box'
      ? { name: `pay_to is ${company(creditor.owner)}'s own wallet`, override: { payTo: addr(creditor.owner), note: 'tampered pay_to' } }
      : { name: `pay_to is ${company(creditor.owner)}'s agent wallet`, override: { payTo: addr(creditor.agent), note: 'tampered pay_to' } },
    { name: 'amount is doubled', override: { amount: (leg.amount - leg.paid) * 2n, note: 'tampered amount' } },
  ];
  log(`  ${company(creditor.owner)} sends ${company(debtor.owner)} two dishonest HSP orders for leg ${legId} (A2A)`);
  let refused = 0;
  for (const a of attempts) {
    const r = await termsOverA2A(legId, a.override);
    if (!r.refused) {
      log(`  !! paid dishonest terms: ${a.name}`);
      continue;
    }
    refused++;
    const why = r.refused.replace(/^.*?: /, '').replace(/0x[0-9a-fA-F]{40}/g, (h) => nameOf(h));
    log(`  NO  ${a.name}: refused before signing`);
    log(`      ${why.slice(0, 84)}`);
    step('refused-terms', { legId: legId.toString(), tamper: a.name, requestId: r.terms.requestId, flowId: r.terms.flowId, reason: r.refused, via: 'a2a message/send' });
  }
  const after = await moneyOf(box);
  expect('tampered HSP terms refused before signing', refused === attempts.length && after === before, `${refused}/${attempts.length}, box ${before} -> ${after}`);
}

async function settleCycle(gw: SettlementGateway, cycleId: bigint, payNow: (debtor: Address) => boolean, opts: { tamper?: boolean } = {}) {
  await waitUntil(await L.cycleEnd(cycleId), `cycle ${cycleId} ends`);
  await tx('DEPLOYER', d.ledger, ledgerAbi, 'closeCycle', [], `keeper closes cycle ${cycleId}`);
  const cy = await L.getCycle(cycleId);
  log(`  cycle ${cycleId} closed: ${cy.charges} purchase${Number(cy.charges) === 1 ? '' : 's'} (${fmt(cy.gross)}) netted into ${cy.legCount} payment${cy.legCount === 1 ? '' : 's'} (${fmt(cy.netMoved)})`);
  const legIds: bigint[] = [];
  for (let i = 0; i < cy.legCount; i++) legIds.push(BigInt(cy.firstLeg + i));
  const payments: Payment[] = [];
  if (opts.tamper && hspGw && legIds.length) await tamperedTerms(legIds[0]);
  for (const id of legIds) {
    const leg = await L.getLeg(id);
    const box = await L.settlementAddress(id);
    const co = COMPANIES.find((x) => addr(x.owner) === leg.debtor)!;
    const cr = COMPANIES.find((x) => addr(x.owner) === leg.creditor)!;
    step('leg', { legId: id.toString(), debtor: co.label, creditor: cr.label, amount: leg.amount.toString(), due: leg.due.toString(), settlementAddress: box });
    const where = hspGw?.hsp.mode === 'receipt' ? `paid to ${company(cr.owner)} directly` : `deposit address ${sh(box)}`;
    log(`  leg ${id}  ${company(co.owner)} → ${company(cr.owner)}  ${fmt(leg.amount)}  ${where}`);
    if (!payNow(leg.debtor)) continue;
    let p: Payment;
    let terms: import('./hsp.ts').Terms | undefined;
    if (hspGw) {
      const r = await termsOverA2A(id);
      if (!r.payment) throw new Error(`leg ${id}: honest terms refused: ${r.refused}`);
      p = r.payment;
      terms = r.terms;
    } else {
      p = await gw.payLeg(id, keys[co.owner], keys[cr.owner]);
    }
    payments.push(p);
    step('payment', {
      legId: id.toString(), rail: p.rail, payer: co.label, payTo: p.payTo, amount: p.amount.toString(), status: p.status, reference: p.reference, txHash: p.txHash,
      hspRequestId: p.requestId, hspFlowId: p.flowId, attributionVerified: p.attributionVerified, seconds: p.seconds, timeline: p.timeline,
    });
    const took = p.seconds !== undefined ? ` in ${p.seconds}s` : '';
    log(`        paid via ${p.rail}${hspGw ? ", terms over A2A" : ""}: ${p.status}${took}  ${p.txHash ? sh(p.txHash) : (p.reference ?? '').slice(0, 40)}`);
    await book(id, cr.owner, terms);
  }
  return { cy, legIds, payments };
}

// ---------------------------------------------------------------------- main

async function main() {
  log(`Tabula demo on ${chain.name} (${chain.id}), ledger ${sh(d.ledger)}, payment rail ${process.env.TABULA_RAIL ?? 'mock'}`);
  const rail = process.env.TABULA_RAIL ?? 'mock';
  let gw: SettlementGateway;
  if (rail === 'mock') {
    gw = new MockGateway(c, d, keys.DEPLOYER);
  } else {
    const { HspGateway, HSP_MCP_URL, MERCHANT_NAME } = await import('./hsp.ts');
    hspGw = await HspGateway.connect(c, d);
    gw = hspGw;
    const h = hspGw.hsp;
    result.hsp = { server: new URL(HSP_MCP_URL).host, merchantName: MERCHANT_NAME, mode: h.mode, paymentChainId: h.settle.chain.id, token: h.token.address, network: h.token.network };
    log(`HSP: ${h.mode === 'box' ? 'pays into each leg' : 'pays creditors directly'} on ${h.settle.chain.name}, ${h.token.coin} ${sh(h.token.address)}`);
  }

  await setup();
  if (hspGw) {
    // sellers can take payment now through HSP when the ledger refuses a buyer credit
    const { SellerDesk } = await import('./hsp.ts');
    for (const a of agents) a.desk = new SellerDesk(hspGw.hsp, L, a.address);
    // each company's agent takes settlement terms over A2A and hands them to the company's
    // payment agent, which holds the treasury key
    agents.forEach((a, i) => {
      const pay = hspGw!.paymentAgent(keys[COMPANIES[i].owner]);
      a.treasury = { company: COMPANIES[i].label, payTerms: (t) => pay.payTerms(t) };
    });
  }
  let port = Number(process.env.TABULA_PORT ?? 4801);
  for (const a of agents) await a.listen(port++);

  // ---- 1. twelve trades on credit inside one cycle
  log('\n[1] twelve purchases on credit');
  await freshCycle(isLocal ? 60n : 90n);
  const cycle1 = await L.currentCycle();
  for (const [b, s, u] of TWELVE) await trade(b, s, u);
  for (const co of COMPANIES) {
    log(`  ${co.label}: exposure ${fmt(await L.exposureOf(addr(co.owner)))} of ${fmt(await L.creditLimit(addr(co.owner)))}, agent wallet ${fmt(await L.tokenBalance(addr(co.agent)))}`);
  }

  const accepted = steps.filter((s) => (s as { kind: string }).kind === 'charge').length;
  expect('twelve purchases accepted on credit', accepted === 12, `${accepted}`);

  // ---- 2. over the limit: rejected on chain
  log('\n[2] compute-agent tries to buy past its limit');
  const over = await trade(C, B, 25, 'over limit: Company C is KYC BASIC');
  expect('over-limit purchase rejected on chain', !over.ok && !!over.error?.startsWith('CreditLimitExceeded'), over.error ?? 'accepted');
  if (hspGw) {
    // credit when it is safe, HSP when it is not: translate-agent offers the same sale for
    // payment now; Company C's payment agent checks the order and pays it from the treasury
    const pn = over.payNow;
    let delivered = false;
    if (pn) {
      log(`  translate-agent: no credit, pay now through HSP (${pn.requestId})`);
      // first retire the refused Tab: its signed call is public and could be replayed later
      const burn = await C.burnTab(BigInt(over.tabNonce!));
      step('tx', { label: 'compute-agent burns the nonce of its refused Tab', from: 'AGENT_C', fn: 'burnNonce', txHash: burn.hash, ok: burn.ok, gasUsed: burn.receipt.gasUsed.toString() });
      if (!burn.ok) throw new Error(`burnNonce failed: ${burn.error}`);
      const p = await hspGw.paymentAgent(keys.OWNER_C).payPurchase(
        { flowId: pn.flowId, requestId: pn.requestId, paymentUrl: pn.paymentUrl, issuedAt: pn.issuedAt },
        pn.sellerAgent,
        BigInt(over.amount),
        { agent: C.address, tabNonce: BigInt(over.tabNonce!) },
      );
      const done = await C.paid(B.url, pn.flowId);
      delivered = done.ok && done.paidVia === 'hsp';
      log(`  ${delivered ? 'ok ' : 'NO '} paid ${fmt(BigInt(over.amount))} through HSP in ${p.seconds}s, ${done.ok ? 'delivered' : done.error}`);
      step('paid-now', {
        buyer: C.name, seller: B.name, amount: over.amount, rail: 'hsp', status: p.status, hspRequestId: p.requestId, hspFlowId: p.flowId,
        txHash: p.txHash, seconds: p.seconds, timeline: p.timeline, attributionVerified: p.attributionVerified, delivered,
      });
    }
    expect('over-limit purchase paid now through HSP and delivered', delivered, pn ? pn.requestId : 'no HSP terms offered');
  }

  // ---- 3. cycle closes, nets, two payments settle it
  log('\n[3] clearing: net and settle');
  const treasuryBefore = await Promise.all(COMPANIES.map((co) => moneyOf(addr(co.owner))));
  const s1 = await settleCycle(gw, cycle1, () => true, { tamper: true });
  const treasuryAfter = await Promise.all(COMPANIES.map((co) => moneyOf(addr(co.owner))));
  const prefund = TWELVE.reduce((acc, [, , u]) => acc + usd(u * unit), 0n);
  const summary = {
    trades: Number(s1.cy.charges),
    grossVolume: s1.cy.gross.toString(),
    payments: s1.payments.length,
    netMoved: s1.cy.netMoved.toString(),
    prefundWithoutCredit: prefund.toString(),
    prefundWithTabula: '0',
    agentWalletsHeld: (await Promise.all(COMPANIES.map((co) => moneyOf(addr(co.agent))))).map(String),
    treasuryChange: COMPANIES.map((co, i) => ({ company: co.label, change: (treasuryAfter[i] - treasuryBefore[i]).toString() })),
  };
  result.summary = summary;
  log(`\n  ${summary.trades} purchases → ${summary.payments} payments,  ${fmt(s1.cy.gross)} traded → ${fmt(s1.cy.netMoved)} moved`);
  log(`  money the agents had to hold:  ${fmt(prefund)} paying per call → $0.00 on Tabula`);
  for (const t of summary.treasuryChange) {
    const ch = BigInt(t.change);
    log(`  ${t.company}: treasury ${ch < 0n ? `paid ${fmt(-ch)}` : `received ${fmt(ch)}`}`);
  }
  expect('cycle nets to two payments', summary.trades === 12 && summary.payments === 2, `${summary.trades} -> ${summary.payments}`);
  const legsPaid = await Promise.all(s1.legIds.map(async (id) => (await L.getLeg(id)).status === 2));
  expect('both legs verified settled on chain', legsPaid.length === 2 && legsPaid.every(Boolean), JSON.stringify(legsPaid));
  expect('agent wallets never held money', summary.agentWalletsHeld.every((v) => v === '0'), summary.agentWalletsHeld.join(','));
  if (hspGw) {
    const called = [...hspGw.hsp.called];
    (result.hsp as Record<string, unknown>).toolsCalled = called;
    expect('all eight HSP tools called', called.length === 8, called.join(','));
  }

  if (process.env.TABULA_SKIP_OVERDUE !== '1') {
    // ---- 4. an agent that does not pay is frozen
    log('\n[4] overdue: compute-agent buys, its company does not settle');
    await freshCycle(isLocal ? 30n : 45n);
    const cycle2 = await L.currentCycle();
    await trade(C, A, 8, 'Company C buys on credit');
    const s2 = await settleCycle(gw, cycle2, () => false);
    const legC = s2.legIds[0];
    const due = (await L.getLeg(legC)).due;
    await waitUntil(due + 1n, `leg ${legC} due time passes`);
    await tx('DEPLOYER', d.ledger, ledgerAbi, 'flagOverdue', [legC], `keeper flags leg ${legC} overdue`);
    const mC = await L.member(addr('OWNER_C'));
    log(`  Company C frozen: ${mC.frozen}, limit ${fmt(await L.creditLimit(addr('OWNER_C')))}`);
    const frozenTry = await trade(C, B, 1, 'frozen company: next purchase');
    expect('overdue company frozen', mC.frozen, '');
    expect('frozen company purchase rejected on chain', !frozenTry.ok && !!frozenTry.error?.startsWith('MemberIsFrozen'), frozenTry.error ?? 'accepted');

    log('\n[5] Company C pays late, is unfrozen with a smaller line');
    const leg = await L.getLeg(legC);
    let p: Payment;
    let terms: import('./hsp.ts').Terms | undefined;
    if (hspGw) {
      const r = await termsOverA2A(legC);
      if (!r.payment) throw new Error(`leg ${legC}: honest terms refused: ${r.refused}`);
      p = r.payment;
      terms = r.terms;
    } else {
      p = await gw.payLeg(legC, keys.OWNER_C, keys[COMPANIES.find((x) => addr(x.owner) === leg.creditor)!.owner]);
    }
    step('payment', { legId: legC.toString(), rail: p.rail, payer: 'Company C', amount: p.amount.toString(), status: p.status, reference: p.reference, txHash: p.txHash, hspRequestId: p.requestId, seconds: p.seconds, late: true });
    await book(legC, COMPANIES.find((x) => addr(x.owner) === leg.creditor)!.owner, terms);
    const after = await L.member(addr('OWNER_C'));
    log(`  Company C frozen: ${after.frozen}, late ${after.lateLegs}, flags ${after.overdueFlags}, new limit ${fmt(await L.creditLimit(addr('OWNER_C')))}`);
    result.overdue = { legId: legC.toString(), frozenAfterFlag: mC.frozen, frozenAfterPay: after.frozen, limitAfter: (await L.creditLimit(addr('OWNER_C'))).toString() };
    expect('late payment unfreezes with a smaller line', !after.frozen && after.overdueFlags === 1 && after.lateLegs === 1, '');
  }

  result.checks = checks;
  const failed = checks.filter((k) => !k.ok);
  log(`\nchecks: ${checks.length - failed.length}/${checks.length} passed`);
  for (const k of failed) log(`  FAILED ${k.name}: ${k.detail}`);
  if (failed.length) process.exitCode = 1;

  for (const a of agents) await a.close();
  result.finishedAt = new Date().toISOString();
  result.links = { ledger: explorerAddress(chain, d.ledger) };
  const dir = join(repoRoot, 'demo', 'results');
  mkdirSync(dir, { recursive: true });
  // TABULA_RUN_LABEL=fork marks a rehearsal on a local fork so it is never mistaken for testnet evidence
  const label = process.env.TABULA_RUN_LABEL ? `-${process.env.TABULA_RUN_LABEL.replace(/[^a-z0-9]/gi, '')}` : '';
  const file = join(dir, `${chain.id === 31337 ? 'local' : chain.id}${label}-${result.startedAt!.toString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(result, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
  log(`\nresults: ${file}`);
  const deployerBal = await c.pub.getBalance({ address: addr('DEPLOYER') });
  log(`deployer gas balance left: ${formatEther(deployerBal)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
