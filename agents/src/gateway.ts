// Settlement payment rails. The ledger does not care how money reaches a leg's settlement
// address; it only reads the balance there. Two rails:
//
//  - MockGateway: offline stand-in. The payer signs the same EIP-3009
//    TransferWithAuthorization that HSP asks a USDC payer to sign, and a gateway key
//    submits it. Used locally and before HSP QA access is granted.
//  - HSP (hsp.ts): the real HashKey payment gateway through its MCP tools.
import { randomBytes } from 'node:crypto';
import { toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { type Clients, type Deployment } from './chain.ts';
import { send, tokenAbi } from './ledger.ts';

export type Payment = {
  rail: 'mock' | 'hsp';
  payer: Address;
  payTo: Address;
  amount: bigint;
  txHash?: Hex;
  reference?: string; // HSP flow id / payment request id
  status: string;
};

export interface SettlementGateway {
  readonly rail: Payment['rail'];
  /** Set when the rail settles on a different chain than the ledger. The payment then goes
   * straight to the creditor's payout address and the ledger attestor books it. */
  readonly externalChainId?: number;
  pay(payerKey: Hex, payTo: Address, amount: bigint, memo: string): Promise<Payment>;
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

export class MockGateway implements SettlementGateway {
  readonly rail = 'mock' as const;
  readonly c: Clients;
  readonly d: Deployment;
  readonly gatewayKey: Hex;

  constructor(c: Clients, d: Deployment, gatewayKey: Hex) {
    this.c = c;
    this.d = d;
    this.gatewayKey = gatewayKey;
  }

  async pay(payerKey: Hex, payTo: Address, amount: bigint): Promise<Payment> {
    const payer = privateKeyToAccount(payerKey);
    const latest = await this.c.pub.getBlock({ blockTag: 'latest' });
    const message = {
      from: payer.address,
      to: payTo,
      value: amount,
      validAfter: latest.timestamp - 60n,
      validBefore: latest.timestamp + 300n,
      nonce: toHex(randomBytes(32)) as Hex,
    };
    const signature = await payer.signTypedData({
      domain: { name: 'Tabula Test USD', version: '1', chainId: this.c.chain.id, verifyingContract: this.d.token },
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
