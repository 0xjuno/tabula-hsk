// HSP rail: a ledger leg is settled through HSP Agentic Payment (the QA MCP server), with the
// two sides played by two different agents, the way the track describes it.
//
// Receiving side, SettlementAgent (the company the leg is owed to):
//   create_order(merchant_name, pay_to = the leg's settlement address, amount = what is owed)
//   and hands the flow id to the paying company. In a deployment that hand-off is a message
//   between the two companies' agents; here both run in one process.
//
// Paying side, PaymentAgent (the company that owes; it holds the treasury key):
//   get_order(flow_id)   refuse unless the order matches the leg as the ledger has it:
//                        recipient, payer, token, chain, amount, no surcharge, and our merchant
//                        name (that one only proves HSP attributes the order to our team), and
//                        unless the leg is still unpaid (not in flight, not in its deposit
//                        address, not paid by us and waiting for the creditor)
//   estimate_fee         refuse if the fee HSP puts on top is over TABULA_HSP_MAX_FEE
//   prepare_payment      the EIP-712 TransferWithAuthorization, checked field by field again
//   sign, finalize_payment, submit_payment, query_payment until payment-finalized
//
// get_chain_config is read when the session opens, so a full settlement calls all eight HSP
// tools. Every response is saved under demo/hsp/<chainId>/ as evidence.
//
// Where the money lands:
//   box      HSP pays on the ledger's chain in the ledger's token, to the leg's settlement
//            address; collect() proves it from the balance (HSK testnet with HSP's USDC).
//   receipt  HSP pays somewhere else (TABULA_SETTLE_CHAIN / TABULA_SETTLE_TOKEN, e.g. a
//            mainnet ledger while HSP QA pays on testnet), straight to the creditor's payout
//            address. The creditor's agent checks the transfer on that chain and books it on
//            the ledger with confirmPaid(). TABULA_SETTLE=receipt forces this mode.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { formatUnits, getAddress, keccak256, pad, parseAbi, parseUnits, stringToHex, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makeClients, pickChain, repoRoot, type Clients, type Deployment } from './chain.ts';
import { type Payment, type SettlementGateway } from './gateway.ts';
import { LedgerView, ledgerAbi, send, type SendResult } from './ledger.ts';
import { McpClient } from './mcp.ts';

export const HSP_MCP_URL = process.env.HSP_MCP_URL ?? 'https://mcp-qa.hashkeymerchant.com/';
export const MERCHANT_NAME = process.env.HSP_MERCHANT_NAME ?? 'Tabula';
export const HSP_TOOLS = [
  'get_chain_config',
  'create_order',
  'get_order',
  'estimate_fee',
  'prepare_payment',
  'finalize_payment',
  'submit_payment',
  'query_payment',
] as const;
// payment-safe: past the gateway's safe confirmation depth, enough to collect the leg.
// TABULA_HSP_WAIT=finalized keeps polling until HSP reports payment-finalized.
const FINAL = new Set(
  process.env.TABULA_HSP_WAIT === 'finalized' ? ['payment-finalized', 'payment-failed'] : ['payment-safe', 'payment-finalized', 'payment-failed'],
);

export type TokenChoice = {
  network: string;
  chainId: number;
  address: Address;
  coin: string;
  decimals: number;
  protocol: 'eip3009' | 'permit2';
  raw: unknown;
};

/** Terms the receiving side issued: an HSP order the payer can look up. legId is set for a
 *  settlement leg and absent for an immediate purchase. */
export type Terms = {
  legId?: bigint;
  flowId: string;
  requestId: string;
  paymentUrl?: string;
  issuedAt: number;
};

/** The paying side refused to sign; nothing was signed and no money moved. */
export class TermsRefused extends Error {
  override name = 'TermsRefused';
}

