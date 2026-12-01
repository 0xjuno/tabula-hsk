// One command for the whole local demo, from the repository root:
//
//   npm install
//   npm run demo
//
// Starts a local chain (anvil), deploys the ledger, runs the three agents through a full cycle
// (credit purchases, an over-limit rejection, netting, settlement over the HSP rail, an overdue
// freeze), then serves the dashboard on the result, with this run's results file for the HSP
// side, and keeps running until Ctrl+C.
//
// Locally the HSP rail talks to a stand-in server (agents/test/fake-hsp.ts) that answers the
// same eight tools with the shapes HashKey's QA server returns. It is not HashKey's server;
// the testnet evidence in README.md comes from the real one.
//
//   npm run demo -- --rail mock   skip the HSP stand-in; pay legs with a direct EIP-3009 transfer
//   npm run demo -- --exit        stop after the demo (no dashboard), exit code = demo result
//
// Needs Node 22.18+ and Foundry (anvil, forge): https://getfoundry.sh
import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mnemonicToAccount } from 'viem/accounts';
import { toHex } from 'viem';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const rail = args.includes('--rail') ? args[args.indexOf('--rail') + 1] : 'hsp';
const exitAfter = args.includes('--exit');
const children = [];
const stop = (code = 0) => {
  for (const c of children) c.kill();
  process.exit(code);
};
process.on('SIGINT', () => stop(0));

function need(bin) {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error(`${bin} not found. Install Foundry first: curl -L https://foundry.paradigm.xyz | bash && foundryup`);
    process.exit(1);
  }
  return r.stdout.split('\n')[0];
}

const freePort = (want) =>
  new Promise((ok) => {
    const s = netServer();
    s.once('error', () => {
      const t = netServer();
      t.listen(0, '127.0.0.1', () => {
        const p = t.address().port;
        t.close(() => ok(p));
      });
    });
    s.listen(want, '127.0.0.1', () => s.close(() => ok(want)));
  });

async function waitRpc(url) {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`no chain at ${url}`);
}

function run(cmd, cmdArgs, env, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: opts.cwd ?? root, env: { ...process.env, ...env }, stdio: opts.quiet ? 'pipe' : 'inherit', encoding: 'utf8' });
  if (r.status !== 0) {
    if (opts.quiet) console.error(r.stdout, r.stderr);
    throw new Error(`${cmd} ${cmdArgs.join(' ')} failed`);
  }
  return r;
}

console.log(`tabula local demo: ${need('anvil')}, ${need('forge')}, node ${process.version}`);
if (!existsSync(join(root, 'lib', 'forge-std', 'src')) || !existsSync(join(root, 'lib', 'openzeppelin-contracts', 'contracts'))) {
  console.log('fetching contract libraries (git submodules)');
  run('git', ['submodule', 'update', '--init', '--recursive'], {});
}

// 1. chain
const chainPort = await freePort(8545);
const rpc = `http://127.0.0.1:${chainPort}`;
const anvil = spawn('anvil', ['--silent', '--port', String(chainPort)], { stdio: 'ignore' });
children.push(anvil);
await waitRpc(rpc);
console.log(`local chain on ${rpc}`);

// 2. deploy with anvil's public dev account 0 (the well-known test mnemonic, no real key)
const deployer = toHex(mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 0 }).getHdKey().privateKey);
const deployment = join(root, 'deployments', '31337-local.json');
run('forge', ['script', 'contracts/script/Deploy.s.sol', '--rpc-url', rpc, '--broadcast'], { DEPLOYER_KEY: deployer, DEPLOY_OUT: 'deployments/31337-local.json' }, { quiet: true });
console.log('ledger deployed (deployments/31337-local.json)');

// 3. HSP stand-in
const env = { TABULA_CHAIN: 'local', TABULA_RPC: rpc, TABULA_DEPLOYMENT: deployment, TABULA_RAIL: rail === 'mock' ? 'mock' : 'hsp', TABULA_PORT: String(await freePort(4801)) };
if (rail !== 'mock') {
  const hspPort = await freePort(4900);
  const fake = spawn(process.execPath, ['test/fake-hsp.ts'], { cwd: join(root, 'agents'), env: { ...process.env, ...env, FAKE_HSP_PORT: String(hspPort), FAKE_HSP_FEE: '41' }, stdio: 'ignore' });
  children.push(fake);
  Object.assign(env, { HSP_MCP_URL: `http://127.0.0.1:${hspPort}/`, TABULA_HSP_CONFIRM: 'auto', TABULA_HSP_POLL_MS: '500' });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${hspPort}/health`)).ok) break;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  console.log(`HSP rail: local stand-in on 127.0.0.1:${hspPort} (agents/test/fake-hsp.ts, not HashKey's server)\n`);
}

// 4. demo
const startedAt = Date.now();
const demo = spawnSync(process.execPath, ['src/demo.ts'], { cwd: join(root, 'agents'), env: { ...process.env, ...env }, stdio: 'inherit' });
if (exitAfter || demo.status !== 0) stop(demo.status ?? 1);
// the results file this run just wrote, so the dashboard can show its HSP side (pay-now, refused orders)
const resultsDir = join(root, 'demo', 'results');
const results = readdirSync(resultsDir)
  .filter((f) => f.startsWith('local-') && f.endsWith('.json') && statSync(join(resultsDir, f)).mtimeMs >= startedAt)
  .sort()
  .pop();

// 5. dashboard on the result
run(process.execPath, ['agents/scripts/dashboard-config.mjs'], { ...env, DASHBOARD_OUT: join(root, 'dashboard', 'config.local.json') }, { quiet: true });
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const webPort = await freePort(8099);
createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^([/\\])+/, '');
  let file = join(root, path);
  if (!file.startsWith(root) || !/^(dashboard|agents[/\\]abi|demo[/\\]results)([/\\]|$)/.test(path)) return res.writeHead(404).end();
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}).listen(webPort, '127.0.0.1', () => {
  const evidence = results ? `&evidence=../demo/results/${results}` : '';
  console.log(`\ndashboard: http://127.0.0.1:${webPort}/dashboard/?config=config.local.json${evidence}`);
  console.log('chain and dashboard keep running; Ctrl+C to stop');
});
