// 時間ごとの周波数解析（スペクトログラム・帯域別の減衰）
import { fft, noteName } from "./analysis.js";
import { setupCanvas } from "./charts.js";

const EPS = 1e-12;
const GRID = "#262b35";
const AXIS = "#8a92a6";
const FONT = '11px -apple-system, "Hiragino Sans", sans-serif';

/** オクターブ帯域（中心周波数） */
export const BANDS = [250, 500, 1000, 2000, 4000, 8000, 16000];
export const bandLabel = (fc) => (fc >= 1000 ? `${fc / 1000}k Hz` : `${fc} Hz`);

/**
 * 短時間フーリエ変換。start から span 秒の範囲を、最大 1000 フレーム程度に分けて解析する。
 * 戻り値の frames[i] は各周波数ビンのパワー（gain 適用済み）
 */
export function computeStft(mono, sr, start, span, gain = 1) {
  const N = span <= 1 ? 1024 : 2048;
  const hop = Math.round(Math.min(N, Math.max(N / 8, (span * sr) / 1000)));
  const win = new Float64Array(N);
  let wsum = 0;
  for (let i = 0; i < N; i++) {
    win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
    wsum += win[i] * win[i];
  }
  const s0 = Math.floor(start * sr);
  const total = Math.floor(span * sr);
  const end = Math.min(mono.length, s0 + total);
  const g2 = gain * gain;
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const frames = [];
  const times = [];
  // フレームの中心が区間の各時刻に来るよう、窓の半分だけ前から始める
  for (let c = s0; c < end; c += hop) {
    const pos = c - N / 2;
    for (let i = 0; i < N; i++) {
      const k = pos + i;
      re[i] = k >= 0 && k < mono.length ? mono[k] * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im);
    const p = new Float32Array(N / 2);
    for (let i = 0; i < N / 2; i++) p[i] = ((re[i] * re[i] + im[i] * im[i]) / wsum) * g2;
    frames.push(p);
    times.push((c - s0) / sr);
  }
  return { frames, times, binHz: sr / N, hopSec: hop / sr, sr };
}

export function maxDb(st) {
  let m = 0;
  for (const f of st.frames) for (let i = 1; i < f.length; i++) if (f[i] > m) m = f[i];
  return 10 * Math.log10(m + EPS);
}

/** 帯域ごとのパワーの時間変化（dB）。約 30 ms の移動平均でならす */
export function bandEnvelopes(st, bands = BANDS) {
  const smoothN = Math.max(1, Math.round(0.03 / st.hopSec));
  const nyq = st.sr / 2;
  return bands.map((fc) => {
    const lo = Math.max(1, Math.floor(fc / Math.SQRT2 / st.binHz));
    const hi = Math.min(st.frames[0]?.length - 1 ?? 0, Math.ceil(Math.min(fc * Math.SQRT2, nyq) / st.binHz));
    const raw = st.frames.map((f) => {
      let sum = 0;
      for (let i = lo; i <= hi; i++) sum += f[i];
      return sum;
    });
    const db = raw.map((_, i) => {
      let s = 0, n = 0;
      for (let k = Math.max(0, i - smoothN + 1); k <= i; k++) { s += raw[k]; n++; }
      return 10 * Math.log10(s / n + EPS);
    });
    return { fc, db, valid: fc / Math.SQRT2 < nyq };
  });
}

/** 表示範囲全体で、各帯域が全帯域のエネルギーに占める割合 */
export function bandEnergyShares(st, bands = BANDS) {
  const sums = bands.map((fc) => {
    const lo = Math.max(1, Math.floor(fc / Math.SQRT2 / st.binHz));
    const hi = Math.min((st.frames[0]?.length ?? 1) - 1, Math.ceil((fc * Math.SQRT2) / st.binHz));
    let sum = 0;
    for (const f of st.frames) for (let i = lo; i <= hi; i++) sum += f[i];
    return sum;
  });
  const total = sums.reduce((a, b) => a + b, 0) || 1;
  return sums.map((v) => v / total);
}

/**
 * 減衰の指標。ピークから drop dB 下がるまでの時間を返す。
 * 終わりの部分の音量が下がらずに平らになっていれば、録音のノイズに埋もれたと判断し、
 * その高さ（ノイズの床）に近づいた時刻を noiseIdx として返す
 */
