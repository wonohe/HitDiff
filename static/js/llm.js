// LLM による分析（Chrome 組み込みの LLM と Claude API）

// Chrome 組み込みの LLM（Prompt API）に、日本語で入出力することを伝える
const CHROME_OPTS = {
  expectedInputs: [{ type: "text", languages: ["ja"] }],
  expectedOutputs: [{ type: "text", languages: ["ja"] }],
};

/**
 * Chrome 組み込みの LLM が使えるか調べる。
 * unsupported（この環境に無い）/ unavailable / downloadable / downloading / available
 */
export async function chromeAvailability() {
  if (!("LanguageModel" in self)) return "unsupported";
  try {
    return await self.LanguageModel.availability(CHROME_OPTS);
  } catch {
    return "unavailable";
  }
}

/** モデルのダウンロードを始める（ボタン操作の中で呼ぶ必要がある） */
export async function prepareChrome(onProgress) {
  const session = await self.LanguageModel.create({
    ...CHROME_OPTS,
    monitor(m) {
      m.addEventListener("downloadprogress", (e) => onProgress?.(e.loaded));
    },
  });
  session.destroy();
}

/**
 * 分析を実行し、生成途中の文章を onText に渡す。
 * provider: "chrome" | "claude"、signal で中止できる
 */
export async function analyze({ system, prompt }, provider, { onText, signal }) {
  if (provider === "chrome") return analyzeWithChrome(system, prompt, onText, signal);
  return analyzeWithClaude(system, prompt, onText, signal);
}

async function analyzeWithChrome(system, prompt, onText, signal) {
  const status = await chromeAvailability();
  if (status === "unsupported") {
    throw new Error("このブラウザでは Chrome 組み込みの LLM を使えません。デスクトップ版の Chrome（148 以降）で開くか、設定画面で Claude API に切り替えてください");
  }
  if (status === "unavailable") {
    throw new Error("この PC では Chrome 組み込みの LLM を使えません（空き容量・メモリの条件を満たしていない可能性があります）。設定画面で Claude API に切り替えてください");
  }
  const session = await self.LanguageModel.create({
    ...CHROME_OPTS,
    initialPrompts: [{ role: "system", content: system }],
    signal,
  });
  try {
    // 入力が長すぎる場合は、実行前に知らせる
    if (session.measureInputUsage && session.inputQuota) {
      const usage = await session.measureInputUsage(prompt);
      if (usage > session.inputQuota - session.inputUsage) {
        throw new Error("比較するサウンドが多く、Chrome 組み込みの LLM に渡せる量を超えました。比較するサウンドを減らすか、Claude API を使ってください");
      }
    }
    let acc = "";
    for await (const chunk of session.promptStreaming(prompt, { signal })) {
      // 古い Chrome では、それまでの全文が毎回渡される
      acc = acc && chunk.startsWith(acc) ? chunk : acc + chunk;
      onText(acc);
    }
    return acc;
  } finally {
    session.destroy();
  }
}

async function analyzeWithClaude(system, prompt, onText, signal) {
  const res = await fetch("/api/llm/claude", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ system, prompt }),
    signal,
  });
  if (!res.ok) throw new Error(`Claude API を呼び出せませんでした (${res.status})`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let acc = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    acc += dec.decode(value, { stream: true });
    onText(acc);
  }
  return acc;
}

/** LLM の出力（簡単な Markdown）を HTML にする */
export function renderMarkdown(text) {
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>");
  const out = [];
  let list = null;
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    let m;
    if ((m = line.match(/^#{1,6}\s+(.*)$/))) {
      closeList();
      out.push(`<h4>${inline(m[1])}</h4>`);
    } else if ((m = line.match(/^\s*(?:[-*・]|\d+[.)])\s+(.*)$/))) {
      const tag = /^\s*\d/.test(line) ? "ol" : "ul";
      if (list !== tag) { closeList(); out.push(`<${tag}>`); list = tag; }
      out.push(`<li>${inline(m[1])}</li>`);
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList();
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  closeList();
  return out.join("");
}
