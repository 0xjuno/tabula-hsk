// Drives the Tabula MCP server over stdio the way an MCP client would:
// initialize, list tools, check credit, read a catalog, buy on credit, check credit again.
// Needs the sellers running (node src/sellers.ts).
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const server = spawn(process.execPath, [join(here, '..', 'src', 'mcp-server.ts')], {
  env: { ...process.env, TABULA_AGENT: process.env.TABULA_AGENT ?? 'A' },
  stdio: ['pipe', 'pipe', 'inherit'],
});
const pending = new Map();
createInterface({ input: server.stdout }).on('line', (l) => {
  const m = JSON.parse(l);
  pending.get(m.id)?.(m);
});
let id = 0;
const rpc = (method, params) =>
  new Promise((resolve) => {
    const i = ++id;
    pending.set(i, resolve);
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n');
  });
const call = async (name, args = {}) => {
  const r = await rpc('tools/call', { name, arguments: args });
  const text = r.result?.content?.[0]?.text ?? JSON.stringify(r.error);
  console.log(`\n# ${name} ${JSON.stringify(args)}${r.result?.isError ? '  (tool error)' : ''}\n${text}`);
  return r;
};

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
console.log(`server: ${JSON.stringify(init.result.serverInfo)}`);
server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
const tools = await rpc('tools/list', {});
console.log(`tools: ${tools.result.tools.map((t) => t.name).join(', ')}`);
const seller = process.env.SELLER_URL ?? 'http://127.0.0.1:4802';
await call('tabula_credit');
await call('tabula_catalog', { seller_url: seller });
const buy = await call('tabula_buy_on_credit', { seller_url: seller, service: 'translate', units: 2 });
await call('tabula_credit');
await call('tabula_obligations');
server.stdin.end();
server.kill();
const ok = !buy.result?.isError && JSON.parse(buy.result.content[0].text).ok === true;
console.log(`\nsmoke ${ok ? 'passed' : 'FAILED'}`);
process.exitCode = ok ? 0 : 1;
