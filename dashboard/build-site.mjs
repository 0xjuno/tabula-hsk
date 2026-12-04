// Builds the static site for GitHub Pages: the dashboard, the ledger ABI, one view per public
// deployment in deployments/, and the results files of runs against those ledgers (they carry
// the HSP order numbers and timings, which are not on chain). Public addresses only.
//
//   node dashboard/build-site.mjs [outDir]          default dashboard/_site
//   node dashboard/build-site.mjs [outDir] --serve  then serve it on 127.0.0.1:8099 (PORT=)
//
// The build fails if anything it wrote looks like a key, a local path or an IP address, so a
// results file from a home machine cannot end up on the public site by accident.
import { readFileSync, writeFileSync, readdirSync, mkdirSync, rmSync, existsSync, copyFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const args = process.argv.slice(2);
const out = resolve(root, args.find((a) => !a.startsWith('--')) ?? 'dashboard/_site');
if (out === root || !out.startsWith(root + sep)) throw new Error(`refusing to write outside the repository: ${out}`);

const NETS = {
  177: { net: 'HSK mainnet', chainName: 'HSK Chain', rpc: 'https://mainnet.hsk.xyz', explorer: 'https://hsk.blockscout.com', explorerApi: 'https://hsk.blockscout.com/api/v2' },
  133: {
    net: 'HSK testnet',
    chainName: 'HSK Chain Testnet',
    rpc: 'https://testnet.hsk.xyz',
    explorer: 'https://testnet-explorer.hskchain.net',
    explorerApi: 'https://testnet-explorer.hskchain.net/api/v2',
  },
};
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const labels = readJson(join(here, 'labels.json'));
const day = (unix) => new Date(Number(unix) * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Seoul' });
const clock = (unix) => new Date(Number(unix) * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Seoul', hour12: false });

// ---- one view per public ledger (rehearsals on forks and local chains are not evidence)
const deps = [];
for (const f of readdirSync(join(root, 'deployments')).sort()) {
  const m = f.match(/^(\d+)(-[\w.-]+)?\.json$/);
  if (!m || /fork/i.test(f) || !NETS[m[1]]) continue;
  const d = readJson(join(root, 'deployments', f));
  if (Number(d.chainId) !== Number(m[1])) throw new Error(`${f}: chainId ${d.chainId} does not match the file name`);
  if (!deps.some((x) => x.ledger.toLowerCase() === d.ledger.toLowerCase())) deps.push({ ...d, file: f });
}
// mainnet first, then the newest deployment first
deps.sort((a, b) => (b.chainId === 177) - (a.chainId === 177) || Number(b.deployBlock ?? 0) - Number(a.deployBlock ?? 0));

// ---- results files of runs on those ledgers
const results = new Map(); // ledger -> [file]
const resDir = join(root, 'demo', 'results');
for (const f of existsSync(resDir) ? readdirSync(resDir).sort() : []) {
  // <chainId>[-<run label>]-<ISO time>.json, never a rehearsal on a fork or a local chain
  if (!/^\d+-([a-z0-9]+-)*\d{4}-\d\d-\d\dT[\d-]+Z\.json$/.test(f) || /fork/.test(f)) continue;
  const r = readJson(join(resDir, f));
  const key = String(r.ledger ?? '').toLowerCase();
  if (!deps.some((d) => d.ledger.toLowerCase() === key)) continue;
  results.set(key, [...(results.get(key) ?? []), f]);
}

const views = deps.map((d) => {
  const n = NETS[d.chainId];
  const scale = d.limitUnit && Number(d.limitUnit) < 1e6 ? 1e6 / Number(d.limitUnit) : null;
  return {
    id: `${d.chainId}-${d.ledger.slice(2, 8).toLowerCase()}`,
    // two ledgers deployed the same day on one network get their KST deploy time too
    title: deps.filter((x) => x.chainId === d.chainId && day(x.genesis) === day(d.genesis)).length > 1
      ? `${n.net}, ledger of ${day(d.genesis)} ${clock(d.genesis)} KST`
      : `${n.net}, ledger of ${day(d.genesis)}`,
    chainId: Number(d.chainId),
    chainName: n.chainName,
    rpc: n.rpc,
    explorer: n.explorer,
    explorerApi: n.explorerApi,
    ledger: d.ledger,
    kycSbt: d.kycSbt,
    kycSbtIsMock: !!d.kycSbtIsMock,
    token: d.token,
    tokenIsMock: !!d.tokenIsMock,
    fromBlock: Math.max(0, Number(d.deployBlock ?? 0) - 10),
    deployedAt: Number(d.genesis),
    scaleNote: scale ? `Amounts are test USDC at 1/${scale} of the demo prices and limits, because we hold tens of test USDC.` : null,
    evidence: (results.get(d.ledger.toLowerCase()) ?? []).map((f) => `../demo/results/${f}`),
    labels: labels[d.chainId] ?? {},
  };
});
if (!views.length) throw new Error('no public deployment found in deployments/');

// ---- write
rmSync(out, { recursive: true, force: true });
const write = (rel, body) => {
  const p = join(out, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
};
for (const f of ['index.html', 'live.html', 'app.js', 'graph.js']) copyFileSync(join(here, f), (mkdirSync(join(out, 'dashboard'), { recursive: true }), join(out, 'dashboard', f)));
write('dashboard/networks.json', JSON.stringify({ built: new Date().toISOString(), views }, null, 2) + '\n');
write('agents/abi/TabulaLedger.json', readFileSync(join(root, 'agents', 'abi', 'TabulaLedger.json')));
for (const files of results.values()) for (const f of files) write(`demo/results/${f}`, readFileSync(join(resDir, f)));
write(
  'index.html',
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Tabula</title>` +
    `<meta http-equiv="refresh" content="0; url=dashboard/"><style>body{margin:0;padding:32px 16px;font:15px/1.5 system-ui,sans-serif;background:#f6f6f4;color:#16181b}` +
    `@media (prefers-color-scheme:dark){body{background:#111315;color:#eceeef}a{color:#8aa8ff}}</style></head>` +
    `<body><a href="dashboard/">Tabula dashboard</a></body></html>\n`,
);
write('.nojekyll', '');

// ---- nothing private on a public site
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
const BAD = [
  [/(PRIVATE[_ ]?KEY|MNEMONIC|SECRET|_KEY\s*[=:])/i, 'key material'],
  [/tabula-hsk-keys/i, 'keys folder'],
  [/[A-Za-z]:\\|\/Users\/|\/home\//, 'local path'],
  [/\b(?!127\.0\.0\.1\b)(?!0\.0\.0\.0\b)(?:\d{1,3}\.){3}\d{1,3}\b/, 'IP address'],
];
const problems = [];
for (const p of walk(out)) {
  if (!['.html', '.js', '.json'].includes(extname(p))) continue;
  const text = readFileSync(p, 'utf8');
  for (const [re, what] of BAD) {
    const m = text.match(re);
    if (m) problems.push(`${p.slice(out.length + 1)}: ${what} (${m[0]})`);
  }
}
if (problems.length) {
  rmSync(out, { recursive: true, force: true });
  console.error(`site not built, it would publish:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`built ${out}`);
for (const v of views) console.log(`  ${v.id}  ${v.title}  ledger ${v.ledger}  results ${v.evidence.length}`);

if (args.includes('--serve')) {
  const port = Number(process.env.PORT ?? 8099);
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json' };
  createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let file = resolve(out, '.' + path);
    if (!file.startsWith(out)) return res.writeHead(404).end();
    if (existsSync(file) && !extname(file)) file = join(file, 'index.html');
    if (!existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(readFileSync(file));
  }).listen(port, '127.0.0.1', () => console.log(`serving http://127.0.0.1:${port}/dashboard/`));
}
