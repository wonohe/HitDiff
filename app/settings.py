"""アプリの設定（LLM 分析の設定など）を data/settings.json に保存する"""

from __future__ import annotations

import json
import os
from typing import Any

from .db import DATA_DIR

SETTINGS_PATH = DATA_DIR / "settings.json"

CLAUDE_MODELS = {
    "claude-opus-5-5": "Claude Opus 5.5（高精度）",
    "claude-sonnet-5-5": "Claude Sonnet 5.5（バランス）",
    "claude-haiku-5-5": "Claude Haiku 5.5（高速・低コスト）",
}
DEFAULTS: dict[str, Any] = {"llm_provider": "chrome", "claude_model": "claude-opus-5-5", "claude_api_key": ""}


def load() -> dict[str, Any]:
    data = dict(DEFAULTS)
    if SETTINGS_PATH.exists():
        try:
            data.update(json.loads(SETTINGS_PATH.read_text()))
        except json.JSONDecodeError:
            pass
    return data


def save(changes: dict[str, Any]) -> dict[str, Any]:
    data = load()
    data.update(changes)
    SETTINGS_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2))
    # API キーを含むため、所有者だけが読めるようにする
    SETTINGS_PATH.chmod(0o600)
    return data


def claude_api_key() -> str | None:
    """画面で設定したキーを優先し、なければ環境変数 ANTHROPIC_API_KEY を使う"""
    return load().get("claude_api_key") or os.environ.get("ANTHROPIC_API_KEY") or None


def public() -> dict[str, Any]:
    """画面に返す設定。API キーそのものは返さない"""
    data = load()
    saved = data.get("claude_api_key") or ""
    env = os.environ.get("ANTHROPIC_API_KEY") or ""
    key = saved or env
    return {
        "llm_provider": data["llm_provider"],
        "claude_model": data["claude_model"],
        "claude_models": CLAUDE_MODELS,
        "claude_key_source": "settings" if saved else "env" if env else None,
        "claude_key_hint": f"…{key[-4:]}" if key else None,
    }
