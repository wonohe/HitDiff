// 切り出し区間の編集（取り込み画面とサウンドの編集画面で共通）
import WaveSurfer from "/vendor/wavesurfer.esm.js";
import RegionsPlugin from "/vendor/regions.esm.js";
import TimelinePlugin from "/vendor/timeline.esm.js";
import { toast, withLoading, fmtSec } from "./util.js";
import { findOnset } from "./analysis.js";
import { decodeForDetection, detectCymbalCandidates } from "./cymbal.js";

const EDGE_COLORS = { start: "#5ad17e", end: "#ff5c8a" };
const CAND_COLORS = { strong: "#3fb5ff", ping: "#b18cff" };
const MIN_LEN = 0.005;
const detectCache = new Map(); // 音声の URL → 検出結果

export class TrimEditor {
  constructor(host) {
    host.innerHTML = "";
    host.append(document.getElementById("trimTpl").content.cloneNode(true));
    this.host = host;
    this.ws = null;
    this.regions = null;
    this.region = null;
    this.url = null;
    this.candMarkers = [];
    this.#bindControls();
  }

  $(role) {
    return this.host.querySelector(`[data-role="${role}"]`);
  }

  /** 音声を読み込み、開始・終了バーを start〜end に置く（省略時は全体） */
  load(url, { start = null, end = null } = {}) {
    this.destroyWave();
    this.url = url;
    this.resetCandidates();
    this.$("trimTimeline").innerHTML = "";
    const regions = RegionsPlugin.create();
    const timelineEl = this.$("trimTimeline");
    this.ws = WaveSurfer.create({
      container: this.$("trimWave"), height: 160, waveColor: "#5b6478", progressColor: "#8b6a2e",
      cursorColor: "#ffffff", url,
      plugins: [regions, TimelinePlugin.create({ container: timelineEl, style: { color: "#8a92a6", fontSize: "11px" } })],
    });
    this.regions = regions;
    return new Promise((resolve, reject) => {
      this.ws.on("decode", (dur) => {
        this.$("trimZoom").value = 0;
        this.setGain(1);
        this.region = regions.addRegion({ start: 0, end: dur, color: "rgba(245,165,36,0.10)", drag: false, resize: false });
        this.#addEdgeBars(this.region);
        this.setRegion(start ?? 0, end ?? dur);
        // 区間が全体の一部なら、区間の前後が少し見える位置まで拡大する
        if (start != null || end != null) this.focus(this.region.start, this.region.end);
        resolve(dur);
      });
      this.ws.on("timeupdate", (t) => (this.$("trimCursor").textContent = `カーソル ${t.toFixed(3)} 秒`));
      this.ws.on("error", (e) => {
        toast(`波形を表示できませんでした: ${e?.message ?? e}`, true);
        reject(e);
      });
    });
  }

  get duration() {
    return this.ws?.getDuration() || 0;
  }

  /** 現在の区間。whole は全体を選んでいる場合に true */
  getRange() {
    if (!this.region) return null;
    const { start, end } = this.region;
    return { start, end, whole: start <= 0.0005 && end >= this.duration - 0.0005 };
  }

  pause() {
    this.ws?.pause();
  }

  destroyWave() {
    this.ws?.destroy();
    this.ws = null;
    this.region = null;
  }

  // ---------- 区間 ----------

  setRegion(start, end) {
    if (!this.ws || !this.region) return;
    const dur = this.duration;
    start = Math.max(0, Math.min(start, dur - MIN_LEN));
    end = Math.min(dur, Math.max(end, start + MIN_LEN));
    this.region.setOptions({ start, end });
    this.#syncInputs();
  }

  setEdge(edge, t) {
    const r = this.region;
    if (!r) return;
    if (edge === "start") this.setRegion(Math.min(t, r.end - MIN_LEN), r.end);
    else this.setRegion(r.start, Math.max(t, r.start + MIN_LEN));
  }

  /** 区間が表示幅の 7 割程度になるよう拡大し、区間の少し手前から表示する */
  focus(start, end) {
    const len = end - start;
    const width = this.$("trimWave").clientWidth;
    const pps = Math.min(2000, Math.max(0, width / (len * 1.4)));
    this.$("trimZoom").value = pps;
    this.ws.zoom(pps);
    // setTime は再生位置が中央に来るようスクロールするため、描画後に表示位置を決め直す
    this.ws.setTime(start);
    const scrollTo = Math.max(0, start - len * 0.2);
    this.ws.setScrollTime(scrollTo);
    requestAnimationFrame(() => requestAnimationFrame(() => this.ws?.setScrollTime(scrollTo)));
  }

