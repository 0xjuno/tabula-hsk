// A service agent. It sells services over HTTP on credit and buys from other agents.
//
// Seller side:  POST /quote    -> credit terms (amount, serviceRef, deadline)
//               POST /purchase -> buyer's signed Tab; the seller records it on the ledger,
//                                 and delivers only if the ledger accepted it. When the
//                                 ledger refuses credit (over the limit, frozen, agent cap)
//                                 and the seller has an HSP desk, it answers 402 with an
//                                 HSP order to pay now instead.
//               POST /paid     -> { flowId }: delivers once HSP reports that order paid
//                                 and the transfer is on chain.
// Buyer side:   buy(url, service) -> quote, sign the Tab (EIP-712), purchase.
//               paid(url, flowId) -> after the buyer's company paid the HSP order.
//
// The same skills are on A2A (agent card at /.well-known/agent-card.json, JSON-RPC
// message/send at /a2a, see a2a.ts), and the buyer side uses A2A. A2A also carries
// settlement terms between companies: the company owed a leg sends its HSP order to the
// debtor's agent, whose company payment agent checks and pays it, or refuses.
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { keccak256, toHex, stringToHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { type Clients, type Deployment } from './chain.ts';
import { a2aSend, agentCard, reply, requestData, type A2AMessage } from './a2a.ts';
import { ledgerAbi, send, tabDomain, TAB_TYPES, usd, type Tab, type SendResult } from './ledger.ts';

export type Service = { id: string; title: string; priceUsd: number };

export type PayNow = { flowId: string; requestId: string; paymentUrl?: string; issuedAt: number; payTo: Address; amount: string; sellerAgent: Address };

export type PurchaseOutcome = {
  ok: boolean;
  buyer: string;
  seller: string;
  service: string;
  amount: string;
  txHash?: Hex;
  error?: string;
  output?: string;
  payNow?: PayNow; // credit refused: pay this HSP order now
  paidVia?: 'credit' | 'hsp';
  tabNonce?: string; // set by the buyer: the nonce of the Tab it signed
};

/** What a seller needs to take payment now through HSP (implemented by hsp.ts SellerDesk). */
export interface PayNowDesk {
  openPurchase(amount: bigint, label: string): Promise<{ flowId: string; requestId: string; paymentUrl?: string; issuedAt: number; payTo: Address }>;
  isPaid(terms: { flowId: string; requestId: string; issuedAt: number }, buyerAgent: Address, amount: bigint): Promise<{ ok: boolean; status: string; txHash?: Hex }>;
}

/** The company's payment agent, reached through this agent for settlement terms over A2A. */
export interface Treasury {
  readonly company: string;
  payTerms(terms: { legId?: bigint; flowId: string; requestId: string; paymentUrl?: string; issuedAt: number }): Promise<unknown>;
}

// Pay now is offered when the company has no room on its line. An agent over its own cap gets
// nothing: the cap is there to stop that key, not to move its spending to cash.
const CREDIT_REFUSED = /^(CreditLimitExceeded|MemberIsFrozen)\b/;

type Quote = { tab: Tab; service: Service; expires: number };

const jsonOut = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

function tabFromJson(o: Record<string, string>): Tab {
  return {
    buyerAgent: o.buyerAgent as Address,
    sellerAgent: o.sellerAgent as Address,
    amount: BigInt(o.amount),
    serviceRef: o.serviceRef as Hex,
    nonce: BigInt(o.nonce),
    deadline: BigInt(o.deadline),
  };
}

export class Agent {
  readonly address: Address;
  private server?: Server;
  private quotes = new Map<string, Quote>();
  url = '';
  /** When true, a rejected Tab is still submitted so the revert is mined (demo evidence). */
  recordRejections = true;
  /** Set to take payment now through HSP when the ledger refuses credit. */
  desk?: PayNowDesk;
  /** Set to accept settlement terms from other companies over A2A. */
  treasury?: Treasury;
  private pending = new Map<string, { tab: Tab; service: Service; terms: PayNow }>();

  readonly name: string;
  readonly key: Hex;
  readonly services: Service[];
  readonly c: Clients;
  readonly d: Deployment;

  constructor(name: string, key: Hex, services: Service[], c: Clients, d: Deployment) {
    this.name = name;
    this.key = key;
    this.services = services;
    this.c = c;
    this.d = d;
    this.address = privateKeyToAccount(key).address;
  }

  // ------------------------------------------------------------------ seller

  async listen(port: number): Promise<void> {
    this.server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const reply = (code: number, v: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(jsonOut(v));
      };
      try {
        const input = body ? JSON.parse(body) : {};
        if (req.method === 'GET' && req.url === '/catalog') {
          return reply(200, { agent: this.name, address: this.address, services: this.services });
        }
        if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') return reply(200, this.card());
        if (req.method === 'POST' && req.url === '/a2a') return reply(200, await this.a2a(input));
        if (req.method === 'POST' && req.url === '/quote') return reply(200, await this.quote(input));
        if (req.method === 'POST' && req.url === '/purchase') {
          const out = await this.fulfil(tabFromJson(input.tab), input.signature as Hex);
          return reply(out.ok ? 200 : 402, out);
        }
        if (req.method === 'POST' && req.url === '/paid') {
          const out = await this.deliverPaid(String(input.flowId));
          return reply(out.ok ? 200 : 402, out);
        }
        reply(404, { error: 'not found' });
      } catch (e) {
        reply(400, { error: (e as Error).message });
      }
    });
    await new Promise<void>((r) => this.server!.listen(port, '127.0.0.1', () => r()));
    this.url = `http://127.0.0.1:${port}`;
  }

  async close(): Promise<void> {
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  card() {
    const skills = [
      { id: 'catalog', name: 'Catalog', description: 'Services and prices in USD.', tags: ['catalog'], examples: ['catalog'] },
      { id: 'quote', name: 'Quote on credit', description: 'Credit terms for a service: the EIP-712 Tab the buyer agent signs. Data part {kind: "tabula/quote", service, buyerAgent, units}.', tags: ['credit', 'tabula'] },
      { id: 'purchase', name: 'Purchase on credit', description: 'Submit the signed Tab. Delivered if the Tabula ledger accepts it; if it refuses credit, the reply carries an HSP order to pay now. Data part {kind: "tabula/purchase", tab, signature}.', tags: ['credit', 'hsp', 'tabula'] },
      { id: 'paid', name: 'Paid through HSP', description: 'The HSP order for a refused purchase was paid; deliver after checking it. Data part {kind: "tabula/paid", flowId}.', tags: ['hsp', 'payment'] },
    ];
    if (this.treasury)
      skills.push({ id: 'settlement-terms', name: 'Settlement terms', description: `HSP order for a Tabula settlement leg owed by ${this.treasury.company}. Checked against the ledger leg before anything is signed; paid or refused with the reason. Data part {kind: "tabula/settlement-terms", legId, flowId, requestId, issuedAt}.`, tags: ['hsp', 'settlement', 'a2a'] });
    return agentCard({ name: this.name, description: `${this.name} sells ${this.services.map((x) => x.title).join(', ')} on credit through the Tabula ledger (${this.c.chain.name}).`, url: this.url, skills });
  }

  private async a2a(rpc: { id?: unknown; method?: string; params?: { message?: A2AMessage } }) {
    try {
      return await this.a2aHandle(rpc);
    } catch (e) {
      return { jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32000, message: (e as Error).message } };
    }
  }

  private async a2aHandle(rpc: { id?: unknown; method?: string; params?: { message?: A2AMessage } }) {
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id: rpc.id ?? null, result });
    const err = (code: number, message: string) => ({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code, message } });
    if (rpc.method !== 'message/send') return err(-32601, `method not found: ${rpc.method}`);
    const ctx = rpc.params?.message?.contextId;
    const d = requestData(rpc.params?.message);
    if (!d) return err(-32602, 'expected a data part with a kind, or the text "catalog"');
    switch (d.kind) {
      case 'tabula/catalog':
        return ok(reply({ kind: 'tabula/catalog', agent: this.name, address: this.address, ledger: this.d.ledger, chainId: this.c.chain.id, services: this.services }, ctx));
      case 'tabula/quote':
        return ok(reply({ kind: 'tabula/quote', ...(await this.quote(d as never)) }, ctx));
      case 'tabula/purchase':
        return ok(reply({ kind: 'tabula/purchase-result', ...(await this.fulfil(tabFromJson(d.tab as Record<string, string>), d.signature as Hex)) }, ctx));
      case 'tabula/paid':
        return ok(reply({ kind: 'tabula/purchase-result', ...(await this.deliverPaid(String(d.flowId))) }, ctx));
      case 'tabula/settlement-terms': {
        if (!this.treasury) return err(-32602, 'this agent does not take settlement terms');
        // ids from another company end up in file names and HSP calls: plain characters only
        if (!/^\d{1,12}$/.test(String(d.legId)) || !/^[A-Za-z0-9-]{8,64}$/.test(String(d.flowId)) || !/^[A-Za-z0-9._-]{1,64}$/.test(String(d.requestId)))
          return err(-32602, 'legId, flowId or requestId is malformed');
        // the issue time is ours (when the terms arrived), not whatever the sender claims
        const terms = { legId: BigInt(String(d.legId)), flowId: String(d.flowId), requestId: String(d.requestId), issuedAt: Date.now() };
        try {
          const payment = await this.treasury.payTerms(terms);
          return ok(reply({ kind: 'tabula/settlement-paid', legId: d.legId, payment }, ctx));
        } catch (e) {
          const kind = (e as Error).name === 'TermsRefused' ? 'tabula/settlement-refused' : 'tabula/settlement-failed';
          return ok(reply({ kind, legId: d.legId, requestId: d.requestId, reason: (e as Error).message }, ctx));
        }
      }
      default:
        return err(-32602, `unknown kind ${String(d.kind)}`);
    }
  }

  private async quote(input: { service: string; buyerAgent: Address; units?: number }) {
    const service = this.services.find((s) => s.id === input.service);
    if (!service) throw new Error(`unknown service ${input.service}`);
    const requestId = toHex(randomBytes(16));
    const now = BigInt(Math.floor(Date.now() / 1000));
    const tab: Tab = {
      buyerAgent: input.buyerAgent,
      sellerAgent: this.address,
      amount: usd(service.priceUsd * (input.units ?? 1)),
      serviceRef: keccak256(stringToHex(`${this.name}:${service.id}:${requestId}`)),
      nonce: 0n, // the buyer picks its own nonce
      deadline: now + 600n,
    };
    this.quotes.set(tab.serviceRef, { tab, service, expires: Number(tab.deadline) });
    return { tab, service, ledger: this.d.ledger, chainId: this.c.chain.id };
  }

  private async fulfil(tab: Tab, signature: Hex): Promise<PurchaseOutcome> {
    const q = this.quotes.get(tab.serviceRef);
    if (!q) throw new Error('no such quote');
    if (tab.amount !== q.tab.amount || tab.sellerAgent !== this.address || tab.deadline !== q.tab.deadline)
      throw new Error('tab does not match the quote');
    this.quotes.delete(tab.serviceRef);

    const r: SendResult = await send(
      this.c,
      this.key,
      this.d.ledger,
      ledgerAbi,
      'recordCharge',
      [tab, signature],
      { recordRejection: this.recordRejections },
    );
    const base = {
      buyer: tab.buyerAgent,
      seller: this.name,
      service: q.service.id,
      amount: tab.amount.toString(),
      txHash: r.hash,
    };
    if (!r.ok) {
      if (!this.desk || !CREDIT_REFUSED.test(r.error ?? '')) return { ...base, ok: false, error: r.error };
      // no credit for this buyer right now: offer to sell for payment now, through HSP
      const t = await this.desk.openPurchase(tab.amount, `${q.service.title}, paid now`);
      const payNow: PayNow = { ...t, amount: tab.amount.toString(), sellerAgent: this.address };
      this.pending.set(t.flowId, { tab, service: q.service, terms: payNow });
      return { ...base, ok: false, error: r.error, payNow };
    }
    return { ...base, ok: true, paidVia: 'credit', output: `${q.service.title}: delivered at block ${r.receipt.blockNumber}` };
  }

  private async deliverPaid(flowId: string): Promise<PurchaseOutcome> {
    const p = this.pending.get(flowId);
    if (!p || !this.desk) throw new Error('no such order');
    const check = await this.desk.isPaid(p.terms, p.tab.buyerAgent, p.tab.amount);
    const base = { buyer: p.tab.buyerAgent, seller: this.name, service: p.service.id, amount: p.tab.amount.toString(), txHash: check.txHash };
    if (!check.ok) return { ...base, ok: false, error: `HSP order ${p.terms.requestId} not paid yet (${check.status})` };
    this.pending.delete(flowId);
    return { ...base, ok: true, paidVia: 'hsp', output: `${p.service.title}: delivered, paid through HSP ${p.terms.requestId}` };
  }

  // ------------------------------------------------------------------- buyer

  async buy(sellerUrl: string, service: string, units = 1): Promise<PurchaseOutcome> {
    const quote = (await a2aSend(sellerUrl, { kind: 'tabula/quote', service, buyerAgent: this.address, units })) as unknown as {
      tab: Record<string, string>;
      ledger: Address;
      chainId: number;
    };
    if (quote.ledger.toLowerCase() !== this.d.ledger.toLowerCase() || quote.chainId !== this.c.chain.id)
      throw new Error('seller quoted a different ledger');
    const tab = tabFromJson(quote.tab);
    // sign only the advertised price: catalog price x units, and only to the agent we asked
    const catalog = (await a2aSend(sellerUrl, { kind: 'tabula/catalog' })) as unknown as { address: Address; services: Service[] };
    const listed = catalog.services?.find((s) => s.id === service);
    if (!listed) throw new Error(`seller does not list ${service}`);
    if (tab.amount !== usd(listed.priceUsd * units)) throw new Error(`quote ${tab.amount} does not match the listed price ${usd(listed.priceUsd * units)}`);
    if (tab.sellerAgent.toLowerCase() !== catalog.address.toLowerCase()) throw new Error('quote names another seller agent');
    if (tab.buyerAgent.toLowerCase() !== this.address.toLowerCase()) throw new Error('quote names another buyer agent');
    tab.nonce = BigInt(toHex(randomBytes(32)));

    const account = privateKeyToAccount(this.key);
    const signature = await account.signTypedData({
      domain: tabDomain(this.c.chain.id, this.d.ledger),
      types: TAB_TYPES,
      primaryType: 'Tab',
      message: tab,
    });
    const out = (await a2aSend(sellerUrl, { kind: 'tabula/purchase', tab: JSON.parse(jsonOut(tab)), signature })) as unknown as PurchaseOutcome;
    out.buyer = this.name;
    out.tabNonce = tab.nonce.toString(); // ours, not the seller's word
    return out;
  }

  /**
   * Retire the nonce of a Tab the ledger refused, so the signed Tab (public in the failed
   * transaction) can never be recorded later. Done before the company pays for the same
   * purchase another way.
   */
  async burnTab(nonce: bigint): Promise<SendResult> {
    return send(this.c, this.key, this.d.ledger, ledgerAbi, 'burnNonce', [nonce]);
  }

  /** Tell the seller its HSP order was paid (by this agent's company) and collect the service. */
  async paid(sellerUrl: string, flowId: string): Promise<PurchaseOutcome> {
    const out = (await a2aSend(sellerUrl, { kind: 'tabula/paid', flowId })) as unknown as PurchaseOutcome;
    out.buyer = this.name;
    return out;
  }
}
