// サウンド情報フォーム（取り込み画面と編集ダイアログで共用）
import { api, toast, withLoading } from "./util.js";

export const CATEGORIES = [
  "スネア", "キック", "タム", "フロアタム", "ハイハット", "クラッシュ", "ライド",
  "チャイナ", "スプラッシュ", "その他シンバル", "パーカッション", "その他",
];

export function createInfoForm(form) {
  form.innerHTML = "";
  form.append(document.getElementById("infoFormTpl").content.cloneNode(true));
  form.addEventListener("submit", (e) => e.preventDefault());

  const $ = (sel) => form.querySelector(sel);
  const field = (name) => form.elements.namedItem(name);
  const catSel = field("category");
  catSel.innerHTML = `<option value="">未選択</option>` + CATEGORIES.map((c) => `<option>${c}</option>`).join("");

  // ---- 画像 ----
  const preview = $('[data-role="imagePreview"]');
  const imgUrlInput = field("image_source_url");
  let existingImage = null;
  let removed = false;
  const renderImage = () => {
    const src = imgUrlInput.value.trim() || (!removed && existingImage) || null;
    preview.innerHTML = src ? "" : "<span>画像なし</span>";
    if (src) {
      const img = new Image();
      img.referrerPolicy = "no-referrer";
      img.src = src;
      img.onerror = () => (preview.innerHTML = "<span>画像を表示できません</span>");
      preview.append(img);
    }
  };
  imgUrlInput.addEventListener("change", renderImage);
  $('[data-role="clearImage"]').addEventListener("click", () => {
    imgUrlInput.value = "";
    removed = true;
    renderImage();
  });

  // ---- タグ ----
  const tagBox = $('[data-role="tagInput"]');
  const tagText = tagBox.querySelector("input");
  let tags = [];
  const renderTags = () => {
    tagBox.querySelectorAll(".chip").forEach((c) => c.remove());
    for (const t of tags) {
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.textContent = t;
      const x = document.createElement("button");
      x.type = "button";
      x.className = "x";
      x.textContent = "×";
      x.onclick = () => { tags = tags.filter((v) => v !== t); renderTags(); };
      chip.append(x);
      tagBox.insertBefore(chip, tagText);
    }
  };
  const commitTag = () => {
    for (const raw of tagText.value.split(/[,、]/)) {
      const t = raw.trim();
      if (t && !tags.includes(t)) tags.push(t);
    }
    tagText.value = "";
    renderTags();
  };
  tagText.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); commitTag(); }
    else if (e.key === "Backspace" && !tagText.value && tags.length) { tags.pop(); renderTags(); }
  });
  tagText.addEventListener("blur", commitTag);
  tagBox.addEventListener("click", () => tagText.focus());

  // ---- Web から情報取得 ----
  const results = $('[data-role="webResults"]');
  const webQuery = $('[data-role="webQuery"]');
  const webUrl = $('[data-role="webUrl"]');

  const applyPage = async (url) => {
    const info = await withLoading("ページから情報を取得しています…", () =>
      api(`/api/info/page?url=${encodeURIComponent(url)}`));
    if (info.description) field("description").value = info.description;
    field("info_url").value = info.url || url;
    if (!field("name").value.trim() && info.title) field("name").value = info.title;
    if (info.image) {
      imgUrlInput.value = info.image;
      removed = false;
      renderImage();
    }
    results.innerHTML = "";
    toast(info.image ? "説明と画像を取得しました" : "説明を取得しました（画像は見つかりませんでした）");
  };

  $('[data-role="webSearch"]').addEventListener("click", async () => {
    const q = webQuery.value.trim() ||
      [field("maker").value, field("model").value, field("size").value, field("category").value]
        .filter(Boolean).join(" ").trim() || field("name").value.trim();
    if (!q) return toast("検索する機材名を入力してください", true);
    try {
      const res = await withLoading(`「${q}」を検索しています…`, () => api(`/api/info/search?q=${encodeURIComponent(q)}`));
      results.innerHTML = "";
      if (!res.results.length) {
        // 検索 API が使えない場合は、ブラウザで検索して製品ページの URL を貼り付けてもらう
        const li = document.createElement("li");
        li.innerHTML = `<div class="t">アプリ内で検索結果を取得できませんでした。クリックすると新しいタブで検索します。</div>
          <div class="s">製品ページを開いたら、その URL を上の「製品ページの URL」欄に貼り付けて「URL から取得」を押してください。</div>`;
        li.onclick = () => { window.open(res.search_url, "_blank", "noopener"); webUrl.focus(); };
        results.append(li);
        return;
      }
      for (const r of res.results) {
        const li = document.createElement("li");
        li.innerHTML = `<div class="t"></div><div class="u"></div><div class="s"></div>`;
        li.querySelector(".t").textContent = r.title;
        li.querySelector(".u").textContent = r.url;
        li.querySelector(".s").textContent = r.snippet;
        li.onclick = () => applyPage(r.url).catch((e) => toast(e.message, true));
        results.append(li);
      }
    } catch (e) {
      toast(e.message, true);
    }
  });
  $('[data-role="webFetch"]').addEventListener("click", () => {
    const url = webUrl.value.trim();
    if (!url) return toast("URL を入力してください", true);
    applyPage(url).catch((e) => toast(e.message, true));
  });

  return {
    setValues(v = {}) {
      for (const k of ["name", "category", "maker", "model", "size", "memo", "description", "info_url"]) {
        field(k).value = v[k] ?? "";
      }
      tags = [...(v.tags || [])];
      renderTags();
      existingImage = v.image_url || null;
      removed = false;
      imgUrlInput.value = v.image_source_url || "";
      results.innerHTML = "";
      webQuery.value = "";
      webUrl.value = "";
      renderImage();
    },
    getValues() {
      commitTag();
      const v = {};
      for (const k of ["name", "category", "maker", "model", "size", "memo", "description", "info_url"]) {
        v[k] = field(k).value.trim() || null;
      }
      v.tags = [...tags];
      const newImg = imgUrlInput.value.trim();
      if (newImg) v.image_source_url = newImg;
      else if (removed) v.remove_image = true;
      return v;
    },
    validate() {
      if (!field("name").value.trim()) {
        field("name").focus();
        toast("名前を入力してください", true);
        return false;
      }
      return true;
    },
  };
}
