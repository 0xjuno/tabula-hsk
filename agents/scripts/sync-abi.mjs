// Copies contract ABIs from the forge build (out/) into agents/abi/ so the agents run
// without reading build artifacts. Run `forge build` first.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const outDir = join(here, '..', 'abi');
mkdirSync(outDir, { recursive: true });

const contracts = [
  ['TabulaLedger.sol', 'TabulaLedger'],
  ['SettlementBox.sol', 'SettlementBox'],
  ['MockKycSBT.sol', 'MockKycSBT'],
  ['MockUSDC.sol', 'MockUSDC'],
];
for (const [file, name] of contracts) {
  const art = JSON.parse(readFileSync(join(root, 'out', file, `${name}.json`), 'utf8'));
  writeFileSync(join(outDir, `${name}.json`), JSON.stringify(art.abi, null, 2) + '\n');
  console.log(`abi/${name}.json  ${art.abi.length} entries`);
}
