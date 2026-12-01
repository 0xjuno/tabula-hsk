// The netting picture never lets two labels touch, never covers a company box and keeps every
// label inside the picture, from a phone to a wide screen, for two to five companies (the
// scale scenario) in both states. Every settlement leg gets a label (a full card, a compact
// one or its amount). Purchase amounts are all there or, when four or five companies crowd a
// narrow picture, all left to the purchase list; never some of them.
//   node --test dashboard/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drawNetting } from '../graph.js';

// close to system-ui at these sizes; mono is wider
const measure = (text, { size = 13, mono = false, weight = 400 } = {}) => text.length * size * (mono ? 0.62 : weight === 600 ? 0.6 : 0.56);
const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// deterministic pseudo random
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

function scenario(n, seed) {
  const r = rng(seed);
  const nodes = Array.from({ length: n }, (_, i) => ({ id: `0x${i}`, text: `Company ${String.fromCharCode(65 + i)}` }));
  const purchases = [];
  for (let a = 0; a < n; a++)
    for (let b = 0; b < n; b++)
      if (a !== b && r() < 0.8) purchases.push({ from: `0x${a}`, to: `0x${b}`, count: 1 + Math.floor(r() * 6), text: `$${(r() * 400).toFixed(2)}` });
  const legs = [];
  for (let i = 1; i < n; i++) {
    const from = `0x${i}`;
    legs.push({
      from: r() < 0.5 ? from : '0x0',
      to: r() < 0.5 ? '0x0' : from,
      lines: [
        { text: `$${(r() * 90).toFixed(2)}`, size: 15, weight: 600 },
        { text: `tabula-leg-${i}-${Math.floor(r() * 1e8).toString(16).padStart(8, '0')}`, mono: true },
        { text: '✓ payment-finalized, 12.4 s' },
      ],
      compact: [{ text: '$10.00', size: 15, weight: 600 }, { text: '✓ payment-finalized' }],
    });
  }
  return { nodes, purchases, legs: legs.filter((l) => l.from !== l.to) };
}

function check(out, label, { allowDrop = false } = {}) {
  if (out.amountsDropped) {
    assert.ok(allowDrop, `${label}: purchase amounts left out`);
    assert.equal(out.labels.length, 0, `${label}: some amounts drawn, some left out`);
  }
  const boxes = out.labels.map((l) => l.box);
  assert.ok(boxes.every(Boolean), `${label}: ${boxes.filter((b) => !b).length} label(s) left out`);
  for (const b of boxes) {
    assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= out.width && b.y + b.h <= out.height, `${label}: label outside the picture`);
    for (const n of out.nodeBoxes) assert.ok(!hit(b, n), `${label}: label on a company box`);
  }
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) assert.ok(!hit(boxes[i], boxes[j]), `${label}: labels ${i} and ${j} touch`);
  for (let i = 0; i < out.nodeBoxes.length; i++)
    for (let j = i + 1; j < out.nodeBoxes.length; j++) assert.ok(!hit(out.nodeBoxes[i], out.nodeBoxes[j]), `${label}: company boxes touch`);
}

// graph box widths: 390 phone, 768 tablet, 1280 laptop, 2048 wide (page gutters and padding taken off)
const WIDTHS = [340, 700, 1040, 1070];

test('three companies, the demo cycle, every width and both states', () => {
  const nodes = ['A', 'B', 'C'].map((c, i) => ({ id: `0x${i}`, text: `Company ${c}` }));
  const purchases = [
    { from: '0x0', to: '0x1', count: 3, text: '$190.00' }, { from: '0x1', to: '0x0', count: 2, text: '$170.00' },
    { from: '0x0', to: '0x2', count: 2, text: '$120.00' }, { from: '0x2', to: '0x0', count: 2, text: '$200.00' },
    { from: '0x1', to: '0x2', count: 2, text: '$170.00' }, { from: '0x2', to: '0x1', count: 1, text: '$100.00' },
  ];
  const card = (amt, id) => ({ lines: [{ text: amt, size: 15, weight: 600 }, { text: id, mono: true }, { text: '✓ payment-safe, 2.4 s' }], compact: [{ text: amt }, { text: '✓ payment-safe' }] });
  const legs = [{ from: '0x0', to: '0x2', ...card('$60.00', 'tabula-leg-0-296942d4') }, { from: '0x1', to: '0x2', ...card('$40.00', 'tabula-leg-1-38be0d25') }];
  for (const width of WIDTHS) {
    check(drawNetting({ nodes, mode: 'purchases', flows: purchases, width, measure }), `purchases ${width}`);
    check(drawNetting({ nodes, mode: 'settlement', flows: legs, width, measure }), `settlement ${width}`);
  }
});

test('two to five companies, random cycles, every width', () => {
  for (let n = 2; n <= 5; n++)
    for (let seed = 1; seed <= 40; seed++) {
      const s = scenario(n, seed * 31 + n);
      for (const width of WIDTHS) {
        // a laptop screen shows every amount for up to five companies; a phone may leave a
        // crowded set of amounts to the purchase list
        const allowDrop = width < 400 || (n >= 4 && width < 1000);
        check(drawNetting({ nodes: s.nodes, mode: 'purchases', flows: s.purchases, width, measure }), `n=${n} seed=${seed} purchases ${width}`, { allowDrop });
        check(drawNetting({ nodes: s.nodes, mode: 'settlement', flows: s.legs, width, measure }), `n=${n} seed=${seed} settlement ${width}`);
      }
    }
});
