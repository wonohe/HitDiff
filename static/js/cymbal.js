// シンバルの「強打（単発）」「ピング」の候補を検出する
//
// 手順
// 1. 22.05 kHz のモノラルに変換し、約 12 ms ごとのフレームで音量・スペクトルの特徴量を計算する
// 2. スペクトルの急な増加（スペクトルフラックス）から打音の位置（オンセット）を検出する
// 3. オンセットごとに、強さ・前後の静けさ・減衰の素直さ・高域の割合・音色を調べて分類する
// 判定はしきい値によるルールのため、最終的な確認は試聴で行う前提とする。

import { fft, findOnset } from "./analysis.js";

const SR = 22050;
const N = 1024;
const HOP = 256;
const FPS = SR / HOP; // 1 秒あたりのフレーム数
const EPS = 1e-10;
const sec = (s) => Math.round(s * FPS);
const db = (v) => 10 * Math.log10(v + EPS);
const clamp01 = (v) => Math.max(0, Math.min(1, v));

/** 解析用に 22.05 kHz モノラルでデコードする（波形表示用のデータは 8 kHz のため使わない） */
export async function decodeForDetection(url) {
  const ab = await fetch(url).then((r) => {
    if (!r.ok) throw new Error(`音声を読み込めませんでした (${r.status})`);
    return r.arrayBuffer();
  });
  const buf = await new OfflineAudioContext(1, 1, SR).decodeAudioData(ab);
  const out = new Float32Array(buf.length);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < d.length; i++) out[i] += d[i] / buf.numberOfChannels;
  }
  return out;
}

const yieldUI = () => new Promise((r) => setTimeout(r, 0));

/** フレームごとの特徴量 */
async function frameFeatures(x, onProgress) {
  const nF = Math.max(0, Math.floor((x.length - N) / HOP) + 1);
  const bins = N / 2;
  const binHz = SR / N;
  const kLow = Math.floor(300 / binHz);
  const kHigh = Math.ceil(3000 / binHz);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));

  const level = new Float32Array(nF); // フレームの音量 (dB)
  const flux = new Float32Array(nF); // スペクトルフラックス
  const high = new Float32Array(nF); // 3 kHz 以上のエネルギーの割合
  const flat = new Float32Array(nF); // スペクトル平坦度（ノイズ的なほど 1 に近い）
  let prev = new Float32Array(bins);
  let cur = new Float32Array(bins);
  const re = new Float64Array(N);
  const im = new Float64Array(N);

  for (let f = 0; f < nF; f++) {
    const off = f * HOP;
    let sq = 0;
    for (let i = 0; i < N; i++) {
      const v = x[off + i];
      sq += v * v;
      re[i] = v * win[i];
      im[i] = 0;
    }
    level[f] = db(sq / N);
    fft(re, im);
    let fl = 0, tot = 0, hi = 0, logSum = 0, linSum = 0;
    for (let k = 1; k < bins; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      const m = Math.log1p(100 * Math.sqrt(p));
      cur[k] = m;
      const d = m - prev[k];
      if (d > 0) fl += d;
      tot += p;
      if (k >= kHigh) hi += p;
      if (k >= kLow) { logSum += Math.log(p + EPS); linSum += p; }
    }
    flux[f] = fl;
    high[f] = tot > 0 ? hi / tot : 0;
    const nb = bins - kLow;
    flat[f] = linSum > 0 ? Math.exp(logSum / nb) / (linSum / nb) : 0;
    [prev, cur] = [cur, prev];
    if (f % 4000 === 0) {
      onProgress?.(f / nF);
      await yieldUI();
    }
  }
  return { nF, level, flux, high, flat };
}

function movingMean(a, half) {
  const out = new Float32Array(a.length);
  let s = 0, n = 0, lo = 0, hi = -1;
  for (let i = 0; i < a.length; i++) {
    while (hi < Math.min(a.length - 1, i + half)) { s += a[++hi]; n++; }
    while (lo < i - half) { s -= a[lo++]; n--; }
    out[i] = s / n;
  }
  return out;
}