  #syncInputs() {
    const r = this.region;
    if (!r) return;
    const { start: s, end: e } = r;
    this.$("trimStart").value = s.toFixed(3);
    this.$("trimEnd").value = e.toFixed(3);
    this.$("trimLen").textContent = `長さ ${fmtSec(e - s)}`;
    if (r._tags) {
      r._tags.start.textContent = `開始 ${s.toFixed(3)}`;
      r._tags.end.textContent = `終了 ${e.toFixed(3)}`;
    }
  }

  /** 画面上の X 座標を音声の時刻に変換する */
  #clientXToTime(clientX) {
    const rect = this.ws.getWrapper().getBoundingClientRect();
    return ((clientX - rect.left) / rect.width) * this.duration;
  }

  /** 区間の両端に、ドラッグで動かせる縦バーを付ける */
  #addEdgeBars(r) {
    // 区間の本体はクリックを通し、波形クリックでカーソルを動かせるようにする
    r.element.style.pointerEvents = "none";
    r.element.style.overflow = "visible";
    const make = (edge) => {
      const color = EDGE_COLORS[edge];
      // つまみとラベルは区間の内側に置き、波形の端でも隠れないようにする
      const inner = edge === "start" ? "left" : "right";
      const bar = document.createElement("div");
      Object.assign(bar.style, {
        position: "absolute", top: "0", height: "100%", width: "22px", [inner]: "-8px",
        zIndex: "6", pointerEvents: "auto", cursor: "ew-resize", touchAction: "none",
      });
      const line = document.createElement("div");
      Object.assign(line.style, {
        position: "absolute", [inner]: "7px", top: "0", bottom: "0", width: "2px",
        background: color, boxShadow: "0 0 0 1px rgba(0,0,0,.35)", pointerEvents: "none",
      });
      const grip = document.createElement("div");
      Object.assign(grip.style, {
        position: "absolute", [inner]: "9px", top: "50%", transform: "translateY(-50%)",
        width: "14px", height: "40px", borderRadius: "4px", background: color,
        boxShadow: "0 1px 4px rgba(0,0,0,.5)", color: "rgba(0,0,0,.55)",
        fontSize: "12px", lineHeight: "40px", textAlign: "center", pointerEvents: "none",
      });
      grip.textContent = "⋮";
      const tag = document.createElement("div");
      Object.assign(tag.style, {
        position: "absolute", [inner]: "9px", [edge === "start" ? "top" : "bottom"]: "2px",
        background: color, color: "#111", fontSize: "11px", fontWeight: "600",
        padding: "1px 6px", borderRadius: "4px", whiteSpace: "nowrap", cursor: "ew-resize",
      });
      bar.append(line, grip, tag);
      r.element.append(bar);

      // ---- ドラッグ・アンド・ドロップ ----
      let dragging = false;
      let autoScroll = 0;
      let lastX = 0;
      const scrollEl = this.ws.getWrapper().parentElement;
      const moveTo = (clientX) => this.setEdge(edge, this.#clientXToTime(clientX));
      const tick = () => {
        if (!dragging || !this.ws) return;
        if (autoScroll) {
          this.ws.setScroll(this.ws.getScroll() + autoScroll);
          moveTo(lastX);
        }
        requestAnimationFrame(tick);
      };
      bar.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        dragging = true;
        lastX = e.clientX;
        bar.setPointerCapture(e.pointerId);
        document.body.style.cursor = "ew-resize";
        requestAnimationFrame(tick);
      });
      bar.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        lastX = e.clientX;
        moveTo(e.clientX);
        // 拡大表示中に表示範囲の端まで動かしたら、自動でスクロールする
        const vis = scrollEl.getBoundingClientRect();
        const edgeZone = 30;
        autoScroll = e.clientX < vis.left + edgeZone ? -12 : e.clientX > vis.right - edgeZone ? 12 : 0;
      });
      const onUp = (e) => {
        if (!dragging) return;
        dragging = false;
        autoScroll = 0;
        document.body.style.cursor = "";
        if (bar.hasPointerCapture(e.pointerId)) bar.releasePointerCapture(e.pointerId);
      };
      bar.addEventListener("pointerup", onUp);
      bar.addEventListener("pointercancel", onUp);
      // バーの操作で再生位置が動かないよう、クリックを波形に伝えない
      bar.addEventListener("click", (e) => e.stopPropagation());
      return tag;
    };
    r._tags = { start: make("start"), end: make("end") };
  }

  // ---------- 操作パネル ----------

  #bindControls() {
    const $ = (role) => this.$(role);
    $("trimStart").addEventListener("change", () => this.setEdge("start", +$("trimStart").value));
    $("trimEnd").addEventListener("change", () => this.setEdge("end", +$("trimEnd").value));
    this.host.querySelectorAll(".nudge").forEach((b) =>
      b.addEventListener("click", () => {
        if (this.region) this.setEdge(b.dataset.edge, this.region[b.dataset.edge] + +b.dataset.delta);
      }));
    $("setStartAtCursor").onclick = () => this.ws && this.setEdge("start", this.ws.getCurrentTime());
    $("setEndAtCursor").onclick = () => this.ws && this.setEdge("end", this.ws.getCurrentTime());
    $("trimReset").onclick = () => this.ws && this.setRegion(0, this.duration);
    $("trimPlayRegion").onclick = () => this.region && this.ws.play(this.region.start, this.region.end);
    $("trimPlayCursor").onclick = () => this.ws?.play();
    $("trimStop").onclick = () => this.ws?.pause();
    $("trimZoom").addEventListener("input", (e) => this.ws?.zoom(+e.target.value));
    $("trimGain").addEventListener("input", (e) => this.setGain(2 ** (+e.target.value / 4)));
    $("trimSnap").onclick = () => {
      const data = this.ws?.getDecodedData();
      if (!data || !this.region) return;
      const sr = data.sampleRate;
      const onset = findOnset(data.getChannelData(0), sr, null, Math.floor(this.region.start * sr), Math.floor(this.region.end * sr), 0.1);
      this.setEdge("start", onset);
      toast(`開始位置を ${onset.toFixed(3)} 秒に合わせました`);
    };
    $("detectCymbal").onclick = () => this.#detect();
  }

  /** 波形の縦の拡大率（表示のみ。保存する音には影響しない） */
  setGain(g) {
    g = Math.max(1, Math.min(1024, g));
    const v = Math.round(4 * Math.log2(g));
    this.$("trimGain").value = v;
    this.$("trimGainLabel").textContent = `×${Math.round(2 ** (v / 4))}`;
    this.ws?.setOptions({ barHeight: 2 ** (v / 4) });
  }

  // ---------- シンバルの候補検出 ----------

  resetCandidates() {
    this.candMarkers.forEach((m) => m.remove());
    this.candMarkers = [];
    this.$("candPanel").classList.add("hidden");
    this.$("candStrong").innerHTML = "";
    this.$("candPing").innerHTML = "";
  }

  async #detect() {
    if (!this.ws || !this.url) return;
    try {
      let result = detectCache.get(this.url);
      if (!result) {
        result = await withLoading("音声を解析しています…", async () => {
          const x = await decodeForDetection(this.url);
          return detectCymbalCandidates(x, {
            onProgress: (p) => (document.getElementById("loadingText").textContent = `打音を検出しています… ${Math.round(p * 100)}%`),
          });
        });
        detectCache.set(this.url, result);
      }
      this.#renderCandidates(result);
    } catch (e) {
      toast(`候補を検出できませんでした: ${e.message}`, true);
    }
  }

  #renderCandidates(result) {
    this.resetCandidates();
    this.$("candPanel").classList.remove("hidden");
    const fill = (list, ul, countEl, prefix) => {
      countEl.textContent = `${list.length} 件`;
      if (!list.length) {
        ul.innerHTML = `<li class="empty-item">候補が見つかりませんでした</li>`;
        return;
      }
      list.forEach((c, i) => {
        const label = `${prefix}${i + 1}`;
        const li = document.createElement("li");
        const kind = c.type === "ping" ? (c.kind === "series" ? `連打 ${c.count} 打` : "単発") : `ピーク比 ${c.peakRel.toFixed(1)} dB`;
        li.innerHTML = `
          <span class="no" style="color:${CAND_COLORS[c.type]}">${label}</span>
          <span>${c.start.toFixed(2)}〜${c.end.toFixed(2)} 秒 <span class="meta">（${fmtSec(c.end - c.start)}・${kind}）</span></span>
          <span class="score">スコア <b>${c.score}</b></span>
          <button class="ghost small" title="試聴">▶</button>`;
        const select = () => this.#selectCandidate(c, li);
        li.addEventListener("click", select);
        li.querySelector("button").addEventListener("click", (e) => {
          e.stopPropagation();
          select();
          this.ws.play(c.start, c.end);
        });
        ul.append(li);
        const m = this.regions.addRegion({ start: c.start, color: CAND_COLORS[c.type], content: label, drag: false, resize: false });
        Object.assign(m.content?.style || {}, { color: CAND_COLORS[c.type], fontSize: "10px", fontWeight: "700", paddingLeft: "3px" });
        m.on("click", (e) => { e.stopPropagation(); select(); });
        this.candMarkers.push(m);
      });
    };
    fill(result.strong, this.$("candStrong"), this.$("candStrongCount"), "強");
    fill(result.ping, this.$("candPing"), this.$("candPingCount"), "P");
    if (!result.strong.length && !result.ping.length) toast("候補が見つかりませんでした。手動でバーを調整してください", true);
  }

  #selectCandidate(c, li) {
    this.host.querySelectorAll(".cand-list li.active").forEach((el) => el.classList.remove("active"));
    li.classList.add("active");
    this.setRegion(c.start, c.end);
    this.focus(c.start, c.end);
    // 小さい音（ピングなど）でも形が見えるよう、候補の最大振幅が高さの 8 割になるよう縦に拡大する
    if (c.peakAbs > 0) this.setGain(0.8 / c.peakAbs);
  }
}