/** Walk get_chain_config and find the entry for our settlement token. */
export function findToken(cfg: unknown, token: Address, chainId: number): TokenChoice | undefined {
  const want = token.toLowerCase();
  let found: TokenChoice | undefined;
  const networks = new Map<number, string>();
  for (const n of ((cfg as { networks?: { chain_id?: number; name?: string }[] })?.networks ?? [])) {
    if (n.chain_id !== undefined && n.name) networks.set(Number(n.chain_id), n.name);
  }
  const walk = (node: unknown, ctx: Record<string, unknown>) => {
    if (found || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach((n) => walk(n, ctx));
    const o = node as Record<string, unknown>;
    const here = { ...ctx };
    for (const k of ['network', 'chain_id', 'chainId', 'name']) if (o[k] !== undefined && typeof o[k] !== 'object') here[k] = o[k];
    const addr = (o.address ?? o.contract_address) as string | undefined;
    if (typeof addr === 'string' && addr.toLowerCase() === want) {
      const cid = Number(here.chain_id ?? here.chainId ?? chainId);
      if (cid === chainId) {
        found = {
          network: networks.get(cid) ?? String(ctx.network ?? ctx.name ?? here.network ?? ''),
          chainId: cid,
          address: getAddress(addr),
          coin: String(o.symbol ?? o.coin ?? 'USDC'),
          decimals: Number(o.decimals ?? 6),
          protocol: String(o.payment_protocol ?? 'eip3009') as TokenChoice['protocol'],
          raw: o,
        };
      }
      return;
    }
    for (const v of Object.values(o)) walk(v, here);
  };
  walk(cfg, {});
  return found;
}

/** viem wants bigint for uint fields; HSP returns JSON strings. */
function coerce(types: Record<string, { name: string; type: string }[]>, type: string, value: any): any {
  const fields = types[type];
  if (!fields) {
    if (/^u?int\d*$/.test(type)) return BigInt(value);
    if (type.endsWith('[]')) return (value as unknown[]).map((v) => coerce(types, type.slice(0, -2), v));
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const f of fields) out[f.name] = coerce(types, f.type, value[f.name]);
  return out;
}

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const topicAddr = (a: Address) => pad(a.toLowerCase() as Hex, { size: 32 });

/** The token transfer from `from` to `to` inside one payment transaction on the chain HSP paid
 *  on, mined no earlier than `notBefore` (ms). No transaction hash, no transfer: we never go
 *  looking through old logs, where any earlier payment between the two would match. */
async function findTransfer(hsp: HspSession, txHash: Hex | undefined, from: Address, to: Address, notBefore: number): Promise<{ tx: Hex; value: bigint } | undefined> {
  if (!txHash || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) return undefined;
  const token = hsp.token.address;
  const r = await hsp.settle.pub.getTransactionReceipt({ hash: txHash });
  if (r.status !== 'success') return undefined;
  const block = await hsp.settle.pub.getBlock({ blockNumber: r.blockNumber });
  if (Number(block.timestamp) * 1000 < notBefore - 120_000) return undefined; // older than the order (2 min clock slack)
  const l = r.logs.find(
    (x) => getAddress(x.address) === token && x.topics[0] === TRANSFER_TOPIC && x.topics[1] === topicAddr(from) && x.topics[2] === topicAddr(to),
  );
  return l ? { tx: txHash, value: BigInt(l.data) } : undefined;
}

/**
 * Ask HSP about one of our own orders and accept it as paid only if HSP says so for this exact
 * order: our merchant name, the payment request id we issued, the payer and recipient we expect,
 * our token on our network, and a safe or final status. Returns the payment transaction.
 */
async function paidOrder(hsp: HspSession, terms: Terms, payer: Address, payTo: Address): Promise<{ tx?: Hex; status: string; problem?: string }> {
  const q = await hsp.call('query_payment', { flow_id: terms.flowId, expected_merchant_name: MERCHANT_NAME });
  const p = q?.payment ?? {};
  const status = String(p.status ?? q?.status ?? 'unknown');
  const problems: string[] = [];
  if (!['payment-safe', 'payment-finalized'].includes(status)) problems.push(`status ${status}`);
  if (q?.attribution_verified !== true) {
    // Since 2026-12-04 HSP QA's query_payment returns merchant_name "" and attribution_verified
    // false for every order, including ours that it verified on 12-01. Only in that case we
    // establish attribution from our own order record: get_order must show our merchant name for
    // the request id we issued. A different, non-empty merchant name is still refused, and the
    // request id, payer, recipient, token, network and the on-chain transfer are checked below.
    const named = typeof q?.merchant_name === 'string' && q.merchant_name !== '';
    if (named) problems.push(`merchant ${q.merchant_name}, not ${MERCHANT_NAME}`);
    else {
      const order = await hsp.call('get_order', { flow_id: terms.flowId });
      if (order?.merchant_name !== MERCHANT_NAME || order?.payment_request_id !== terms.requestId) {
        problems.push('merchant attribution not verified');
      }
    }
  }
  if (p.payment_request_id !== undefined && p.payment_request_id !== terms.requestId) problems.push(`request ${p.payment_request_id}`);
  if (p.payer_address !== undefined && !same(p.payer_address, payer)) problems.push(`payer ${p.payer_address}`);
  if (p.to_pay_address !== undefined && !same(p.to_pay_address, payTo)) problems.push(`recipient ${p.to_pay_address}`);
  if (p.token_address !== undefined && !same(p.token_address, hsp.token.address)) problems.push(`token ${p.token_address}`);
  if (p.chain !== undefined && p.chain !== `eip155:${hsp.settle.chain.id}`) problems.push(`network ${p.chain}`);
  const tx = [p.tx_signature, p.tx_hash, p.transaction_hash].find((h) => typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h)) as Hex | undefined;
  if (!tx) problems.push('no payment transaction');
  return { tx, status, problem: problems.length ? problems.join('; ') : undefined };
}

const secondsSince = (t: number) => Math.round((Date.now() - t) / 100) / 10;
const same = (a: unknown, b: string) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) && getAddress(a) === getAddress(b);

