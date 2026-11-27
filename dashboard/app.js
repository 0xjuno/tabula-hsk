// Tabula dashboard: reads everything from the chain and the explorer, no backend.
// Config comes from ./config.json (agents/scripts/dashboard-config.mjs), or ?config=<file>.
import { createPublicClient, http, formatUnits, decodeErrorResult, decodeEventLog } from 'https://cdn.jsdelivr.net/npm/viem@2.21.54/+esm';

const $ = (id) => document.getElementById(id);
const usd = (v, cents = true) =>
  '$' + Number(formatUnits(BigInt(v), 6)).toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 });
const usdShort = (v) => (BigInt(v) % 1000000n === 0n ? usd(v, false) : usd(v)); // $1,000 not $1,000.00
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const KYC = ['None', 'Basic', 'Advanced', 'Premium', 'Ultimate'];
const LEG = ['None', 'Open', 'Paid', 'Overdue'];
// status = color plus a symbol, never color alone
const STATE = {
  Paid: '<span class="state-ok">✓ Paid</span>',
  Open: '<span>◐ Open</span>',
  Overdue: '<span class="state-bad">× Overdue</span>',
  active: '<span class="state-ok">✓ Active</span>',
  frozen: '<span class="state-bad">× Frozen</span>',
};
const WHY = {
  CreditLimitExceeded: (a) => `Over the credit limit: ${a[0]} would owe ${a[1]}, limit ${a[2]}`,
  MemberIsFrozen: (a) => `${a[0]} is frozen for an overdue payment`,
};

const params = new URLSearchParams(location.search);
const cfg = await (await fetch(params.get('config') ?? './config.json')).json();
const abi = await (await fetch('../agents/abi/TabulaLedger.json')).json();
const kycAbi = await (await fetch('../agents/abi/MockKycSBT.json')).json();
const client = createPublicClient({ transport: http(cfg.rpc) });
const label = (a) => cfg.labels?.[a?.toLowerCase()] ?? short(a);
const link = (kind, h, text) =>
  cfg.explorer ? `<a class="mono" href="${cfg.explorer}/${kind}/${h}" target="_blank" rel="noopener">${text ?? short(h)}</a>` : `<span class="mono">${text ?? short(h)}</span>`;
const read = (functionName, args = []) => client.readContract({ address: cfg.ledger, abi, functionName, args });

// ------------------------------------------------------------------ events
// The explorer returns every ledger log in pages, with no block-range limit. The HSK testnet
// RPC rejects eth_getLogs ranges over 5,000 blocks, so the RPC path walks small chunks and is
// the fallback (and the only path on a local chain).
async function logsFromExplorer() {
  const out = [];
  let q = '';
  for (let page = 0; page < 100; page++) {
    const r = await fetch(`${cfg.explorerApi}/addresses/${cfg.ledger}/logs${q}`);
    if (!r.ok) throw new Error(`explorer HTTP ${r.status}`);
    const j = await r.json();
    for (const it of j.items ?? [])
      out.push({ topics: it.topics.filter(Boolean), data: it.data, transactionHash: it.transaction_hash, blockNumber: BigInt(it.block_number), logIndex: Number(it.index) });
    if (!j.next_page_params) break;
    q = '?' + new URLSearchParams(Object.entries(j.next_page_params).map(([k, v]) => [k, String(v)]));
  }
  return out;
}

async function logsFromRpc() {
  const latest = await client.getBlockNumber();
  const step = BigInt(cfg.logChunk ?? 2000);
  const ranges = [];
  for (let from = BigInt(cfg.fromBlock ?? 0); from <= latest; from += step) ranges.push([from, from + step - 1n > latest ? latest : from + step - 1n]);
  const out = [];
  for (let i = 0; i < ranges.length; i += 6) {
    const got = await Promise.all(ranges.slice(i, i + 6).map(([fromBlock, toBlock]) => client.getLogs({ address: cfg.ledger, fromBlock, toBlock })));
    for (const g of got) out.push(...g.map((l) => ({ ...l, logIndex: Number(l.logIndex) })));
  }
  return out;
}

