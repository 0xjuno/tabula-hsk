// Writes dashboard/config.json for a deployment. Addresses only, never keys.
//   TABULA_CHAIN=local|hsk-testnet node scripts/dashboard-config.mjs
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const chain = process.env.TABULA_CHAIN ?? 'local';
const NETS = {
  local: { chainId: 31337, chainName: 'local anvil', rpc: 'http://127.0.0.1:8545' },
  'hsk-testnet': {
    chainId: 133,
    chainName: 'HSK Chain Testnet',
    rpc: 'https://testnet.hsk.xyz',
    explorer: 'https://testnet-explorer.hskchain.net',
    explorerApi: 'https://testnet-explorer.hskchain.net/api/v2',
  },
};
const base = NETS[chain];
if (!base) throw new Error(`unknown chain ${chain}`);
// TABULA_RPC: a local anvil on another port, or a local fork of a public chain (read from it,
// and drop explorer links, since its transactions are not public)
const net = !process.env.TABULA_RPC
  ? base
  : chain === 'local'
    ? { ...base, rpc: process.env.TABULA_RPC }
    : { chainId: base.chainId, chainName: `${base.chainName} (local fork)`, rpc: process.env.TABULA_RPC };
const depFile = process.env.TABULA_DEPLOYMENT ?? join(root, 'deployments', `${net.chainId}.json`);
const dep = JSON.parse(readFileSync(depFile, 'utf8'));

const roles = ['DEPLOYER', 'OWNER_A', 'OWNER_B', 'OWNER_C', 'AGENT_A', 'AGENT_B', 'AGENT_C'];
let addrs;
if (chain === 'local' || process.env.TABULA_KEYS === 'anvil') {
  const m = 'test test test test test test test test test test test junk';
  addrs = Object.fromEntries(roles.map((r, i) => [r, mnemonicToAccount(m, { addressIndex: i }).address]));
} else {
  const file = process.env.TABULA_KEYS_FILE ?? resolve(root, '..', 'tabula-hsk-keys', 'testnet.env');
  if (!existsSync(file)) throw new Error(`keys file not found: ${file}`);
  const env = Object.fromEntries(
    readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(\S+)/)).filter(Boolean).map((m) => [m[1], m[2]]),
  );
  addrs = Object.fromEntries(roles.map((r) => [r, privateKeyToAccount(env[`${r}_KEY`]).address]));
}
const labels = {
  [addrs.OWNER_A.toLowerCase()]: 'Company A',
  [addrs.OWNER_B.toLowerCase()]: 'Company B',
  [addrs.OWNER_C.toLowerCase()]: 'Company C',
  [addrs.AGENT_A.toLowerCase()]: 'research-agent',
  [addrs.AGENT_B.toLowerCase()]: 'translate-agent',
  [addrs.AGENT_C.toLowerCase()]: 'compute-agent',
  [addrs.DEPLOYER.toLowerCase()]: 'keeper',
};
const cfg = {
  ...net,
  ledger: dep.ledger,
  kycSbt: dep.kycSbt,
  kycSbtIsMock: dep.kycSbtIsMock,
  token: dep.token,
  fromBlock: Math.max(0, Number(process.env.FROM_BLOCK ?? dep.deployBlock ?? 0) - 10),
  labels,
};
const out = process.env.DASHBOARD_OUT ?? join(root, 'dashboard', 'config.json');
writeFileSync(out, JSON.stringify(cfg, null, 2) + '\n');
console.log(`wrote ${out} (${chain}, ledger ${dep.ledger})`);