async function confirm(lines: string[]): Promise<void> {
  const mode = process.env.TABULA_HSP_CONFIRM ?? 'prompt';
  console.log(lines.map((l) => `    | ${l}`).join('\n'));
  if (mode === 'auto') return;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question('    approve? (yes/no) ')).trim().toLowerCase();
  rl.close();
  if (a !== 'yes' && a !== 'y') throw new TermsRefused('payment not approved by the operator');
}

/** One MCP session with HSP, shared by both sides in this process. Records which tools ran. */
export class HspSession {
  readonly mcp: McpClient;
  readonly c: Clients; // the ledger's chain
  readonly d: Deployment;
  readonly settle: Clients; // the chain HSP pays on
  readonly token: TokenChoice; // the token HSP pays with
  readonly mode: 'box' | 'receipt';
  readonly called = new Set<string>();

  private constructor(mcp: McpClient, c: Clients, d: Deployment, settle: Clients, token: TokenChoice, mode: 'box' | 'receipt') {
    this.mcp = mcp;
    this.c = c;
    this.d = d;
    this.settle = settle;
    this.token = token;
    this.mode = mode;
  }

  /** Where a leg's payment must go: its settlement address, or the creditor's payout address. */
  async payToFor(L: LedgerView, legId: bigint, creditor: Address): Promise<{ payTo: Address; what: string }> {
    if (this.mode === 'box') return { payTo: await L.settlementAddress(legId), what: "the leg's settlement address" };
    return { payTo: (await L.member(creditor)).payout, what: "the creditor's payout address" };
  }

  static async connect(c: Clients, d: Deployment): Promise<HspSession> {
    const settle = process.env.TABULA_SETTLE_CHAIN ? makeClients(pickChain(process.env.TABULA_SETTLE_CHAIN)) : c;
    const settleToken = getAddress((process.env.TABULA_SETTLE_TOKEN as Address | undefined) ?? d.token);
    const mode =
      process.env.TABULA_SETTLE === 'receipt' || settle.chain.id !== c.chain.id || settleToken !== getAddress(d.token) ? 'receipt' : 'box';
    const mcp = new McpClient(HSP_MCP_URL);
    const info = await mcp.initialize();
    const tools = await mcp.listTools();
    keep(c.chain.id, 'tools.json', { server: info?.serverInfo, tools });
    const names = new Set(tools.map((t) => t.name.split(/[.:/]/).pop()));
    const missing = HSP_TOOLS.filter((t) => !names.has(t));
    if (missing.length) throw new Error(`HSP MCP is missing tools: ${missing.join(', ')}`);
    const cfg = await mcp.call('get_chain_config', {});
    keep(c.chain.id, 'chain-config.json', cfg);
    const token = findToken(cfg, settleToken, settle.chain.id);
    if (!token)
      throw new Error(
        `HSP does not list ${settleToken} on chain ${settle.chain.id}; deploy the ledger with SETTLEMENT_TOKEN set to an HSP token, or pay elsewhere with TABULA_SETTLE_CHAIN and TABULA_SETTLE_TOKEN (see demo/hsp/${c.chain.id}/chain-config.json)`,
      );
    if (token.protocol !== 'eip3009') throw new Error(`token protocol ${token.protocol} not supported by this rail yet`);
    // leg amounts are in the ledger token's units; paying them in another token only works if
    // both count in the same units
    const ledgerDecimals = Number(
      await c.pub.readContract({ address: d.token, abi: parseAbi(['function decimals() view returns (uint8)']), functionName: 'decimals' }),
    );
    if (token.decimals !== ledgerDecimals) throw new Error(`HSP token has ${token.decimals} decimals, the ledger token ${ledgerDecimals}`);
    const s = new HspSession(mcp, c, d, settle, token, mode);
    s.called.add('get_chain_config');
    return s;
  }

  async call(tool: (typeof HSP_TOOLS)[number], args: Record<string, unknown>, evidence?: string): Promise<any> {
    this.called.add(tool);
    const r = await this.mcp.call(tool, args);
    if (evidence) keep(this.c.chain.id, evidence, r);
    return r;
  }
}

// evidence of every HSP call, per chain (demo/hsp/<chainId>/). Local runs and labelled
// rehearsals (TABULA_RUN_LABEL, e.g. a fork) go to their own git-ignored folders.
// File names carry ids that come from the other company (request ids); only plain characters
// survive, so a name can never climb out of the folder.
function keep(chainId: number, name: string, v: unknown) {
  const label = process.env.TABULA_RUN_LABEL?.replace(/[^a-z0-9]/gi, '');
  const dir = join(repoRoot, 'demo', 'hsp', label ? `${chainId}-${label}` : String(chainId));
  mkdirSync(dir, { recursive: true });
  const safe = name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 120);
  writeFileSync(join(dir, safe), JSON.stringify(v, null, 2) + '\n');
}

