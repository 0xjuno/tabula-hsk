// HSP rail: pays a settlement leg through the HashKey payment gateway (HSP QA MCP server,
// tools get_chain_config, create_order, prepare_payment, finalize_payment, submit_payment,
// query_payment). The QA server only answers allowlisted IPs, so this file is wired on
// day 2 once access is granted. Until then the demo runs with TABULA_RAIL=mock, which signs
// the same EIP-3009 authorization the gateway asks for.
import { type Address, type Hex } from 'viem';
import { type Clients, type Deployment } from './chain.ts';
import { type Payment, type SettlementGateway } from './gateway.ts';

export class HspGateway implements SettlementGateway {
  readonly rail = 'hsp' as const;

  static async connect(_c: Clients, _d: Deployment): Promise<HspGateway> {
    throw new Error('HSP rail not wired yet: run with TABULA_RAIL=mock');
  }

  async pay(_payerKey: Hex, _payTo: Address, _amount: bigint, _memo: string): Promise<Payment> {
    throw new Error('not implemented');
  }
}
