// Connectivity check for HSP QA: health, MCP initialize, tool list, chain config.
// Saves the live schemas to demo/hsp/<chainId>/ so the order structure can be checked
// against them. The chain is the one the ledger runs on (TABULA_CHAIN, default hsk-testnet).
//   node src/hsp-probe.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pickChain, repoRoot } from './chain.ts';
import { McpClient } from './mcp.ts';
import { HSP_MCP_URL } from './hsp.ts';

const chain = pickChain(process.env.TABULA_CHAIN ?? 'hsk-testnet');
const dir = join(repoRoot, 'demo', 'hsp', String(chain.id));
mkdirSync(dir, { recursive: true });

const health = await fetch(new URL('/health', HSP_MCP_URL));
const body = await health.text();
console.log(`health ${health.status} ${health.ok ? body.slice(0, 80) : ''}`);
if (!health.ok) {
  console.log('not reachable (403 means this IP is not on the HSP QA allowlist yet). Stopping.');
  process.exitCode = 2;
} else {
  await probe();
}

async function probe() {
  const mcp = new McpClient(HSP_MCP_URL);
  const info = await mcp.initialize();
  console.log(`server ${JSON.stringify(info?.serverInfo)} protocol ${info?.protocolVersion}`);
  const tools = await mcp.listTools();
  writeFileSync(join(dir, 'tools.json'), JSON.stringify({ server: info?.serverInfo, tools }, null, 2) + '\n');
  console.log(`tools (${tools.length}): ${tools.map((t) => t.name).join(', ')}`);
  const cfg = await mcp.call('get_chain_config', {});
  writeFileSync(join(dir, 'chain-config.json'), JSON.stringify(cfg, null, 2) + '\n');
  const ours = (cfg?.tokens ?? []).filter((t: { chain_id: number }) => Number(t.chain_id) === chain.id);
  console.log(`tokens on chain ${chain.id}: ${ours.map((t: { symbol: string; address: string }) => `${t.symbol} ${t.address}`).join(', ') || 'none'}`);
  console.log(`saved to demo/hsp/${chain.id}/`);
}
