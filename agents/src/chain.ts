// Chain, deployment and key loading shared by every agent process.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  toHex,
  type Abi,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
  type Transport,
  type Account,
} from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, '..', '..');

export const hskTestnet = defineChain({
  id: 133,
  name: 'HSK Chain Testnet',
  nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
  rpcUrls: { default: { http: ['https://testnet.hsk.xyz'] } },
  blockExplorers: { default: { name: 'Blockscout', url: 'https://testnet-explorer.hskchain.net' } },
  testnet: true,
});

export const hskMainnet = defineChain({
  id: 177,
  name: 'HSK Chain',
  nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
  rpcUrls: { default: { http: ['https://mainnet.hsk.xyz'] } },
  blockExplorers: { default: { name: 'Blockscout', url: 'https://hsk.blockscout.com' } },
});

// Where HSP QA also pays (get_chain_config): used as the payment network in receipt mode,
// e.g. TABULA_SETTLE_CHAIN=sepolia with Circle's test USDC when HSK testnet USDC is not at hand.
export const sepolia = defineChain({
  id: 11155111,
  name: 'Ethereum Sepolia',
  nativeCurrency: { name: 'Sepolia ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://ethereum-sepolia-rpc.publicnode.com'] } },
  blockExplorers: { default: { name: 'Etherscan', url: 'https://sepolia.etherscan.io' } },
  testnet: true,
});

export const localChain = defineChain({
  id: 31337,
  name: 'Local anvil',
  nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } },
});

export function pickChain(name = process.env.TABULA_CHAIN ?? 'local'): Chain {
  if (name === 'local') return localChain;
  if (name === 'hsk-testnet') return hskTestnet;
  if (name === 'hsk-mainnet') return hskMainnet;
  if (name === 'sepolia') return sepolia;
  throw new Error(`unknown chain ${name} (local | hsk-testnet | hsk-mainnet | sepolia)`);
}

export function explorerTx(chain: Chain, hash: Hex): string {
  const base = chain.blockExplorers?.default.url;
  return base ? `${base}/tx/${hash}` : hash;
}

export function explorerAddress(chain: Chain, addr: Address): string {
  const base = chain.blockExplorers?.default.url;
  return base ? `${base}/address/${addr}` : addr;
}

export type Deployment = {
  chainId: number;
  ledger: Address;
  token: Address;
  kycSbt: Address;
  tokenIsMock: boolean;
  kycSbtIsMock: boolean;
  cycleSeconds: number;
  paymentWindowSeconds: number;
};

export function loadDeployment(chain: Chain): Deployment {
  const file = process.env.TABULA_DEPLOYMENT ?? join(repoRoot, 'deployments', `${chain.id}.json`);
  if (!existsSync(file)) throw new Error(`no deployment file ${file}; run the forge Deploy script first`);
  return JSON.parse(readFileSync(file, 'utf8')) as Deployment;
}

export function loadAbi(name: string): Abi {
  return JSON.parse(readFileSync(join(repoRoot, 'agents', 'abi', `${name}.json`), 'utf8')) as Abi;
}

// Keys live OUTSIDE the repository. Local runs derive anvil's well-known public dev
// accounts from its default test mnemonic, so no key material is stored here.
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
export const ROLES = ['DEPLOYER', 'OWNER_A', 'OWNER_B', 'OWNER_C', 'AGENT_A', 'AGENT_B', 'AGENT_C'] as const;
export type Role = (typeof ROLES)[number];

export function loadKeys(chain: Chain): Record<Role, Hex> {
  // TABULA_KEYS=anvil uses the same public dev accounts on a local fork of a public chain
  if (chain.id === localChain.id || process.env.TABULA_KEYS === 'anvil') {
    return Object.fromEntries(
      ROLES.map((r, i) => [r, toHex(mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: i }).getHdKey().privateKey!)]),
    ) as Record<Role, Hex>;
  }
  const file = process.env.TABULA_KEYS_FILE ?? resolve(repoRoot, '..', 'tabula-hsk-keys', 'testnet.env');
  if (!existsSync(file)) throw new Error(`keys file not found: ${file} (set TABULA_KEYS_FILE)`);
  const env: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(\S+)\s*$/);
    if (m) env[m[1]] = m[2];
  }
  const out = {} as Record<Role, Hex>;
  for (const r of ROLES) {
    const k = env[`${r}_KEY`];
    if (!k || !/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error(`missing ${r}_KEY in keys file`);
    out[r] = k as Hex;
  }
  return out;
}

export type Clients = {
  chain: Chain;
  pub: PublicClient;
  wallet: (key: Hex) => WalletClient<Transport, Chain, Account>;
};

export function makeClients(chain: Chain): Clients {
  const rpc = process.env.TABULA_RPC ?? chain.rpcUrls.default.http[0];
  const transport = http(rpc, { retryCount: 3, timeout: 30_000 });
  const pub = createPublicClient({ chain, transport, pollingInterval: 1_000 }) as PublicClient;
  const wallet = (key: Hex) =>
    createWalletClient({ chain, transport, account: privateKeyToAccount(key), pollingInterval: 1_000 });
  return { chain, pub, wallet };
}
