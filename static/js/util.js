// 共通ユーティリティ

export async function api(url, opts = {}) {
  const init = { ...opts };
  if (opts.json !== undefined) {
    init.method = init.method || "POST";
    init.headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
    init.body = JSON.stringify(opts.json);
    delete init.json;
  }
  const res = await fetch(url, init);
  if (!res.ok) {
    let msg = `エラーが発生しました (${res.status})`;
    try {
      const body = await res.json();
      if (body.detail) msg = typeof body.detail === "string" ? body.detail : JSON.stringify(body.detail);
    } catch { /* 本文が JSON でない場合はステータスのみ表示する */ }
    throw new Error(msg);
  }
  return res.json();
}

let toastTimer = null;
// モーダルのダイアログは最前面に表示されるため、開いているダイアログの中へ移して隠れないようにする
function raise(el) {
  const host = document.querySelector("dialog[open]") || document.body;
  if (el.parentElement !== host) host.append(el);
}

export function toast(message, isError = false) {
  const el = document.getElementById("toast");
  raise(el);
  el.textContent = message;
  el.classList.toggle("error", isError);
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), isError ? 5000 : 2500);
}

export async function withLoading(text, fn) {
  const el = document.getElementById("loading");
  raise(el);
  document.getElementById("loadingText").textContent = text;
  el.classList.remove("hidden");
  try {
    return await fn();
  } finally {
    el.classList.add("hidden");
  }
}

export const fmtSec = (s) => (s == null ? "-" : s < 1 ? `${Math.round(s * 1000)} ms` : `${s.toFixed(2)} 秒`);

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