async function ledgerEvents() {
  let raw;
  if (cfg.explorerApi) {
    try {
      raw = await logsFromExplorer();
    } catch {
      raw = await logsFromRpc();
    }
  } else raw = await logsFromRpc();
  raw.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
  const ev = { ChargeRecorded: [], LegCreated: [], CycleClosed: [], MemberJoined: [] };
  for (const l of raw) {
    try {
      const d = decodeEventLog({ abi, data: l.data, topics: l.topics });
      if (ev[d.eventName]) ev[d.eventName].push({ eventName: d.eventName, args: d.args, transactionHash: l.transactionHash });
    } catch { /* not ours */ }
  }
  return ev;
}

async function explorerJson(path) {
  if (!cfg.explorerApi) return null;
  try {
    const r = await fetch(`${cfg.explorerApi}${path}`);
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------- views
let state;

function show(which) {
  $('loading').hidden = which !== 'loading';
  $('error').hidden = which !== 'error';
  $('content').hidden = which !== 'content';
}

async function load() {
  if (!state) show('loading');
  const ev = await ledgerEvents();
  const charges = ev.ChargeRecorded, legsEv = ev.LegCreated, closed = ev.CycleClosed, joined = ev.MemberJoined;
  const cycles = [...new Set(charges.map((e) => e.args.cycle.toString()))].map(BigInt).sort((a, b) => (a < b ? 1 : -1));
  state = { charges, legsEv, closed, joined, cycles };
  const sel = $('cycle');
  const keep = sel.value;
  sel.innerHTML = cycles
    .map((c) => {
      const n = charges.filter((e) => e.args.cycle === c).length;
      const open = !closed.some((e) => e.args.cycle === c);
      return `<option value="${c}">Cycle ${c}, ${n} purchase${n === 1 ? '' : 's'}${open ? ', open' : ''}</option>`;
    })
    .join('');
  // default: the closed cycle with the most purchases
  const best = cycles
    .filter((c) => closed.some((e) => e.args.cycle === c))
    .sort((a, b) => charges.filter((e) => e.args.cycle === b).length - charges.filter((e) => e.args.cycle === a).length)[0];
  sel.value = keep && cycles.some((c) => c.toString() === keep) ? keep : (best ?? cycles[0] ?? '').toString();
  await render();
  show('content');
}

async function render() {
  const cyc = BigInt($('cycle').value || 0);
  const { charges, legsEv, closed, joined } = state;
  const cc = charges.filter((e) => e.args.cycle === cyc);
  const legs = legsEv.filter((e) => e.args.cycle === cyc);
  const cl = closed.find((e) => e.args.cycle === cyc);
  const gross = cc.reduce((s, e) => s + e.args.amount, 0n);
  const moved = legs.reduce((s, e) => s + e.args.amount, 0n);

  // ---- the one big number: money the agents did not have to park in their wallets
  $('heroBig').innerHTML = `${usdShort(gross)}<span class="to">→</span>$0`;
  const nAgents = new Set(cc.flatMap((e) => [e.args.buyerAgent, e.args.sellerAgent])).size;
  $('heroLead').textContent = `What ${nAgents} agents must keep in their wallets for ${cc.length} purchases: ${usdShort(gross)} if they pay per call, $0 on Tabula.`;
  $('facts').innerHTML = [
    cl ? `<span><b>${cc.length}</b> purchases settled with <b>${legs.length}</b> payment${legs.length === 1 ? '' : 's'}</span>` : `<span><b>${cc.length}</b> purchases so far</span>`,
    cl ? `<span><b>${usdShort(gross)}</b> traded, <b>${usdShort(moved)}</b> moved</span>` : `<span><b>${usdShort(gross)}</b> traded</span>`,
    `<span>Cycle ${cyc} ${cl ? 'closed' : 'open'}, read live from ${esc(cfg.chainName)}</span>`,
  ].join('');

  // ---- payments (settlement legs) with live status and the transfer into each deposit address
  const legRows = await Promise.all(
    legs.map(async (e) => {
      const id = e.args.legId;
      const leg = await read('getLeg', [id]);
      const box = e.args.settlementAddress;
      const tt = await explorerJson(`/addresses/${box}/token-transfers`);
      const payIn = tt?.items?.find((t) => t.to?.hash?.toLowerCase() === box.toLowerCase());
      return `<tr><td>${esc(label(leg.debtor))} → ${esc(label(leg.creditor))}</td><td class="r">${usd(leg.amount)}</td>
        <td>${STATE[LEG[leg.status]] ?? LEG[leg.status]}</td><td>${link('address', box)}</td><td>${payIn ? link('tx', payIn.transaction_hash) : '<span class="meta">not yet</span>'}</td></tr>`;
    }),
  );
  $('legs').innerHTML = `<tr><th>Debtor → creditor</th><th class="r">Amount</th><th>Status</th><th>Deposit address</th><th>Payment</th></tr>` +
    (legRows.join('') || `<tr><td colspan="5" class="meta">${cl ? 'Balanced cycle: nothing to pay' : 'Cycle still open'}</td></tr>`);

  // ---- credit lines
  const mrows = await Promise.all(
    joined.map(async (e) => {
      const m = e.args.member;
      const [mm, lim, exp, kyc] = await Promise.all([
        read('members', [m]),
        read('creditLimit', [m]),
        read('exposureOf', [m]),
        client.readContract({ address: cfg.kycSbt, abi: kycAbi, functionName: 'getKycInfo', args: [m] }).catch(() => null),
      ]);
      const lvl = kyc ? KYC[Number(kyc[1])] : '?';
      return `<tr><td>${esc(label(m))}</td><td>${lvl}</td><td class="r">${usd(lim)}</td><td class="r">${usd(exp)}</td>
        <td class="r">${mm[3]} / ${mm[4]} / ${mm[5]}</td><td>${mm[1] ? STATE.frozen : STATE.active}</td></tr>`;
    }),
  );
  $('members').innerHTML = `<tr><th>Company</th><th>KYC SBT</th><th class="r">Limit</th><th class="r">Owes now</th><th class="r">History</th><th>State</th></tr>` + mrows.join('');

  // ---- rejected purchases: failed calls to the ledger, decoded with the ledger ABI
  const txs = await explorerJson(`/addresses/${cfg.ledger}/transactions?filter=to`);
  const failed = (txs?.items ?? []).filter((t) => t.status === 'error');
  const rrows = failed.slice(0, 8).map((t) => {
    let why = t.result ?? 'reverted';
    let code = '';
    const raw = typeof t.revert_reason === 'string' ? t.revert_reason : t.revert_reason?.raw;
    if (raw && raw.startsWith('0x')) {
      try {
        const d = decodeErrorResult({ abi, data: raw });
        const args = (d.args ?? []).map((a) => (typeof a === 'bigint' && a > 100000n ? usd(a) : typeof a === 'string' && a.startsWith('0x') ? label(a) : String(a)));
        code = d.errorName;
        why = WHY[d.errorName] ? WHY[d.errorName](args) : `${d.errorName}(${args.join(', ')})`;
      } catch { /* keep explorer text */ }
    }
    return `<tr><td class="wrap">${esc(why)}<div class="meta mono">${esc(code)}</div></td><td>${link('tx', t.hash)}</td></tr>`;
  });
  $('rejected').innerHTML = `<tr><th>Why the contract refused</th><th>Transaction</th></tr>` +
    (rrows.join('') || `<tr><td colspan="2" class="meta">${cfg.explorerApi ? 'None' : 'Needs the explorer (not on a local chain)'}</td></tr>`);

  // ---- purchases, folded: the detail behind the big number
  $('chargesSummary').textContent = `${cc.length} purchase${cc.length === 1 ? '' : 's'} in this cycle`;
  $('charges').innerHTML = `<tr><th>Buyer</th><th>Seller</th><th class="r">Amount</th><th>Transaction</th></tr>` +
    cc.map((e) => `<tr><td>${esc(label(e.args.buyer))}</td><td>${esc(label(e.args.seller))}</td><td class="r">${usd(e.args.amount)}</td><td>${link('tx', e.transactionHash)}</td></tr>`).join('');

  drawGraph(cc, legs);
  $('foot').innerHTML = [
    `Ledger ${link('address', cfg.ledger)} on ${esc(cfg.chainName)}`,
    `KYC SBT ${link('address', cfg.kycSbt)}${cfg.kycSbtIsMock ? ' (testnet stand-in, same interface)' : ''}`,
    `Settlement token ${link('address', cfg.token)}`,
  ].join('<br>');
}

// Two panels with the same layout: left, purchases on credit summed per direction (gray,
// dashed); right, the payments left after netting (accent). Amount labels sit outside the
// line they belong to, with a halo, so they never sit on a line.
function drawGraph(cc, legs) {
  const svg = $('graph');
  const W = 960, H = 360, half = W / 2;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const ids = [...new Set(cc.flatMap((e) => [e.args.buyer, e.args.seller]))];
  const spots = [[240, 80], [400, 300], [80, 300]]; // A top, B bottom right, C bottom left
  const base = (i) => {
    if (ids.length <= 3) return spots[i];
    const t = -Math.PI / 2 + (2 * Math.PI * i) / ids.length;
    return [240 + 160 * Math.cos(t), 190 + 120 * Math.sin(t)];
  };
  const pos = (a, dx) => {
    const [x, y] = base(ids.indexOf(a));
    return [x + dx, y];
  };
  const pair = {};
  for (const e of cc) {
    const k = `${e.args.buyer}>${e.args.seller}`;
    pair[k] = (pair[k] ?? 0n) + e.args.amount;
  }
  const edge = (a, b, dx, off, cls, text) => {
    const [x1, y1] = pos(a, dx), [x2, y2] = pos(b, dx);
    const vx = x2 - x1, vy = y2 - y1, L = Math.hypot(vx, vy) || 1;
    const ux = vx / L, uy = vy / L, nx = -uy, ny = ux;
    const trimA = 64, trimB = 70;
    const sx = x1 + ux * trimA + nx * off, sy = y1 + uy * trimA + ny * off;
    const ex = x2 - ux * trimB + nx * off, ey = y2 - uy * trimB + ny * off;
    const side = off === 0 ? 1 : Math.sign(off);
    const gap = off === 0 ? 18 : 14;
    const lx = (sx + ex) / 2 + nx * gap * side, ly = (sy + ey) / 2 + ny * gap * side;
    const anchor = nx * side > 0.35 ? 'start' : nx * side < -0.35 ? 'end' : 'middle';
    const dy = ny * side > 0.35 ? 14 : ny * side < -0.35 ? -4 : 5;
    const net = cls === 'net';
    return `<line x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="${net ? 'var(--accent)' : 'var(--muted)'}"
        stroke-width="${net ? 4 : 1.5}" ${net ? '' : 'stroke-dasharray="5 4"'} marker-end="url(#m-${cls})"/>
      <text x="${lx.toFixed(1)}" y="${(ly + dy).toFixed(1)}" text-anchor="${anchor}" class="halo ${net ? 't15 w600' : 't13'}" fill="${net ? 'var(--accent)' : 'var(--muted)'}">${text}</text>`;
  };
  const node = (a, dx) => {
    const [x, y] = pos(a, dx);
    return `<rect x="${x - 64}" y="${y - 20}" width="128" height="40" rx="20" fill="var(--panel)" stroke="var(--ink)" stroke-width="1.5"/>
      <text x="${x}" y="${y + 5}" text-anchor="middle" class="t15 w600" fill="var(--ink)">${esc(label(a))}</text>`;
  };
  let body = `<defs>
    <marker id="m-gross" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--muted)"/></marker>
    <marker id="m-net" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="4" markerHeight="4" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--accent)"/></marker></defs>
    <text x="${half / 2}" y="24" text-anchor="middle" class="t15" fill="var(--muted)">${cc.length} purchases on credit</text>
    <text x="${half + half / 2}" y="24" text-anchor="middle" class="t15 w600" fill="var(--accent)">${legs.length} payment${legs.length === 1 ? '' : 's'} after netting</text>
    <line x1="${half}" y1="48" x2="${half}" y2="${H - 16}" stroke="var(--line)"/>`;
  for (const [k, v] of Object.entries(pair)) {
    const [a, b] = k.split('>');
    body += edge(a, b, 0, 9, 'gross', usd(v));
  }
  for (const a of ids) body += node(a, 0);
  for (const e of legs) body += edge(e.args.debtor, e.args.creditor, half, 0, 'net', usd(e.args.amount));
  for (const a of ids) body += node(a, half);
  svg.innerHTML = body;
}

function fail(e) {
  const msg = String(e?.shortMessage ?? e?.message ?? e).split('\n')[0];
  $('errmsg').textContent = `Could not read the ledger: ${msg.length > 120 ? msg.slice(0, 117) + '…' : msg}`;
  $('errmsg').title = String(e?.message ?? e);
  show('error');
}

$('cycle').addEventListener('change', () => render().catch(fail));
$('refresh').addEventListener('click', () => load().catch(fail));
$('retry').addEventListener('click', () => load().catch(fail));
load().catch(fail);
