// HSP rail: pays a settlement leg through HSP Agentic Payment (QA MCP server).
//
// Flow per leg (HSP guide, revision 2026-10-30):
//   create_order(merchant_name, pay_to = leg settlement address, cart_mandate in USD)
//   prepare_payment(flow_id, payer, protocol)  -> eip712 to sign
//   [verify recipient, payer, token, amount against the ledger leg; confirm]
//   sign eip712 with the company treasury key
//   finalize_payment(signature, payment_payload, payment_mandate_contents, cart_hash)
//   submit_payment(payment_mandate_json)
//   query_payment every 15 s until payment-finalized (or safe / failed)
//
// The ledger then verifies the payment by reading the settlement address balance, so a
// wrong or partial payment can never mark a leg settled.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { formatUnits, getAddress, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { repoRoot, type Clients, type Deployment } from './chain.ts';
import { type Payment, type SettlementGateway } from './gateway.ts';
import { McpClient } from './mcp.ts';

export const HSP_MCP_URL = process.env.HSP_MCP_URL ?? 'https://mcp-qa.hashkeymerchant.com/';
export const MERCHANT_NAME = process.env.HSP_MERCHANT_NAME ?? 'Tabula';
const REQUIRED_TOOLS = [
  'get_chain_config',
  'create_order',
  'get_order',
  'prepare_payment',
  'finalize_payment',
  'estimate_fee',
  'submit_payment',
  'query_payment',
];
const FINAL = new Set(['payment-finalized', 'payment-safe', 'payment-failed']);

export type TokenChoice = {
  network: string;
  chainId: number;
  address: Address;
  coin: string;
  decimals: number;
  protocol: 'eip3009' | 'permit2';
  raw: unknown;
};

// evidence of every HSP call, per chain (demo/hsp/<chainId>/); local runs are git-ignored
function keep(chainId: number, name: string, v: unknown) {
  const dir = join(repoRoot, 'demo', 'hsp', String(chainId));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(v, null, 2) + '\n');
}

/** Walk get_chain_config and find the entry for our settlement token. */
export function findToken(cfg: unknown, token: Address, chainId: number): TokenChoice | undefined {
  const want = token.toLowerCase();
  let found: TokenChoice | undefined;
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
          network: String(ctx.network ?? ctx.name ?? here.network ?? ''),
          chainId: cid,
          address: getAddress(addr),
          coin: String(o.coin ?? o.symbol ?? 'USDC'),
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

async function confirm(lines: string[]): Promise<void> {
  const mode = process.env.TABULA_HSP_CONFIRM ?? 'prompt';
  console.log(lines.map((l) => `    | ${l}`).join('\n'));
  if (mode === 'auto') return;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question('    approve? (yes/no) ')).trim().toLowerCase();
  rl.close();
  if (a !== 'yes' && a !== 'y') throw new Error('payment not approved');
}

export class HspGateway implements SettlementGateway {
  readonly rail = 'hsp' as const;
  readonly mcp: McpClient;
  readonly c: Clients;
  readonly d: Deployment;
  readonly token: TokenChoice;
  readonly externalChainId?: number;

  constructor(mcp: McpClient, c: Clients, d: Deployment, token: TokenChoice) {
    this.mcp = mcp;
    this.c = c;
    this.d = d;
    this.token = token;
    if (token.chainId !== c.chain.id) this.externalChainId = token.chainId;
  }

  static async connect(c: Clients, d: Deployment): Promise<HspGateway> {
    const mcp = new McpClient(HSP_MCP_URL);
    const info = await mcp.initialize();
    const tools = await mcp.listTools();
    keep(c.chain.id, 'tools.json', { server: info?.serverInfo, tools });
    const names = new Set(tools.map((t) => t.name.split(/[.:/]/).pop()));
    const missing = REQUIRED_TOOLS.filter((t) => !names.has(t));
    if (missing.length) throw new Error(`HSP MCP is missing tools: ${missing.join(', ')}`);
    const cfg = await mcp.call('get_chain_config', {});
    keep(c.chain.id, 'chain-config.json', cfg);
    // Same chain: the ledger token must be an HSP token, and payments go to deposit addresses.
    // Otherwise (HSP_PAYMENT_CHAIN_ID + HSP_PAYMENT_TOKEN): HSP settles on that chain straight
    // to the creditor and the ledger's attestor books the payment (attestExternalPayment).
    const extChain = process.env.HSP_PAYMENT_CHAIN_ID ? Number(process.env.HSP_PAYMENT_CHAIN_ID) : undefined;
    const extToken = process.env.HSP_PAYMENT_TOKEN as Address | undefined;
    const token =
      extChain !== undefined && extToken ? findToken(cfg, extToken, extChain) : findToken(cfg, d.token, c.chain.id);
    if (!token)
      throw new Error(
        extChain !== undefined
          ? `HSP does not list token ${extToken} on chain ${extChain} (see demo/hsp/${c.chain.id}/chain-config.json)`
          : `HSP does not list the ledger token ${d.token} on chain ${c.chain.id}; deploy the ledger with SETTLEMENT_TOKEN set to an HSP token, or set HSP_PAYMENT_CHAIN_ID and HSP_PAYMENT_TOKEN for an external rail (see demo/hsp/${c.chain.id}/chain-config.json)`,
      );
    if (token.protocol !== 'eip3009') throw new Error(`token protocol ${token.protocol} not supported by this rail yet`);
    return new HspGateway(mcp, c, d, token);
  }