function percentile(a, p) {
  const s = Float32Array.from(a).sort();
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0;
}

const mean = (a, s, e) => {
  s = Math.max(0, s); e = Math.min(a.length, e);
  if (e <= s) return NaN;
  let t = 0;
  for (let i = s; i < e; i++) t += a[i];
  return t / (e - s);
};
const maxIdx = (a, s, e) => {
  let bi = s;
  for (let i = s; i < Math.min(a.length, e); i++) if (a[i] > a[bi]) bi = i;
  return bi;
};

/** オンセット（打音の位置）をフレーム番号で返す */
function pickOnsets(F) {
  const { flux, level } = F;
  const local = movingMean(flux, sec(0.3));
  const globalTh = percentile(flux, 0.99) * 0.08;
  const onsets = [];
  const minGap = sec(0.06);
  for (let i = 3; i < F.nF - 3; i++) {
    const v = flux[i];
    if (v < local[i] * 1.6 + globalTh) continue;
    let isPeak = true;
    for (let j = i - 3; j <= i + 3; j++) if (flux[j] > v) { isPeak = false; break; }
    if (!isPeak) continue;
    // 音量が実際に上がっていることを確認する（雑音の揺らぎを除く）
    let before = Infinity;
    for (let j = Math.max(0, i - 6); j < i; j++) before = Math.min(before, level[j]);
    const after = Math.max(level[i], level[i + 1], level[i + 2]);
    if (after - before < 2) continue;
    if (onsets.length && i - onsets[onsets.length - 1] < minGap) continue;
    onsets.push(i);
  }
  return onsets;
}

/** 1 打ごとの特徴量 */
function describeHits(F, onsets) {
  const { level, high, flat, nF } = F;
  const smooth = movingMean(level, 2);
  const floor = percentile(level, 0.1);
  return onsets.map((f, idx) => {
    const next = idx + 1 < onsets.length ? onsets[idx + 1] : nF;
    const peakF = maxIdx(level, f, f + sec(0.15));
    const peakDb = level[peakF];
    const preDb = mean(level, f - sec(0.25), f - sec(0.03));
    const segEnd = Math.max(peakF + 1, next - 2);

    // 減衰：ピークから雑音レベル付近まで（または次の打音まで）
    let fitEnd = segEnd;
    for (let i = peakF; i < segEnd; i++) if (smooth[i] < floor + 6) { fitEnd = i; break; }
    let ringEnd = segEnd;
    for (let i = peakF; i < segEnd; i++) if (smooth[i] < floor + 3) { ringEnd = i; break; }
    // 直線回帰で減衰の傾きと、直線からのずれ（素直さ）を求める
    let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = peakF; i < fitEnd; i++) {
      const t = (i - peakF) / FPS, y = smooth[i];
      n++; sx += t; sy += y; sxx += t * t; sxy += t * y;
    }
    const slope = n > 2 ? (n * sxy - sx * sy) / (n * sxx - sx * sx || 1) : 0;
    const icpt = n > 2 ? (sy - slope * sx) / n : peakDb;
    let resid = 0;
    for (let i = peakF; i < fitEnd; i++) resid += (smooth[i] - (icpt + slope * ((i - peakF) / FPS))) ** 2;
    const residDb = n > 2 ? Math.sqrt(resid / n) : 0;
    // 再上昇：減衰の途中で音量が持ち上がった量（別の音が混じった目安）。立ち上がり直後のうねりは除く
    let rebound = 0, runMin = Infinity;
    for (let i = peakF + sec(0.3); i < fitEnd; i++) {
      runMin = Math.min(runMin, smooth[i]);
      rebound = Math.max(rebound, smooth[i] - runMin);
    }

    const body = mean(level, f + sec(0.1), f + sec(0.4));
    // 立ち上がり後に音量が増え続ける（マレットのロールなどのスウェル）かどうかの判定用
    let laterMax = -Infinity;
    for (let i = peakF + sec(0.15); i < segEnd; i++) laterMax = Math.max(laterMax, smooth[i]);
    // 高域の割合は、バスドラムなどが同時に鳴る立ち上がり直後と、余韻の部分の両方で見る
    const highEarly = mean(high, f, f + sec(0.3));
    const highLate = mean(high, f + sec(0.15), Math.min(next, f + sec(0.8)));
    return {
      frame: f,
      time: f / FPS, // フレーム先頭の時刻（打音はこのフレームの範囲内にある）
      nextTime: next / FPS,
      gap: (next - f) / FPS,
      peakDb,
      preDb: Number.isNaN(preDb) ? floor : preDb,
      floor,
      slope, // dB/秒（負の値）
      residDb,
      rebound,
      ringEnd: ringEnd / FPS,
      high: Math.max(highEarly, Number.isNaN(highLate) ? 0 : highLate),
      swell: laterMax - peakDb, // 正の値が大きいほど、立ち上がり後に音量が増えている
      flat: mean(flat, f + sec(0.05), f + sec(0.3)),
      transient: mean(level, f, f + sec(0.03)) - (Number.isNaN(body) ? peakDb : body),
    };
  });
}

