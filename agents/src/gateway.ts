// Settlement payment rails. The ledger does not care how money reaches a leg's settlement
// address; it only reads the balance there. Two rails:
//
//  - MockGateway: offline stand-in. The payer signs the same EIP-3009
//    TransferWithAuthorization that HSP asks a USDC payer to sign, and a gateway key
//    submits it. Used locally and before HSP QA access is granted.
//  - HSP (hsp.ts): the real HashKey payment gateway through its MCP tools.
import { randomBytes } from 'node:crypto';
import { hashDomain, parseAbi, toHex, type Address, type Hex, type TypedDataDomain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { type Clients, type Deployment } from './chain.ts';
import { LedgerView, send, tokenAbi } from './ledger.ts';

export type Payment = {
  rail: 'mock' | 'hsp';
  payer: Address;
  payTo: Address;
  amount: bigint;
  txHash?: Hex;
  reference?: string; // HSP payment request id
  status: string;
  flowId?: string;
  requestId?: string;
  attributionVerified?: boolean;
  seconds?: number; // create_order to the last status seen
  timeline?: Record<string, number>; // seconds from create_order to each HSP status
};

export interface SettlementGateway {
  readonly rail: Payment['rail'];
  /** Pay what is still owed on a leg into its settlement address. */
  payLeg(legId: bigint, debtorKey: Hex, creditorKey: Hex): Promise<Payment>;
}

const TWA_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

const domainAbi = parseAbi([
  'function eip712Domain() view returns (bytes1, string, string, uint256, address, bytes32, uint256[])',
  'function name() view returns (string)',
  'function version() view returns (string)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
]);

/// The token's own EIP-712 domain: EIP-5267 when the token has it (OpenZeppelin), else
/// name() and version() (Circle FiatToken, the USDC HSP uses). Checked against the token's
/// DOMAIN_SEPARATOR so a wrong guess fails here instead of as an invalid signature on chain.
export async function tokenDomain(c: Clients, token: Address): Promise<TypedDataDomain> {
  let name: string;
  let version: string;
  try {
    const r = await c.pub.readContract({ address: token, abi: domainAbi, functionName: 'eip712Domain' });
    name = r[1];
    version = r[2];
  } catch {
    name = await c.pub.readContract({ address: token, abi: domainAbi, functionName: 'name' });
    version = await c.pub.readContract({ address: token, abi: domainAbi, functionName: 'version' });
  }
  const domain = { name, version, chainId: c.chain.id, verifyingContract: token };
  const onChain = await c.pub.readContract({ address: token, abi: domainAbi, functionName: 'DOMAIN_SEPARATOR' });
  const ours = hashDomain({
    domain,
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
    },
  });
  if (ours.toLowerCase() !== onChain.toLowerCase()) {
    throw new Error(`token ${token}: EIP-712 domain (${name}, ${version}) does not match DOMAIN_SEPARATOR`);
  }
  return domain;
}

export class MockGateway implements SettlementGateway {
  readonly rail = 'mock' as const;
  readonly c: Clients;
  readonly d: Deployment;
  readonly gatewayKey: Hex;
  private domain?: TypedDataDomain;

  constructor(c: Clients, d: Deployment, gatewayKey: Hex) {
    this.c = c;
    this.d = d;
    this.gatewayKey = gatewayKey;
  }

  async payLeg(legId: bigint, debtorKey: Hex): Promise<Payment> {
    const L = new LedgerView(this.c, this.d);
    const leg = await L.getLeg(legId);
    const payTo = await L.settlementAddress(legId);
    const amount = leg.amount - leg.paid;
    const payer = privateKeyToAccount(debtorKey);
    const latest = await this.c.pub.getBlock({ blockTag: 'latest' });
    const message = {
      from: payer.address,
      to: payTo,
      value: amount,
      validAfter: latest.timestamp - 60n,
      validBefore: latest.timestamp + 300n,
      nonce: toHex(randomBytes(32)) as Hex,
    };
    this.domain ??= await tokenDomain(this.c, this.d.token);
    const signature = await payer.signTypedData({
      domain: this.domain,
      types: TWA_TYPES,
      primaryType: 'TransferWithAuthorization',
      message,
    });
    const r = await send(this.c, this.gatewayKey, this.d.token, tokenAbi, 'transferWithAuthorization', [
      message.from,
      message.to,
      message.value,
      message.validAfter,
      message.validBefore,
      message.nonce,
      signature,
    ]);
    return {
      rail: 'mock',
      payer: payer.address,
      payTo,
      amount,
      txHash: r.hash,
      status: r.ok ? 'payment-finalized' : `failed: ${r.error}`,
    };
  }
}
