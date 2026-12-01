// Netting picture, drawn at the pixel size of its box so text stays at its real size on a
// phone and on a 2048px screen. Pure: takes data and a text measurer, returns SVG markup and
// the boxes it placed, so a test can check that no two labels touch.
//
// Two states of one cycle, never both at once:
//   purchases  one thin dashed line per purchase, grouped by direction, one amount per direction
//   settlement one thick line per settlement leg, with a card: amount, HSP order, status
//
// Labels are placed by trying spots along their line on both sides and keeping the first one
// that touches no other label, no company box, no other line and stays inside the picture.

const NODE_H = 36;
const PAD = 6;

export function layoutNodes(ids, width, height, widthOf, below = 30) {
  const n = ids.length;
  const half = (id) => widthOf(id) / 2;
  const clampX = (id, x) => Math.min(width - half(id) - PAD, Math.max(half(id) + PAD, x));
  const top = NODE_H / 2 + 8;
  // room under the bottom row for the labels of a line that runs along it
  const bottom = height - NODE_H / 2 - (n === 2 ? 8 : below);
  const pos = new Map();
  if (n === 1) pos.set(ids[0], [width / 2, height / 2]);
  else if (n === 2) {
    pos.set(ids[0], [clampX(ids[0], width * 0.18), height / 2]);
    pos.set(ids[1], [clampX(ids[1], width * 0.82), height / 2]);
  } else if (n === 3) {
    pos.set(ids[0], [width / 2, top]);
    pos.set(ids[1], [clampX(ids[1], width * 0.84), bottom]);
    pos.set(ids[2], [clampX(ids[2], width * 0.16), bottom]);
  } else {
    const wMax = Math.max(...ids.map(widthOf));
    const rx = Math.max(40, width / 2 - wMax / 2 - PAD);
    const ry = Math.max(40, (bottom - top) / 2);
    ids.forEach((id, i) => {
      const t = -Math.PI / 2 + (2 * Math.PI * i) / n;
      pos.set(id, [clampX(id, width / 2 + rx * Math.cos(t)), (top + bottom) / 2 + ry * Math.sin(t)]);
    });
  }
  return pos;
}

// where a ray from inside a box (center c, half sizes hw, hh) leaves it
function exitT(ox, oy, ux, uy, cx, cy, hw, hh) {
  const ts = [];
  if (ux) ts.push(((ux > 0 ? cx + hw : cx - hw) - ox) / ux);
  if (uy) ts.push(((uy > 0 ? cy + hh : cy - hh) - oy) / uy);
  return Math.min(...ts.filter((t) => t > 0), Infinity);
}

const boxHit = (a, b, m = 0) => a.x < b.x + b.w + m && b.x < a.x + a.w + m && a.y < b.y + b.h + m && b.y < a.y + a.h + m;

function segHitsBox(s, b) {
  // Liang-Barsky clip of the segment against the box
  let t0 = 0, t1 = 1;
  const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
  const p = [-dx, dx, -dy, dy];
  const q = [s.x1 - b.x, b.x + b.w - s.x1, s.y1 - b.y, b.y + b.h - s.y1];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return false;
    } else {
      const r = q[i] / p[i];
      if (p[i] < 0) t0 = Math.max(t0, r);
      else t1 = Math.min(t1, r);
      if (t0 > t1) return false;
    }
  }
  return true;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const f1 = (v) => v.toFixed(1);

