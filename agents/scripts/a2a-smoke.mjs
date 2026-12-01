// Talks to a running seller the way any A2A client would: read the agent card, then
// message/send a text "catalog" and a data part asking for a quote on credit.
// Needs the sellers running (node src/sellers.ts).
//   node scripts/a2a-smoke.mjs [http://127.0.0.1:4802]
const base = process.argv[2] ?? 'http://127.0.0.1:4802';
const fail = (m) => {
  console.error(`A2A smoke: ${m}`);
  process.exit(1);
};

const card = await (await fetch(`${base}/.well-known/agent-card.json`)).json();
console.log(`# agent card ${base}/.well-known/agent-card.json`);
console.log(JSON.stringify({ name: card.name, url: card.url, protocolVersion: card.protocolVersion, transport: card.preferredTransport, skills: card.skills.map((s) => s.id) }));
for (const k of ['protocolVersion', 'name', 'url', 'preferredTransport', 'capabilities', 'skills']) if (!(k in card)) fail(`card has no ${k}`);

let n = 0;
async function send(parts) {
  const r = await fetch(card.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'message/send', params: { message: { kind: 'message', role: 'user', messageId: `smoke-${n}`, parts } } }),
  });
  const j = await r.json();
  if (j.error) fail(j.error.message);
  const data = j.result?.parts?.find((p) => p.kind === 'data')?.data;
  if (j.result?.kind !== 'message' || j.result?.role !== 'agent' || !data) fail(`bad reply ${JSON.stringify(j).slice(0, 200)}`);
  return data;
}

const catalog = await send([{ kind: 'text', text: 'catalog' }]);
console.log(`\n# message/send text "catalog"\n${JSON.stringify(catalog)}`);
if (catalog.kind !== 'tabula/catalog' || !catalog.services?.length) fail('no catalog');

const quote = await send([{ kind: 'data', data: { kind: 'tabula/quote', service: catalog.services[0].id, buyerAgent: '0x0000000000000000000000000000000000000001', units: 2 } }]);
console.log(`\n# message/send data tabula/quote\n${JSON.stringify(quote)}`);
if (quote.kind !== 'tabula/quote' || !quote.tab?.amount) fail('no quote');

const bad = await fetch(card.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tasks/cancel', params: {} }) }).then((r) => r.json());
if (bad.error?.code !== -32601) fail('unknown method should be -32601');
console.log('\nA2A smoke: ok');
