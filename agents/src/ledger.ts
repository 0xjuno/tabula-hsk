// Thin client for the TabulaLedger contract: tab signing, sending, error decoding.
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  encodeFunctionData,
  formatUnits,
  type Abi,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem';
import { loadAbi, type Clients, type Deployment } from './chain.ts';

export const ledgerAbi = loadAbi('TabulaLedger');
export const tokenAbi = loadAbi('MockUSDC');
export const kycAbi = loadAbi('MockKycSBT');

export type Tab = {
  buyerAgent: Address;
  sellerAgent: Address;
  amount: bigint;
  serviceRef: Hex;
  nonce: bigint;
  deadline: bigint;
};

export const TAB_TYPES = {
  Tab: [
    { name: 'buyerAgent', type: 'address' },
    { name: 'sellerAgent', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'serviceRef', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

export const BINDING_TYPES = {
  AgentBinding: [
    { name: 'member', type: 'address' },
    { name: 'agent', type: 'address' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

export function tabDomain(chainId: number, ledger: Address) {
  return { name: 'Tabula', version: '1', chainId, verifyingContract: ledger } as const;
}

export const usd = (n: number, decimals = 6) => BigInt(Math.round(n * 10 ** decimals));
export const fmt = (v: bigint, decimals = 6) => `$${Number(formatUnits(v, decimals)).toFixed(2)}`;

export type SendResult = {
  ok: boolean;
  hash: Hex;
  receipt: TransactionReceipt;
  error?: string; // decoded custom error, e.g. CreditLimitExceeded(member, exposure, limit)
};

/** Decode a revert from a simulation error into "Name(arg, arg)". */
export function decodeRevert(err: unknown, abi: Abi = ledgerAbi): string {
  if (err instanceof BaseError) {
    const rev = err.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (rev?.data?.errorName) {
      const args = (rev.data.args ?? []).map((a) => (typeof a === 'bigint' ? a.toString() : String(a)));
      return `${rev.data.errorName}(${args.join(', ')})`;
    }
    const raw = err.walk((e) => typeof (e as { data?: unknown }).data === 'string') as { data?: Hex } | null;
    if (raw?.data) {
      try {
        const d = decodeErrorResult({ abi, data: raw.data });
        return `${d.errorName}(${(d.args ?? []).map(String).join(', ')})`;
      } catch {
        /* fall through */
      }
    }
    return err.shortMessage;
  }
  return String(err);
}

/**
 * Send a ledger call. First simulate to learn the outcome. When the call would revert and
 * `recordRejection` is set, send it anyway with a fixed gas limit so the rejection is
 * mined and visible in the explorer (that is how the demo proves "rejected on chain").
 */
export async function send(
  c: Clients,
  key: Hex,
  to: Address,
  abi: Abi,
  functionName: string,
  args: readonly unknown[],
  opts: { recordRejection?: boolean; gas?: bigint } = {},
): Promise<SendResult> {
  const w = c.wallet(key);
  let error: string | undefined;
  let gas = opts.gas;
  try {
    await c.pub.simulateContract({ address: to, abi, functionName, args, account: w.account });
    if (!gas) {
      const est = await c.pub.estimateContractGas({ address: to, abi, functionName, args, account: w.account });
      gas = (est * 13n) / 10n;
    }
  } catch (e) {
    error = decodeRevert(e, abi);
    if (!opts.recordRejection) throw new Error(`${functionName} would revert: ${error}`);
    gas = gas ?? 400_000n;
  }
  const data = encodeFunctionData({ abi, functionName, args });
  const hash = await w.sendTransaction({ to, data, gas, chain: c.chain });
  const receipt = await c.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  const ok = receipt.status === 'success';
  return { ok, hash, receipt, error: ok ? undefined : (error ?? 'reverted') };
}

export async function chainTime(c: Clients): Promise<bigint> {
  const b = await c.pub.getBlock({ blockTag: 'latest' });
  return b.timestamp;
}

export class LedgerView {
  readonly c: Clients;
  readonly d: Deployment;

  constructor(c: Clients, d: Deployment) {
    this.c = c;
    this.d = d;
  }

  read<T>(functionName: string, args: readonly unknown[] = []): Promise<T> {
    return this.c.pub.readContract({ address: this.d.ledger, abi: ledgerAbi, functionName, args }) as Promise<T>;
  }

  currentCycle = () => this.read<bigint>('currentCycle');
  cycleEnd = (id: bigint) => this.read<bigint>('cycleEnd', [id]);
  creditLimit = (m: Address) => this.read<bigint>('creditLimit', [m]);
  exposureOf = (m: Address) => this.read<bigint>('exposureOf', [m]);
  availableCredit = (m: Address) => this.read<bigint>('availableCredit', [m]);
  legCount = () => this.read<bigint>('legCount');
  settlementAddress = (id: bigint) => this.read<Address>('settlementAddress', [id]);
  agentOf = (a: Address) => this.read<Address>('agentOf', [a]);

  async getLeg(id: bigint) {
    return this.read<{
      cycle: bigint;
      due: bigint;
      debtor: Address;
      creditor: Address;
      amount: bigint;
      paid: bigint;
      status: number;
    }>('getLeg', [id]);
  }

  async getCycle(id: bigint) {
    return this.read<{
      closed: boolean;
      charges: number;
      firstLeg: number;
      legCount: number;
      closedAt: bigint;
      gross: bigint;
      netMoved: bigint;
    }>('getCycle', [id]);
  }

  async member(m: Address) {
    const r = await this.read<readonly [boolean, boolean, Address, number, number, number, number, bigint]>(
      'members',
      [m],
    );
    return {
      joined: r[0],
      frozen: r[1],
      payout: r[2],
      onTimeLegs: r[3],
      lateLegs: r[4],
      overdueFlags: r[5],
      overdueOpen: r[6],
      outstanding: r[7],
    };
  }

  tokenBalance(a: Address) {
    return this.c.pub.readContract({
      address: this.d.token,
      abi: tokenAbi,
      functionName: 'balanceOf',
      args: [a],
    }) as Promise<bigint>;
  }
}
