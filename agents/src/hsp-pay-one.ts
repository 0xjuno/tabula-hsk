// One plain HSP payment between two of our company treasuries, timed from create_order to each
// status HSP reports. This is where the seconds in the README come from.
//
//   TABULA_CHAIN=hsk-testnet node src/hsp-pay-one.ts [usd=1] [payer=OWNER_A] [payee=OWNER_C]
//
// Set TABULA_HSP_WAIT=finalized to keep polling past payment-safe until payment-finalized, and
// TABULA_SETTLE_CHAIN / TABULA_SETTLE_TOKEN to pay on another network (see hsp.ts).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { formatUnits, parseAbi, parseUnits, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { explorerTx, loadDeployment, loadKeys, makeClients, pickChain, repoRoot, type Role } from './chain.ts';
import { LedgerView } from './ledger.ts';
import { HspSession, MERCHANT_NAME, PaymentAgent } from './hsp.ts';

const [usdArg = '1', payerRole = 'OWNER_A', payeeRole = 'OWNER_C'] = process.argv.slice(2);
const chain = pickChain(process.env.TABULA_CHAIN ?? 'hsk-testnet');
const c = makeClients(chain);
const d = loadDeployment(chain);
const keys = loadKeys(chain);
const hsp = await HspSession.connect(c, d);
const t = hsp.token;
const amount = parseUnits(usdArg, t.decimals);
const payTo = privateKeyToAccount(keys[payeeRole as Role]).address;
const value = formatUnits(amount, t.decimals);
const id = `tabula-probe-${toHex(randomBytes(5)).slice(2)}`;

console.log(`HSP ${hsp.mcp.url}  ${t.coin} ${t.address} on ${hsp.settle.chain.name}`);
console.log(`paying $${value} from ${payerRole} to ${payeeRole} ${payTo}`);
const issuedAt = Date.now();
const order = await hsp.call(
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
          method_data: [{ supported_methods: 'https://www.x402.org/', data: { x402Version: 2, network: t.network, chain_id: t.chainId, contract_address: t.address, coin: t.coin, pay_to: payTo } }],
          details: { id, display_items: [{ label: 'Tabula timing probe', amount: { currency: 'USD', value } }], total: { label: 'Tabula timing probe', amount: { currency: 'USD', value } } },
        },
      },
    },
  },
  `order-${id}.json`,
);
// balance of the payee in the token HSP pays with, on the network it pays on
const balanceOf = () =>
  hsp.settle.pub.readContract({ address: t.address, abi: parseAbi(['function balanceOf(address) view returns (uint256)']), functionName: 'balanceOf', args: [payTo] });
const before = await balanceOf();
const p = await new PaymentAgent(hsp, new LedgerView(c, d), keys[payerRole as Role]).payPlain(
  { flowId: order.flow_id, requestId: order.payment_request_id, paymentUrl: order.payment_url, issuedAt },
  payTo,
  amount,
);
const out = {
  at: new Date(issuedAt).toISOString(),
  chainId: hsp.settle.chain.id,
  token: t.address,
  amountUsd: value,
  signedRaw: p.amount.toString(),
  payer: p.payer,
  payTo,
  hspRequestId: p.requestId,
  hspFlowId: p.flowId,
  paymentUrl: order.payment_url,
  status: p.status,
  attributionVerified: p.attributionVerified,
  secondsToStatus: p.timeline,
  txHash: p.txHash,
  explorer: p.txHash ? explorerTx(hsp.settle.chain, p.txHash) : undefined,
  payeeBalanceBefore: before.toString(),
  payeeBalanceAfter: (await balanceOf()).toString(),
  toolsCalled: [...hsp.called],
};
const dir = join(repoRoot, 'demo', 'results');
mkdirSync(dir, { recursive: true });
const file = join(dir, `${chain.id}-hsp-one-${out.at.replace(/[:.]/g, '-')}.json`);
writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out.secondsToStatus));
console.log(`${p.status}${p.txHash ? `  ${out.explorer}` : ''}`);
console.log(`results: ${file}`);
