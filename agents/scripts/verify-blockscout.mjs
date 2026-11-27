// Verifies a deployment's contracts on Blockscout through the v2 API.
//
// The HSK Chain testnet explorer sits behind a gateway that rejects request bodies over
// roughly 100 KB, and the standard JSON input for TabulaLedger (with OpenZeppelin sources)
// is about 160 KB. Comments do not change generated code, and foundry.toml sets
// bytecode_hash = "none", so the same sources with comments removed still match exactly.
//
//   node scripts/verify-blockscout.mjs [deployments/133.json] [settlement box address ...]
//   BLOCKSCOUT_URL=https://hsk.blockscout.com for mainnet (default: testnet explorer)
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const [depArg, ...boxes] = process.argv.slice(2);
const depFile = depArg ? resolve(process.cwd(), depArg) : resolve(root, 'deployments/133.json');
const explorer = process.env.BLOCKSCOUT_URL ?? 'https://testnet-explorer.hskchain.net';
const dep = JSON.parse(readFileSync(depFile, 'utf8'));
const solc = 'v0.8.28+commit.7893614a';

const targets = [{ address: dep.ledger, id: 'contracts/src/TabulaLedger.sol:TabulaLedger' }];
if (dep.kycSbtIsMock) targets.push({ address: dep.kycSbt, id: 'contracts/src/mocks/MockKycSBT.sol:MockKycSBT' });
if (dep.tokenIsMock) targets.push({ address: dep.token, id: 'contracts/src/mocks/MockUSDC.sol:MockUSDC' });
for (const b of boxes) targets.push({ address: b, id: 'contracts/src/SettlementBox.sol:SettlementBox' });

// Removes // and /* */ comments outside string literals; keeps SPDX lines.
export function stripComments(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (src.startsWith('//', i)) {
      let j = src.indexOf('\n', i);
      if (j < 0) j = src.length;
      const line = src.slice(i, j);
      if (line.startsWith('// SPDX-License-Identifier')) out += line;
      i = j;
    } else if (src.startsWith('/*', i)) {
      const j = src.indexOf('*/', i + 2);
      i = j < 0 ? src.length : j + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{2,}/g, '\n').trim() + '\n';
}

async function status(address) {
  const r = await fetch(`${explorer}/api/v2/smart-contracts/${address}`, { headers: { 'user-agent': 'tabula-verify' } });
  if (!r.ok) return null;
  const j = await r.json();
  return { verified: j.is_verified, full: j.is_fully_verified, name: j.name };
}

for (const t of targets) {
  const before = await status(t.address);
  if (before?.full) {
    console.log(`${t.id} ${t.address}: already fully verified`);
    continue;
  }
  const raw = execFileSync('forge', ['verify-contract', t.address, t.id, '--chain-id', String(dep.chainId), '--show-standard-json-input'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  });
  const input = JSON.parse(raw);
  for (const s of Object.values(input.sources)) s.content = stripComments(s.content);
  const body = JSON.stringify(input);
  const form = new FormData();
  form.append('compiler_version', solc);
  form.append('contract_name', t.id.split(':')[1]);
  form.append('license_type', 'mit');
  form.append('autodetect_constructor_args', 'true');
  form.append('files[0]', new Blob([body], { type: 'application/json' }), 'input.json');
  const res = await fetch(`${explorer}/api/v2/smart-contracts/${t.address}/verification/via/standard-input`, {
    method: 'POST',
    body: form,
    headers: { 'user-agent': 'tabula-verify' },
  });
  console.log(`${t.id} ${t.address}: submitted ${body.length} bytes, HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
  let s = null;
  for (let k = 0; k < 24 && !s?.verified; k++) {
    await new Promise((r) => setTimeout(r, 5000));
    s = await status(t.address);
  }
  console.log(`  -> ${s?.full ? 'fully verified' : s?.verified ? 'partially verified' : 'not verified yet'} ${explorer}/address/${t.address}`);
}
