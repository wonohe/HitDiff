"""音声ファイルの取り込み（YouTube・ローカル）とトリミング処理"""

from __future__ import annotations

import json
import shutil
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any

import yt_dlp

from .db import AUDIO_DIR, SOURCE_DIR, TMP_DIR

AUDIO_EXTS = {".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".webm", ".aif", ".aiff"}


def _find_tmp(tmp_id: str) -> Path:
    if not tmp_id.isalnum():
        raise FileNotFoundError(tmp_id)
    for p in TMP_DIR.glob(f"{tmp_id}.*"):
        if p.suffix != ".json":
            return p
    raise FileNotFoundError(tmp_id)


def tmp_meta(tmp_id: str) -> dict[str, Any]:
    p = TMP_DIR / f"{tmp_id}.json"
    return json.loads(p.read_text()) if p.exists() else {}


def tmp_path(tmp_id: str) -> Path:
    return _find_tmp(tmp_id)


def save_upload_to_tmp(filename: str, fileobj) -> dict[str, Any]:
    ext = Path(filename).suffix.lower()
    if ext not in AUDIO_EXTS:
        raise ValueError(f"対応していないファイル形式です: {ext}")
    tmp_id = uuid.uuid4().hex
    dest = TMP_DIR / f"{tmp_id}{ext}"
    with dest.open("wb") as f:
        shutil.copyfileobj(fileobj, f)
    meta = {"source_type": "file", "title": Path(filename).stem, "filename": filename}
    (TMP_DIR / f"{tmp_id}.json").write_text(json.dumps(meta, ensure_ascii=False))
    return {"tmp_id": tmp_id, **meta}


def download_youtube(url: str) -> dict[str, Any]:
    tmp_id = uuid.uuid4().hex
    opts = {
        # Safari でも再生できるよう m4a を優先する
        "format": "bestaudio[ext=m4a]/bestaudio/best",
        "outtmpl": str(TMP_DIR / f"{tmp_id}.%(ext)s"),
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "max_filesize": 300 * 1024 * 1024,
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
    _find_tmp(tmp_id)  # ダウンロードできたか確認する
    meta = {
        "source_type": "youtube",
        "source_url": info.get("webpage_url") or url,
        "title": info.get("title"),
        "channel": info.get("channel") or info.get("uploader"),
        "thumbnail": info.get("thumbnail"),
        "description": (info.get("description") or "")[:2000],
        "duration": info.get("duration"),
    }
    (TMP_DIR / f"{tmp_id}.json").write_text(json.dumps(meta, ensure_ascii=False))
    return {"tmp_id": tmp_id, **meta}


def probe(path: Path) -> dict[str, Any]:
    out = subprocess.run(
        [
            "ffprobe", "-v", "error", "-select_streams", "a:0",
            "-show_entries", "stream=sample_rate,channels:format=duration",
            "-of", "json", str(path),
        ],
        capture_output=True, text=True, check=True,
    )
    data = json.loads(out.stdout)
    stream = (data.get("streams") or [{}])[0]
    return {
        "duration": float(data.get("format", {}).get("duration") or 0),
        "sample_rate": int(stream.get("sample_rate") or 0),
        "channels": int(stream.get("channels") or 0),
    }


def trim_file(src: Path, start: float | None, end: float | None) -> dict[str, Any]:
    """音声ファイルから指定区間を切り出し、WAV としてライブラリに保存する"""
    if not src.is_file():
        raise FileNotFoundError(src)
    name = f"{uuid.uuid4().hex}.wav"
    dest = AUDIO_DIR / name
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(src)]
    if start is not None and start > 0:
        cmd += ["-ss", f"{start:.4f}"]
    if end is not None and (start is None or end > start):
        cmd += ["-to", f"{end:.4f}"]
    # 比較の公平性のため加工はせず、24bit PCM で保存する
    cmd += ["-vn", "-c:a", "pcm_s24le", str(dest)]
    subprocess.run(cmd, check=True, capture_output=True)
    return {"file_path": name, **probe(dest)}


def trim_to_library(tmp_id: str, start: float | None, end: float | None) -> dict[str, Any]:
    return trim_file(_find_tmp(tmp_id), start, end)


def keep_source(tmp_id: str) -> str:
    """後から切り出し直せるよう、取り込んだ元の音声を保存先へ移す"""
    src = _find_tmp(tmp_id)
    name = f"{uuid.uuid4().hex}{src.suffix}"
    shutil.move(str(src), SOURCE_DIR / name)
    cleanup_tmp(tmp_id)
    return name


def download_source(url: str) -> str:
    """保存済みサウンドの元の YouTube 音声を取得し直す"""
    return keep_source(download_youtube(url)["tmp_id"])


def cleanup_stale_tmp(max_age_sec: float = 24 * 3600) -> None:
    """保存されずに残った一時ファイル（画面を閉じた場合など）を削除する"""
    now = time.time()
    for p in TMP_DIR.glob("*"):
        if p.is_file() and now - p.stat().st_mtime > max_age_sec:
            p.unlink(missing_ok=True)


def cleanup_tmp(tmp_id: str) -> None:
    if not tmp_id.isalnum():
        return
    for p in TMP_DIR.glob(f"{tmp_id}.*"):
        p.unlink(missing_ok=True)
