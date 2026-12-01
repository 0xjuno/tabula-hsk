// A2A for Tabula agents: an agent card at /.well-known/agent-card.json and JSON-RPC 2.0
// `message/send` at /a2a (A2A protocol 0.3, JSON-RPC transport). Requests and replies carry
// one data part whose `kind` says what it is:
//
//   tabula/catalog            -> the services and prices
//   tabula/quote              -> credit terms for a service (the Tab to sign)
//   tabula/purchase           -> a signed Tab; the seller records it on the ledger
//   tabula/paid               -> the HSP order for a refused purchase was paid; deliver
//   tabula/settlement-terms   -> from the company owed a leg: an HSP order for that leg. The
//                                receiving company's payment agent checks it against the
//                                ledger and pays it, or refuses with the reason.
//
// Plain text "catalog" also works, for a person poking at an agent with an A2A client.
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export const A2A_PROTOCOL = '0.3.0';

export type DataPart = { kind: 'data'; data: Record<string, unknown> };
export type TextPart = { kind: 'text'; text: string };
export type A2AMessage = { kind: 'message'; role: 'user' | 'agent'; messageId: string; parts: (DataPart | TextPart)[]; contextId?: string };

export type Skill = { id: string; name: string; description: string; tags: string[]; examples?: string[] };

export function agentCard(o: { name: string; description: string; url: string; skills: Skill[] }) {
  return {
    protocolVersion: A2A_PROTOCOL,
    name: o.name,
    description: o.description,
    url: `${o.url}/a2a`,
    preferredTransport: 'JSONRPC',
    version: '0.1.0',
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json'],
    skills: o.skills,
  };
}

export const reply = (data: Record<string, unknown>, contextId?: string): A2AMessage => ({
  kind: 'message',
  role: 'agent',
  messageId: randomUUID(),
  parts: [{ kind: 'data', data }],
  ...(contextId ? { contextId } : {}),
});

/** The first data part of a message, or a text command turned into one. */
export function requestData(msg: A2AMessage | undefined): Record<string, unknown> | undefined {
  for (const p of msg?.parts ?? []) {
    if (p.kind === 'data') return p.data;
    if (p.kind === 'text' && p.text.trim().toLowerCase() === 'catalog') return { kind: 'tabula/catalog' };
  }
  return undefined;
}

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

/** Send one data part to another agent with message/send and return the reply's data part. */
export async function a2aSend(agentBaseUrl: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
  const card = (await (await fetch(`${agentBaseUrl}/.well-known/agent-card.json`)).json()) as { url: string };
  const body = {
    jsonrpc: '2.0',
    id: randomUUID(),
    method: 'message/send',
    params: { message: { kind: 'message', role: 'user', messageId: randomUUID(), parts: [{ kind: 'data', data }] } },
  };
  // a settlement reply waits for the HSP payment, which can take longer than fetch's default
  // five minute timeout, so post with node:http, which has none
  const out = JSON.parse(await post(card.url, json(body))) as { result?: A2AMessage; error?: { code: number; message: string } | string };
  if (out.error) throw new Error(`A2A ${data.kind}: ${typeof out.error === 'string' ? out.error : out.error.message}`);
  const part = out.result?.parts?.find((p) => p.kind === 'data') as DataPart | undefined;
  if (!part) throw new Error(`A2A ${data.kind}: reply has no data part`);
  return part.data;
}

function post(url: string, body: string): Promise<string> {
  const u = new URL(url);
  const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } });
  return new Promise((ok, fail) => {
    req.on('response', (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => ok(data));
    });
    req.on('error', fail);
    req.end(body);
  });
}
