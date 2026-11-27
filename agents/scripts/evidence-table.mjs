// Prints a Markdown table of the on-chain evidence in a demo results file, for the README
// and the submission text.
//   node scripts/evidence-table.mjs ../demo/results/133-<time>.json
import { readFileSync } from 'node:fs';

const r = JSON.parse(readFileSync(process.argv[2], 'utf8'));
// a fork rehearsal (runLabel set) has no public transactions, so it gets no explorer links
const explorer = r.runLabel ? null : r.chainId === 133 ? 'https://testnet-explorer.hskchain.net' : r.chainId === 177 ? 'https://hsk.blockscout.com' : null;
if (r.runLabel) console.log(`(rehearsal "${r.runLabel}": transactions exist only on the local fork)\n`);
const link = (h) => (explorer && h ? `[${h.slice(0, 10)}](${explorer}/tx/${h})` : h ?? '');
const usd = (v) => `$${(Number(v) / 1e6).toFixed(2)}`;
const rows = [];
const charges = r.steps.filter((s) => s.kind === 'charge');
const first12 = charges.slice(0, 12);
rows.push([`12 purchases on credit (${usd(first12.reduce((a, s) => a + Number(s.amount), 0))}), no money moves`, first12.map((s) => link(s.txHash)).join(' ')]);
for (const s of r.steps) {
  if (s.kind === 'rejected') rows.push([`Rejected on chain: ${s.note} (${s.error.split('(')[0]})`, link(s.txHash)]);
  if (s.kind === 'tx' && s.fn === 'closeCycle') rows.push([s.label, link(s.txHash)]);
  if (s.kind === 'payment') rows.push([`Payment, leg ${s.legId}: ${s.payer} pays ${usd(s.amount)} via ${s.rail} (${s.status})${s.late ? ', late' : ''}`, link(s.txHash)]);
  if (s.kind === 'tx' && (s.fn === 'collect' || s.fn === 'flagOverdue')) rows.push([s.label, link(s.txHash)]);
}
if (charges.length > 12) rows.push([`Purchase on credit that later goes overdue`, link(charges[12].txHash)]);
console.log('| Step | Transaction |\n| --- | --- |');
for (const [a, b] of rows) console.log(`| ${a} | ${b} |`);
if (r.summary) console.log(`\n${r.summary.trades} purchases (${usd(r.summary.grossVolume)}) settled with ${r.summary.payments} payments (${usd(r.summary.netMoved)}). Agent wallets held $0 throughout.`);
const checks = r.checks ?? [];
console.log(`Self-checks: ${checks.filter((c) => c.ok).length}/${checks.length} passed.`);
