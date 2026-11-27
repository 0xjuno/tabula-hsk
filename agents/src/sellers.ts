// Runs the three demo agents as long-lived sellers so an MCP agent (tabula_buy_on_credit)
// can buy from them. Ports 4801 research-agent, 4802 translate-agent, 4803 compute-agent.
import { loadDeployment, loadKeys, makeClients, pickChain } from './chain.ts';
import { Agent } from './agent.ts';

const chain = pickChain();
const c = makeClients(chain);
const d = loadDeployment(chain);
const keys = loadKeys(chain);
const unit = 10 * Number(process.env.TABULA_SCALE ?? '1');
const agents = [
  new Agent('research-agent', keys.AGENT_A, [{ id: 'market-brief', title: 'Market brief', priceUsd: unit }], c, d),
  new Agent('translate-agent', keys.AGENT_B, [{ id: 'translate', title: 'Translation', priceUsd: unit }], c, d),
  new Agent('compute-agent', keys.AGENT_C, [{ id: 'gpu-minutes', title: 'GPU minutes', priceUsd: unit }], c, d),
];
let port = Number(process.env.TABULA_PORT ?? 4801);
for (const a of agents) {
  await a.listen(port);
  console.log(`${a.name} selling ${a.services[0].id} at ${a.url} (${a.address})`);
  port++;
}
