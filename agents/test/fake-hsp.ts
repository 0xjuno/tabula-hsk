// TEST FIXTURE. A stand-in for the HSP QA MCP server with the same eight tool names, used
// to exercise agents/src/hsp.ts end to end on a local chain before QA access exists. It
// answers tools/call over SSE (like a Streamable HTTP server may) and settles by submitting
// the payer's EIP-3009 authorization to the local MockUSDC. Response shapes follow the HSP
// guide (revision 2026-10-30); the real server's exact schema may differ.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { defineChain, toHex, type Address, type Hex } from 'viem';
import { loadDeployment, loadKeys, makeClients, pickChain } from '../src/chain.ts';
import { send, tokenAbi } from '../src/ledger.ts';

const ledgerChain = pickChain();
const keys = loadKeys(ledgerChain);
const port = Number(process.env.FAKE_HSP_PORT ?? 4900);
// By default the fake settles on the ledger's chain in the ledger token. With
// FAKE_HSP_CHAIN_ID, FAKE_HSP_RPC and FAKE_HSP_TOKEN it settles on another chain instead,
// like an HSP QA gateway that settles outside HSK Chain.
const external = process.env.FAKE_HSP_CHAIN_ID
  ? defineChain({
      id: Number(process.env.FAKE_HSP_CHAIN_ID),
      name: 'fake payment chain',
      nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [process.env.FAKE_HSP_RPC!] } },
    })
  : undefined;
const chain = external ?? ledgerChain;
const c = makeClients(chain);
const d = external
  ? ({ ...loadDeployment(ledgerChain), token: process.env.FAKE_HSP_TOKEN as Address } as ReturnType<typeof loadDeployment>)
  : loadDeployment(ledgerChain);

type Order = { flowId: string; requestId: string; payTo: Address; usd: string; merchant: string; message?: any; tx?: Hex; status: string };
const orders = new Map<string, Order>();

const tools: Record<string, (a: any) => Promise<any>> = {
  async get_chain_config() {
    return { networks: [{ network: 'local-anvil', chain_id: chain.id, tokens: [{ coin: 'USDC', address: d.token, decimals: 6, payment_protocol: 'eip3009' }] }] };
  },
  async create_order(a) {
    const flowId = `flow_${toHex(randomBytes(6)).slice(2)}`;
    const requestId = `pr_${toHex(randomBytes(6)).slice(2)}`;
    const usd = a.cart_mandate?.contents?.payment_request?.details?.total?.amount?.value;
    if (a.cart_mandate?.contents?.payment_request?.details?.total?.amount?.currency !== 'USD') throw new Error('amount.currency must be USD');
    orders.set(flowId, { flowId, requestId, payTo: a.pay_to, usd, merchant: a.merchant_name, status: 'created' });
    return { flow_id: flowId, payment_request_id: requestId, payment_url: `http://127.0.0.1:${port}/pay/${flowId}` };
  },
  async get_order(a) {
    return orders.get(a.flow_id);
  },
  async estimate_fee() {
    return { gas_fee_advanced: true, gas_fee: '0' };
  },
  async prepare_payment(a) {
    const o = orders.get(a.flow_id);
    if (!o) throw new Error('unknown flow');
    const now = Math.floor(Date.now() / 1000);
    const latest = Number((await c.pub.getBlock()).timestamp);
    const value = BigInt(Math.round(Number(o.usd) * 1e6)).toString();
    o.message = { from: a.payer, to: o.payTo, value, validAfter: String(latest - 60), validBefore: String(latest + 300), nonce: toHex(randomBytes(32)) };
    return {
      eip712: {
        domain: { name: 'Tabula Test USD', version: '1', chainId: String(chain.id), verifyingContract: d.token },
        types: {
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' },
          ],
          TransferWithAuthorization: [
            { name: 'from', type: 'address' },
            { name: 'to', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'validAfter', type: 'uint256' },
            { name: 'validBefore', type: 'uint256' },
            { name: 'nonce', type: 'bytes32' },
          ],
        },
        primaryType: 'TransferWithAuthorization',
        message: o.message,
      },
      cart_hash: toHex(randomBytes(32)).slice(2),
      token_total_raw: value,
      quote_expires_at: new Date((now + 300) * 1000).toISOString(),
      pay_to: o.payTo,
      payer: a.payer,
      payment_request_id: o.requestId,
      payment_payload: { payload: { signature: '' } },
      payment_mandate_contents: { flow_id: o.flowId },
    };
  },
  async finalize_payment(a) {
    if (!/^0x[0-9a-fA-F]{130}$/.test(a.signature)) throw new Error('signature must be 65 bytes');
    return { payment_mandate_json: JSON.stringify({ flow_id: a.payment_mandate_contents.flow_id, signature: a.signature }) };
  },
  async submit_payment(a) {
    const m = JSON.parse(a.payment_mandate_json);
    const o = orders.get(m.flow_id)!;
    const r = await send(c, keys.DEPLOYER, d.token, tokenAbi, 'transferWithAuthorization', [
      o.message.from, o.message.to, BigInt(o.message.value), BigInt(o.message.validAfter), BigInt(o.message.validBefore), o.message.nonce, m.signature,
    ]);
    o.tx = r.hash;
    o.status = r.ok ? 'payment-finalized' : 'payment-failed';
    return { status: 'payment-submitted', flow_id: o.flowId };
  },
  async query_payment(a) {
    const o = orders.get(a.flow_id)!;
    return {
      payment: { status: o.status, tx_signature: o.tx ?? '', to_pay_address: o.payTo, payer_address: o.message?.from, network: 'local-anvil' },
      attribution_verified: a.expected_merchant_name === o.merchant,
    };
  },
};

createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') return res.end('{"status":"ok"}');
  let body = '';
  for await (const ch of req) body += ch;
  const msg = JSON.parse(body || '{}');
  if (msg.id === undefined) {
    res.writeHead(202).end();
    return;
  }
  const out = (result: unknown, error?: string) =>
    JSON.stringify(error ? { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: error } } : { jsonrpc: '2.0', id: msg.id, result });
  try {
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fake-session' });
      return res.end(out({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-hsp', version: '0' } }));
    }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(out({ tools: Object.keys(tools).map((name) => ({ name, inputSchema: { type: 'object' } })) }));
    }
    if (msg.method === 'tools/call') {
      const t = tools[msg.params.name];
      let result: unknown;
      try {
        result = { content: [{ type: 'text', text: JSON.stringify(await t(msg.params.arguments)) }] };
      } catch (e) {
        result = { content: [{ type: 'text', text: (e as Error).message }], isError: true };
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(`event: message\ndata: ${out(result)}\n\n`);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(out(undefined, `unknown method ${msg.method}`));
  } catch (e) {
    res.writeHead(500).end(out(undefined, (e as Error).message));
  }
}).listen(port, '127.0.0.1', () => console.log(`fake HSP MCP on http://127.0.0.1:${port}/`));