/**
 * 候補を検出する
 * @returns {{ strong: Candidate[], ping: Candidate[], hits: object[] }}
 */
export async function detectCymbalCandidates(x, { onProgress } = {}) {
  const F = await frameFeatures(x, onProgress);
  const onsets = pickOnsets(F);
  const hits = describeHits(F, onsets);
  if (!hits.length) return { strong: [], ping: [], hits };

  // シンバルらしい打音（高域が多い）を判定し、強さはシンバルの打音どうしで比べる
  // （バスドラムやスネアの音量を基準にすると、シンバルが相対的に弱く見えるため）
  for (const h of hits) h.cym = h.high >= 0.25;
  const cymHits = hits.filter((h) => h.cym);
  const refPeak = cymHits.length ? Math.max(...cymHits.map((h) => h.peakDb)) : Math.max(...hits.map((h) => h.peakDb));
  for (const h of hits) h.rel = h.peakDb - refPeak;

  // ---- 強打（単発） ----
  // 強い・次の打音まで十分に鳴っている・減衰が素直（別の音が混じっていない）・スウェルではない
  const strong = [];
  for (const h of cymHits) {
    const clean = h.peakDb - h.preDb;
    if (h.rel < -12 || h.gap < 1.2 || h.rebound > 6 || h.residDb > 5 || h.swell > 1.5 || clean < 3) continue;
    const score =
      30 * clamp01((h.rel + 12) / 12) +
      25 * clamp01((h.gap - 1.2) / 5) +
      15 * clamp01((clean - 3) / 20) +
      20 * clamp01(1 - (h.residDb - 1) / 4) +
      10 * clamp01(1 - h.rebound / 6);
    // 余韻を最後まで比較できるよう、次の音の直前まで（最長 20 秒）を区間にする
    strong.push({ h, score, end: Math.min(h.nextTime - 0.03, h.time + 20) });
  }
  const strongSet = new Set(strong.map((s) => s.h));

  // ---- ピング ----
  // 強打より弱く、音色がノイズ的でない（平坦度が低い）シンバルの打音をピングとみなす
  const crashFlat = strong.length ? percentile(strong.map((s) => s.h.flat), 0.5) : percentile(cymHits.map((h) => h.flat), 0.75);
  const pingLike = (h) => h.cym && !strongSet.has(h) && h.rel <= -4 && h.rel >= -45 && h.swell <= 3 && h.flat < crashFlat * 0.85;
  const ping = [];
  const used = new Set();
  // 連打（ライドパターンなど）：ピングだけが続き、間隔がそろっている部分
  // （間にバスドラムなど別の打音が入ったところで区切る）
  for (let i = 0; i < hits.length; i++) {
    if (!pingLike(hits[i]) || used.has(i)) continue;
    const group = [i];
    for (let j = i + 1; j < hits.length && pingLike(hits[j]); j++) {
      const gap = hits[j].time - hits[j - 1].time;
      if (gap < 0.1 || gap > 1.5) break;
      if (group.length >= 2) {
        const prevGap = hits[j - 1].time - hits[j - 2].time;
        if (gap / prevGap > 1.5 || gap / prevGap < 0.67) break; // テンポが変わったら区切る
      }
      group.push(j);
    }
    if (group.length < 3) continue;
    // 前後にバスドラムやスネアなど強い別の打音がある場合は、ドラムの演奏中とみなして除く
    const t0 = hits[group[0]].time - 0.5, t1 = hits[group[group.length - 1]].time + 0.5;
    if (hits.some((o) => !o.cym && o.time >= t0 && o.time <= t1 && o.peakDb > refPeak - 6)) continue;
    group.forEach((g) => used.add(g));
    const gaps = group.slice(1).map((g, k) => hits[g].time - hits[group[k]].time);
    const gm = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    const cv = Math.sqrt(gaps.reduce((a, g) => a + (g - gm) ** 2, 0) / gaps.length) / gm;
    const first = hits[group[0]], last = hits[group[group.length - 1]];
    const avgFlat = group.reduce((a, g) => a + hits[g].flat, 0) / group.length;
    const score = 35 * clamp01(1 - cv / 0.3) + 30 * clamp01((group.length - 2) / 6) + 35 * clamp01(1 - avgFlat / (crashFlat || 1));
    ping.push({ h: first, kind: "series", count: group.length, score, end: Math.min(last.nextTime - 0.03, last.time + Math.min(1.5, gm * 1.2)) });
  }
  // 単発のピング：次の打音まで余韻が聞ける間隔があるもの
  hits.forEach((h, i) => {
    if (used.has(i) || !pingLike(h) || h.gap < 0.6) return;
    const clean = h.peakDb - h.preDb;
    if (clean < 6 || h.rebound > 6) return;
    const score =
      30 * clamp01((clean - 6) / 18) +
      25 * clamp01((h.gap - 0.6) / 3) +
      25 * clamp01(1 - h.flat / (crashFlat || 1)) +
      20 * clamp01(1 - (h.residDb - 1) / 4);
    ping.push({ h, kind: "single", score, end: Math.min(h.nextTime - 0.03, Math.max(h.ringEnd + 0.1, h.time + 0.6), h.time + 8) });
  });

  // 開始位置をサンプル単位で打音の直前に合わせる
  const toCandidate = (c, type) => {
    const s0 = Math.max(0, Math.floor((c.h.time - 0.03) * SR));
    const s1 = Math.min(x.length, Math.floor((c.h.time + 0.08) * SR));
    const start = findOnset(x, SR, null, s0, s1, 0.15);
    const end = Math.max(start + 0.1, c.end);
    let peakAbs = 0;
    for (let i = Math.floor(start * SR); i < Math.min(x.length, Math.floor(end * SR)); i++) {
      const v = Math.abs(x[i]);
      if (v > peakAbs) peakAbs = v;
    }
    return {
      peakAbs, // 区間内の最大振幅（波形の縦の拡大率を決めるのに使う）
      type,
      kind: c.kind || "single",
      count: c.count || 1,
      start,
      end,
      score: Math.round(Math.max(0, Math.min(100, c.score))),
      peakRel: c.h.rel,
    };
  };
  const top = (list, type, n) => list.sort((a, b) => b.score - a.score).slice(0, n).map((c) => toCandidate(c, type));
  return { strong: top(strong, "strong", 12), ping: top(ping, "ping", 12), hits };
}
