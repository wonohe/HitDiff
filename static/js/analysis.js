// 音声解析：モノラル化・打音検出・エンベロープ・スペクトラム・数値指標

const EPS = 1e-12;
export const toDb = (v) => 20 * Math.log10(Math.max(v, EPS));

let audioCtx = null;
export function getAudioContext() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  return audioCtx;
}

const cache = new Map();

/** URL の音声をデコードし、解析用データを返す（結果はキャッシュする） */
export function loadAnalysis(url) {
  if (!cache.has(url)) {
    const p = fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`音声を読み込めませんでした (${r.status})`);
        return r.arrayBuffer();
      })
      .then((ab) => getAudioContext().decodeAudioData(ab))
      .then((buffer) => {
        const mono = toMono(buffer);
        let peak = 0;
        for (let i = 0; i < mono.length; i++) {
          const a = Math.abs(mono[i]);
          if (a > peak) peak = a;
        }
        return { buffer, mono, sr: buffer.sampleRate, duration: buffer.duration, peak, onset: findOnset(mono, buffer.sampleRate, peak) };
      });
    p.catch(() => cache.delete(url));
    cache.set(url, p);
  }
  return cache.get(url);
}

export function toMono(buffer) {
  const n = buffer.length;
  const out = new Float32Array(n);
  const ch = buffer.numberOfChannels;
  for (let c = 0; c < ch; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i] / ch;
  }
  return out;
}

/** 最初の打音位置（秒）。ピークの一定割合を超えた最初のサンプルの少し手前を返す */
export function findOnset(mono, sr, peak, from = 0, to = mono.length, ratio = 0.1) {
  if (peak == null) {
    peak = 0;
    for (let i = from; i < to; i++) peak = Math.max(peak, Math.abs(mono[i]));
  }
  const th = peak * ratio;
  for (let i = from; i < to; i++) {
    if (Math.abs(mono[i]) >= th) return Math.max(from, i - Math.round(sr * 0.002)) / sr;
  }
  return from / sr;
}

/** RMS エンベロープ（dB） */
export function envelope(mono, sr, start, end, { winMs = 5, hopMs = 1 } = {}) {
  const win = Math.max(1, Math.round((sr * winMs) / 1000));
  const hop = Math.max(1, Math.round((sr * hopMs) / 1000));
  const s0 = Math.max(0, Math.floor(start * sr));
  const s1 = Math.min(mono.length, Math.floor(end * sr));
  const t = [];
  const lin = [];
  for (let i = s0; i < s1; i += hop) {
    let sum = 0;
    const a = Math.max(0, i - (win >> 1));
    const b = Math.min(mono.length, a + win);
    for (let j = a; j < b; j++) sum += mono[j] * mono[j];
    t.push((i - s0) / sr);
    lin.push(Math.sqrt(sum / (b - a || 1)));
  }
  return { t, lin };
}

/** 基数2 FFT（in-place） */
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

/** 区間の平均パワースペクトラム（Welch 法、ハン窓） */
export function powerSpectrum(mono, sr, start, end, size = 8192) {
  const s0 = Math.max(0, Math.floor(start * sr));
  const s1 = Math.min(mono.length, Math.max(s0 + 1, Math.floor(end * sr)));
  const hop = size / 2;
  const win = new Float32Array(size);
  let wsum = 0;
  for (let i = 0; i < size; i++) {
    win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1));
    wsum += win[i] * win[i];
  }
  const power = new Float64Array(size / 2);
  let frames = 0;
  for (let pos = s0; frames === 0 || pos + size <= s1; pos += hop) {
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    for (let i = 0; i < size; i++) {
      const k = pos + i;
      re[i] = k < s1 ? mono[k] * win[i] : 0;
    }
    fft(re, im);
    for (let i = 0; i < size / 2; i++) power[i] += (re[i] * re[i] + im[i] * im[i]) / wsum;
    frames++;
    if (pos + size >= s1) break;
  }
  for (let i = 0; i < power.length; i++) power[i] /= frames;
  return { power, binHz: sr / size };
}