export function decayStats(db, times, drop = 20) {
  const n = db.length;
  if (!n) return null;
  let pk = 0;
  for (let i = 1; i < n; i++) if (db[i] > db[pk]) pk = i;
  const peakDb = db[pk];
  // 終わりの 25% の傾き（dB/秒）。±1.5 dB/秒以内なら平らとみなす。
  // 上がっている場合は次の音などが入っているので、ノイズとはみなさない
  const a = Math.max(pk + 1, Math.floor(n * 0.75));
  let flat = false;
  let floor = -Infinity;
  if (n - a >= 5 && times[n - 1] - times[a] > 0.2) {
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = a; i < n; i++) { sx += times[i]; sy += db[i]; sxx += times[i] ** 2; sxy += times[i] * db[i]; }
    const m = n - a;
    const slope = (m * sxy - sx * sy) / (m * sxx - sx * sx);
    flat = Math.abs(slope) < 1.5;
    floor = sy / m;
  }
  // 平らな部分がピークより 30 dB 以上低ければ録音のノイズ、それより高ければ演奏が続いているなど別の音とみなす
  const noisy = flat && peakDb - floor >= 30;
  let noiseIdx = n;
  if (noisy) for (let i = pk; i < n; i++) if (db[i] <= floor + 3) { noiseIdx = i; break; }
  let t = null;
  for (let i = pk; i < noiseIdx; i++) if (db[i] <= peakDb - drop) { t = times[i] - times[pk]; break; }
  return { peakIdx: pk, peakDb, floor, noiseIdx, decay: t, reason: t != null ? null : noisy ? "noise" : flat ? "steady" : "long" };
}

// ---------- スペクトログラムの描画 ----------

// 暗い紫 → 赤 → 黄 → 白 のカラーマップ
const STOPS = [
  [0, [8, 9, 14]], [0.15, [40, 18, 80]], [0.35, [120, 28, 110]], [0.55, [205, 60, 80]],
  [0.75, [245, 135, 40]], [0.9, [250, 215, 90]], [1, [255, 255, 220]],
];
const LUT = (() => {
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    let k = 0;
    while (k < STOPS.length - 2 && v > STOPS[k + 1][0]) k++;
    const [a, ca] = STOPS[k];
    const [b, cb] = STOPS[k + 1];
    const r = (v - a) / (b - a);
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = Math.round(ca[c] + (cb[c] - ca[c]) * r);
  }
  return lut;
})();
export const colorAt = (v) => {
  const i = Math.max(0, Math.min(255, Math.round(v * 255)));
  return `rgb(${LUT[i * 3]},${LUT[i * 3 + 1]},${LUT[i * 3 + 2]})`;
};

const F_MIN = 50;

function niceStep(range, target) {
  const raw = range / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
}

/**
 * スペクトログラムを描く。refDb を 0 として rangeDb 下までを色で表す。
 * ホバーした位置の時刻・周波数・強さを表示する
 */
export class Spectrogram {
  constructor(canvas) {
    this.canvas = canvas;
    this.hover = null;
    canvas.addEventListener("mousemove", (e) => {
      const r = canvas.getBoundingClientRect();
      this.hover = { x: e.clientX - r.left, y: e.clientY - r.top };
      this.draw();
    });
    canvas.addEventListener("mouseleave", () => { this.hover = null; this.draw(); });
  }

  setData(st, { span, refDb, rangeDb = 70 }) {
    this.st = st;
    this.opts = { span, refDb, rangeDb };
    this.image = null;
    this.draw();
  }