// What this process's payment agents have paid, kept on disk so a restart does not forget a
// payment the creditor has not confirmed yet (agents/.state/, git-ignored).
type PaidRecord = { requestId: string; flowId: string; txHash?: string; amount: string; status: 'submitting' | 'paid' | 'failed'; at: string };
type PayState = { legs: Record<string, PaidRecord>; cash: Record<string, string> };
function stateFile(hsp: HspSession) {
  // a local chain redeploys the ledger at the same address; its genesis time tells deployments apart
  const genesis = (hsp.d as Deployment & { genesis?: number }).genesis ?? 0;
  const label = process.env.TABULA_RUN_LABEL ? `-${process.env.TABULA_RUN_LABEL.replace(/[^a-z0-9]/gi, '')}` : '';
  return join(repoRoot, 'agents', '.state', `hsp-payments-${hsp.c.chain.id}-${hsp.d.ledger.toLowerCase()}-${genesis}${label}.json`);
}
function loadState(hsp: HspSession): PayState {
  try {
    return JSON.parse(readFileSync(stateFile(hsp), 'utf8')) as PayState;
  } catch {
    return { legs: {}, cash: {} };
  }
}
function saveState(hsp: HspSession, s: PayState) {
  mkdirSync(join(repoRoot, 'agents', '.state'), { recursive: true });
  writeFileSync(stateFile(hsp), JSON.stringify(s, null, 2) + '\n');
}
const inFlight = new Set<string>();

/** Receiving side: the creditor company's agent opens an HSP order for what it is owed. */
export class SettlementAgent {
  readonly hsp: HspSession;
  readonly L: LedgerView;
  readonly me: Address;
  private readonly key: Hex;

  constructor(hsp: HspSession, L: LedgerView, creditorKey: Hex) {
    this.hsp = hsp;
    this.L = L;
    this.key = creditorKey;
    this.me = privateKeyToAccount(creditorKey).address;
  }

  /**
   * Receipt mode: book a leg as paid on the ledger. The proof is this company's own HSP order
   * (the terms it issued), not anything the debtor says: HSP must report that order paid by the
   * leg's debtor to our payout address, and the transfer in that transaction must be on chain,
   * mined after the order, for at least what is owed. Only the creditor can do this, and only
   * for what it is owed.
   */
  async confirmReceipt(legId: bigint, terms: Terms): Promise<SendResult & { booked: bigint; paymentTx: Hex }> {
    if (terms.legId !== legId) throw new Error(`terms ${terms.requestId} are not for leg ${legId}`);
    const leg = await this.L.getLeg(legId);
    if (getAddress(leg.creditor) !== this.me) throw new Error(`leg ${legId} is not owed to ${this.me}`);
    const payout = (await this.L.member(this.me)).payout;
    const owed = leg.amount - leg.paid;
    const hsp = await paidOrder(this.hsp, terms, leg.debtor, payout);
    if (hsp.problem) throw new Error(`leg ${legId}: HSP order ${terms.requestId} is not a payment of this leg (${hsp.problem})`);
    const transfer = await findTransfer(this.hsp, hsp.tx, leg.debtor, payout, terms.issuedAt);
    if (!transfer) throw new Error(`leg ${legId}: transaction ${hsp.tx} has no transfer of ${this.hsp.token.address} from ${leg.debtor} to ${payout} after the order`);
    if (transfer.value < owed) throw new Error(`leg ${legId}: received ${transfer.value}, owed ${owed}; not confirming a short payment`);
    const rid = terms.requestId;
    const ref = rid.length <= 32 ? stringToHex(rid, { size: 32 }) : keccak256(stringToHex(rid));
    const r = await send(this.hsp.c, this.key, this.hsp.d.ledger, ledgerAbi, 'confirmPaid', [legId, owed, BigInt(this.hsp.settle.chain.id), transfer.tx, ref]);
    return { ...r, booked: owed, paymentTx: transfer.tx };
  }

  /**
   * Open an HSP order for a leg owed to this company. pay_to is the leg's settlement address,
   * not the company wallet: that is what lets the ledger verify the payment from a balance.
   * `override` exists only to show what the paying side does with dishonest terms.
   */
  async issueTerms(legId: bigint, override?: { payTo?: Address; amount?: bigint; note?: string }): Promise<Terms> {
    const leg = await this.L.getLeg(legId);
    if (getAddress(leg.creditor) !== this.me) throw new Error(`leg ${legId} is owed to ${leg.creditor}, not ${this.me}`);
    const t = this.hsp.token;
    const payTo = override?.payTo ?? (await this.hsp.payToFor(this.L, legId, leg.creditor)).payTo;
    const amount = override?.amount ?? (await owedNow(this.hsp, this.L, legId, leg));
    if (amount <= 0n) throw new Error(`leg ${legId} has nothing left to pay`);
    const value = formatUnits(amount, t.decimals);
    const id = `tabula-leg-${legId}-${toHex(randomBytes(4)).slice(2)}`;
    const label = override?.note ?? `Tabula leg ${legId}`;
    const issuedAt = Date.now();
    const order = await this.hsp.call(
      'create_order',
      {
        merchant_name: MERCHANT_NAME,
        pay_to: payTo,
        cart_mandate: {
          contents: {
            id,
            user_cart_confirmation_required: false,
            cart_expiry: new Date(Date.now() + 15 * 60_000).toISOString(),
            merchant_name: MERCHANT_NAME,
            payment_request: {
              method_data: [
                {
                  supported_methods: 'https://www.x402.org/',
                  data: { x402Version: 2, network: t.network, chain_id: t.chainId, contract_address: t.address, coin: t.coin, pay_to: payTo },
                },
              ],
              details: {
                id,
                display_items: [{ label, amount: { currency: 'USD', value } }],
                total: { label: 'Tabula net settlement', amount: { currency: 'USD', value } },
              },
            },
          },
        },
      },
      `order-${id}.json`,
    );
    return { legId, flowId: order.flow_id, requestId: order.payment_request_id, paymentUrl: order.payment_url, issuedAt };
  }
}

