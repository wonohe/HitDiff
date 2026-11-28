// Canvas による波形・グラフ描画

export const PALETTE = ["#f5a524", "#3fb5ff", "#ff5c8a", "#5ad17e", "#b18cff", "#ffd84d", "#ff8a3d", "#4de0d0"];
const GRID = "#262b35";
const AXIS = "#8a92a6";
const FONT = '11px -apple-system, "Hiragino Sans", sans-serif';

/** 高 DPI 対応で canvas を準備し、描画コンテキストと CSS サイズを返す */
export function setupCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

export function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/** 列ごとの最小値・最大値を計算する */
function columnMinMax(mono, sr, start, span, cols, gain) {
  const mins = new Float32Array(cols);
  const maxs = new Float32Array(cols);
  const s0 = start * sr;
  const per = (span * sr) / cols;
  for (let x = 0; x < cols; x++) {
    const a = Math.floor(s0 + x * per);
    const b = Math.max(a + 1, Math.floor(s0 + (x + 1) * per));
    let mn = 0, mx = 0;
    for (let i = Math.max(0, a); i < Math.min(mono.length, b); i++) {
      const v = mono[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    mins[x] = mn * gain;
    maxs[x] = mx * gain;
  }
  return { mins, maxs };
}

/** 単体の波形（小さい表示用） */
export function drawMiniWave(canvas, a, color = "#5b6478") {
  const { ctx, w, h } = setupCanvas(canvas);
  const gain = a.peak ? 1 / a.peak : 1;
  const { mins, maxs } = columnMinMax(a.mono, a.sr, 0, a.duration, Math.max(1, Math.floor(w)), gain);
  ctx.fillStyle = color;
  const mid = h / 2;
  for (let x = 0; x < mins.length; x++) {
    const y1 = mid - maxs[x] * mid * 0.95;
    const y2 = mid - mins[x] * mid * 0.95;
    ctx.fillRect(x, y1, 1, Math.max(1, y2 - y1));
  }
}

/** 比較用の波形（時間軸つき） */
export function drawWaveTrack(canvas, a, { start, span, gain, color, playhead = null }) {
  const { ctx, w, h } = setupCanvas(canvas);
  const mid = h / 2;
  ctx.strokeStyle = GRID;
  ctx.beginPath();
  ctx.moveTo(0, mid + 0.5);
  ctx.lineTo(w, mid + 0.5);
  ctx.stroke();
  drawTimeGrid(ctx, w, h, span, false);
  const { mins, maxs } = columnMinMax(a.mono, a.sr, start, span, Math.max(1, Math.floor(w)), gain);
  ctx.fillStyle = color;
  for (let x = 0; x < mins.length; x++) {
    const y1 = mid - Math.min(1, maxs[x]) * mid * 0.92;
    const y2 = mid - Math.max(-1, mins[x]) * mid * 0.92;
    ctx.fillRect(x, y1, 1, Math.max(1, y2 - y1));
  }
  if (playhead != null && playhead >= 0 && playhead <= span) {
    const x = (playhead / span) * w;
    ctx.fillStyle = "#fff";
    ctx.fillRect(x, 0, 1.5, h);
  }
}

function niceStep(range, target) {
  const raw = range / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
}

function fmtTime(sec, step) {
  if (step < 1) return `${Math.round(sec * 1000)} ms`;
  return `${sec.toFixed(step < 1 ? 1 : 0)} s`;
}

function drawTimeGrid(ctx, w, h, span, labels = true, pad = { l: 0, b: 0 }) {
  const step = niceStep(span, Math.max(2, Math.floor(w / 110)));
  ctx.strokeStyle = GRID;
  ctx.fillStyle = AXIS;
  ctx.font = FONT;
  ctx.textAlign = "center";
  for (let t = 0; t <= span + 1e-9; t += step) {
    const x = pad.l + (t / span) * (w - pad.l);
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, 0);
    ctx.lineTo(Math.round(x) + 0.5, h - pad.b);
    ctx.stroke();
    if (labels) {
      ctx.textAlign = x < 20 ? "left" : x > w - 20 ? "right" : "center";
      ctx.fillText(fmtTime(t, step), x < 20 ? x + 2 : x, h - 4);
    }
  }
}

/** 波形の重ね合わせ */
export function drawOverlay(canvas, tracks, span) {
  const { ctx, w, h } = setupCanvas(canvas);
  const pad = { l: 0, b: 18 };
  const ph = h - pad.b;
  const mid = ph / 2;
  drawTimeGrid(ctx, w, h, span, true, pad);
  ctx.strokeStyle = GRID;
  ctx.beginPath();
  ctx.moveTo(0, mid + 0.5);
  ctx.lineTo(w, mid + 0.5);
  ctx.stroke();
  const cols = Math.max(1, Math.floor(w));
  ctx.globalCompositeOperation = "lighter";
  for (const tr of tracks) {
    const { mins, maxs } = columnMinMax(tr.a.mono, tr.a.sr, tr.start, span, cols, tr.gain);
    ctx.fillStyle = hexA(tr.color, 0.45);
    for (let x = 0; x < cols; x++) {
      const y1 = mid - Math.min(1, maxs[x]) * mid * 0.92;
      const y2 = mid - Math.max(-1, mins[x]) * mid * 0.92;
      ctx.fillRect(x, y1, 1, Math.max(1, y2 - y1));
    }
  }
  ctx.globalCompositeOperation = "source-over";
}

/**
 * 折れ線グラフ（ホバーで値を表示）
 * opts: { xLog, xMin, xMax, yMin, yMax, xFmt, yFmt, xTicks?, yLabel, series: [{name, color, x, y}] }
 */
export class LineChart {
  constructor(canvas) {
    this.canvas = canvas;
    this.hoverX = null;
    canvas.addEventListener("mousemove", (e) => {
      const r = canvas.getBoundingClientRect();
      this.hoverX = e.clientX - r.left;
      this.draw();
    });
    canvas.addEventListener("mouseleave", () => {
      this.hoverX = null;
      this.draw();
    });
  }

  setData(opts) {
    this.opts = opts;
    this.draw();
  }

  draw() {
    const o = this.opts;
    if (!o) return;
    const { ctx, w, h } = setupCanvas(this.canvas);
    const pad = { l: 48, r: 12, t: 10, b: 24 };
    const pw = w - pad.l - pad.r;
    const ph = h - pad.t - pad.b;
    const xToPx = o.xLog
      ? (x) => pad.l + (Math.log(x / o.xMin) / Math.log(o.xMax / o.xMin)) * pw
      : (x) => pad.l + ((x - o.xMin) / (o.xMax - o.xMin)) * pw;
    const pxToX = o.xLog
      ? (px) => o.xMin * Math.pow(o.xMax / o.xMin, (px - pad.l) / pw)
      : (px) => o.xMin + ((px - pad.l) / pw) * (o.xMax - o.xMin);
    const yToPx = (y) => pad.t + (1 - (Math.min(o.yMax, Math.max(o.yMin, y)) - o.yMin) / (o.yMax - o.yMin)) * ph;

    ctx.font = FONT;
    ctx.strokeStyle = GRID;
    ctx.fillStyle = AXIS;
    // Y グリッド
    ctx.textAlign = "right";
    const yStep = niceStep(o.yMax - o.yMin, 6);
    for (let y = Math.ceil(o.yMin / yStep) * yStep; y <= o.yMax + 1e-9; y += yStep) {
      const py = Math.round(yToPx(y)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(pad.l, py);
      ctx.lineTo(w - pad.r, py);
      ctx.stroke();
      ctx.fillText(o.yFmt(y), pad.l - 6, py + 4);
    }
    // X グリッド
    ctx.textAlign = "center";
    let xTicks = o.xTicks;
    if (!xTicks) {
      const step = niceStep(o.xMax - o.xMin, Math.max(2, Math.floor(pw / 90)));
      xTicks = [];
      for (let x = Math.ceil(o.xMin / step) * step; x <= o.xMax + 1e-9; x += step) xTicks.push(x);
    }
    for (const x of xTicks) {
      const px = Math.round(xToPx(x)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(px, pad.t);
      ctx.lineTo(px, pad.t + ph);
      ctx.stroke();
      ctx.fillText(o.xFmt(x), px, h - 6);
    }
    // 系列
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.l, pad.t, pw, ph);
    ctx.clip();
    ctx.lineWidth = 1.6;
    ctx.lineJoin = "round";
    for (const s of o.series) {
      ctx.strokeStyle = s.color;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < s.x.length; i++) {
        if (s.x[i] < o.xMin || s.x[i] > o.xMax) continue;
        if (!Number.isFinite(s.y[i])) { started = false; continue; }
        const px = xToPx(s.x[i]);
        const py = yToPx(s.y[i]);
        if (!started) { ctx.moveTo(px, py); started = true; } else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
    ctx.restore();

    // ホバー表示
    if (this.hoverX != null && this.hoverX >= pad.l && this.hoverX <= pad.l + pw) {
      const xv = pxToX(this.hoverX);
      ctx.strokeStyle = "rgba(255,255,255,.35)";
      ctx.beginPath();
      ctx.moveTo(this.hoverX + 0.5, pad.t);
      ctx.lineTo(this.hoverX + 0.5, pad.t + ph);
      ctx.stroke();
      const rows = o.series.map((s) => {
        const i = nearestIndex(s.x, xv);
        return { s, y: i >= 0 && Number.isFinite(s.y[i]) ? s.y[i] : null };
      });
      for (const r of rows) {
        if (r.y == null) continue;
        ctx.fillStyle = r.s.color;
        ctx.beginPath();
        ctx.arc(this.hoverX, yToPx(r.y), 3, 0, Math.PI * 2);
        ctx.fill();
      }
      const lines = [o.xFmt(xv, true), ...rows.map((r) => `${r.s.name}: ${r.y == null ? "-" : o.yFmt(r.y, true)}`)];
      ctx.font = FONT;
      const tw = Math.min(340, Math.max(...lines.map((l) => ctx.measureText(l).width)) + 34);
      const th = lines.length * 16 + 8;
      let bx = this.hoverX + 12;
      if (bx + tw > w - pad.r) bx = this.hoverX - 12 - tw;
      const by = pad.t + 6;
      ctx.fillStyle = "rgba(15,17,21,.92)";
      ctx.strokeStyle = "#3a4150";
      ctx.beginPath();
      ctx.roundRect(bx, by, tw, th, 6);
      ctx.fill();
      ctx.stroke();
      ctx.textAlign = "left";
      lines.forEach((l, i) => {
        if (i > 0) {
          ctx.fillStyle = rows[i - 1].s.color;
          ctx.fillRect(bx + 8, by + 8 + i * 16, 8, 8);
        }
        ctx.fillStyle = i === 0 ? AXIS : "#e6e8ee";
        ctx.fillText(truncate(ctx, l, tw - 30), bx + (i === 0 ? 8 : 22), by + 16 + i * 16);
      });
    }
  }
}

function truncate(ctx, text, max) {
  if (ctx.measureText(text).width <= max) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(t + "…").width > max) t = t.slice(0, -1);
  return t + "…";
}

function nearestIndex(arr, v) {
  if (!arr.length) return -1;
  let lo = 0, hi = arr.length - 1;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (arr[m] < v) lo = m + 1; else hi = m;
  }
  if (lo > 0 && Math.abs(arr[lo - 1] - v) < Math.abs(arr[lo] - v)) lo--;
  return lo;
}