  #layout(w, h) {
    const pad = { l: 44, r: 8, t: 6, b: 20 };
    const fMax = Math.min(20000, this.st.sr / 2);
    return { pad, pw: w - pad.l - pad.r, ph: h - pad.t - pad.b, fMax };
  }

  #render(pw, ph, fMax) {
    const { st } = this;
    const { span, refDb, rangeDb } = this.opts;
    const off = document.createElement("canvas");
    off.width = Math.max(1, Math.floor(pw));
    off.height = Math.max(1, Math.floor(ph));
    const octx = off.getContext("2d");
    const img = octx.createImageData(off.width, off.height);
    // 各行（周波数）が受け持つビンの範囲
    const rows = [];
    for (let y = 0; y < off.height; y++) {
      const fTop = F_MIN * Math.pow(fMax / F_MIN, 1 - y / off.height);
      const fBot = F_MIN * Math.pow(fMax / F_MIN, 1 - (y + 1) / off.height);
      const lo = Math.max(1, Math.floor(fBot / st.binHz));
      const hi = Math.max(lo, Math.min(st.frames[0].length - 1, Math.floor(fTop / st.binHz)));
      rows.push([lo, hi]);
    }
    for (let x = 0; x < off.width; x++) {
      const t = ((x + 0.5) / off.width) * span;
      const fi = Math.round(t / st.hopSec);
      const f = st.frames[fi];
      for (let y = 0; y < off.height; y++) {
        const o = (y * off.width + x) * 4;
        img.data[o + 3] = 255;
        if (!f) { img.data[o] = 8; img.data[o + 1] = 9; img.data[o + 2] = 14; continue; }
        const [lo, hi] = rows[y];
        let m = 0;
        for (let i = lo; i <= hi; i++) if (f[i] > m) m = f[i];
        const v = (10 * Math.log10(m + EPS) - (refDb - rangeDb)) / rangeDb;
        const li = Math.max(0, Math.min(255, Math.round(v * 255))) * 3;
        img.data[o] = LUT[li];
        img.data[o + 1] = LUT[li + 1];
        img.data[o + 2] = LUT[li + 2];
      }
    }
    octx.putImageData(img, 0, 0);
    return off;
  }

  draw() {
    if (!this.st || !this.st.frames.length) return;
    const { ctx, w, h } = setupCanvas(this.canvas);
    const { pad, pw, ph, fMax } = this.#layout(w, h);
    const { span, refDb } = this.opts;
    const key = `${Math.floor(pw)}x${Math.floor(ph)}`;
    if (!this.image || this.imageKey !== key) {
      this.image = this.#render(pw, ph, fMax);
      this.imageKey = key;
    }
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.image, pad.l, pad.t, pw, ph);

    const fToY = (f) => pad.t + (1 - Math.log(f / F_MIN) / Math.log(fMax / F_MIN)) * ph;
    ctx.font = FONT;
    ctx.fillStyle = AXIS;
    ctx.strokeStyle = "rgba(255,255,255,.12)";
    ctx.textAlign = "right";
    for (const f of [100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
      if (f > fMax) continue;
      const y = Math.round(fToY(f)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(pad.l + pw, y);
      ctx.stroke();
      ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, pad.l - 6, y + 4);
    }
    const step = niceStep(span, Math.max(2, Math.floor(pw / 110)));
    ctx.strokeStyle = GRID;
    for (let t = 0; t <= span + 1e-9; t += step) {
      const x = pad.l + (t / span) * pw;
      ctx.textAlign = t === 0 ? "left" : x > w - 30 ? "right" : "center";
      ctx.fillText(step < 1 ? `${Math.round(t * 1000)} ms` : `${t.toFixed(0)} s`, x, h - 5);
    }

    // ホバー表示
    const hv = this.hover;
    if (hv && hv.x >= pad.l && hv.x <= pad.l + pw && hv.y >= pad.t && hv.y <= pad.t + ph) {
      const t = ((hv.x - pad.l) / pw) * span;
      const f = F_MIN * Math.pow(fMax / F_MIN, 1 - (hv.y - pad.t) / ph);
      const fr = this.st.frames[Math.round(t / this.st.hopSec)];
      const bin = Math.round(f / this.st.binHz);
      const db = fr ? 10 * Math.log10((fr[bin] ?? 0) + EPS) - refDb : null;
      ctx.strokeStyle = "rgba(255,255,255,.5)";
      ctx.beginPath();
      ctx.moveTo(hv.x + 0.5, pad.t);
      ctx.lineTo(hv.x + 0.5, pad.t + ph);
      ctx.moveTo(pad.l, hv.y + 0.5);
      ctx.lineTo(pad.l + pw, hv.y + 0.5);
      ctx.stroke();
      const fTxt = f < 1000 ? `${f.toFixed(0)} Hz` : `${(f / 1000).toFixed(2)} kHz`;
      const text = `${t < 2 ? `${Math.round(t * 1000)} ms` : `${t.toFixed(2)} s`} ・ ${fTxt} ${noteName(f)} ・ ${db == null ? "-" : `${db.toFixed(1)} dB`}`;
      const tw = ctx.measureText(text).width + 16;
      let bx = hv.x + 10;
      if (bx + tw > w - pad.r) bx = hv.x - 10 - tw;
      const by = Math.max(pad.t + 2, Math.min(hv.y - 26, pad.t + ph - 22));
      ctx.fillStyle = "rgba(15,17,21,.92)";
      ctx.beginPath();
      ctx.roundRect(bx, by, tw, 20, 5);
      ctx.fill();
      ctx.fillStyle = "#e6e8ee";
      ctx.textAlign = "left";
      ctx.fillText(text, bx + 8, by + 14);
    }
  }
}
