// Tabula dashboard. Reads the ledger from the chain and its logs from the explorer, and the HSP
// side of each payment from the run's results file. No backend, no keys.
//
// Where the config comes from, first match wins:
//   ?config=<file>   one ledger (npm run demo writes config.local.json)
//   ./networks.json  every public ledger, written by dashboard/build-site.mjs for GitHub Pages
//   ./config.json    one ledger (agents/scripts/dashboard-config.mjs)
// Other parameters: view=<id>, cycle=<n>, state=purchases|settlement, theme=light|dark,
// live=1 (keep polling), evidence=<file>[,<file>] (results files, for a local run).
import { createPublicClient, http, formatUnits, decodeErrorResult, decodeEventLog, hexToString } from 'https://cdn.jsdelivr.net/npm/viem@2.21.54/+esm';
import { drawNetting } from './graph.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
if (params.get('theme') === 'dark' || params.get('theme') === 'light') document.documentElement.dataset.theme = params.get('theme');

const usd = (v) => '$' + Number(formatUnits(BigInt(v), 6)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const lc = (a) => String(a ?? '').toLowerCase();
const clock = (unix) => new Date(Number(unix) * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const day = (unix) => new Date(Number(unix) * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

const KYC = ['None', 'Basic', 'Advanced', 'Premium', 'Ultimate'];
const LEG = ['None', 'Open', 'Paid', 'Overdue'];
const STATE = {
  Paid: '<span class="ok">✓ Paid</span>',
  Open: '<span>◐ Open</span>',
  Overdue: '<span class="bad">× Overdue</span>',
  active: '<span class="ok">✓ Active</span>',
  frozen: '<span class="bad">× Frozen</span>',
};
// HSP payment states (query_payment), shown as HSP names them
const hspMark = (s) => (/finalized|safe|success|paid/.test(s) ? 'ok' : /fail|expired|reject|cancel/.test(s) ? 'bad' : '');
const hspSym = (s) => ({ ok: '✓', bad: '×' })[hspMark(s)] ?? '◐';
const WHY = {
  CreditLimitExceeded: (a) => `Over the credit limit: ${a[0]} would owe ${a[1]}, limit ${a[2]}`,
  AgentCapExceeded: (a) => `Over the agent's cap: ${a[0]} would spend ${a[1]}, cap ${a[2]}`,
  MemberIsFrozen: (a) => `${a[0]} is frozen for an overdue payment`,
  NotMember: (a) => `${a[0]} is not a member`,
  KycNotApproved: (a) => `${a[0]} has no approved KYC SBT`,
};
// Blockscout for every chain HSP QA pays on that has one
const CHAINS = { 133: 'HSK testnet', 177: 'HSK Chain', 11155111: 'Ethereum Sepolia', 84532: 'Base Sepolia', 421614: 'Arbitrum Sepolia', 97: 'BSC testnet' };
const EXPLORERS = {
  133: 'https://testnet-explorer.hskchain.net',
  177: 'https://hsk.blockscout.com',
  11155111: 'https://eth-sepolia.blockscout.com',
  84532: 'https://base-sepolia.blockscout.com',
  421614: 'https://arbitrum-sepolia.blockscout.com',
  97: 'https://testnet.bscscan.com',
};

// config
async function getJson(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

async function loadViews() {
  if (params.get('config')) return { views: [{ id: 'config', ...(await getJson(params.get('config'))) }], single: true };
  try {
    const reg = await getJson('./networks.json');
    return { views: reg.views, single: false };
  } catch {
    return { views: [{ id: 'config', ...(await getJson('./config.json')) }], single: true };
  }
}

const abiP = getJson('../agents/abi/TabulaLedger.json');

// one ledger
class Ledger {
  constructor(cfg, abi) {
    this.cfg = cfg;
    this.abi = abi;
    this.client = createPublicClient({ transport: http(cfg.rpc) });
    this.explorer = cfg.explorer ?? null;
  }

  read(functionName, args = []) {
    return this.client.readContract({ address: this.cfg.ledger, abi: this.abi, functionName, args });
  }

  async explorerJson(path) {
    if (!this.cfg.explorerApi) return null;
    try {
      const r = await fetch(`${this.cfg.explorerApi}${path}`);
      return r.ok ? await r.json() : null;
    } catch {
      return null;
    }
  }

  // The explorer returns every ledger log in pages, with no block-range limit. The HSK testnet
  // RPC rejects eth_getLogs ranges over 5,000 blocks, so the RPC path walks small chunks; it is
  // the fallback, and the only path on a local chain.
  async logsFromExplorer() {
    const out = [];
    let q = '';
    for (let page = 0; page < 100; page++) {
      const r = await fetch(`${this.cfg.explorerApi}/addresses/${this.cfg.ledger}/logs${q}`);
      if (!r.ok) throw new Error(`explorer HTTP ${r.status}`);
      const j = await r.json();
      for (const it of j.items ?? [])
        out.push({ topics: it.topics.filter(Boolean), data: it.data, transactionHash: it.transaction_hash, blockNumber: BigInt(it.block_number), logIndex: Number(it.index) });
      if (!j.next_page_params) break;
      q = '?' + new URLSearchParams(Object.entries(j.next_page_params).map(([k, v]) => [k, String(v)]));
    }
    return out;
  }

  async logsFromRpc() {
    const latest = await this.client.getBlockNumber();
    const step = BigInt(this.cfg.logChunk ?? 2000);
    const ranges = [];
    for (let from = BigInt(this.cfg.fromBlock ?? 0); from <= latest; from += step) ranges.push([from, from + step - 1n > latest ? latest : from + step - 1n]);
    const out = [];
    for (let i = 0; i < ranges.length; i += 6) {
      const got = await Promise.all(ranges.slice(i, i + 6).map(([fromBlock, toBlock]) => this.client.getLogs({ address: this.cfg.ledger, fromBlock, toBlock })));
      for (const g of got) out.push(...g.map((l) => ({ ...l, logIndex: Number(l.logIndex) })));
    }
    return out;
  }

  async events() {
    let raw;
    if (this.cfg.explorerApi) {
      try {
        raw = await this.logsFromExplorer();
      } catch {
        raw = await this.logsFromRpc();
      }
    } else raw = await this.logsFromRpc();
    raw.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
    const ev = {};
    for (const l of raw) {
      try {
        const d = decodeEventLog({ abi: this.abi, data: l.data, topics: l.topics });
        (ev[d.eventName] ??= []).push({ args: d.args, tx: l.transactionHash, block: l.blockNumber });
      } catch { /* not ours */ }
    }
    ev.count = raw.length;
    return ev;
  }

  // results files of runs against this ledger (demo/results/*.json); off-chain HSP facts:
  // order numbers, timings, terms refused before signing, purchases paid now
  async evidence() {
    const files = [...(this.cfg.evidence ?? []), ...(params.get('evidence')?.split(',').filter(Boolean) ?? [])];
    const runs = (await Promise.all(files.map((f) => getJson(f).then((j) => ({ file: f, ...j })).catch(() => null)))).filter(
      (r) => r && lc(r.ledger) === lc(this.cfg.ledger),
    );
    const ix = { runs, payByLeg: new Map(), rejectedByTx: new Map(), rejected: [], refusedTerms: [], paidNow: [], hsp: null };
    for (const r of runs) {
      if (r.hsp) ix.hsp = r.hsp;
      let lastRejected = null;
      for (const s of r.steps ?? []) {
        if (s.kind === 'payment' && s.legId != null) ix.payByLeg.set(String(s.legId), { ...s, hsp: r.hsp ?? null });
        if (s.kind === 'rejected') {
          const e = { ...s, paidNow: null };
          ix.rejected.push(e);
          if (s.txHash) ix.rejectedByTx.set(lc(s.txHash), e);
          lastRejected = e;
        }
        if (s.kind === 'paid-now') {
          const p = { ...s, hsp: r.hsp ?? null };
          ix.paidNow.push(p);
          if (lastRejected && !lastRejected.paidNow && lastRejected.buyer === s.buyer && lastRejected.seller === s.seller && lastRejected.amount === s.amount) lastRejected.paidNow = p;
        }
        if (s.kind === 'refused-terms') ix.refusedTerms.push({ ...s, hsp: r.hsp ?? null });
      }
    }
    return ix;
  }
}

// app state
let views, single, abi;
let L, view; // current Ledger and its config
let data = null; // everything read for the current view; render() only reads from here
let cycleSel = null; // cycle the reader picked (bigint), null = follow the live one
let stateSel = params.get('state'); // 'purchases' | 'settlement' | null = by cycle state
let pollTimer = null;
const refusedCache = new Map(); // tx hash -> decoded error, so polling does not replay it again

const label = (a) => view.labels?.[lc(a)] ?? data?.boxes?.get(lc(a)) ?? short(a);
const explorerFor = (chainId) => (Number(chainId) === Number(view.chainId) ? view.explorer : EXPLORERS[Number(chainId)]) ?? null;
const txUrl = (chainId, h) => (explorerFor(chainId) ? `${explorerFor(chainId)}/tx/${h}` : null);
const link = (kind, h, text, chainId = view.chainId) => {
  const ex = explorerFor(chainId);
  return ex
    ? `<a class="mono" href="${ex}/${kind}/${h}" target="_blank" rel="noopener">${esc(text ?? short(h))}</a>`
    : `<span class="mono" title="${esc(h)}">${esc(text ?? short(h))}</span>`;
};
const standIn = (hsp) => !!hsp && (/^(127\.|localhost|0\.0\.0\.0|\[::1\])/.test(String(hsp.server ?? '')) || hsp.network === 'local-anvil');
const isOffline = (rail) => rail === 'mock' || rail === 'offline';

function show(which) {
  $('loading').hidden = which !== 'loading';
  $('error').hidden = which !== 'error';
  $('content').hidden = which !== 'content';
}

async function boot() {
  show('loading');
  abi = await abiP;
  ({ views, single } = await loadViews());
  // every ledger's purchase count, to pick the first one with purchases and to list only those
  const counts = new Map(
    await Promise.all(views.map(async (v) => [v.id, single ? 1 : ((await new Ledger(v, abi).events().catch(() => null))?.ChargeRecorded?.length ?? 0)])),
  );
  const chosen = views.find((v) => v.id === params.get('view')) ?? views.find((v) => counts.get(v.id) > 0) ?? views[0];
  const listed = views.filter((v) => v === chosen || counts.get(v.id) > 0);
  const vs = $('view');
  vs.innerHTML = listed.map((v) => `<option value="${esc(v.id)}">${esc(v.title ?? v.chainName)}</option>`).join('');
  vs.hidden = listed.length < 2;
  await openView(chosen, params.get('cycle'));
}

async function openView(v, cycle = null) {
  view = v;
  L = new Ledger(v, abi);
  $('view').value = v.id;
  cycleSel = cycle != null ? BigInt(cycle) : null;
  data = null;
  show('loading');
  await refresh(true);
  show('content');
}

const isClosed = (c) => data.closedEv.some((e) => e.args.cycle === c);
const count = (c) => data.charges.filter((e) => e.args.cycle === c).length;

// Read the ledger again; returns false when nothing changed since the last read.
async function refresh(full = false) {
  const ev = await L.events();
  if (!full && data && ev.count === data.ev.count) return false;
  const evi = data?.evi ?? (await L.evidence());
  const prev = data?.cycle ?? null;
  const charges = ev.ChargeRecorded ?? [];
  const closedEv = ev.CycleClosed ?? [];
  const cycles = [...new Set(charges.map((e) => e.args.cycle))].sort((a, b) => (a < b ? 1 : -1));
  const current = await L.read('currentCycle').catch(() => null);
  // deposit addresses read better as the leg they belong to
  const boxes = new Map((ev.LegCreated ?? []).map((e) => [lc(e.args.settlementAddress), `leg #${e.args.legId} deposit address`]));
  data = { ev, evi, charges, closedEv, cycles, current, boxes };

  // Follow mode: the cycle that is trading now; when it closes, stay on it (the settlement
  // state replaces the purchases state); otherwise the closed cycle with the most purchases.
  if (cycleSel != null && cycles.includes(cycleSel)) data.cycle = cycleSel;
  else {
    // trading, or ended and waiting to be closed; one left unclosed for more than five cycles is
    // not followed, so a first visit lands on a settled cycle instead of an empty one
    const open = cycles.length && !isClosed(cycles[0]) ? cycles[0] : null;
    const live = open != null && !(current != null && current - open > 5n) ? open : null;
    // the closed cycle with the most purchases; on a tie the first one (the full run, not a repeat)
    const best = cycles.filter(isClosed).sort((a, b) => count(b) - count(a) || (a < b ? -1 : a > b ? 1 : 0))[0];
    data.cycle = live ?? (prev != null && cycles.includes(prev) ? prev : null) ?? best ?? cycles[0] ?? current ?? 0n;
  }
  const [cyc, common] = await Promise.all([loadCycle(data.cycle), loadCommon()]);
  Object.assign(data, common, { cyc });
  render();
  schedule();
  return true;
}

// Things that do not depend on the cycle: companies, agents, refusals.
async function loadCommon() {
  const { ev, evi } = data;
  const members = await Promise.all(
    (ev.MemberJoined ?? []).map(async (e) => {
      const m = e.args.member;
      const [mm, limit, owes, kyc] = await Promise.all([
        L.read('members', [m]),
        L.read('creditLimit', [m]),
        L.read('exposureOf', [m]),
        L.read('kycLevel', [m]).catch(() => null),
      ]);
      return { m, frozen: mm[1], onTime: mm[3], late: mm[4], flags: mm[5], limit, owes, kyc: kyc ? (KYC[Number(kyc[1])] ?? String(kyc[1])) : '' };
    }),
  );

  // on-chain refusals: failed calls to the ledger, decoded with the ledger ABI; on a local
  // chain (no explorer) the results file lists them
  const decodeRaw = (raw) => {
    try {
      const d = decodeErrorResult({ abi: L.abi, data: raw });
      return { name: d.errorName, args: d.args ?? [] };
    } catch {
      return null;
    }
  };
  const parsed = (text) => {
    const m = String(text ?? '').match(/^(\w+)\((.*)\)$/);
    return m ? { name: m[1], args: m[2] ? m[2].split(',').map((x) => x.trim()).map((x) => (/^\d+$/.test(x) ? BigInt(x) : x)) : [] } : null;
  };
  // The explorer does not always keep the revert data (raw is null on the v2 ledger). Then we
  // replay the same call on the state of the block before it, which gives the same error.
  const replay = async (t) => {
    if (!t.raw_input || t.block_number == null) return null;
    try {
      await L.client.call({ account: t.from?.hash, to: view.ledger, data: t.raw_input, blockNumber: BigInt(t.block_number) - 1n });
      return null;
    } catch (e) {
      for (let x = e; x; x = x.cause) if (typeof x.data === 'string' && x.data.startsWith('0x') && x.data.length >= 10) return decodeRaw(x.data);
      return null;
    }
  };
  let refused = [];
  if (view.explorerApi) {
    const txs = await L.explorerJson(`/addresses/${view.ledger}/transactions?filter=to`);
    refused = await Promise.all(
      (txs?.items ?? [])
        .filter((t) => t.status === 'error')
        .map(async (t) => {
          const raw = typeof t.revert_reason === 'string' ? t.revert_reason : t.revert_reason?.raw;
          const ev = evi.rejectedByTx.get(lc(t.hash));
          const d = (raw?.startsWith('0x') && decodeRaw(raw)) || parsed(ev?.error) || refusedCache.get(t.hash) || (await replay(t));
          if (d) refusedCache.set(t.hash, d);
          return { tx: t.hash, name: d?.name ?? '', args: d?.args ?? [], fallback: t.result ?? 'reverted', ev };
        }),
    );
  } else {
    refused = evi.rejected.map((r) => {
      const d = parsed(r.error);
      return { tx: r.txHash, name: d?.name ?? '', args: d?.args ?? [], fallback: r.error ?? 'reverted', ev: r };
    });
  }
  return { members, refused };
}

// One cycle: its purchases, its settlement legs and the HSP side of each leg.
async function loadCycle(c) {
  const { ev, evi } = data;
  const cc = data.charges.filter((e) => e.args.cycle === c);
  const legsEv = (ev.LegCreated ?? []).filter((e) => e.args.cycle === c);
  const closed = data.closedEv.find((e) => e.args.cycle === c) ?? null;
  const [info, end] = await Promise.all([L.read('getCycle', [c]).catch(() => null), L.read('cycleEnd', [c]).catch(() => null)]);
  const confirmed = new Map((ev.PaymentConfirmed ?? []).map((e) => [String(e.args.legId), e]));
  const settled = new Map((ev.LegSettled ?? []).map((e) => [String(e.args.legId), e]));
  const legs = await Promise.all(
    legsEv.map(async (e) => {
      const id = String(e.args.legId);
      const onchain = await L.read('getLeg', [e.args.legId]).catch(() => null);
      const pay = evi.payByLeg.get(id) ?? null;
      const conf = confirmed.get(id) ?? null;
      let payTx = null, payChain = view.chainId;
      if (conf) {
        payTx = conf.args.paymentTx;
        payChain = Number(conf.args.chainId);
      } else if (pay?.txHash) {
        payTx = pay.txHash;
        payChain = pay.hsp?.paymentChainId ?? view.chainId;
      } else if (view.explorerApi) {
        const box = e.args.settlementAddress;
        const tt = await L.explorerJson(`/addresses/${box}/token-transfers`);
        payTx = tt?.items?.find((t) => lc(t.to?.hash) === lc(box))?.transaction_hash ?? null;
      }
      let order = pay?.hspRequestId ?? null;
      if (!order && conf) {
        // confirmPaid stores the HSP request id in a bytes32 when it fits
        try {
          const s = hexToString(conf.args.ref).replace(/\0+$/, '');
          order = /^[\x20-\x7e]+$/.test(s) ? s : short(conf.args.ref);
        } catch {
          order = short(conf.args.ref);
        }
      }
      return {
        e, id, onchain, pay, conf, order, payTx, payChain,
        rail: pay?.rail ?? (conf ? 'receipt' : null),
        status: onchain ? LEG[onchain.status] : 'Open',
        settledEv: settled.get(id) ?? null,
      };
    }),
  );
  return {
    c, cc, legs, closed, info, end,
    gross: cc.reduce((s, e) => s + e.args.amount, 0n),
    moved: legsEv.reduce((s, e) => s + e.args.amount, 0n),
    // chain time, not the clock on the wall: a local chain jumps ahead in the demo
    now: (await L.client.getBlock().catch(() => null))?.timestamp ?? BigInt(Math.floor(Date.now() / 1000)),
  };
}

// Poll so a recording or an open tab shows each purchase and the cycle close as they land:
// fast on a local chain, every 3 s with ?live=1, every 6 s while a cycle trades or a leg is
// unpaid, every 30 s otherwise. The page re-renders only when the ledger has new logs, and
// a re-render swaps content without any transition.
function schedule() {
  clearTimeout(pollTimer);
  const local = !view.explorerApi;
  const openLeg = (data.ev.LegCreated ?? []).some((e) => !(data.ev.LegSettled ?? []).some((s) => s.args.legId === e.args.legId));
  const trading = data.current != null && !isClosed(data.current) && count(data.current) > 0;
  const ms = local ? 2000 : params.get('live') === '1' ? 3000 : openLeg || trading ? 6000 : 30000;
  pollTimer = setTimeout(async () => {
    if (document.hidden) return; // the visibilitychange handler restarts it
    try {
      if (!(await refresh())) schedule();
    } catch {
      schedule();
    }
  }, ms);
}

// render (no network)
function render() {
  const { evi, cyc } = data;
  const { c, cc, legs, closed, info, end, gross, moved, now } = cyc;
  const hspRun = evi.hsp;
  const viaHsp = legs.length > 0 && legs.every((l) => l.rail === 'hsp');
  const viaOffline = legs.length > 0 && legs.every((l) => isOffline(l.rail));
  const viaReceipt = legs.length > 0 && legs.every((l) => l.conf);
  const elsewhere = legs.find((l) => l.payTx && Number(l.payChain) !== Number(view.chainId));
  const testNet = elsewhere && [11155111, 84532, 421614, 97, 133].includes(Number(elsewhere.payChain));
  const paidOn = elsewhere ? `, paid${testNet ? ' in test USDC' : ''} on ${CHAINS[Number(elsewhere.payChain)] ?? 'chain ' + elsewhere.payChain}` : '';
  const railWord = viaHsp
    ? (standIn(hspRun) ? 'through the HSP stand-in' : 'through HSP') + paidOn
    : viaReceipt
      ? `creditor receipts${paidOn}`
      : viaOffline
        ? 'offline rail, not HSP'
        : 'into deposit addresses';

  // cycle picker
  const sel = $('cycle');
  sel.innerHTML = data.cycles
    .map((k) => `<option value="${k}">Cycle ${k}, ${plural(count(k), 'purchase')}${isClosed(k) ? '' : k === data.current ? ', open' : ', not closed'}</option>`)
    .join('');
  sel.hidden = data.cycles.length < 2;
  if (data.cycles.includes(c)) sel.value = String(c);

  // three numbers
  $('nPurchases').textContent = String(cc.length);
  $('sPurchases').textContent = `${usd(gross)} on credit`;
  // money counts as moved once the ledger has it as paid, not when the leg is created
  const paidLegs = legs.filter((l) => l.status === 'Paid');
  const paid = legs.reduce((sum, l) => sum + (l.status === 'Paid' ? l.e.args.amount : l.onchain ? (l.onchain.paid < l.e.args.amount ? l.onchain.paid : l.e.args.amount) : 0n), 0n);
  const allPaid = legs.length > 0 && paidLegs.length === legs.length;
  $('nMoved').textContent = usd(paid);
  $('sMoved').textContent = !closed
    ? 'nothing moves before the cycle closes'
    : !legs.length
      ? 'balanced cycle, nothing to pay'
      : allPaid
        ? `to settle ${usd(gross)} of purchases`
        : `of ${usd(moved)} owed after netting ${usd(gross)}`;
  $('nPayments').textContent = String(closed ? legs.length : 0);
  $('sPayments').textContent = !closed ? 'none until the cycle closes' : !legs.length ? 'nothing to pay' : allPaid ? railWord : `${paidLegs.length} of ${legs.length} paid so far`;
  const when = closed && info?.closedAt
    ? `closed ${day(info.closedAt)} ${clock(info.closedAt)}`
    : end && BigInt(end) > now
      ? `open, closes at ${clock(end)}`
      : cc.length
        ? 'ended, waiting to be closed'
        : 'open';
  $('cycleLine').textContent = `Cycle ${c}, ${when}. Read live from ${view.chainName}.`;

  // netting picture, one state at a time
  const state = closed ? (stateSel === 'purchases' ? 'purchases' : 'settlement') : 'purchases';
  $('btnPurchases').setAttribute('aria-pressed', String(state === 'purchases'));
  $('btnSettlement').setAttribute('aria-pressed', String(state === 'settlement'));
  $('btnSettlement').disabled = !closed;
  $('btnPurchases').textContent = `Purchases ${cc.length}`;
  $('btnSettlement').textContent = closed ? `Settlement ${legs.length}` : 'Settlement';
  noteBase =
    state === 'purchases'
      ? cc.length
        ? `${plural(cc.length, 'purchase')} on credit, one line each. ${closed ? 'This is before netting.' : 'Nothing is paid until the cycle closes.'}`
        : 'No purchases in this cycle yet.'
      : legs.length
        ? `After netting, ${plural(legs.length, 'payment')} settle all ${plural(cc.length, 'purchase')}.${legs.some((l) => l.payTx && txUrl(l.payChain, l.payTx)) ? ' Each card opens its payment.' : ''}`
        : 'After netting the cycle is balanced. Nothing to pay.';
  graphInput = { cc, legs, state };
  drawGraph();

  // settlement legs
  $('legsBox').hidden = !closed || legs.length === 0;
  $('legs').innerHTML =
    `<tr><th>Leg</th><th>Debtor → creditor</th><th class="r">Amount</th><th>HSP order</th><th>HSP status</th><th>Ledger</th><th>Payment</th></tr>` +
    legs.map(legRow).join('');
  $('legsNote').textContent = legsNote(legs, hspRun);

  renderRefused();
  renderMembers();

  // purchases, folded
  $('chargesSummary').textContent = `${plural(cc.length, 'purchase')} in cycle ${c}`;
  $('chargesBox').hidden = cc.length === 0;
  $('charges').innerHTML =
    `<tr><th>Buyer agent</th><th>Seller agent</th><th class="r">Amount</th><th>Transaction</th></tr>` +
    cc.map((e) => `<tr><td>${esc(label(e.args.buyerAgent))}</td><td>${esc(label(e.args.sellerAgent))}</td><td class="r">${usd(e.args.amount)}</td><td>${link('tx', e.tx)}</td></tr>`).join('');

  $('foot').innerHTML = [
    `Ledger ${link('address', view.ledger)} on ${esc(view.chainName)}${view.deployedAt ? `, deployed ${day(view.deployedAt)}` : ''}.`,
    `KYC SBT ${link('address', view.kycSbt)}${view.kycSbtIsMock ? ', a stand-in with the official read interface.' : '.'}`,
    `Settlement token ${link('address', view.token)}${view.tokenIsMock === false ? ', the USDC HSP QA lists for this chain.' : view.tokenIsMock ? ', a stand-in.' : '.'}`,
    view.scaleNote ? esc(view.scaleNote) : null,
    evi.runs.length ? `${evi.hsp ? 'HSP order numbers and timings' : 'Payment details'} come from the run's results file ${evi.runs.map((r) => `<a href="${esc(r.file)}">${esc(r.file.split('/').pop())}</a>`).join(', ')}.` : null,
  ]
    .filter(Boolean)
    .join('<br>');

  history.replaceState(null, '', urlFor(c));
  window.__tabula = { ready: true, view: view.id, cycle: String(c), state, overlaps };
}

function legRow(l) {
  const p = l.pay;
  const order = l.order
    ? `<span class="mono"${p?.hspFlowId ? ` title="HSP flow ${esc(p.hspFlowId)}"` : ''}>${esc(l.order)}</span>`
    : isOffline(l.rail)
      ? '<span class="meta">offline rail</span>'
      : '<span class="meta">not in a results file</span>';
  const hs =
    p?.status && l.rail === 'hsp'
      ? `<span class="${hspMark(p.status)}"${p.timeline ? ` title="${esc(Object.entries(p.timeline).map(([k, v]) => `${k} at ${v} s`).join(', '))}"` : ''}>${hspSym(p.status)} ${esc(p.status)}${p.seconds != null ? `, ${p.seconds} s` : ''}</span>`
      : l.conf
        ? '<span class="ok">✓ receipt recorded</span>'
        : '<span class="meta">no HSP order</span>';
  const tail =
    l.status === 'Open' && l.onchain?.due
      ? `<span class="meta">, due ${clock(l.onchain.due)}</span>`
      : l.settledEv
        ? `<span class="meta">, ${l.settledEv.args.onTime ? 'on time' : 'late'}</span>`
        : '';
  return `<tr><td>${link('address', l.e.args.settlementAddress, '#' + l.id)}</td>
    <td>${esc(label(l.e.args.debtor))} → ${esc(label(l.e.args.creditor))}</td><td class="r">${usd(l.e.args.amount)}</td>
    <td>${order}</td><td>${hs}</td><td>${STATE[l.status] ?? esc(l.status)}${tail}${l.conf ? `<div>${link('tx', l.conf.tx)}</div>` : ''}</td>
    <td>${l.payTx ? link('tx', l.payTx, null, l.payChain) : '<span class="meta">not paid yet</span>'}${
      l.payTx && Number(l.payChain) !== Number(view.chainId) ? `<div class="meta">${esc(CHAINS[Number(l.payChain)] ?? 'chain ' + l.payChain)}</div>` : ''
    }</td></tr>`;
}

function legsNote(legs, hsp) {
  if (!legs.length) return '';
  // with receipts the money goes to the creditor on another chain, not to the deposit address
  const parts = legs.some((l) => !l.conf) ? ["Each leg number opens the leg's own deposit address."] : [];
  if (hsp && legs.some((l) => l.rail === 'hsp'))
    parts.push(
      standIn(hsp)
        ? 'These HSP orders come from a local stand-in (agents/test/fake-hsp.ts) that answers the same eight tools. They are not HashKey payments.'
        : `The creditor's agent opened each order with merchant name ${hsp.merchantName ?? 'Tabula'}; the debtor's agent paid only after checking it against the leg. ${plural(hsp.toolsCalled?.length ?? 0, 'HSP tool')} called in this run.`,
    );
  else if (legs.some((l) => isOffline(l.rail))) parts.push('This run used the offline rail: the payer signed the same EIP-3009 transfer HSP asks for, without an HSP order.');
  if (legs.some((l) => l.conf))
    parts.push("A paid leg here is a receipt: the creditor's agent recorded the HSP request id and the payment transaction on the ledger, which only the creditor can do, once per transaction.");
  return parts.join(' ');
}

function renderRefused() {
  const { refused, evi } = data;
  const fmt = (a) => (typeof a === 'bigint' ? usd(a) : typeof a === 'string' && a.startsWith('0x') ? label(a) : String(a));
  const rows = refused.map((r) => {
    const args = r.args.map(fmt);
    const why = r.name ? (WHY[r.name] ? WHY[r.name](args) : `${r.name}(${args.join(', ')})`) : r.fallback;
    const pn = r.ev?.paidNow;
    const then = pn
      ? `<span class="${hspMark(pn.status)}">${hspSym(pn.status)} Paid now ${standIn(pn.hsp) ? 'via the HSP stand-in' : 'through HSP'}</span>` +
        `<div class="meta">${[pn.seconds != null ? `${pn.seconds} s` : '', pn.delivered ? 'delivered' : ''].filter(Boolean).join(', ')}</div>` +
        `<div class="mono">${esc(pn.hspRequestId ?? '')}</div>${
          pn.txHash
            ? `<div>${link('tx', pn.txHash, null, pn.hsp?.paymentChainId ?? view.chainId)}${
                Number(pn.hsp?.paymentChainId ?? view.chainId) !== Number(view.chainId) ? ` <span class="meta">${esc(CHAINS[Number(pn.hsp.paymentChainId)] ?? '')}</span>` : ''
              }</div>`
            : ''
        }`
      : '<span class="meta">Not sold</span>';
    return `<tr><td class="wrap">${esc(why)}<div class="meta mono">${esc(r.name)}</div>${r.tx ? `<div>${link('tx', r.tx)}</div>` : ''}</td><td class="wrap narrow">${then}</td></tr>`;
  });
  $('rejectedBox').hidden = rows.length === 0;
  $('rejected').innerHTML = `<tr><th>Why the ledger refused credit</th><th>Then</th></tr>` + rows.join('');
  $('rejectedNote').textContent = refused.some((r) => r.ev?.paidNow)
    ? "The refusal stays on chain. The seller's agent then offers an HSP order, and the buyer's company pays it at once."
    : 'The refusal stays on chain with its reason.';

  // HSP orders that did not match their leg: refused before any signature, so nothing on chain
  const terms = evi.refusedTerms.map((t) => {
    const why = String(t.reason ?? '')
      .replace(/^terms do not match ledger leg \d+:\s*/, '')
      .replace(/0x[0-9a-fA-F]{40}/g, (a) => view.labels?.[lc(a)] ?? short(a));
    return `<tr><td>#${esc(t.legId)}</td><td class="wrap">${esc(t.tamper ?? '')}<div class="meta">${esc(why)}</div></td>
      <td><span class="mono">${esc(t.requestId ?? '')}</span><div class="bad">× Not signed</div></td></tr>`;
  });
  $('termsBox').hidden = terms.length === 0;
  $('terms').innerHTML = `<tr><th>Leg</th><th>What the order got wrong</th><th>HSP order</th></tr>` + terms.join('');
  $('refusedRow').classList.toggle('grid2', rows.length > 0 && terms.length > 0);
  $('refusedRow').hidden = rows.length === 0 && terms.length === 0;
  $('termsNote').textContent = evi.refusedTerms.some((t) => standIn(t.hsp))
    ? 'Orders tampered with on purpose, served by the local HSP stand-in. No signature, no transaction, the leg stays unpaid until a correct order arrives.'
    : 'Orders tampered with on purpose. No signature, no transaction, the leg stays unpaid until a correct order arrives.';
}

function renderMembers() {
  const { ev, members, cyc } = data;
  $('members').innerHTML =
    `<tr><th>Company</th><th>KYC SBT</th><th class="r">Limit</th><th class="r">Owes now</th><th class="r">History</th><th>State</th></tr>` +
    members
      .map(
        (r) => `<tr><td>${esc(label(r.m))}</td><td>${esc(r.kyc)}</td><td class="r">${usd(r.limit)}</td><td class="r">${usd(r.owes)}</td>
        <td class="r">${r.onTime} / ${r.late} / ${r.flags}</td><td>${r.frozen ? STATE.frozen : STATE.active}</td></tr>`,
      )
      .join('');

  // agents: the company they buy for, what they bought this cycle, the cap their company set
  const revoked = new Set((ev.AgentRevoked ?? []).map((e) => lc(e.args.agent)));
  const caps = new Map((ev.AgentCapSet ?? []).map((e) => [lc(e.args.agent), e.args.cap]));
  const agents = (ev.AgentAuthorized ?? []).filter((e) => !revoked.has(lc(e.args.agent)));
  const bought = new Map();
  for (const e of cyc.cc) bought.set(lc(e.args.buyerAgent), (bought.get(lc(e.args.buyerAgent)) ?? 0n) + e.args.amount);
  const hasCaps = caps.size > 0;
  $('agents').innerHTML =
    `<tr><th>Agent</th><th>Company</th><th class="r">Bought this cycle</th>${hasCaps ? '<th class="r">Cap per cycle</th>' : ''}</tr>` +
    agents
      .map((e) => {
        const a = lc(e.args.agent);
        const cap = caps.get(a);
        return `<tr><td>${esc(label(e.args.agent))}</td><td>${esc(label(e.args.member))}</td><td class="r">${usd(bought.get(a) ?? 0n)}</td>${
          hasCaps ? `<td class="r">${cap != null ? usd(cap) : 'none set'}</td>` : ''
        }</tr>`;
      })
      .join('');
  $('agentsNote').textContent = hasCaps
    ? 'Each company sets how much each of its agents may buy per cycle, so a stolen agent key can run up at most that cap.'
    : 'This ledger predates per-agent caps. Only the company limit applies.';
}

// graph
let graphInput = null;
let noteBase = '';
const cvs = document.createElement('canvas').getContext('2d');
const fontOf = (mono) => getComputedStyle(document.documentElement).getPropertyValue(mono ? '--mono' : '--sans').trim() || 'sans-serif';
function measure(text, { size = 13, weight = 400, mono = false } = {}) {
  cvs.font = `${weight} ${size}px ${fontOf(mono)}`;
  return cvs.measureText(text).width;
}

function drawGraph() {
  if (!graphInput) return;
  const { cc, legs, state } = graphInput;
  const box = $('graphBox');
  const cs = getComputedStyle(box);
  const width = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const ids = [...new Set([...cc.flatMap((e) => [e.args.buyer, e.args.seller]), ...legs.flatMap((l) => [l.e.args.debtor, l.e.args.creditor])].map(lc))];
  const nodeIds = (ids.length ? ids : (data.ev.MemberJoined ?? []).map((e) => lc(e.args.member))).sort((a, b) => label(a).localeCompare(label(b)));
  const nodes = nodeIds.map((id) => ({ id, text: label(id) }));
  let flows;
  if (state === 'purchases') {
    const dir = new Map();
    for (const e of cc) {
      const k = `${lc(e.args.buyer)}>${lc(e.args.seller)}`;
      const d = dir.get(k) ?? { from: lc(e.args.buyer), to: lc(e.args.seller), count: 0, amount: 0n };
      d.count++;
      d.amount += e.args.amount;
      dir.set(k, d);
    }
    flows = [...dir.values()].map((d) => ({ ...d, text: usd(d.amount) }));
  } else {
    flows = legs.map((l) => {
      const p = l.pay;
      const status =
        l.rail === 'hsp' && p?.status
          ? { text: `${hspSym(p.status)} ${p.status}${p.seconds != null ? `, ${p.seconds} s` : ''}`, cls: hspMark(p.status) }
          : l.status === 'Paid'
            ? { text: '✓ Paid', cls: 'ok' }
            : l.status === 'Overdue'
              ? { text: '× Overdue', cls: 'bad' }
              : { text: '◐ Open', cls: '' };
      const order = l.order ? { text: l.order, mono: true, cls: 'g-muted' } : isOffline(l.rail) ? { text: 'offline rail', cls: 'g-muted' } : null;
      const amount = { text: usd(l.e.args.amount), size: 15, weight: 600, cls: 'g-accent' };
      const url = l.payTx ? txUrl(l.payChain, l.payTx) : null;
      return {
        from: lc(l.e.args.debtor),
        to: lc(l.e.args.creditor),
        lines: [amount, order, status].filter(Boolean),
        compact: [amount, status],
        href: url,
        title: `${label(l.e.args.debtor)} pays ${label(l.e.args.creditor)} ${usd(l.e.args.amount)}${l.order ? `, HSP order ${l.order}` : ''}`,
      };
    });
  }
  const out = drawNetting({ nodes, mode: state, flows, width, measure });
  const svg = $('graph');
  svg.setAttribute('viewBox', `0 0 ${out.width} ${out.height}`);
  svg.style.width = `${out.width}px`;
  svg.style.height = `${out.height}px`;
  svg.innerHTML = out.svg;
  graphInput.unplaced = out.labels.filter((l) => !l.box).length;
  $('nettingNote').textContent = noteBase + (out.amountsDropped ? ' Too many directions to label at this width; the purchase list below has every amount.' : '');
}

// For the capture check: text in the picture that touches other text, a box it does not
// belong to or a line, or leaves the picture. The lines of one card count as one unit.
function overlaps() {
  const svg = $('graph');
  const sb = svg.getBoundingClientRect();
  const ownerOf = (el) => el.closest('a, g') ?? el;
  const texts = [...svg.querySelectorAll('text')].map((el) => ({ el, r: el.getBoundingClientRect(), owner: ownerOf(el), text: el.textContent }));
  const rects = [...svg.querySelectorAll('rect')].map((el) => ({ r: el.getBoundingClientRect(), owner: ownerOf(el) }));
  const lines = [...svg.querySelectorAll('line')].map((el) => ({
    x1: sb.left + +el.getAttribute('x1'), y1: sb.top + +el.getAttribute('y1'), x2: sb.left + +el.getAttribute('x2'), y2: sb.top + +el.getAttribute('y2'),
  }));
  const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const segHit = (s, r) => {
    for (let i = 0; i <= 40; i++) {
      const x = s.x1 + ((s.x2 - s.x1) * i) / 40, y = s.y1 + ((s.y2 - s.y1) * i) / 40;
      if (x > r.left && x < r.right && y > r.top && y < r.bottom) return true;
    }
    return false;
  };
  const bad = [];
  texts.forEach((u, i) => {
    if (u.r.left < sb.left - 0.5 || u.r.right > sb.right + 0.5 || u.r.top < sb.top - 0.5 || u.r.bottom > sb.bottom + 0.5) bad.push(`outside: ${u.text}`);
    for (const v of texts.slice(i + 1)) if (!(u.owner === v.owner && u.owner !== u.el) && hit(u.r, v.r)) bad.push(`text: ${u.text} / ${v.text}`);
    for (const k of rects) if (k.owner !== u.owner && hit(u.r, k.r)) bad.push(`box: ${u.text}`);
    if (u.owner === u.el || u.owner.tagName === 'a' || u.owner.classList.contains('g-card')) for (const s of lines) if (segHit(s, u.r)) bad.push(`line: ${u.text}`);
  });
  if (graphInput?.unplaced) bad.push(`${graphInput.unplaced} label(s) left out for lack of room`);
  return bad;
}

function urlFor(c) {
  const q = new URLSearchParams(location.search);
  if (!single) q.set('view', view.id);
  if (cycleSel != null) q.set('cycle', String(c));
  else q.delete('cycle');
  if (stateSel) q.set('state', stateSel);
  else q.delete('state');
  const s = q.toString();
  return location.pathname + (s ? '?' + s : '');
}

function fail(e) {
  const msg = String(e?.shortMessage ?? e?.message ?? e).split('\n')[0];
  $('errmsg').textContent = `Could not read the ledger: ${msg.length > 120 ? msg.slice(0, 117) + '…' : msg}`;
  $('errmsg').title = String(e?.message ?? e);
  show('error');
}

// wiring
$('view').addEventListener('change', () => {
  stateSel = null;
  openView(views.find((v) => v.id === $('view').value)).catch(fail);
});
$('cycle').addEventListener('change', async () => {
  try {
    cycleSel = BigInt($('cycle').value);
    stateSel = null;
    data.cycle = cycleSel;
    data.cyc = await loadCycle(cycleSel);
    render();
  } catch (e) {
    fail(e);
  }
});
for (const [id, s] of [['btnPurchases', 'purchases'], ['btnSettlement', 'settlement']])
  $(id).addEventListener('click', () => {
    stateSel = s;
    render();
  });
$('refresh').addEventListener('click', () => refresh(true).catch(fail));
$('retry').addEventListener('click', () => (view ? openView(view) : boot()).catch(fail));
let rz = 0;
new ResizeObserver(() => {
  cancelAnimationFrame(rz);
  rz = requestAnimationFrame(drawGraph);
}).observe($('graphBox'));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && data) schedule();
});
boot().catch(fail);
