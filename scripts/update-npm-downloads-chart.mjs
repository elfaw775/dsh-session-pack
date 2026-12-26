#!/usr/bin/env node
/**
 * 生成 npm 下载量趋势图（docs/npm-downloads.svg）。
 *
 * 数据来自 npm 官方 downloads API：
 *   https://api.npmjs.org/downloads/range/last-month/dsh-session-pack
 *
 * 用法：
 *   node scripts/update-npm-downloads-chart.mjs
 *   node scripts/update-npm-downloads-chart.mjs --package dsh-session-pack --period last-month
 *
 * 零依赖；只用 Node 内置的 fetch / fs。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const pkg = arg('--package', 'dsh-session-pack');
const period = arg('--period', 'last-month'); // last-week | last-month | last-year | YYYY-MM-DD:YYYY-MM-DD
const out = arg('--out', 'docs/npm-downloads.svg');

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const outFile = path.isAbsolute(out) ? out : path.join(root, out);

const res = await fetch(`https://api.npmjs.org/downloads/range/${period}/${pkg}`, {
  headers: { accept: 'application/json' },
});
if (!res.ok) throw new Error(`npm downloads API: HTTP ${res.status}`);
const data = await res.json();
const days = (data.downloads ?? []).filter((d) => d && typeof d.day === 'string');
if (!days.length) throw new Error('npm downloads API returned no data');
const total = days.reduce((n, d) => n + (d.downloads ?? 0), 0);

// ---------------------------------------------------------------- 画图
const W = 880;
const H = 300;
const padL = 52;
const padR = 24;
const plotTop = 112;
const plotBottom = 244;
const plotW = W - padL - padR;
const plotH = plotBottom - plotTop;
const maxValue = Math.max(10, ...days.map((d) => d.downloads ?? 0));
const niceMax = Math.ceil(maxValue / 200) * 200 || 200;
const x = (i) => padL + (days.length === 1 ? plotW / 2 : (i * plotW) / (days.length - 1));
const y = (v) => plotBottom - (v / niceMax) * plotH;

const fmt = (n) => n.toLocaleString('en-US');
const shortDay = (day) => day.slice(5); // MM-DD

// 折线 + 面积
const line = days.map((d, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(d.downloads ?? 0).toFixed(1)}`).join(' ');
const area = `${line} L${x(days.length - 1).toFixed(1)},${plotBottom} L${x(0).toFixed(1)},${plotBottom} Z`;

// 网格与 y 轴刻度（4 条线）
const grid = [];
for (let g = 0; g <= 4; g++) {
  const v = (niceMax / 4) * g;
  const yy = y(v).toFixed(1);
  grid.push(`<line x1="${padL}" y1="${yy}" x2="${W - padR}" y2="${yy}" stroke="#1e293b" stroke-width="1" stroke-dasharray="${g === 0 ? '' : '3 4'}"/>`);
  grid.push(`<text x="${padL - 8}" y="${(Number(yy) + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#64748b">${fmt(Math.round(v))}</text>`);
}

// x 轴日期标签（最多 6 个）
const labelCount = Math.min(6, days.length);
const xLabels = [];
for (let k = 0; k < labelCount; k++) {
  const i = labelCount === 1 ? 0 : Math.round((k * (days.length - 1)) / (labelCount - 1));
  const anchor = k === 0 ? 'start' : k === labelCount - 1 ? 'end' : 'middle';
  xLabels.push(`<text x="${x(i).toFixed(1)}" y="${plotBottom + 18}" text-anchor="${anchor}" font-size="11" fill="#64748b">${shortDay(days[i].day)}</text>`);
}

// 每天的数据点（小圆点；仅对 > 0 的日画）
const dots = days
  .map((d, i) => ((d.downloads ?? 0) > 0 ? `<circle cx="${x(i).toFixed(1)}" cy="${y(d.downloads).toFixed(1)}" r="2.4" fill="#60A5FA"/>` : ''))
  .join('');

const last = days[days.length - 1];
const prev = days[days.length - 2];
const latestValue = last?.downloads ?? 0;
const latestLabel = last ? `${shortDay(last.day)} 当日 ${fmt(latestValue)} 次` : '';

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="npm downloads for ${pkg}: ${fmt(total)} in the period ${data.start} to ${data.end}">
  <defs>
    <linearGradient id="area" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#60A5FA" stop-opacity="0.35"/>
      <stop offset="1" stop-color="#60A5FA" stop-opacity="0.02"/>
    </linearGradient>
  </defs>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="16" fill="#0b1220" stroke="#1e293b"/>
  <text x="${padL}" y="34" font-size="16" font-weight="700" fill="#e2e8f0" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Helvetica,Arial,sans-serif">npm downloads · ${pkg}</text>
  <text x="${W - padR}" y="34" text-anchor="end" font-size="12" fill="#64748b">${data.start} → ${data.end}</text>
  <text x="${padL}" y="76" font-size="30" font-weight="700" fill="#60A5FA">${fmt(total)}</text>
  <text x="${padL + 108}" y="76" font-size="12" fill="#94a3b8">近 30 天合计下载</text>
  <text x="${W - padR}" y="76" text-anchor="end" font-size="12" fill="#94a3b8">${latestLabel}</text>
  ${grid.join('\n  ')}
  <path d="${area}" fill="url(#area)"/>
  <path d="${line}" fill="none" stroke="#60A5FA" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>
  ${dots}
  ${xLabels.join('\n  ')}
  <text x="${padL}" y="${H - 12}" font-size="10.5" fill="#475569">source: api.npmjs.org/downloads/range/${period}/${pkg}</text>
  <text x="${W - padR}" y="${H - 12}" text-anchor="end" font-size="10.5" fill="#475569">generated by scripts/update-npm-downloads-chart.mjs</text>
</svg>
`;

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, svg, 'utf8');
console.log(`wrote ${outFile}`);
console.log(`total ${fmt(total)} downloads (${data.start} → ${data.end}), peak ${fmt(maxValue)}`);