/** 対数周波数軸に沿って 1/N オクターブで平滑化する */
export function smoothLog(power, binHz, { points = 360, fmin = 20, fmax = 20000, frac = 1 / 12 } = {}) {
  const f = [];
  const db = [];
  const ratio = Math.pow(2, frac / 2);
  const nyq = binHz * power.length;
  const top = Math.min(fmax, nyq);
  for (let p = 0; p < points; p++) {
    const fc = fmin * Math.pow(top / fmin, p / (points - 1));
    const lo = fc / ratio / binHz;
    const hi = (fc * ratio) / binHz;
    let val;
    if (hi - lo < 2) {
      // 帯域が FFT の分解能より狭い低域は、隣接ビンの線形補間で値を求める
      const x = Math.min(power.length - 2, Math.max(1, fc / binHz));
      const i = Math.floor(x);
      val = power[i] + (power[i + 1] - power[i]) * (x - i);
    } else {
      const a = Math.max(1, Math.ceil(lo));
      const b = Math.min(power.length - 1, Math.max(a, Math.floor(hi)));
      let sum = 0;
      for (let i = a; i <= b; i++) sum += power[i];
      val = sum / (b - a + 1);
    }
    f.push(fc);
    db.push(10 * Math.log10(val + EPS));
  }
  return { f, db };
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
export function noteName(freq) {
  if (!freq || freq <= 0) return "";
  const midi = Math.round(69 + 12 * Math.log2(freq / 440));
  const cents = Math.round((69 + 12 * Math.log2(freq / 440) - midi) * 100);
  const name = NOTE_NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
  return `${name}${cents >= 0 ? "+" : ""}${cents}¢`;
}

/** 数値指標を計算する（start〜end 秒の区間が対象） */
export function computeMetrics(a, start, end) {
  const { mono, sr } = a;
  const s0 = Math.floor(start * sr);
  const s1 = Math.min(mono.length, Math.floor(end * sr));
  let peak = 0, sq = 0;
  for (let i = s0; i < s1; i++) {
    const v = Math.abs(mono[i]);
    if (v > peak) peak = v;
    sq += mono[i] * mono[i];
  }
  const rms = Math.sqrt(sq / Math.max(1, s1 - s0));

  // アタック（10% → 90%）は細かいエンベロープで計算する
  const fine = envelope(mono, sr, start, end, { winMs: 1, hopMs: 0.25 });
  let ePeak = 0, ePeakIdx = 0;
  fine.lin.forEach((v, i) => { if (v > ePeak) { ePeak = v; ePeakIdx = i; } });
  let t10 = null, t90 = null;
  for (let i = 0; i <= ePeakIdx; i++) {
    if (t10 == null && fine.lin[i] >= ePeak * 0.1) t10 = fine.t[i];
    if (t90 == null && fine.lin[i] >= ePeak * 0.9) { t90 = fine.t[i]; break; }
  }

  // 減衰は平滑化したエンベロープで計算する
  const env = envelope(mono, sr, start, end, { winMs: 10, hopMs: 1 });
  let pk = 0, pkIdx = 0;
  env.lin.forEach((v, i) => { if (v > pk) { pk = v; pkIdx = i; } });
  const decay = (drop) => {
    const th = pk * Math.pow(10, -drop / 20);
    for (let i = pkIdx; i < env.lin.length; i++) if (env.lin[i] < th) return env.t[i] - env.t[pkIdx];
    return null;
  };

  const { power, binHz } = powerSpectrum(mono, sr, start, end);
  let maxP = 0, maxI = 0, wsum = 0, psum = 0;
  let low = 0, mid = 0, high = 0;
  for (let i = 1; i < power.length; i++) {
    const f = i * binHz;
    const p = power[i];
    if (f >= 30 && p > maxP) { maxP = p; maxI = i; }
    if (f >= 20) { wsum += f * p; psum += p; }
    if (f < 20) continue;
    if (f < 250) low += p;
    else if (f < 4000) mid += p;
    else high += p;
  }
  const total = low + mid + high || 1;
  // 隣接ビンで放物線補間してピーク周波数を精密化する
  let peakHz = maxI * binHz;
  if (maxI > 0 && maxI < power.length - 1) {
    const l = Math.log(power[maxI - 1] + EPS), c = Math.log(power[maxI] + EPS), r = Math.log(power[maxI + 1] + EPS);
    const d = (l - r) / (2 * (l - 2 * c + r) || 1);
    peakHz = (maxI + d) * binHz;
  }

  return {
    peakDb: toDb(peak),
    rmsDb: toDb(rms),
    attackMs: t10 != null && t90 != null ? (t90 - t10) * 1000 : null,
    decay20Ms: decay(20) != null ? decay(20) * 1000 : null,
    decay40Ms: decay(40) != null ? decay(40) * 1000 : null,
    peakHz,
    centroidHz: psum ? wsum / psum : 0,
    bands: { low: low / total, mid: mid / total, high: high / total },
  };
}
