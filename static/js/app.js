import { api, toast, withLoading, fmtSec, escapeHtml } from "./util.js";
import { createInfoForm, CATEGORIES } from "./infoform.js";
import { loadAnalysis, getAudioContext, envelope, powerSpectrum, smoothLog, computeMetrics, noteName, toDb } from "./analysis.js";
import { TrimEditor } from "./trimmer.js";
import { BANDS, bandLabel, computeStft, maxDb, bandEnvelopes, bandEnergyShares, decayStats, colorAt, Spectrogram } from "./spectro.js";
import { analyze, chromeAvailability, prepareChrome, renderMarkdown } from "./llm.js";
import { PALETTE, drawMiniWave, drawWaveTrack, drawOverlay, LineChart } from "./charts.js";

const $ = (id) => document.getElementById(id);
const MAX_COMPARE = 8;

const state = {
  sounds: [],
  filterTag: "",
  compare: JSON.parse(localStorage.getItem("compareIds") || "[]"),
};
const saveCompare = () => {
  localStorage.setItem("compareIds", JSON.stringify(state.compare));
  $("compareCount").textContent = state.compare.length;
};

// ================= 画面切り替え =================
// ブラウザの「戻る」で前の画面に戻れるよう、画面の切り替えを履歴（URL の #）に残す
const VIEWS = ["library", "import", "compare", "settings"];
let currentView = null;
const viewFromHash = () => (VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : "library");

function showView(name, { push = true } = {}) {
  if (push && name !== currentView) history.pushState({ view: name }, "", `#${name}`);
  currentView = name;
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.view === name));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));
  stopPlayback();
  importTrim.pause();
  if (name === "library") loadLibrary();
  if (name === "compare") { renderCompare(); updateLlmProviderLabel(); }
  if (name === "settings") loadSettings();
}

let closingByHistory = false;
window.addEventListener("popstate", (e) => {
  // 編集画面を開いているときは、「戻る」で編集画面を閉じる
  if ($("editDialog").open) {
    closingByHistory = true;
    $("editDialog").close();
    closingByHistory = false;
  }
  const name = e.state?.view ?? viewFromHash();
  if (name !== currentView) showView(name, { push: false });
});
document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => showView(t.dataset.view)));
document.querySelectorAll("[data-goto]").forEach((b) => b.addEventListener("click", () => showView(b.dataset.goto)));

// ================= 再生（AudioBuffer） =================
let current = null; // { srcs, startedAt, onEnd }
function stopPlayback() {
  if (!current) return;
  const c = current;
  current = null;
  c.srcs.forEach((src) => { try { src.stop(); } catch { /* 停止済み */ } });
  c.onEnd?.();
}

/**
 * 複数の音をまとめて再生する。items: [{ buffer, offset, duration, gain, when }]
 * when は再生開始からの秒数。master は全体の音量、limit を付けると重なった音の音割れを抑える
 */
function playBuffers(items, onEnd, { master = 1, limit = false } = {}) {
  stopPlayback();
  const ctx = getAudioContext();
  ctx.resume();
  const out = ctx.createGain();
  out.gain.value = master;
  if (limit) {
    const lim = ctx.createDynamicsCompressor();
    lim.threshold.value = -3;
    lim.knee.value = 0;
    lim.ratio.value = 20;
    lim.attack.value = 0.002;
    lim.release.value = 0.1;
    out.connect(lim).connect(ctx.destination);
  } else {
    out.connect(ctx.destination);
  }
  // 複数の音の開始時刻をそろえるため、少し先の時刻を基準にする
  const startedAt = ctx.currentTime + 0.05;
  const me = { srcs: [], startedAt, onEnd };
  let remaining = items.length;
  for (const it of items) {
    const src = ctx.createBufferSource();
    src.buffer = it.buffer;
    const g = ctx.createGain();
    g.gain.value = it.gain ?? 1;
    src.connect(g).connect(out);
    src.start(startedAt + (it.when ?? 0), it.offset ?? 0, it.duration);
    src.onended = () => {
      remaining -= 1;
      if (remaining === 0 && current === me) { current = null; onEnd?.(); }
    };
    me.srcs.push(src);
  }
  current = me;
  return me;
}
const playBuffer = (buffer, offset = 0, duration, gain = 1, onEnd) =>
  playBuffers([{ buffer, offset, duration, gain }], onEnd);

// ================= ライブラリ =================
$("libCategory").innerHTML += CATEGORIES.map((c) => `<option>${c}</option>`).join("");
let searchTimer;
$("libSearch").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadLibrary, 250); });
$("libCategory").addEventListener("change", loadLibrary);
$("libCompareBtn").addEventListener("click", () => {
  if (!state.compare.length) return toast("比較するサウンドにチェックを入れてください", true);
  showView("compare");
});

async function loadLibrary() {
  const params = new URLSearchParams();
  const q = $("libSearch").value.trim();
  if (q) params.set("q", q);
  if ($("libCategory").value) params.set("category", $("libCategory").value);
  if (state.filterTag) params.set("tag", state.filterTag);
  const [sounds, tags] = await Promise.all([api(`/api/sounds?${params}`), api("/api/tags")]);
  state.sounds = sounds;
  renderTagFilter(tags);
  renderGrid();
}

function renderTagFilter(tags) {
  const box = $("libTags");
  box.innerHTML = "";
  $("tagSuggest").innerHTML = tags.map((t) => `<option value="${escapeHtml(t.name)}">`).join("");
  if (!tags.length) return;
  const mk = (label, value) => {
    const b = document.createElement("button");
    b.className = "chip" + (state.filterTag === value ? " active" : "");
    b.textContent = label;
    b.onclick = () => { state.filterTag = value; loadLibrary(); };
    box.append(b);
  };
  mk("すべてのタグ", "");
  tags.forEach((t) => mk(`#${t.name} (${t.count})`, t.name));
}

const waveObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    waveObserver.unobserve(e.target);
    loadAnalysis(e.target.dataset.url).then((a) => drawMiniWave(e.target, a, "#6b7488")).catch(() => {});
  }
});

function renderGrid() {
  const grid = $("libGrid");
  grid.innerHTML = "";
  const filtered = $("libSearch").value || $("libCategory").value || state.filterTag;
  $("libEmpty").classList.toggle("hidden", state.sounds.length > 0 || filtered);
  if (!state.sounds.length && filtered) grid.innerHTML = `<p class="muted">条件に一致するサウンドがありません。</p>`;
  for (const s of state.sounds) {
    const card = document.createElement("div");
    const selected = state.compare.includes(s.id);
    card.className = "card" + (selected ? " selected" : "");
    card.innerHTML = `
      <div class="card-img">
        ${s.image_url ? `<img src="${escapeHtml(s.image_url)}" alt="" loading="lazy" />` : "<span>No image</span>"}
        ${s.category ? `<span class="cat">${escapeHtml(s.category)}</span>` : ""}
        <span class="src">${s.source_type === "youtube" ? "YouTube" : "File"}</span>
      </div>
      <div class="card-body">
        <div class="card-title">${escapeHtml(s.name)}</div>
        <div class="card-sub">${escapeHtml([s.maker, s.model, s.size].filter(Boolean).join(" / ") || "—")} ・ ${fmtSec(s.duration)}</div>
        <canvas class="card-wave" data-url="${s.audio_url}"></canvas>
        <div class="card-tags">${s.tags.map((t) => `<span class="chip">#${escapeHtml(t)}</span>`).join("")}</div>
      </div>
      <div class="card-actions">
        <button class="ghost small" data-act="play">▶ 再生</button>
        <button class="ghost small" data-act="edit">編集</button>
        <span class="grow"></span>
        <label><input type="checkbox" data-act="cmp" ${selected ? "checked" : ""} /> 比較</label>
      </div>`;
    const playBtn = card.querySelector('[data-act="play"]');
    playBtn.onclick = async () => {
      if (current && playBtn.dataset.playing) return stopPlayback();
      const a = await loadAnalysis(s.audio_url);
      playBtn.dataset.playing = "1";
      playBtn.textContent = "■ 停止";
      playBuffer(a.buffer, 0, undefined, 1, () => { delete playBtn.dataset.playing; playBtn.textContent = "▶ 再生"; });
    };
    card.querySelector('[data-act="edit"]').onclick = () => openEdit(s);
    card.querySelector('[data-act="cmp"]').onchange = (e) => {
      if (e.target.checked) {
        if (state.compare.length >= MAX_COMPARE) {
          e.target.checked = false;
          return toast(`比較できるのは ${MAX_COMPARE} 件までです`, true);
        }
        state.compare.push(s.id);
      } else {
        state.compare = state.compare.filter((id) => id !== s.id);
      }
      card.classList.toggle("selected", e.target.checked);
      saveCompare();
    };
    grid.append(card);
    waveObserver.observe(card.querySelector(".card-wave"));
  }
}

// ================= 編集ダイアログ =================
const editForm = createInfoForm($("editForm"));
const editTrim = new TrimEditor($("editTrim"));
let editing = null; // { sound, base: "source" | "saved", initial: { start, end } }

function sourceLabel(s) {
  const src = s.source_type === "youtube" ? `YouTube: ${s.source_url}` : "ローカルファイル";
  return `${src} ・ ${fmtSec(s.duration)} ・ ${s.sample_rate} Hz / ${s.channels}ch`;
}

/** 元の音声があれば元の音声全体を、なければ保存済みの音声を表示する */
async function loadEditTrim(s) {
  const hasSource = Boolean(s.source_audio_url);
  const canFetch = !hasSource && s.source_type === "youtube" && s.source_url;
  $("editFetchSource").classList.toggle("hidden", !canFetch);
  $("editTrimNote").textContent = hasSource
    ? "切り出した前後の部分も表示しています。バーを動かして「保存」すると、元の音声から切り出し直します。"
    : canFetch
      ? "保存した区間だけを表示しています。前後の部分も表示するには「元の音声を取得して前後も表示」を押してください（YouTube から取得し直します）。"
      : "元のファイルを残していないため、保存した区間だけを表示しています。区間を狭めることはできます。";
  if (hasSource) {
    const start = s.source_start ?? 0;
    const end = s.source_end ?? null;
    editing.base = "source";
    const dur = await editTrim.load(s.source_audio_url, { start, end: end ?? undefined });
    editing.initial = { start, end: end ?? dur };
  } else {
    editing.base = "saved";
    const dur = await editTrim.load(s.audio_url);
    editing.initial = { start: 0, end: dur };
  }
}

function openEdit(s) {
  editing = { sound: s };
  editForm.setValues(s);
  $("editSource").textContent = sourceLabel(s);
  $("editDialog").showModal();
  // 「戻る」で編集画面を閉じられるよう、履歴を 1 つ積む
  history.pushState({ view: currentView, dialog: s.id }, "", location.hash);
  loadEditTrim(s).catch(() => {});
}
$("editFetchSource").onclick = async () => {
  try {
    const s = await withLoading("YouTube から元の音声を取得しています…（動画の長さにより数十秒かかります）", () =>
      api(`/api/sounds/${editing.sound.id}/source`, { method: "POST" }));
    editing.sound = s;
    await loadEditTrim(s);
  } catch (e) { toast(e.message, true); }
};
$("editClose").onclick = () => $("editDialog").close();
$("editDialog").addEventListener("close", () => {
  editTrim.destroyWave();
  editing = null;
  // ✕・Esc・保存で閉じたときは、開いたときに積んだ履歴を取り除く
  if (!closingByHistory && history.state?.dialog) history.back();
});
$("editSave").onclick = async () => {
  if (!editForm.validate()) return;
  const range = editTrim.getRange();
  const { initial, base, sound } = editing;
  const moved = range && initial && (Math.abs(range.start - initial.start) > 0.0005 || Math.abs(range.end - initial.end) > 0.0005);
  try {
    await withLoading(moved ? "切り出し直して保存しています…" : "保存しています…", async () => {
      await api(`/api/sounds/${sound.id}`, { method: "PATCH", json: editForm.getValues() });
      if (moved) await api(`/api/sounds/${sound.id}/trim`, { json: { base, start: range.start, end: range.end } });
    });
    $("editDialog").close();
    toast(moved ? "区間を切り出し直して保存しました" : "保存しました");
    loadLibrary();
  } catch (e) { toast(e.message, true); }
};
$("editDelete").onclick = async () => {
  if (!confirm(`「${editing.sound.name}」を削除します。元に戻せません。よろしいですか？`)) return;
  try {
    await api(`/api/sounds/${editing.sound.id}`, { method: "DELETE" });
    state.compare = state.compare.filter((id) => id !== editing.sound.id);
    saveCompare();
    $("editDialog").close();
    toast("削除しました");
    loadLibrary();
  } catch (e) { toast(e.message, true); }
};

// ================= 取り込み =================
const importForm = createInfoForm($("importForm"));
const importTrim = new TrimEditor($("importTrim"));
let imp = null; // { tmp_id, meta }

const dz = $("dropzone");
dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("over"); });
dz.addEventListener("dragleave", () => dz.classList.remove("over"));
dz.addEventListener("drop", (e) => {
  e.preventDefault();
  dz.classList.remove("over");
  if (e.dataTransfer.files[0]) importFile(e.dataTransfer.files[0]);
});
$("fileInput").addEventListener("change", (e) => {
  if (e.target.files[0]) importFile(e.target.files[0]);
  e.target.value = "";
});

async function importFile(file) {
  const fd = new FormData();
  fd.append("file", file);
  try {
    const meta = await withLoading("ファイルを取り込んでいます…", () => api("/api/import/file", { method: "POST", body: fd }));
    startEditor(meta);
  } catch (e) { toast(e.message, true); }
}

$("ytFetch").addEventListener("click", async () => {
  const url = $("ytUrl").value.trim();
  if (!url) return toast("YouTube の URL を入力してください", true);
  try {
    const meta = await withLoading("YouTube から音声を取得しています…（動画の長さにより数十秒かかります）", () =>
      api("/api/import/youtube", { json: { url } }));
    startEditor(meta);
  } catch (e) { toast(e.message, true); }
});
$("ytUrl").addEventListener("keydown", (e) => { if (e.key === "Enter") $("ytFetch").click(); });

function startEditor(meta) {
  if (imp) api(`/api/import/${imp.tmp_id}`, { method: "DELETE" }).catch(() => {});
  imp = meta;
  $("editor").classList.remove("hidden");
  $("srcLabel").textContent = meta.source_type === "youtube"
    ? `YouTube: ${meta.title ?? ""}${meta.channel ? ` / ${meta.channel}` : ""}`
    : meta.filename;
  importForm.setValues({
    name: meta.title,
    image_source_url: meta.thumbnail || "",
  });
  importTrim.load(`/api/import/${meta.tmp_id}/audio`).catch(() => {});
  $("editor").scrollIntoView({ behavior: "smooth" });
}

function closeEditor() {
  importTrim.destroyWave();
  imp = null;
  $("editor").classList.add("hidden");
}
$("discardImport").onclick = () => {
  if (imp) api(`/api/import/${imp.tmp_id}`, { method: "DELETE" }).catch(() => {});
  closeEditor();
};
$("saveSound").onclick = async () => {
  if (!imp || !importForm.validate()) return;
  const body = { tmp_id: imp.tmp_id, ...importForm.getValues() };
  const range = importTrim.getRange();
  // 全体のままなら区間指定なしで保存する
  if (range && !range.whole) {
    body.start = range.start;
    body.end = range.end;
  }
  try {
    const sound = await withLoading("切り出して DB に保存しています…", () => api("/api/sounds", { json: body }));
    closeEditor();
    $("ytUrl").value = "";
    toast(`「${sound.name}」を保存しました`);
    showView("library");
  } catch (e) { toast(e.message, true); }
};

// ================= 比較 =================
const envChart = new LineChart($("envCanvas"));
const specChart = new LineChart($("specCanvas"));
let compareData = [];
["optNormalize", "optAlign", "optRange"].forEach((id) => $(id).addEventListener("change", drawCompare));
window.addEventListener("resize", () => { if ($("view-compare").classList.contains("active")) drawCompare(); });

async function renderCompare() {
  // 比較するサウンドが変わると前回の分析は合わなくなるので、表示を消す
  $("llmOutput").classList.add("hidden");
  const has = state.compare.length > 0;
  $("compareEmpty").classList.toggle("hidden", has);
  $("compareBody").classList.toggle("hidden", !has);
  if (!has) return;
  try {
    compareData = await withLoading("音声を解析しています…", async () => {
      const sounds = await Promise.all(state.compare.map((id) => api(`/api/sounds/${id}`).catch(() => null)));
      const valid = sounds.filter(Boolean);
      if (valid.length !== state.compare.length) {
        state.compare = valid.map((s) => s.id);
        saveCompare();
      }
      const analyses = await Promise.all(valid.map((s) => loadAnalysis(s.audio_url)));
      return valid.map((s, i) => ({ sound: s, a: analyses[i], color: PALETTE[i % PALETTE.length] }));
    });
  } catch (e) {
    return toast(e.message, true);
  }
  renderLegend();
  buildStack();
  drawCompare();
}

function renderLegend() {
  const box = $("compareLegend");
  box.innerHTML = "";
  for (const d of compareData) {
    const el = document.createElement("span");
    el.className = "legend-item";
    el.innerHTML = `<span class="sw" style="background:${d.color}"></span><span></span><button title="比較から外す">✕</button>`;
    el.children[1].textContent = d.sound.name;
    el.querySelector("button").onclick = () => {
      state.compare = state.compare.filter((id) => id !== d.sound.id);
      saveCompare();
      renderCompare();
    };
    box.append(el);
  }
}

function viewParams() {
  const normalize = $("optNormalize").checked;
  const align = $("optAlign").checked;
  const range = +$("optRange").value;
  const tracks = compareData.map((d) => {
    const start = align ? d.a.onset : 0;
    const gain = normalize && d.a.peak > 0 ? 1 / d.a.peak : 1;
    return { ...d, start, gain };
  });
  const span = range || Math.max(...tracks.map((t) => t.a.duration - t.start), 0.05);
  return { normalize, align, span, tracks };
}

let stackRows = [];
let stackPlayBtns = [];
const SEQ_GAP = 0.5; // 順番に再生するときの音と音の間（秒）

function buildStack() {
  const box = $("stackWaves");
  box.innerHTML = "";
  stackPlayBtns = [];
  stackRows = compareData.map((d, i) => {
    const row = document.createElement("div");
    row.className = "stack-row";
    row.innerHTML = `<div class="nm"><button class="ghost small play-btn" title="この音を再生">▶</button><span class="sw" style="background:${d.color}"></span><span></span></div><canvas></canvas>`;
    row.querySelector(".nm span:last-child").textContent = d.sound.name;
    row.querySelector(".nm").title = d.sound.name;
    const btn = row.querySelector(".play-btn");
    btn.onclick = () => (btn.classList.contains("playing") ? stopPlayback() : playCompare([i], "single"));
    stackPlayBtns.push(btn);
    const canvas = row.querySelector("canvas");
    canvas.addEventListener("click", (e) => {
      const { span } = viewParams();
      const r = canvas.getBoundingClientRect();
      playCompare([i], "single", ((e.clientX - r.left) / r.width) * span);
    });
    box.append(row);
    return canvas;
  });
}

/**
 * 比較画面の再生。mode は single（1 つ）/ seq（順番に）/ mix（同時に）。
 * 「打音の頭を揃える」がオンなら打音の位置から、「音量を揃える」がオンなら音量を揃えて再生する。
 * at を指定すると、表示範囲内のその位置から表示範囲の終わりまで再生する
 */
function playCompare(indices, mode, at = null) {
  const { tracks, span } = viewParams();
  let when = 0;
  const plan = indices.map((i) => {
    const t = tracks[i];
    const from = at ?? 0;
    const duration = at != null ? Math.max(0.01, span - at) : Math.max(0.01, t.a.duration - t.start);
    // 過大な増幅は避ける
    const item = { i, from, buffer: t.a.buffer, offset: t.start + from, duration, gain: Math.min(t.gain * 0.9, 16), when };
    if (mode === "seq") when += duration + SEQ_GAP;
    return item;
  });
  const opts = mode === "mix" ? { master: 1 / Math.sqrt(plan.length), limit: true } : {};
  const setPlaying = (on) => {
    plan.forEach((it) => {
      stackPlayBtns[it.i]?.classList.toggle("playing", on);
      if (stackPlayBtns[it.i]) stackPlayBtns[it.i].textContent = on ? "■" : "▶";
    });
    $("playSeq").classList.toggle("playing", on && mode === "seq");
    $("playMix").classList.toggle("playing", on && mode === "mix");
  };
  const p = playBuffers(plan, () => {
    setPlaying(false);
    stackRows.forEach((_, i) => drawStackRow(i));
    document.querySelectorAll(".stack-row.active").forEach((el) => el.classList.remove("active"));
  }, opts);
  setPlaying(true);
  // 再生中の位置を各波形に表示し、順番に再生するときは再生中の行を強調する
  const tick = () => {
    if (current !== p) return;
    const elapsed = getAudioContext().currentTime - p.startedAt;
    for (const it of plan) {
      const local = elapsed - it.when;
      const active = local >= 0 && local <= it.duration;
      stackRows[it.i].parentElement.classList.toggle("active", active && plan.length > 1);
      if (active || it._shown) drawStackRow(it.i, active ? it.from + local : null);
      it._shown = active;
    }
    requestAnimationFrame(tick);
  };
  tick();
}

const allIndices = () => compareData.map((_, i) => i);
$("playSeq").onclick = () => compareData.length && playCompare(allIndices(), "seq");
$("playMix").onclick = () => compareData.length && playCompare(allIndices(), "mix");
$("playStop").onclick = () => stopPlayback();

function drawStackRow(i, playhead = null) {
  const { tracks, span } = viewParams();
  const t = tracks[i];
  drawWaveTrack(stackRows[i], t.a, { start: t.start, span, gain: t.gain, color: t.color, playhead });
}

function drawCompare() {
  if (!compareData.length) return;
  const { normalize, span, tracks } = viewParams();
  tracks.forEach((_, i) => drawStackRow(i));
  drawOverlay($("overlayCanvas"), tracks, span);

  // エンベロープ（dB）
  const msFmt = (v) => `${Math.round(v * 1000)} ms`;
  const envSeries = tracks.map((t) => {
    const env = envelope(t.a.mono, t.a.sr, t.start, t.start + span, { winMs: 20, hopMs: Math.max(0.5, (span * 1000) / 1500) });
    return { name: t.sound.name, color: t.color, x: env.t, y: env.lin.map((v) => toDb(v * t.gain)) };
  });
  envChart.setData({
    xMin: 0, xMax: span, yMin: normalize ? -60 : -80, yMax: 0,
    xFmt: span < 2 ? msFmt : (v) => `${v.toFixed(2)} s`,
    yFmt: (v, hover) => hover ? `${v.toFixed(1)} dB` : `${Math.round(v)} dB`,
    series: envSeries,
  });

  // スペクトラム
  const specSeries = tracks.map((t) => {
    const { power, binHz } = powerSpectrum(t.a.mono, t.a.sr, t.start, t.start + span);
    const sm = smoothLog(power, binHz, { frac: 1 / 12 });
    const max = Math.max(...sm.db);
    const db = sm.db.map((v) => (normalize ? v - max : v));
    return { name: t.sound.name, color: t.color, x: sm.f, y: db };
  });
  const allY = specSeries.flatMap((s) => s.y);
  const yMax = normalize ? 0 : Math.ceil(Math.max(...allY) / 10) * 10;
  specChart.setData({
    xLog: true, xMin: 20, xMax: 20000, yMin: yMax - 70, yMax,
    xTicks: [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000],
    xFmt: (v, hover) => hover ? `${v < 1000 ? v.toFixed(0) + " Hz" : (v / 1000).toFixed(2) + " kHz"}  ${noteName(v)}` : v >= 1000 ? `${v / 1000}k` : `${v}`,
    yFmt: (v, hover) => hover ? `${v.toFixed(1)} dB` : `${Math.round(v)}`,
    series: specSeries,
  });

  renderMetrics(tracks, span);
  drawTimeFreq(tracks, span, normalize);
}

// ================= スペクトログラム・帯域別の減衰 =================
const bandChart = new LineChart($("bandCanvas"));
const bandState = { mode: "band", band: 4000, sound: 0 };
const BAND_COLORS = BANDS.map((_, i) => colorAt(0.35 + (0.6 * i) / (BANDS.length - 1)));
let spectroViews = [];
let timeFreq = null; // 直近の解析結果（帯域の切り替えで再計算しないため）

$("bandMode").addEventListener("change", (e) => { bandState.mode = e.target.value; drawBands(); });

/** 表示範囲の STFT を、サウンド・開始位置・範囲・音量ごとに使い回す */
function stftOf(t, span) {
  const key = `${t.start}|${span}|${t.gain}`;
  t.cache = compareData.find((d) => d.sound.id === t.sound.id);
  const c = (t.cache.stft ??= new Map());
  if (!c.has(key)) {
    c.clear();
    c.set(key, computeStft(t.a.mono, t.a.sr, t.start, Math.min(span, t.a.duration - t.start), t.gain));
  }
  return c.get(key);
}

function drawTimeFreq(tracks, span, normalize) {
  const stfts = tracks.map((t) => stftOf(t, span));
  const maxes = stfts.map(maxDb);
  const globalMax = Math.max(...maxes);
  timeFreq = { tracks, span, normalize, stfts, maxes, globalMax,
    bands: stfts.map((st) => bandEnvelopes(st)) };

  // スペクトログラム（サウンドごとに 1 枚）
  const box = $("spectroRows");
  if (spectroViews.length !== tracks.length || spectroViews.some((v, i) => v.id !== tracks[i].sound.id)) {
    box.innerHTML = "";
    spectroViews = tracks.map((t) => {
      const row = document.createElement("div");
      row.className = "spectro-row";
      row.innerHTML = `<div class="nm"><span class="sw" style="background:${t.color}"></span><span></span></div><canvas></canvas>`;
      row.querySelector(".nm span:last-child").textContent = t.sound.name;
      box.append(row);
      return { id: t.sound.id, view: new Spectrogram(row.querySelector("canvas")) };
    });
  }
  const RANGE = 70;
  tracks.forEach((t, i) => {
    // 音量を揃えるときは各サウンドの最大を、揃えないときは全サウンドの最大を 0 dB にする
    const refDb = normalize ? maxes[i] : globalMax;
    // 表示範囲がサウンドより長い場合も、時間軸を他のグラフとそろえる
    spectroViews[i].view.setData(stfts[i], { span, refDb, rangeDb: RANGE });
  });
  $("spectroScaleLo").textContent = `-${RANGE} dB`;
  $("spectroScaleNote").textContent = normalize ? "（各サウンドの最も強い点を 0 dB とする）" : "（全サウンドの中で最も強い点を 0 dB とする）";
  drawBands();
}

function drawBands() {
  if (!timeFreq) return;
  const { tracks, span, normalize, stfts, bands } = timeFreq;
  if (bandState.sound >= tracks.length) bandState.sound = 0;

  // 帯域・サウンドの選択ボタン
  const pick = $("bandPick");
  pick.innerHTML = "";
  const items = bandState.mode === "band"
    ? BANDS.map((fc, i) => ({ label: bandLabel(fc), value: fc, color: BAND_COLORS[i], active: bandState.band === fc }))
    : tracks.map((t, i) => ({ label: t.sound.name, value: i, color: t.color, active: bandState.sound === i }));
  for (const it of items) {
    const b = document.createElement("button");
    b.className = "chip" + (it.active ? " active" : "");
    b.innerHTML = `<span class="sw" style="background:${it.color}"></span>`;
    b.append(it.label.length > 28 ? it.label.slice(0, 27) + "…" : it.label);
    b.title = it.label;
    b.onclick = () => {
      if (bandState.mode === "band") bandState.band = it.value; else bandState.sound = it.value;
      drawBands();
    };
    pick.append(b);
  }

  // ノイズに埋もれた部分は描かない
  const cut = (db, st, ref) => {
    const d = decayStats(db, st.times);
    return db.map((v, i) => (i >= d.noiseIdx ? NaN : v - ref));
  };
  let series;
  let xMax = span;
  if (bandState.mode === "band") {
    const bi = BANDS.indexOf(bandState.band);
    const peaks = bands.map((b) => Math.max(...b[bi].db));
    const ref = Math.max(...peaks);
    series = tracks.map((t, i) => ({
      name: t.sound.name, color: t.color, x: stfts[i].times,
      y: cut(bands[i][bi].db, stfts[i], normalize ? peaks[i] : ref),
    }));
    $("bandHint").textContent = normalize
      ? `${bandLabel(bandState.band)} 帯（${Math.round(bandState.band / Math.SQRT2)}〜${Math.round(bandState.band * Math.SQRT2)} Hz）の強さの時間変化です。各サウンドの、この帯域のピークを 0 dB にしているので、線の下がり方で減衰の速さを比べられます。ノイズに埋もれた部分は描きません。`
      : `${bandLabel(bandState.band)} 帯の強さの時間変化です。全サウンドの中で最も強い値を 0 dB にしています。ノイズに埋もれた部分は描きません。`;
  } else {
    const i = bandState.sound;
    const b = bands[i];
    const ref = Math.max(...b.map((x) => Math.max(...x.db)));
    // 1 つのサウンドだけを表示するので、時間軸はそのサウンドの長さに合わせる
    xMax = Math.max(0.05, stfts[i].times.at(-1) ?? span);
    series = b.filter((x) => x.valid).map((x, k) => ({
      name: bandLabel(x.fc), color: BAND_COLORS[k], x: stfts[i].times, y: cut(x.db, stfts[i], ref),
    }));
    $("bandHint").textContent = `「${tracks[i].sound.name}」の帯域ごとの強さの時間変化です。最も強い帯域のピークを 0 dB にしているので、どの帯域が強く、どの帯域が先に消えるかを読み取れます。ノイズに埋もれた部分は描きません。`;
  }
  const msFmt = (v) => `${Math.round(v * 1000)} ms`;
  bandChart.setData({
    xMin: 0, xMax, yMin: -60, yMax: 0,
    xFmt: xMax < 2 ? msFmt : (v) => `${v.toFixed(2)} s`,
    yFmt: (v, hover) => hover ? `${v.toFixed(1)} dB` : `${Math.round(v)} dB`,
    series,
  });

  // 帯域ごとの減衰時間（-20 dB）
  const fmt = (d, st) => {
    if (!d) return "—";
    if (d.reason === "noise") return `<span class="muted">ノイズ</span>`;
    if (d.reason === "steady") return `<span class="muted">下がらず</span>`;
    if (d.reason === "long") return `&gt; ${(st.times.at(-1) - st.times[d.peakIdx]).toFixed(1)} 秒`;
    return d.decay < 1 ? `${Math.round(d.decay * 1000)} ms` : `${d.decay.toFixed(2)} 秒`;
  };
  const rows = tracks.map((t, i) => `<tr><td><span class="sw" style="background:${t.color}"></span>${escapeHtml(t.sound.name)}</td>${
    bands[i].map((b) => `<td>${b.valid ? fmt(decayStats(b.db, stfts[i].times), stfts[i]) : "—"}</td>`).join("")}</tr>`);
  $("bandTable").innerHTML = `<thead><tr><th>サウンド</th>${BANDS.map((fc) => `<th>${bandLabel(fc)}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody>`;
}

function renderMetrics(tracks, span) {
  const n = (v, d = 1) => (v == null ? "—" : v.toFixed(d));
  const ms = (v) => (v == null ? `> ${Math.round(span * 1000)}` : Math.round(v));
  const pct = (v) => `${Math.round(v * 100)}%`;
  const rows = tracks.map((t) => {
    const m = computeMetrics(t.a, t.start, Math.min(t.a.duration, t.start + span));
    return `<tr>
      <td><span class="sw" style="background:${t.color}"></span>${escapeHtml(t.sound.name)}</td>
      <td>${fmtSec(t.sound.duration)}</td>
      <td>${n(m.peakDb)}</td>
      <td>${n(m.rmsDb)}</td>
      <td>${n(m.attackMs)}</td>
      <td>${ms(m.decay20Ms)}</td>
      <td>${ms(m.decay40Ms)}</td>
      <td>${Math.round(m.peakHz)} Hz <span class="muted">${noteName(m.peakHz)}</span></td>
      <td>${Math.round(m.centroidHz)} Hz</td>
      <td>${pct(m.bands.low)} / ${pct(m.bands.mid)} / ${pct(m.bands.high)}</td>
    </tr>`;
  });
  $("metricsTable").innerHTML = `
    <thead><tr>
      <th>サウンド</th><th>長さ</th><th>ピーク (dBFS)</th><th>RMS (dBFS)</th><th>アタック (ms)</th>
      <th>減衰 -20dB (ms)</th><th>減衰 -40dB (ms)</th><th>ピーク周波数</th><th>スペクトル重心</th>
      <th>低域 / 中域 / 高域</th>
    </tr></thead><tbody>${rows.join("")}</tbody>`;
}

// ================= 設定 =================
let appSettings = null;
const PROVIDER_LABELS = { chrome: "Chrome 組み込みの LLM", claude: "Claude API" };
const CHROME_STATUS = {
  unsupported: ["このブラウザには組み込みの LLM がありません（デスクトップ版の Chrome 148 以降が必要です）", "status-warn"],
  unavailable: ["この PC では使えません（空き容量・メモリの条件を満たしていない可能性があります）", "status-warn"],
  downloadable: ["使えます。初回はモデルのダウンロードが必要です", "status-warn"],
  downloading: ["モデルをダウンロードしています…", "status-warn"],
  available: ["使えます", "status-ok"],
};

async function fetchSettings() {
  appSettings = await api("/api/settings");
  return appSettings;
}

async function showChromeStatus() {
  const st = await chromeAvailability();
  const [text, cls] = CHROME_STATUS[st] ?? [st, ""];
  $("chromeStatus").textContent = text;
  $("chromeStatus").className = cls;
  $("chromePrepare").classList.toggle("hidden", st !== "downloadable");
}

async function loadSettings() {
  try {
    const s = await fetchSettings();
    document.querySelectorAll('input[name="llmProvider"]').forEach((r) => (r.checked = r.value === s.llm_provider));
    $("claudeModel").innerHTML = Object.entries(s.claude_models)
      .map(([id, label]) => `<option value="${id}" ${id === s.claude_model ? "selected" : ""}>${escapeHtml(label)}</option>`).join("");
    $("claudeKey").value = "";
    $("claudeKeyStatus").textContent = s.claude_key_source === "settings"
      ? `設定済み（${s.claude_key_hint}）`
      : s.claude_key_source === "env"
        ? `環境変数 ANTHROPIC_API_KEY を使います（${s.claude_key_hint}）`
        : "未設定";
    $("claudeKeyStatus").className = s.claude_key_source ? "status-ok" : "status-warn";
    $("claudeKeyClear").classList.toggle("hidden", s.claude_key_source !== "settings");
  } catch (e) { toast(e.message, true); }
  showChromeStatus();
}

$("chromePrepare").onclick = async () => {
  $("chromePrepare").disabled = true;
  $("chromeStatus").textContent = "モデルをダウンロードしています… 0%";
  try {
    await prepareChrome((p) => ($("chromeStatus").textContent = `モデルをダウンロードしています… ${Math.round(p * 100)}%`));
    toast("Chrome 組み込みの LLM を使えるようになりました");
  } catch (e) {
    toast(`モデルを準備できませんでした: ${e.message}`, true);
  } finally {
    $("chromePrepare").disabled = false;
    showChromeStatus();
  }
};
$("claudeKeyClear").onclick = async () => {
  if (!confirm("保存した Claude API キーを削除します。よろしいですか？")) return;
  try {
    await api("/api/settings", { method: "PUT", json: { claude_api_key: "" } });
    toast("API キーを削除しました");
    loadSettings();
  } catch (e) { toast(e.message, true); }
};
$("settingsSave").onclick = async () => {
  const body = {
    llm_provider: document.querySelector('input[name="llmProvider"]:checked')?.value ?? "chrome",
    claude_model: $("claudeModel").value,
  };
  // キーは入力したときだけ送る（空欄なら今のキーのまま）
  if ($("claudeKey").value.trim()) body.claude_api_key = $("claudeKey").value.trim();
  try {
    await api("/api/settings", { method: "PUT", json: body });
    toast("設定を保存しました");
    loadSettings();
  } catch (e) { toast(e.message, true); }
};

// ================= LLM による分析 =================
const LLM_SYSTEM = `あなたはドラム、特にシンバルの音響に詳しいアシスタントです。ドラマーが機材を選ぶために、録音した音を解析した数値を読み解いて日本語で解説します。

守ること:
- 渡された数値とサウンド情報だけを根拠にしてください。数値に無いことは断定せず、推測であることを明示してください。
- 数値を引用するときは、渡された値をそのまま使ってください。
- 専門用語には短い説明を添え、ドラマーに伝わる言葉（明るい／ダーク、余韻が長い、ウォッシュ、ピングの分離など）で表現してください。
- 録音条件（マイク、部屋、動画ごとの音量調整）の違いが結果に影響しうることを踏まえてください。
- です・ます調で、Markdown の見出し（##）と箇条書きを使ってください。

構成:
## まとめ（2〜3 文）
## サウンドごとの特徴
## 違いのポイント
## 機材選びのヒント
## 注意点`;

const LLM_BAND_KEYS = [1000, 4000, 8000];

/** 比較画面の数値から、LLM に渡す文章を作る */
function buildAnalysisPrompt(question) {
  const { tracks, span, normalize, align } = viewParams();
  if (!timeFreq) drawCompare();
  const tf = timeFreq;
  const L = (i) => String.fromCharCode(65 + i); // A, B, C...
  const r1 = (v) => (v == null ? "不明" : Math.round(v));
  const pct = (v) => `${Math.round(v * 100)}%`;
  const decayTxt = (d) => !d ? "不明" : d.reason === "noise" ? "測定不可（ノイズに埋もれる）"
    : d.reason === "steady" ? "下がらない（他の音が続いている可能性）"
    : d.reason === "long" ? "音の終わりまでに下がらない" : `${d.decay.toFixed(2)} 秒`;

  const rows = tracks.map((t, i) => {
    const s = t.sound;
    const m = computeMetrics(t.a, t.start, Math.min(t.a.duration, t.start + span));
    const st = tf.stfts[i];
    const shares = bandEnergyShares(st);
    const decays = tf.bands[i].map((b) => (b.valid ? decayStats(b.db, st.times) : null));
    const info = [
      s.category && `カテゴリ: ${s.category}`,
      [s.maker, s.model, s.size].filter(Boolean).join(" / ") && `機材: ${[s.maker, s.model, s.size].filter(Boolean).join(" / ")}`,
      s.tags?.length && `タグ: ${s.tags.join(", ")}`,
      s.memo && `メモ: ${s.memo.slice(0, 200)}`,
    ].filter(Boolean).join("\n  ");
    return {
      i, m, decays, shares,
      text: `### ${L(i)}: ${s.name}
  ${info || "（サウンド情報なし）"}
  長さ: ${t.sound.duration.toFixed(2)} 秒 / ピーク: ${m.peakDb.toFixed(1)} dBFS / RMS: ${m.rmsDb.toFixed(1)} dBFS
  アタック時間: ${m.attackMs == null ? "不明" : `${m.attackMs.toFixed(1)} ms`}
  全体の減衰時間: -20 dB まで ${m.decay20Ms == null ? "範囲内で下がらない" : `${r1(m.decay20Ms)} ms`}、-40 dB まで ${m.decay40Ms == null ? "範囲内で下がらない" : `${r1(m.decay40Ms)} ms`}
  ピーク周波数: ${Math.round(m.peakHz)} Hz（${noteName(m.peakHz)}） / スペクトル重心: ${Math.round(m.centroidHz)} Hz
  エネルギー比 低域(<250Hz)/中域/高域(>4kHz): ${pct(m.bands.low)} / ${pct(m.bands.mid)} / ${pct(m.bands.high)}
  帯域ごとのエネルギーの割合: ${BANDS.map((fc, k) => `${bandLabel(fc)} ${pct(shares[k])}`).join("、")}
  帯域ごとの減衰時間（その帯域のピークから -20 dB まで）: ${BANDS.map((fc, k) => `${bandLabel(fc)} ${decayTxt(decays[k])}`).join("、")}`,
    };
  });

  // 比べやすいよう、主な指標の順位を先に計算しておく
  const ranks = [];
  if (rows.length >= 2) {
    const rank = (label, val, fmt, desc) => {
      const list = rows.map((r) => ({ r, v: val(r) })).filter((x) => x.v != null && Number.isFinite(x.v));
      if (list.length < 2) return;
      list.sort((a, b) => b.v - a.v);
      ranks.push(`- ${label}（${desc}）: ${list.map((x) => `${L(x.r.i)} ${fmt(x.v)}`).join(" > ")}`);
    };
    rank("スペクトル重心", (r) => r.m.centroidHz, (v) => `${Math.round(v)} Hz`, "高いほど明るい音色");
    rank("高域(>4kHz)のエネルギー比", (r) => r.m.bands.high, pct, "高いほどきらびやか");
    rank("低域・中域(<4kHz)のエネルギー比", (r) => r.m.bands.low + r.m.bands.mid, pct, "高いほど太くダーク");
    rank("全体の減衰 -20 dB", (r) => r.m.decay20Ms, (v) => `${Math.round(v)} ms`, "長いほど余韻が長い");
    for (const fc of LLM_BAND_KEYS) {
      const k = BANDS.indexOf(fc);
      rank(`${bandLabel(fc)} 帯の減衰 -20 dB`, (r) => r.decays[k]?.decay ?? null, (v) => `${v.toFixed(2)} 秒`, "長いほどその帯域の余韻が長い");
    }
  }

  const prompt = `ドラム機材の音を録音・解析した結果です。比較して解説してください。

## 解析の条件
- 対象: ${rows.length} 件のサウンド（多くは YouTube の試奏動画から切り出した音）
- 解析範囲: ${span.toFixed(2)} 秒${align ? "（各サウンドの打音の位置から）" : "（各サウンドの先頭から）"}
- 音量: ${normalize ? "各サウンドのピークを揃えて比較" : "録音された音量のまま比較"}

## サウンドごとの数値
${rows.map((r) => r.text).join("\n\n")}
${ranks.length ? `\n## 主な指標の比較（大きい順）\n${ranks.join("\n")}\n` : ""}
${question ? `\n## 特に知りたいこと\n${question}\n` : ""}`;
  return { system: LLM_SYSTEM, prompt };
}

let llmAbort = null;
async function updateLlmProviderLabel() {
  try {
    const s = appSettings ?? (await fetchSettings());
    $("llmProviderLabel").textContent = `使用する LLM: ${PROVIDER_LABELS[s.llm_provider]}${s.llm_provider === "claude" ? `（${s.claude_models[s.claude_model] ?? s.claude_model}）` : ""}`;
  } catch { /* 表示だけなので無視する */ }
}
$("llmRun").onclick = async () => {
  if (!compareData.length) return;
  const { system, prompt } = buildAnalysisPrompt($("llmQuestion").value.trim());
  $("llmPromptView").textContent = `【システム】\n${system}\n\n【入力】\n${prompt}`;
  const s = await fetchSettings().catch(() => appSettings);
  updateLlmProviderLabel();
  const out = $("llmOutput");
  out.classList.remove("hidden");
  out.classList.add("running");
  out.innerHTML = `<p class="muted">${PROVIDER_LABELS[s?.llm_provider ?? "chrome"]}で分析しています…</p>`;
  $("llmRun").disabled = true;
  $("llmStop").classList.remove("hidden");
  llmAbort = new AbortController();
  try {
    const text = await analyze({ system, prompt }, s?.llm_provider ?? "chrome", {
      signal: llmAbort.signal,
      onText: (t) => (out.innerHTML = renderMarkdown(t)),
    });
    if (!text.trim()) out.innerHTML = `<p class="muted">結果が空でした。もう一度試してください。</p>`;
  } catch (e) {
    if (e.name === "AbortError") out.insertAdjacentHTML("beforeend", `<p class="muted">（中止しました）</p>`);
    else out.innerHTML = `<p class="status-warn">${escapeHtml(e.message)}</p>`;
  } finally {
    out.classList.remove("running");
    $("llmRun").disabled = false;
    $("llmStop").classList.add("hidden");
    llmAbort = null;
  }
};
$("llmStop").onclick = () => llmAbort?.abort();

// ================= 初期化 =================
saveCompare();
{
  const initial = viewFromHash();
  history.replaceState({ view: initial }, "", `#${initial}`);
  showView(initial, { push: false });
}
