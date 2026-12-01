// Prints where the HSP rail would pay for the current settings, without creating any order:
// the mode (box or receipt), the payment network and token, and whether HSP lists that token.
//   TABULA_CHAIN=hsk-testnet TABULA_DEPLOYMENT=../deployments/133-v2.json node src/hsp-check.ts
//   ... TABULA_SETTLE_CHAIN=sepolia TABULA_SETTLE_TOKEN=0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238 node src/hsp-check.ts
import { loadDeployment, makeClients, pickChain } from './chain.ts';
import { HspSession, HSP_MCP_URL, MERCHANT_NAME } from './hsp.ts';

process.env.TABULA_RUN_LABEL ??= 'check'; // keep these calls out of the evidence folder
const chain = pickChain(process.env.TABULA_CHAIN ?? 'hsk-testnet');
const c = makeClients(chain);
const d = loadDeployment(chain);
const s = await HspSession.connect(c, d);
console.log(`HSP ${HSP_MCP_URL} merchant ${MERCHANT_NAME}`);
console.log(`ledger ${d.ledger} on ${chain.name}`);
console.log(`mode ${s.mode}: HSP pays ${s.token.coin} ${s.token.address} (${s.token.protocol}) on ${s.settle.chain.name} (${s.settle.chain.id}), network name ${s.token.network}`);
