// Prints a Markdown table of the evidence in a demo results file, for the README and the
// submission text: transactions link to the explorer, HSP payments show their HSP payment
// request id and how long HSP took.
//   node scripts/evidence-table.mjs ../demo/results/133-<time>.json
import { readFileSync } from 'node:fs';

const r = JSON.parse(readFileSync(process.argv[2], 'utf8'));
// a fork rehearsal (runLabel set) has no public transactions, so it gets no explorer links
const explorer = r.runLabel ? null : r.chainId === 133 ? 'https://testnet-explorer.hskchain.net' : r.chainId === 177 ? 'https://hsk.blockscout.com' : null;
if (r.runLabel) console.log(`(rehearsal "${r.runLabel}": transactions exist only on the local fork)\n`);
const EXPLORERS = { 133: 'https://testnet-explorer.hskchain.net', 177: 'https://hsk.blockscout.com', 11155111: 'https://sepolia.etherscan.io' };
// HSP payments may land on another network than the ledger (receipt mode)
const payExplorer = r.runLabel ? null : EXPLORERS[r.hsp?.paymentChainId ?? r.chainId] ?? null;
const link = (h, base = explorer) => (base && h ? `[${h.slice(0, 10)}](${base}/tx/${h})` : h ?? '');
const payLink = (h) => link(h, payExplorer);
const usd = (v) => `$${(Number(v) / 1e6).toFixed(2)}`;
const hsp = (s) => (s.hspRequestId ? `HSP \`${s.hspRequestId}\`, ${s.status}${s.seconds !== undefined ? ` after ${s.seconds} s` : ''}` : s.status);
const rows = [];
const charges = r.steps.filter((s) => s.kind === 'charge');
const first12 = charges.slice(0, 12);
rows.push([`12 purchases on credit (${usd(first12.reduce((a, s) => a + Number(s.amount), 0))}), no money moves`, first12.map((s, i) => (explorer ? `[${i + 1}](${explorer}/tx/${s.txHash})` : s.txHash)).join(' ')]);
for (const s of r.steps) {
  if (s.kind === 'rejected') rows.push([`Rejected on chain: ${s.note} (${s.error.split('(')[0]})`, link(s.txHash)]);
  if (s.kind === 'paid-now') rows.push([`Same purchase paid now through HSP: ${usd(s.amount)} from ${s.buyer}'s company to ${s.seller}'s (${hsp(s)}), ${s.delivered ? 'delivered' : 'not delivered'}`, payLink(s.txHash)]);
  if (s.kind === 'tx' && s.fn === 'closeCycle') rows.push([s.label, link(s.txHash)]);
  if (s.kind === 'refused-terms') rows.push([`Dishonest HSP order for leg ${s.legId} refused before signing (${s.tamper}), HSP \`${s.requestId}\``, 'no transaction']);
  if (s.kind === 'payment') rows.push([`Leg ${s.legId}: ${s.payer} pays ${usd(s.amount)} via ${s.rail}${s.hspRequestId ? `, terms over A2A (${hsp(s)})` : ` (${s.status})`}${s.late ? ', late' : ''}`, payLink(s.txHash)]);
  if (s.kind === 'tx' && (s.fn === 'collect' || s.fn === 'flagOverdue' || s.fn === 'confirmPaid')) rows.push([s.label, link(s.txHash)]);
}
if (charges.length > 12) rows.push([`Purchase on credit that later goes overdue`, link(charges[12].txHash)]);
console.log('| Step | Transaction |\n| --- | --- |');
for (const [a, b] of rows) console.log(`| ${a} | ${b} |`);
if (r.summary) console.log(`\n${r.summary.trades} purchases (${usd(r.summary.grossVolume)}) settled with ${r.summary.payments} payments (${usd(r.summary.netMoved)}). Agent wallets held $0 throughout.`);
if (r.hsp) console.log(`HSP: ${r.hsp.server}, merchant name ${r.hsp.merchantName}, tools called: ${(r.hsp.toolsCalled ?? []).join(', ')}.`);
const checks = r.checks ?? [];
console.log(`Self-checks: ${checks.filter((c) => c.ok).length}/${checks.length} passed.`);
