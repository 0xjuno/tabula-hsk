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
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { keccak256, toHex, stringToHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { type Clients, type Deployment } from './chain.ts';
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
};

/** What a seller needs to take payment now through HSP (implemented by hsp.ts SellerDesk). */
export interface PayNowDesk {
  openPurchase(amount: bigint, label: string): Promise<{ flowId: string; requestId: string; paymentUrl?: string; issuedAt: number; payTo: Address }>;
  isPaid(terms: { flowId: string; requestId: string; issuedAt: number }, buyerAgent: Address, amount: bigint): Promise<{ ok: boolean; status: string; txHash?: Hex }>;
}

const CREDIT_REFUSED = /^(CreditLimitExceeded|MemberIsFrozen|AgentCapExceeded)\b/;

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
    const qr = await fetch(`${sellerUrl}/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: jsonOut({ service, buyerAgent: this.address, units }),
    });
    if (!qr.ok) throw new Error(`quote failed: ${await qr.text()}`);
    const quote = (await qr.json()) as { tab: Record<string, string>; ledger: Address; chainId: number };
    if (quote.ledger.toLowerCase() !== this.d.ledger.toLowerCase() || quote.chainId !== this.c.chain.id)
      throw new Error('seller quoted a different ledger');
    const tab = tabFromJson(quote.tab);
    tab.nonce = BigInt(toHex(randomBytes(32)));

    const account = privateKeyToAccount(this.key);
    const signature = await account.signTypedData({
      domain: tabDomain(this.c.chain.id, this.d.ledger),
      types: TAB_TYPES,
      primaryType: 'Tab',
      message: tab,
    });
    const pr = await fetch(`${sellerUrl}/purchase`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: jsonOut({ tab, signature }),
    });
    const out = (await pr.json()) as PurchaseOutcome;
    out.buyer = this.name;
    return out;
  }

  /** Tell the seller its HSP order was paid (by this agent's company) and collect the service. */
  async paid(sellerUrl: string, flowId: string): Promise<PurchaseOutcome> {
    const r = await fetch(`${sellerUrl}/paid`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: jsonOut({ flowId }) });
    const out = (await r.json()) as PurchaseOutcome;
    out.buyer = this.name;
    return out;
  }
}