/** What is still to pay on a leg: the open amount, minus anything already sitting in its
 *  deposit address waiting for collect (box mode). */
async function owedNow(hsp: HspSession, L: LedgerView, legId: bigint, leg: { amount: bigint; paid: bigint }): Promise<bigint> {
  let owed = leg.amount - leg.paid;
  if (hsp.mode === 'box') owed -= await L.tokenBalance(await L.settlementAddress(legId));
  return owed;
}

/**
 * Seller side of an immediate purchase: when the ledger will not take a purchase on credit,
 * the selling agent opens an HSP order payable to its own company's payout address, and
 * delivers only after HSP reports the payment and the transfer is on chain.
 */
export class SellerDesk {
  readonly hsp: HspSession;
  readonly L: LedgerView;
  readonly agent: Address;

  constructor(hsp: HspSession, L: LedgerView, sellerAgent: Address) {
    this.hsp = hsp;
    this.L = L;
    this.agent = sellerAgent;
  }

  async openPurchase(amount: bigint, label: string): Promise<Terms & { payTo: Address }> {
    const company = await this.L.agentOf(this.agent);
    const payTo = (await this.L.member(company)).payout;
    const t = this.hsp.token;
    const value = formatUnits(amount, t.decimals);
    const id = `tabula-buy-${toHex(randomBytes(5)).slice(2)}`;
    const issuedAt = Date.now();
    const order = await this.hsp.call(
      'create_order',
      {
        merchant_name: MERCHANT_NAME,
        pay_to: payTo,
        cart_mandate: {
          contents: {
            id,
            user_cart_confirmation_required: false,
            cart_expiry: new Date(Date.now() + 15 * 60_000).toISOString(),
            merchant_name: MERCHANT_NAME,
            payment_request: {
              method_data: [
                { supported_methods: 'https://www.x402.org/', data: { x402Version: 2, network: t.network, chain_id: t.chainId, contract_address: t.address, coin: t.coin, pay_to: payTo } },
              ],
              details: { id, display_items: [{ label, amount: { currency: 'USD', value } }], total: { label: 'Tabula purchase, paid now', amount: { currency: 'USD', value } } },
            },
          },
        },
      },
      `order-${id}.json`,
    );
    return { flowId: order.flow_id, requestId: order.payment_request_id, paymentUrl: order.payment_url, issuedAt, payTo };
  }

  /**
   * Paid when HSP reports this exact order (ours, our request id) paid by the buyer agent's
   * company to our payout address, and the transfer in that transaction is on chain, mined after
   * the order, for at least the price. A payment transaction is accepted once per desk.
   */
  async isPaid(terms: Terms, buyerAgent: Address, amount: bigint): Promise<{ ok: boolean; status: string; txHash?: Hex }> {
    const buyer = await this.L.agentOf(buyerAgent);
    const payTo = (await this.L.member(await this.L.agentOf(this.agent))).payout;
    const hsp = await paidOrder(this.hsp, terms, buyer, payTo);
    if (hsp.problem) return { ok: false, status: `${hsp.status}: ${hsp.problem}` };
    if (this.used.has(hsp.tx!.toLowerCase())) return { ok: false, status: `transaction ${hsp.tx} already used for another sale` };
    const tr = await findTransfer(this.hsp, hsp.tx, buyer, payTo, terms.issuedAt);
    if (!tr || tr.value < amount) return { ok: false, status: `${hsp.status}: transfer missing or short` };
    this.used.add(tr.tx.toLowerCase());
    return { ok: true, status: hsp.status, txHash: tr.tx };
  }

  private used = new Set<string>();
}

/** Paying side: the debtor company's payment agent. Holds the treasury key, pays only legs. */
export class PaymentAgent {
  readonly hsp: HspSession;
  readonly L: LedgerView;
  readonly account: ReturnType<typeof privateKeyToAccount>;

  constructor(hsp: HspSession, L: LedgerView, treasuryKey: Hex) {
    this.hsp = hsp;
    this.L = L;
    this.account = privateKeyToAccount(treasuryKey);
  }