  async pay(payerKey: Hex, payTo: Address, amount: bigint, memo: string): Promise<Payment> {
    const account = privateKeyToAccount(payerKey);
    const payer = account.address;
    const t = this.token;
    const value = formatUnits(amount, t.decimals);
    const cartId = `${memo.replace(/\s+/g, '-')}-${toHex(randomBytes(4)).slice(2)}`;
    const expiry = new Date(Date.now() + 15 * 60_000).toISOString();

    const order = await this.mcp.call('create_order', {
      merchant_name: MERCHANT_NAME,
      pay_to: payTo,
      cart_mandate: {
        contents: {
          id: cartId,
          user_cart_confirmation_required: false,
          cart_expiry: expiry,
          merchant_name: MERCHANT_NAME,
          payment_request: {
            method_data: [
              {
                supported_methods: 'https://www.x402.org/',
                data: {
                  x402Version: 2,
                  network: t.network,
                  chain_id: t.chainId,
                  contract_address: t.address,
                  coin: t.coin,
                  pay_to: payTo,
                },
              },
            ],
            details: {
              id: cartId,
              display_items: [{ label: memo, amount: { currency: 'USD', value } }],
              total: { label: 'Tabula net settlement', amount: { currency: 'USD', value } },
            },
          },
        },
      },
    });
    const flowId = order.flow_id as string;
    const requestId = order.payment_request_id as string;
    keep(this.c.chain.id, `order-${cartId}.json`, order);

    const prep = await this.mcp.call('prepare_payment', { flow_id: flowId, payer, protocol: t.protocol });
    keep(this.c.chain.id, `prepare-${cartId}.json`, { ...prep, eip712: prep.eip712 });
    const e = prep.eip712 as { domain: any; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: any };

    // verify before signing: the money must go to the leg's settlement address, from the
    // treasury, in the ledger token, on this chain, for at least the leg amount
    const problems: string[] = [];
    if (getAddress(prep.pay_to) !== getAddress(payTo)) problems.push(`pay_to ${prep.pay_to} != ${payTo}`);
    if (getAddress(prep.payer) !== payer) problems.push(`payer ${prep.payer} != ${payer}`);
    if (e.primaryType !== 'TransferWithAuthorization') problems.push(`primaryType ${e.primaryType}`);
    if (getAddress(e.domain.verifyingContract) !== getAddress(t.address)) problems.push(`token ${e.domain.verifyingContract}`);
    if (Number(e.domain.chainId) !== t.chainId) problems.push(`chainId ${e.domain.chainId}`);
    if (getAddress(e.message.to) !== getAddress(payTo)) problems.push(`authorization to ${e.message.to}`);
    if (getAddress(e.message.from) !== payer) problems.push(`authorization from ${e.message.from}`);
    if (BigInt(e.message.value) < amount) problems.push(`authorization value ${e.message.value} < leg ${amount}`);
    if (problems.length) throw new Error(`refusing to sign HSP payment: ${problems.join('; ')}`);

    await confirm([
      `recipient (leg settlement address): ${payTo}`,
      `payer (company treasury):           ${payer}`,
      `token_total_raw:                    ${prep.token_total_raw} raw units (leg ${amount})`,
      `quote expires:                      ${prep.quote_expires_at}`,
    ]);

    const { EIP712Domain: _drop, ...types } = e.types;
    const signature = await account.signTypedData({
      domain: { ...e.domain, chainId: Number(e.domain.chainId) },
      types,
      primaryType: e.primaryType,
      message: coerce(types, e.primaryType, e.message),
    });

    const fin = await this.mcp.call('finalize_payment', {
      signature,
      payment_payload: prep.payment_payload,
      payment_mandate_contents: prep.payment_mandate_contents,
      cart_hash: prep.cart_hash,
    });
    const sub = await this.mcp.call('submit_payment', { payment_mandate_json: fin.payment_mandate_json });
    keep(this.c.chain.id, `submit-${cartId}.json`, sub);

    const started = Date.now();
    let q: any;
    for (;;) {
      q = await this.mcp.call('query_payment', { flow_id: flowId, expected_merchant_name: MERCHANT_NAME });
      const status = q?.payment?.status ?? q?.status;
      console.log(`    HSP ${requestId}: ${status}`);
      if (FINAL.has(status)) break;
      if (Date.now() - started > 10 * 60_000) break;
      await new Promise((r) => setTimeout(r, 15_000));
    }
    keep(this.c.chain.id, `query-${cartId}.json`, q);
    const status = q?.payment?.status ?? q?.status ?? 'unknown';
    return {
      rail: 'hsp',
      payer,
      payTo,
      amount,
      txHash: (q?.payment?.tx_signature || undefined) as Hex | undefined,
      reference: `flow ${flowId} / request ${requestId} / attribution ${q?.attribution_verified}`,
      status,
    };
  }
}
