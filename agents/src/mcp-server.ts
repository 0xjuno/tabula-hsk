// Tabula MCP server (stdio). Lets any MCP agent (Claude Code, Cursor, Codex...) act as a
// company's buying agent: check its credit line, buy services from other agents on credit,
// list what its company owes after netting, and settle a leg.
//
//   claude mcp add tabula -- node /path/to/agents/src/mcp-server.ts
//   env: TABULA_CHAIN, TABULA_AGENT=A|B|C (which company's agent this is), TABULA_RAIL=mock|hsp
//
// stdout carries the protocol only; logs go to stderr.
import { createInterface } from 'node:readline';
import { type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadDeployment, loadKeys, makeClients, pickChain, explorerTx, type Role } from './chain.ts';
import { Agent } from './agent.ts';
import { fmt, LedgerView, ledgerAbi, send, chainTime } from './ledger.ts';
import { MockGateway, type SettlementGateway } from './gateway.ts';

console.log = (...a: unknown[]) => console.error(...a);

const chain = pickChain();
const c = makeClients(chain);
const d = loadDeployment(chain);
const keys = loadKeys(chain);
const L = new LedgerView(c, d);
const who = (process.env.TABULA_AGENT ?? 'A').toUpperCase();
const agentRole = `AGENT_${who}` as Role;
const ownerRole = `OWNER_${who}` as Role;
const me = new Agent(`agent-${who.toLowerCase()}`, keys[agentRole], [], c, d);
const company = privateKeyToAccount(keys[ownerRole]).address;
let gateway: SettlementGateway | undefined;

async function rail(): Promise<SettlementGateway> {
  if (gateway) return gateway;
  if ((process.env.TABULA_RAIL ?? 'mock') === 'hsp') {
    process.env.TABULA_HSP_CONFIRM = 'auto'; // the MCP client asks the user; the rail re-checks recipient and amount
    const { HspGateway } = await import('./hsp.ts');
    gateway = await HspGateway.connect(c, d);
  } else {
    gateway = new MockGateway(c, d, keys.DEPLOYER);
  }
  return gateway;
}

const LEG = ['none', 'open', 'paid', 'overdue'];

