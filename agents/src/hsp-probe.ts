// Connectivity check for HSP QA: health, MCP initialize, tool list, chain config.
// Saves the live schemas to demo/hsp/ so the cart structure can be checked against them.
//   node src/hsp-probe.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from './chain.ts';
import { McpClient } from './mcp.ts';
import { HSP_MCP_URL } from './hsp.ts';

const dir = join(repoRoot, 'demo', 'hsp');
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
writeFileSync(join(dir, 'tools.json'), JSON.stringify(tools, null, 2) + '\n');
console.log(`tools (${tools.length}): ${tools.map((t) => t.name).join(', ')}`);
const cfg = await mcp.call('get_chain_config', {});
writeFileSync(join(dir, 'chain-config.json'), JSON.stringify(cfg, null, 2) + '\n');
console.log('chain config saved to demo/hsp/chain-config.json');
}