// data:
//   nodes  [{ id, text }]
//   mode   'purchases' | 'settlement'
//   flows  purchases: [{ from, to, count, text }]      one entry per direction
//          settlement: [{ from, to, lines: [{ text, cls }], compact: [{ text, cls }], href, title }]
// measure(text, { size, weight, mono }) -> width in px
export function drawNetting({ nodes, mode, flows, width, measure }) {
  const W = Math.max(280, Math.round(width));
  const narrow = W < 560;
  const settleCards = mode === 'settlement';
  // a settlement card may have to sit under the bottom row on a narrow screen
  const below = settleCards && narrow ? 84 : 30;
  const n = nodes.length;
  const base = Math.min(480, Math.max(narrow ? 380 : 320, W * 0.46));
  // four or five companies get more height, so their lines and labels spread out
  const H = n <= 2 ? (settleCards ? 260 : 220) : Math.round(Math.max(base, n >= 4 ? (narrow ? 130 : 105) * n : 0) + (below - 30));
  const nodeW = new Map(nodes.map((n) => [n.id, Math.ceil(measure(n.text, { size: 15, weight: 600 })) + 32]));
  const ids = nodes.map((n) => n.id);
  const pos = layoutNodes(ids, W, H, (id) => nodeW.get(id), below);
  const nodeBox = new Map(ids.map((id) => {
    const [x, y] = pos.get(id), w = nodeW.get(id);
    return [id, { x: x - w / 2, y: y - NODE_H / 2, w, h: NODE_H }];
  }));
  const settle = mode === 'settlement';
  const spacing = settle ? 0 : 4;

  // ---- lines
  const segs = []; // every drawn segment, for label collision checks
  const bands = []; // one per flow: geometry for its label
  const dirs = new Set(flows.map((f) => `${f.from}>${f.to}`));
  for (const f of flows) {
    const a = pos.get(f.from), b = pos.get(f.to);
    if (!a || !b) continue;
    const [p, q] = f.from < f.to ? [a, b] : [b, a]; // shared normal for both directions of a pair
    const L = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
    const nx = -(q[1] - p[1]) / L, ny = (q[0] - p[0]) / L;
    const both = dirs.has(`${f.to}>${f.from}`);
    const side = both ? (f.from < f.to ? 1 : -1) : 0;
    const k = settle ? 1 : Math.max(1, f.count);
    const sp = !settle && k > 8 ? 32 / (k - 1) : spacing;
    const offs = [];
    for (let i = 0; i < k; i++) offs.push(side === 0 ? (i - (k - 1) / 2) * sp : side * ((settle ? 0 : 5) + i * sp));
    if (settle && both) offs[0] = side * 7;
    const ux = (b[0] - a[0]) / (Math.hypot(b[0] - a[0], b[1] - a[1]) || 1), uy = (b[1] - a[1]) / (Math.hypot(b[0] - a[0], b[1] - a[1]) || 1);
    const ba = nodeBox.get(f.from), bb = nodeBox.get(f.to);
    const lines = offs.map((o) => {
      const ox = a[0] + nx * o, oy = a[1] + ny * o;
      const t1 = exitT(ox, oy, ux, uy, a[0], a[1], ba.w / 2 + 3, ba.h / 2 + 3);
      const ex = b[0] + nx * o, ey = b[1] + ny * o;
      const t2 = exitT(ex, ey, -ux, -uy, b[0], b[1], bb.w / 2 + 4, bb.h / 2 + 4);
      const s = { x1: ox + ux * t1, y1: oy + uy * t1, x2: ex - ux * t2, y2: ey - uy * t2, flow: f };
      segs.push(s);
      return s;
    });
    const lo = Math.min(...offs), hi = Math.max(...offs);
    bands.push({ f, lines, nx, ny, side, lo, hi, a, b });
  }

  // ---- labels
  const placed = [];
  const fits = (box, own) => {
    if (box.x < 2 || box.y < 2 || box.x + box.w > W - 2 || box.y + box.h > H - 2) return false;
    if (placed.some((p) => boxHit(p, box, 4))) return false;
    for (const nb of nodeBox.values()) if (boxHit(nb, box, 4)) return false;
    return !segs.some((s) => s.flow !== own && segHitsBox(s, { x: box.x - 2, y: box.y - 2, w: box.w + 4, h: box.h + 4 }));
  };
  const spot = (band, w, h, ts) => {
    const { nx, ny, lines, lo, hi, side } = band;
    const mid = (t) => {
      const s = lines[0], e = lines[lines.length - 1];
      return [((s.x1 + e.x1) / 2) * (1 - t) + ((s.x2 + e.x2) / 2) * t, ((s.y1 + e.y1) / 2) * (1 - t) + ((s.y2 + e.y2) / 2) * t];
    };
    const ext = Math.abs(nx) * (w / 2) + Math.abs(ny) * (h / 2);
    const sides = side === 0 ? [1, -1] : [side, -side];
    // close to the line first; further out only when the close spots are taken
    for (const extra of [0, 14, 28, 44])
      for (const t of ts)
        for (const sd of sides) {
          const [mx, my] = mid(t);
          // distance from the band's center line to its outer edge on this side
          const centerOff = (lo + hi) / 2;
          const outer = sd > 0 ? hi - centerOff : centerOff - lo;
          const d = outer + 6 + extra + ext;
          const box = { x: mx + nx * sd * d - w / 2, y: my + ny * sd * d - h / 2, w, h };
          if (fits(box, band.f)) return box;
        }
    return null;
  };
  const TS = [0.5, 0.42, 0.58, 0.34, 0.66, 0.27, 0.73, 0.2, 0.8];
  let body = '';
  const labels = [];
  // purchases: every direction gets its amount, or none does (never half a picture); the
  // purchase list under the picture always has them
  let amountsDropped = false;
  if (!settle) {
    const spots = bands.map((band) => {
      const w = Math.ceil(measure(band.f.text, { size: 13 })) + 4;
      const box = spot(band, w, 18, TS); // 13px text renders up to about 18px tall
      if (box) placed.push(box);
      return box;
    });
    amountsDropped = spots.some((b) => !b);
    if (!amountsDropped)
      bands.forEach((band, i) => {
        const box = spots[i];
        labels.push({ flow: band.f, box });
        body += `<text x="${f1(box.x + box.w / 2)}" y="${f1(box.y + 13.5)}" text-anchor="middle" class="g-amt t13 num">${esc(band.f.text)}</text>`;
      });
  }
  for (const band of settle ? bands : []) {
    const f = band.f;
    // settlement card, then a compact one, then the amount alone
    let chosen = null;
    for (const lines of [f.lines, f.compact, f.lines.slice(0, 1)].filter(Boolean)) {
      const w = Math.ceil(Math.max(...lines.map((l) => measure(l.text, { size: l.size ?? 13, weight: l.weight ?? 400, mono: l.mono })))) + 20;
      const h = lines.length * 18 + 12;
      const box = spot(band, w, h, TS);
      if (box) { chosen = { box, lines }; break; }
    }
    if (!chosen) { labels.push({ flow: f, box: null }); continue; }
    placed.push(chosen.box);
    labels.push({ flow: f, box: chosen.box });
    const { box, lines } = chosen;
    let card = `<rect x="${f1(box.x)}" y="${f1(box.y)}" width="${box.w}" height="${box.h}" rx="8" class="g-card"/>`;
    lines.forEach((l, i) => {
      card += `<text x="${f1(box.x + 10)}" y="${f1(box.y + 6 + 14 + i * 18)}" class="${l.cls ?? ''} ${l.mono ? 'mono13' : 't' + (l.size ?? 13)}${l.weight === 600 ? ' w600' : ''}">${esc(l.text)}</text>`;
    });
    body += f.href
      ? `<a href="${esc(f.href)}" target="_blank" rel="noopener"${f.title ? ` aria-label="${esc(f.title)}"` : ''}>${f.title ? `<title>${esc(f.title)}</title>` : ''}${card}</a>`
      : `<g>${f.title ? `<title>${esc(f.title)}</title>` : ''}${card}</g>`;
  }

  // lines under labels, nodes on top of lines
  let lines = '';
  for (const s of segs)
    lines += `<line x1="${f1(s.x1)}" y1="${f1(s.y1)}" x2="${f1(s.x2)}" y2="${f1(s.y2)}" class="${settle ? 'g-net' : 'g-gross'}" marker-end="url(#m-${settle ? 'net' : 'gross'})"/>`;
  let nodesSvg = '';
  for (const n of nodes) {
    const b = nodeBox.get(n.id);
    nodesSvg += `<g class="g-n"><rect x="${f1(b.x)}" y="${f1(b.y)}" width="${b.w}" height="${b.h}" rx="${NODE_H / 2}" class="g-node"/>
      <text x="${f1(b.x + b.w / 2)}" y="${f1(b.y + 23)}" text-anchor="middle" class="g-nodet t15 w600">${esc(n.text)}</text></g>`;
  }
  const defs = `<defs>
    <marker id="m-gross" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,1 L10,5 L0,9 z" class="g-head-gross"/></marker>
    <marker id="m-net" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="4" markerHeight="4" orient="auto"><path d="M0,0 L10,5 L0,10 z" class="g-head-net"/></marker></defs>`;
  return { svg: defs + lines + nodesSvg + body, width: W, height: H, labels, amountsDropped, nodeBoxes: [...nodeBox.values()] };
}