  /** Read the order back from HSP and compare it with what the ledger says is due. */
  private async verifyOrder(terms: Terms, payTo: Address, what: string, owed: bigint, subject: string, extra: string[] = []) {
    const t = this.hsp.token;
    const order = await this.hsp.call('get_order', { flow_id: terms.flowId }, `get-${terms.requestId}.json`);
    const p = [...extra];
    if (order?.merchant_name !== MERCHANT_NAME) p.push(`merchant_name ${order?.merchant_name}`);
    if (order?.status !== 'payment-required') p.push(`order status ${order?.status}`);
    const methods = (order?.method_data ?? []) as Record<string, unknown>[];
    if (methods.length !== 1) p.push(`${methods.length} payment methods, expected 1`);
    const m = methods[0] ?? {};
    if (!same(m.pay_to, payTo)) p.push(`pay_to ${m.pay_to} is not ${what} ${payTo}`);
    if (Number(m.chain_id) !== this.hsp.settle.chain.id) p.push(`chain ${m.chain_id}, payments settle on ${this.hsp.settle.chain.id}`);
    if (!same(m.contract_address, this.hsp.token.address)) p.push(`token ${m.contract_address}, payments settle in ${this.hsp.token.address}`);
    const usd = order?.payment_amount;
    let asked = -1n;
    try {
      asked = usd?.currency === 'USD' ? parseUnits(String(usd.value), t.decimals) : -1n;
    } catch {
      /* not a number */
    }
    if (asked !== owed) p.push(`amount ${usd?.value} ${usd?.currency}, ${subject} is ${formatUnits(owed, t.decimals)}`);
    const mods = order?.cartmandate?.contents?.payment_request?.details?.modifiers;
    if (Array.isArray(mods) && mods.length) p.push('the order carries a surcharge');
    if (p.length) throw new TermsRefused(`terms do not match ${subject}: ${p.join('; ')}`);
    return order;
  }

  /**
   * A settlement leg: the order must match the leg on chain, and the leg must not already be
   * paid: not in flight here, not sitting in its deposit address, not paid by us and waiting for
   * the creditor's confirmation. Throws TermsRefused.
   */
  async checkTerms(terms: Terms) {
    if (terms.legId === undefined) throw new TermsRefused('terms name no ledger leg');
    const leg = await this.L.getLeg(terms.legId);
    const { payTo: box, what } = await this.hsp.payToFor(this.L, terms.legId, leg.creditor);
    const owed = await owedNow(this.hsp, this.L, terms.legId, leg);
    const p: string[] = [];
    if (leg.status !== 1 && leg.status !== 3) p.push(`leg is not open (status ${leg.status})`);
    if (getAddress(leg.debtor) !== this.account.address) p.push(`payer: the leg is owed by ${leg.debtor}, not this treasury`);
    if (owed <= 0n) p.push('the leg is already funded and waits for collect');
    const key = `${this.hsp.d.ledger}:${terms.legId}`;
    if (inFlight.has(key)) p.push('a payment for this leg is already in progress');
    const rec = loadState(this.hsp).legs[String(terms.legId)];
    if (rec?.status === 'paid' && BigInt(rec.amount) >= owed)
      p.push(`already paid through HSP ${rec.requestId} (${rec.txHash ?? 'no tx'}), waiting for the creditor to book it`);
    if (rec?.status === 'submitting') p.push(`an earlier payment through HSP ${rec.requestId} never finished; check it before paying again`);
    if (p.length) throw new TermsRefused(`terms do not match ledger leg ${terms.legId}: ${p.join('; ')}`);
    const order = await this.verifyOrder(terms, box, what, owed, `ledger leg ${terms.legId}`);
    return { order, leg, box, owed };
  }

  /** Pay a settlement leg through HSP after checking the terms against the ledger. */
  async payTerms(terms: Terms): Promise<Payment> {
    const { box, owed } = await this.checkTerms(terms);
    const key = `${this.hsp.d.ledger}:${terms.legId}`;
    inFlight.add(key);
    const record = (status: PaidRecord['status'], txHash?: string) => {
      const s = loadState(this.hsp);
      s.legs[String(terms.legId)] = { requestId: terms.requestId, flowId: terms.flowId, txHash, amount: owed.toString(), status, at: new Date().toISOString() };
      saveState(this.hsp, s);
    };
    try {
      const p = await this.payOrder(terms, box, owed, `leg ${terms.legId}`, () => record('submitting'));
      record('paid', p.txHash);
      return p;
    } catch (e) {
      // a refusal never reached HSP; anything later is recorded so a person can look before paying again
      if (!(e instanceof TermsRefused)) record('failed');
      throw e;
    } finally {
      inFlight.delete(key);
    }
  }

