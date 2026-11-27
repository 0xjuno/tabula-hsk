// Tabula dashboard: reads everything from the chain (RPC) and the explorer API.
// No backend. Config comes from ./config.json (see agents/scripts/dashboard-config.mjs).
import { createPublicClient, http, formatUnits, decodeErrorResult } from 'https://cdn.jsdelivr.net/npm/viem@2.21.54/+esm';

const $ = (id) => document.getElementById(id);
const status = (s) => ($('status').textContent = s);
const usd = (v) => '$' + Number(formatUnits(BigInt(v), 6)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const KYC = ['NONE', 'BASIC', 'ADVANCED', 'PREMIUM', 'ULTIMATE'];
const LEG = ['None', 'Open', 'Paid', 'Overdue'];

const params = new URLSearchParams(location.search);
const cfg = await (await fetch(params.get('config') ?? './config.json')).json();
const abi = await (await fetch('../agents/abi/TabulaLedger.json')).json();
const kycAbi = await (await fetch('../agents/abi/MockKycSBT.json')).json();
const client = createPublicClient({ transport: http(cfg.rpc) });
const label = (a) => cfg.labels?.[a?.toLowerCase()] ?? short(a);
const txLink = (h) => (cfg.explorer ? `<a class="mono" href="${cfg.explorer}/tx/${h}" target="_blank" rel="noopener">${short(h)}</a>` : `<span class="mono">${short(h)}</span>`);
const addrLink = (a) => (cfg.explorer ? `<a class="mono" href="${cfg.explorer}/address/${a}" target="_blank" rel="noopener">${short(a)}</a>` : `<span class="mono">${short(a)}</span>`);
const read = (functionName, args = []) => client.readContract({ address: cfg.ledger, abi, functionName, args });

async function events(eventName) {
  const latest = await client.getBlockNumber();
  const step = BigInt(cfg.logChunk ?? 9000);
  const out = [];
  for (let from = BigInt(cfg.fromBlock ?? 0); from <= latest; from += step) {
    const to = from + step - 1n > latest ? latest : from + step - 1n;
    out.push(...(await client.getContractEvents({ address: cfg.ledger, abi, eventName, fromBlock: from, toBlock: to })));
  }
  return out;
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

let state;

async function load() {
  status('Loading from chain…');
  const [charges, legsEv, closed, joined] = await Promise.all([
    events('ChargeRecorded'),
    events('LegCreated'),
    events('CycleClosed'),
    events('MemberJoined'),
  ]);
  const cycles = [...new Set(charges.map((e) => e.args.cycle.toString()))].map(BigInt).sort((a, b) => (a < b ? 1 : -1));
  state = { charges, legsEv, closed, joined, cycles };
  const sel = $('cycle');
  const keep = sel.value;
  sel.innerHTML = cycles
    .map((c) => {
      const cl = closed.find((e) => e.args.cycle === c);
      const n = charges.filter((e) => e.args.cycle === c).length;
      return `<option value="${c}">#${c} · ${n} purchases${cl ? '' : ' · open'}</option>`;
    })
    .join('');
  // default: the closed cycle with the most purchases
  const best = cycles
    .filter((c) => closed.some((e) => e.args.cycle === c))
    .sort((a, b) => charges.filter((e) => e.args.cycle === b).length - charges.filter((e) => e.args.cycle === a).length)[0];
  sel.value = keep && cycles.some((c) => c.toString() === keep) ? keep : (best ?? cycles[0] ?? '').toString();
  await render();
}

async function render() {
  const cyc = BigInt($('cycle').value || 0);
  const { charges, legsEv, closed, joined } = state;
  const cc = charges.filter((e) => e.args.cycle === cyc);
  const legs = legsEv.filter((e) => e.args.cycle === cyc);
  const cl = closed.find((e) => e.args.cycle === cyc);
  const gross = cc.reduce((s, e) => s + e.args.amount, 0n);
  const moved = legs.reduce((s, e) => s + e.args.amount, 0n);

  // ---- hero
  $('hero').innerHTML = `
    <div class="card"><div class="big">${cc.length}<span class="arrow">→</span>${cl ? legs.length : '…'}</div><div class="label">purchases on credit → settlement payments</div></div>
    <div class="card"><div class="big">${usd(gross)}<span class="arrow">→</span>${cl ? usd(moved) : '…'}</div><div class="label">traded → money actually moved</div></div>
    <div class="card"><div class="big">${usd(gross)}<span class="arrow">→</span>$0</div><div class="label">float parked in agent wallets: prepaid → Tabula</div></div>`;

  // ---- legs with live status and the payment into each settlement address
  const legRows = await Promise.all(
    legs.map(async (e) => {
      const id = e.args.legId;
      const leg = await read('getLeg', [id]);
      const box = e.args.settlementAddress;
      const tt = await explorerJson(`/addresses/${box}/token-transfers`);
      const payIn = tt?.items?.find((t) => t.to?.hash?.toLowerCase() === box.toLowerCase());
      const st = LEG[leg.status];
      const cls = st === 'Paid' ? 'ok' : st === 'Overdue' ? 'bad' : 'warn';
      return `<tr><td>#${id}</td><td>${esc(label(leg.debtor))} → ${esc(label(leg.creditor))}</td><td>${usd(leg.amount)}</td>
        <td class="${cls}">${st}</td><td>${addrLink(box)}</td><td>${payIn ? txLink(payIn.transaction_hash) : '<span class="sub">none yet</span>'}</td></tr>`;
    }),
  );
  $('legs').innerHTML = `<tr><th>Leg</th><th>Debtor → creditor</th><th>Amount</th><th>Status</th><th>Pay to</th><th>Payment in</th></tr>` +
    (legRows.join('') || `<tr><td colspan="6" class="sub">${cl ? 'Balanced cycle: no payment needed' : 'Cycle still open'}</td></tr>`);

  // ---- members
  const memberAddrs = joined.map((e) => e.args.member);
  const mrows = await Promise.all(
    memberAddrs.map(async (m) => {
      const [mm, lim, exp, kyc] = await Promise.all([
        read('members', [m]),
        read('creditLimit', [m]),
        read('exposureOf', [m]),
        client.readContract({ address: cfg.kycSbt, abi: kycAbi, functionName: 'getKycInfo', args: [m] }).catch(() => null),
      ]);
      const frozen = mm[1];
      const lvl = kyc ? KYC[Number(kyc[1])] : '?';
      const kst = kyc ? ['NONE', 'APPROVED', 'REVOKED'][Number(kyc[2])] : '?';
      return `<tr><td>${esc(label(m))}</td><td>${lvl} <span class="sub">${kst}</span></td><td>${usd(lim)}</td><td>${usd(exp)}</td>
        <td>${mm[3]} / ${mm[4]} / ${mm[5]}</td><td class="${frozen ? 'bad' : 'ok'}">${frozen ? 'frozen' : 'active'}</td></tr>`;
    }),
  );
  $('members').innerHTML = `<tr><th>Company</th><th>KYC SBT</th><th>Credit limit</th><th>Exposure now</th><th>On time / late / overdue</th><th>State</th></tr>` + mrows.join('');

  // ---- rejected purchases (failed transactions to the ledger, decoded with the ledger ABI)
  const txs = await explorerJson(`/addresses/${cfg.ledger}/transactions?filter=to`);
  const failed = (txs?.items ?? []).filter((t) => t.status === 'error');
  const rrows = failed.slice(0, 20).map((t) => {
    let reason = t.result ?? 'reverted';
    const raw = typeof t.revert_reason === 'string' ? t.revert_reason : t.revert_reason?.raw;
    if (raw && raw.startsWith('0x')) {
      try {
        const d = decodeErrorResult({ abi, data: raw });
        const args = (d.args ?? []).map((a) => (typeof a === 'bigint' && a > 100000n ? usd(a) : typeof a === 'string' && a.startsWith('0x') ? label(a) : String(a)));
        reason = `${d.errorName}(${args.join(', ')})`;
      } catch { /* keep explorer text */ }
    } else if (t.decoded_input == null && t.revert_reason?.method_call) {
      reason = t.revert_reason.method_call;
    }
    return `<tr><td>${txLink(t.hash)}</td><td>${esc(t.method ?? '')}</td><td class="bad mono">${esc(reason)}</td><td class="sub">${esc(t.timestamp ?? '')}</td></tr>`;
  });
  $('rejected').innerHTML = `<tr><th>Transaction</th><th>Call</th><th>Reverted with</th><th>Time</th></tr>` +
    (rrows.join('') || `<tr><td colspan="4" class="sub">${cfg.explorerApi ? 'None' : 'Explorer API not configured (local chain)'}</td></tr>`);

  // ---- purchases
  $('charges').innerHTML = `<tr><th>Buyer</th><th>Seller</th><th>Amount</th><th>Transaction</th></tr>` +
    cc.map((e) => `<tr><td>${esc(label(e.args.buyer))}</td><td>${esc(label(e.args.seller))}</td><td>${usd(e.args.amount)}</td><td>${txLink(e.transactionHash)}</td></tr>`).join('');

  drawGraph(cc, legs);
  $('foot').innerHTML = `Ledger ${addrLink(cfg.ledger)} on ${esc(cfg.chainName)} · KYC SBT ${addrLink(cfg.kycSbt)}${cfg.kycSbtIsMock ? ' (testnet stand-in)' : ''} · settlement token ${addrLink(cfg.token)}`;
  status(`Cycle #${cyc}${cl ? ' (closed)' : ' (open)'} · read live from ${cfg.chainName}`);
}

// Two panels with the same layout: left, what was bought on credit (summed per direction);
// right, the settlement legs left after netting.
function drawGraph(cc, legs) {
  const svg = $('graph');
  svg.setAttribute('viewBox', '0 0 760 330');
  const ids = [...new Set(cc.flatMap((e) => [e.args.buyer, e.args.seller]))];
  const base = (i) => {
    if (ids.length === 3) return [[180, 60], [310, 270], [50, 270]][i];
    const t = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(ids.length, 1);
    return [180 + 130 * Math.cos(t), 170 + 105 * Math.sin(t)];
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
  const edge = (a, b, dx, off, w, cls, text, dashed) => {
    const [x1, y1] = pos(a, dx), [x2, y2] = pos(b, dx);
    const vx = x2 - x1, vy = y2 - y1, L = Math.hypot(vx, vy) || 1;
    const ux = vx / L, uy = vy / L, nx = -uy, ny = ux;
    const trim = 46;
    const sx = x1 + ux * trim + nx * off, sy = y1 + uy * trim + ny * off;
    const ex = x2 - ux * trim + nx * off, ey = y2 - uy * trim + ny * off;
    const lo = off === 0 ? 16 : Math.sign(off) * 20;
    const mx = (sx + ex) / 2 + nx * lo, my = (sy + ey) / 2 + ny * lo + 4;
    return `<line x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" class="${cls}" stroke-width="${w}" ${dashed ? 'stroke-dasharray="4 3"' : ''} marker-end="url(#m-${cls})"/>
      <text x="${mx.toFixed(1)}" y="${my.toFixed(1)}" text-anchor="middle" class="t-${cls}">${text}</text>`;
  };
  const node = (a, dx) => {
    const [x, y] = pos(a, dx);
    return `<rect x="${x - 46}" y="${y - 16}" width="92" height="32" rx="16" fill="var(--panel)" stroke="var(--ink)" stroke-width="1.2"/>
      <text x="${x}" y="${y + 5}" text-anchor="middle" class="node">${esc(label(a))}</text>`;
  };
  let body = `<defs>
    <marker id="m-g" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--muted)"/></marker>
    <marker id="m-n" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="4" markerHeight="4" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--accent)"/></marker></defs>
    <style>.g{stroke:var(--muted)} .n{stroke:var(--accent)} .t-g{fill:var(--muted);font-size:12px}
      .t-n{fill:var(--accent);font-size:14px;font-weight:650} .node{font-size:13px;font-weight:600} .cap{font-size:13px;fill:var(--muted)}</style>
    <text x="180" y="20" text-anchor="middle" class="cap">${cc.length} purchases on credit</text>
    <text x="580" y="20" text-anchor="middle" class="cap">${legs.length} settlement payments</text>
    <line x1="380" y1="40" x2="380" y2="310" stroke="var(--line)"/>`;
  // left: the arrow runs buyer -> seller (who owes whom); the two directions sit on opposite sides
  for (const [k, v] of Object.entries(pair)) {
    const [a, b] = k.split('>');
    body += edge(a, b, 0, 8, 1.2, 'g', usd(v), true);
  }
  for (const a of ids) body += node(a, 0);
  // right: the net legs only
  for (const e of legs) body += edge(e.args.debtor, e.args.creditor, 400, 0, 4, 'n', usd(e.args.amount), false);
  for (const a of ids) body += node(a, 400);
  svg.innerHTML = body;
}

$('cycle').addEventListener('change', () => render().catch((e) => status(String(e))));
$('refresh').addEventListener('click', () => load().catch((e) => status(String(e))));
load().catch((e) => status(`Could not load: ${e.message ?? e}`));