const tools = [
  {
    name: 'tabula_credit',
    description: "Show this agent's company credit line on the Tabula ledger: KYC-based limit, current exposure, available credit, frozen flag and when the clearing cycle closes.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      const [lim, exp, avail, m, cur] = await Promise.all([
        L.creditLimit(company),
        L.exposureOf(company),
        L.read<bigint>('availableCredit', [company]),
        L.member(company),
        L.currentCycle(),
      ]);
      const end = await L.cycleEnd(cur);
      const now = await chainTime(c);
      return {
        company,
        agent: me.address,
        limit: fmt(lim),
        exposure: fmt(exp),
        available: fmt(avail),
        frozen: m.frozen,
        history: { onTime: m.onTimeLegs, late: m.lateLegs, overdueFlags: m.overdueFlags },
        cycle: cur.toString(),
        cycleClosesInSeconds: Number(end - now),
      };
    },
  },
  {
    name: 'tabula_catalog',
    description: 'List the services another agent sells, with prices in dollars.',
    inputSchema: {
      type: 'object',
      properties: { seller_url: { type: 'string', description: 'Base URL of the seller agent, e.g. http://127.0.0.1:4802' } },
      required: ['seller_url'],
      additionalProperties: false,
    },
    run: async (a: { seller_url: string }) => (await fetch(`${a.seller_url}/catalog`)).json(),
  },
  {
    name: 'tabula_buy',
    description:
      "Buy a service from another agent on the company's tab. Signs an EIP-712 Tab for the quoted price; the seller records it on the ledger and delivers only if the ledger accepts it, and no money moves until the cycle settles. When the ledger refuses (over the company limit, frozen, or over this agent's cap), the rejection stays on chain and the reply carries payNow: an HSP order the company's payment agent can pay right away.",
    inputSchema: {
      type: 'object',
      properties: {
        seller_url: { type: 'string' },
        service: { type: 'string', description: 'Service id from tabula_catalog' },
        units: { type: 'integer', minimum: 1, default: 1 },
      },
      required: ['seller_url', 'service'],
      additionalProperties: false,
    },
    run: async (a: { seller_url: string; service: string; units?: number }) => {
      const out = await me.buy(a.seller_url, a.service, a.units ?? 1);
      return { ...out, amount: fmt(BigInt(out.amount)), explorer: out.txHash ? explorerTx(chain, out.txHash) : undefined };
    },
  },
  {
    name: 'tabula_open_tabs',
    description: "List settlement legs where this agent's company is the debtor or creditor, with amount, due time, status and the deposit address to pay.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      const n = await L.legCount();
      const rows = [];
      for (let i = n > 50n ? n - 50n : 0n; i < n; i++) {
        const leg = await L.getLeg(i);
        if (leg.debtor !== company && leg.creditor !== company) continue;
        rows.push({
          legId: i.toString(),
          role: leg.debtor === company ? 'debtor' : 'creditor',
          counterparty: leg.debtor === company ? leg.creditor : leg.debtor,
          amount: fmt(leg.amount),
          paid: fmt(leg.paid),
          status: LEG[leg.status],
          due: new Date(Number(leg.due) * 1000).toISOString(),
          payTo: await L.settlementAddress(i),
        });
      }
      return rows;
    },
  },
  {
    name: 'tabula_settle',
    description:
      "Pay one settlement leg owed by this agent's company from the company treasury through the configured rail (HSP or mock), then have the ledger verify and forward it. Show the user the leg id, amount and deposit address and get explicit approval before calling.",
    inputSchema: {
      type: 'object',
      properties: { leg_id: { type: 'string' } },
      required: ['leg_id'],
      additionalProperties: false,
    },
    run: async (a: { leg_id: string }) => {
      const id = BigInt(a.leg_id);
      const leg = await L.getLeg(id);
      if (leg.debtor !== company) throw new Error('this leg is not owed by this company');
      if (leg.status === 2) throw new Error('leg already settled');
      // the company owed this leg issues the HSP terms; in this local setup its key is here too
      const creditorRole = (['OWNER_A', 'OWNER_B', 'OWNER_C'] as Role[]).find((r) => privateKeyToAccount(keys[r]).address === leg.creditor);
      if (!creditorRole) throw new Error(`no local agent for creditor ${leg.creditor}`);
      const p = await (await rail()).payLeg(id, keys[ownerRole], keys[creditorRole]);
      const col = await send(c, keys.DEPLOYER, d.ledger, ledgerAbi, 'collect', [id]);
      const after = await L.getLeg(id);
      return { payment: { ...p, amount: fmt(p.amount) }, collectTx: explorerTx(chain, col.hash), legStatus: LEG[after.status] };
    },
  },
];

// ---------------------------------------------------------------- JSON-RPC over stdio

const reply = (id: unknown, result: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const fail = (id: unknown, code: number, message: string) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let msg: { id?: unknown; method?: string; params?: any };
  try {
    msg = JSON.parse(line);
  } catch {
    return fail(null, -32700, 'parse error');
  }
  const { id, method, params } = msg;
  if (id === undefined) return; // notification
  try {
    if (method === 'initialize') {
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'tabula', version: '0.1.0' },
        instructions: `You are the buying agent of company ${company} on the Tabula clearing ledger (${chain.name}). Purchases are on credit and settle by netting at the end of each cycle.`,
      });
    }
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') {
      return reply(id, { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    }
    if (method === 'tools/call') {
      const t = tools.find((x) => x.name === params?.name);
      if (!t) return fail(id, -32602, `unknown tool ${params?.name}`);
      try {
        const out = await t.run(params?.arguments ?? {});
        return reply(id, { content: [{ type: 'text', text: json(out) }] });
      } catch (e) {
        return reply(id, { content: [{ type: 'text', text: (e as Error).message }], isError: true });
      }
    }
    fail(id, -32601, `method not found: ${method}`);
  } catch (e) {
    fail(id, -32603, (e as Error).message);
  }
});