  /**
   * Pay for a purchase the ledger would not take on credit (over the company limit, or the
   * company is frozen). Pays only if: the buying agent is this company's, it has burned the
   * nonce of the refused Tab (so that Tab can never be recorded later), the payment keeps the
   * agent inside its per-cycle cap counting credit and cash together, and the order pays the
   * seller agent's company at the quoted price.
   */
  async payPurchase(terms: Terms, sellerAgent: Address, quoted: bigint, buyer: { agent: Address; tabNonce: bigint }): Promise<Payment> {
    const p: string[] = [];
    if (getAddress(await this.L.agentOf(buyer.agent)) !== this.account.address) p.push(`agent ${buyer.agent} does not belong to this company`);
    if (!(await this.L.read<boolean>('nonceUsed', [buyer.agent, buyer.tabNonce]))) p.push('the refused Tab is still live; the agent must burn its nonce first');
    const cycle = await this.L.currentCycle();
    const cashKey = `${cycle}:${buyer.agent.toLowerCase()}`;
    const st = loadState(this.hsp);
    const spent = (await this.L.read<bigint>('agentSpent', [cycle, buyer.agent])) + BigInt(st.cash[cashKey] ?? '0');
    const cap = await this.L.read<bigint>('agentCap', [buyer.agent]);
    if (spent + quoted > cap) p.push(`over the agent's cap: ${formatUnits(spent + quoted, this.hsp.token.decimals)} of ${formatUnits(cap, this.hsp.token.decimals)} this cycle`);
    const seller = await this.L.agentOf(sellerAgent);
    if (/^0x0{40}$/.test(seller)) p.push(`seller agent ${sellerAgent} belongs to no member`);
    if (p.length) throw new TermsRefused(`not paying for this purchase: ${p.join('; ')}`);
    const payTo = (await this.L.member(seller)).payout;
    await this.verifyOrder(terms, payTo, "the seller company's payout address", quoted, 'the quoted price');
    const pay = await this.payOrder(terms, payTo, quoted, 'purchase');
    const after = loadState(this.hsp);
    after.cash[cashKey] = (BigInt(after.cash[cashKey] ?? '0') + quoted).toString();
    saveState(this.hsp, after);
    return pay;
  }

  /** A plain payment to a known address (the timing probe): same checks, no ledger lookup. */
  async payPlain(terms: Terms, payTo: Address, amount: bigint): Promise<Payment> {
    await this.verifyOrder(terms, payTo, 'the agreed recipient', amount, 'the agreed amount');
    return this.payOrder(terms, payTo, amount, 'payment');
  }

  /** Fee check, prepare, field-by-field check of what is signed, sign, submit, wait. Throws
   *  unless HSP reports the payment safe or final. */
  private async payOrder(terms: Terms, box: Address, owed: bigint, subject: string, beforeSubmit?: () => void): Promise<Payment> {
    const t = this.hsp.token;
    const payer = this.account.address;
    const maxFee = BigInt(process.env.TABULA_HSP_MAX_FEE ?? (10n ** BigInt(t.decimals)).toString());
    const started = Date.now();
    // timings count from the order; an issue time from another process that makes no sense is ignored
    const t0 = terms.issuedAt <= started && terms.issuedAt > started - 3_600_000 ? terms.issuedAt : started;

    // quote first: HSP adds the network fee on top when it does not advance gas
    const now = Math.floor(Date.now() / 1000);
    const quoteBody = {
      x402Version: 2,
      accepted: { scheme: 'exact', network: `eip155:${t.chainId}`, asset: t.address, payTo: box, amount: '0', maxTimeoutSeconds: 3600, extra: { protocol: t.protocol } },
      payload: { signature: '', authorization: { from: payer, to: box, value: '0', validAfter: '0', validBefore: String(now + 3600), nonce: toHex(randomBytes(32)) } },
    };
    const quote = await this.hsp.call(
      'estimate_fee',
      { merchant_name: MERCHANT_NAME, payment_request_id: terms.requestId, payment_payload: Buffer.from(JSON.stringify(quoteBody)).toString('base64') },
      `fee-${terms.requestId}.json`,
    );
    const quoted = BigInt(quote?.token_total_raw ?? -1);
    if (quoted < owed) throw new TermsRefused(`quote ${quoted} is below ${subject} ${owed}; it would stay short`);
    if (quoted - owed > maxFee) throw new TermsRefused(`fee ${quoted - owed} on top of ${subject} is over the cap ${maxFee}`);

    const prep = await this.hsp.call('prepare_payment', { flow_id: terms.flowId, payer, protocol: t.protocol }, `prepare-${terms.requestId}.json`);
    const e = prep.eip712 as { domain: any; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: any };
    const p: string[] = [];
    if (!same(prep.pay_to, box)) p.push(`pay_to ${prep.pay_to} != ${box}`);
    if (!same(prep.payer, payer)) p.push(`payer ${prep.payer} != ${payer}`);
    if (e.primaryType !== 'TransferWithAuthorization') p.push(`primaryType ${e.primaryType}`);
    if (!same(e.domain.verifyingContract, this.hsp.token.address)) p.push(`token ${e.domain.verifyingContract}`);
    if (Number(e.domain.chainId) !== this.hsp.settle.chain.id) p.push(`chainId ${e.domain.chainId}`);
    if (!same(e.message.to, box)) p.push(`authorization to ${e.message.to}`);
    if (!same(e.message.from, payer)) p.push(`authorization from ${e.message.from}`);
    const value = BigInt(e.message.value);
    if (value < owed) p.push(`authorization value ${value} < leg ${owed}`);
    if (value > owed + maxFee) p.push(`authorization value ${value} > leg ${owed} + fee cap ${maxFee}`);
    if (BigInt(prep.token_total_raw) !== value) p.push(`token_total_raw ${prep.token_total_raw} != signed value ${value}`);
    // the authorization must be short-lived: a signature that stays valid for days could be
    // submitted long after we were told the payment failed
    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    if (BigInt(e.message.validAfter ?? 0) > nowSec) p.push(`authorization not valid before ${e.message.validAfter}`);
    if (BigInt(e.message.validBefore ?? 0) > nowSec + 7200n) p.push(`authorization valid until ${e.message.validBefore}, more than two hours`);
    if (p.length) throw new TermsRefused(`refusing to sign HSP payment for ${subject}: ${p.join('; ')}`);

    await confirm([
      `${subject}, HSP request ${terms.requestId}`,
      `recipient (${this.hsp.mode === 'box' ? 'leg settlement address' : 'creditor payout       '}): ${box}`,
      `payer (company treasury):           ${payer}`,
      `token_total_raw:                    ${value} (leg ${owed}, fee ${value - owed})`,
      `quote expires:                      ${prep.quote_expires_at}`,
    ]);

    const { EIP712Domain: _drop, ...types } = e.types;
    const signature = await this.account.signTypedData({
      domain: { ...e.domain, chainId: Number(e.domain.chainId) },
      types,
      primaryType: e.primaryType,
      message: coerce(types, e.primaryType, e.message),
    });
    const fin = await this.hsp.call('finalize_payment', {
      signature,
      payment_payload: prep.payment_payload,
      payment_mandate_contents: prep.payment_mandate_contents,
      cart_hash: prep.cart_hash,
    });
    beforeSubmit?.();
    const sub = await this.hsp.call('submit_payment', { payment_mandate_json: fin.payment_mandate_json }, `submit-${terms.requestId}.json`);

    let q: any;
    let status = String(sub?.status ?? 'payment-submitted');
    const pollMs = Number(process.env.TABULA_HSP_POLL_MS ?? 5_000);
    // seconds from create_order to the first time each status was seen
    const timeline: Record<string, number> = { 'payment-submitted': secondsSince(t0) };
    for (;;) {
      q = await this.hsp.call('query_payment', { flow_id: terms.flowId, expected_merchant_name: MERCHANT_NAME });
      const next = q?.payment?.status ?? q?.status ?? status;
      if (next !== status || timeline[next] === undefined) {
        timeline[next] ??= secondsSince(t0);
        console.log(`    HSP ${terms.requestId}: ${next} (${timeline[next]}s)`);
      }
      status = next;
      if (FINAL.has(status)) break;
      if (Date.now() - started > 15 * 60_000) break;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    keep(this.hsp.c.chain.id, `query-${terms.requestId}.json`, q);
    if (!['payment-safe', 'payment-finalized'].includes(status)) {
      throw new Error(`HSP payment ${terms.requestId} for ${subject} ended ${status}; not reported as paid`);
    }
    const txHash = [q?.payment?.tx_signature, q?.payment?.tx_hash, q?.payment?.transaction_hash].find(
      (h) => typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h),
    ) as Hex | undefined;
    return {
      rail: 'hsp',
      payer,
      payTo: box,
      amount: value,
      txHash,
      status,
      reference: `${terms.requestId}`,
      flowId: terms.flowId,
      requestId: terms.requestId,
      attributionVerified: q?.attribution_verified === true,
      seconds: secondsSince(t0),
      timeline,
    };
  }
}

/** Both sides wired together: the creditor's agent issues terms, the debtor's agent pays them. */
export class HspGateway implements SettlementGateway {
  readonly rail = 'hsp' as const;
  readonly hsp: HspSession;
  readonly L: LedgerView;

  constructor(hsp: HspSession, L: LedgerView) {
    this.hsp = hsp;
    this.L = L;
  }

  static async connect(c: Clients, d: Deployment): Promise<HspGateway> {
    return new HspGateway(await HspSession.connect(c, d), new LedgerView(c, d));
  }

  creditorAgent(key: Hex) {
    return new SettlementAgent(this.hsp, this.L, key);
  }

  paymentAgent(key: Hex) {
    return new PaymentAgent(this.hsp, this.L, key);
  }

  async payLeg(legId: bigint, debtorKey: Hex, creditorKey: Hex): Promise<Payment> {
    const terms = await this.creditorAgent(creditorKey).issueTerms(legId);
    return this.paymentAgent(debtorKey).payTerms(terms);
  }
}
