"""Drum sounds app — FastAPI エントリーポイント"""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any

import httpx
import yt_dlp
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import anthropic

from . import audio, db, settings, webinfo

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"

app = FastAPI(title="Drum sounds app")
db.init_db()


@app.middleware("http")
async def no_cache_static(request, call_next):
    # 更新後に古い JS / CSS が使われないよう、静的ファイルは毎回再検証させる
    response = await call_next(request)
    if not request.url.path.startswith(("/api/", "/media/")):
        response.headers["Cache-Control"] = "no-cache"
    return response
audio.cleanup_stale_tmp()


# ---------- 取り込み（一時ファイル） ----------

class YoutubeRequest(BaseModel):
    url: str


@app.post("/api/import/youtube")
async def import_youtube(req: YoutubeRequest) -> dict[str, Any]:
    try:
        return await run_in_threadpool(audio.download_youtube, req.url)
    except yt_dlp.utils.DownloadError as e:
        raise HTTPException(400, f"YouTube から音声を取得できませんでした: {e}") from e


@app.post("/api/import/file")
async def import_file(file: UploadFile = File(...)) -> dict[str, Any]:
    try:
        return await run_in_threadpool(audio.save_upload_to_tmp, file.filename or "", file.file)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


@app.get("/api/import/{tmp_id}/audio")
def import_audio(tmp_id: str) -> FileResponse:
    try:
        return FileResponse(audio.tmp_path(tmp_id))
    except FileNotFoundError as e:
        raise HTTPException(404, "一時ファイルが見つかりません") from e


@app.delete("/api/import/{tmp_id}")
def discard_import(tmp_id: str) -> dict[str, bool]:
    audio.cleanup_tmp(tmp_id)
    return {"ok": True}


# ---------- サウンド ----------

class SoundInfo(BaseModel):
    name: str | None = None
    category: str | None = None
    maker: str | None = None
    model: str | None = None
    size: str | None = None
    memo: str | None = None
    description: str | None = None
    info_url: str | None = None
    tags: list[str] | None = None
    # 画像 URL を渡すと、保存時にダウンロードしてローカルに保持する
    image_source_url: str | None = None
    remove_image: bool = False


class CreateSoundRequest(SoundInfo):
    tmp_id: str
    start: float | None = Field(default=None, ge=0)
    end: float | None = Field(default=None, ge=0)


def _image_from_url(url: str | None) -> str | None:
    if not url:
        return None
    try:
        return webinfo.download_image(url, db.IMAGE_DIR)
    except (httpx.HTTPError, ValueError):
        return None


@app.post("/api/sounds")
async def create_sound(req: CreateSoundRequest) -> dict[str, Any]:
    meta = audio.tmp_meta(req.tmp_id)
    try:
        trimmed = await run_in_threadpool(audio.trim_to_library, req.tmp_id, req.start, req.end)
    except FileNotFoundError as e:
        raise HTTPException(404, "一時ファイルが見つかりません。取り込み直してください") from e
    except subprocess.CalledProcessError as e:
        raise HTTPException(500, f"音声の切り出しに失敗しました: {e.stderr}") from e

    image_path = await run_in_threadpool(_image_from_url, req.image_source_url)
    data = req.model_dump(exclude={"tmp_id", "start", "end", "tags", "image_source_url", "remove_image"})
    data.update(trimmed)
    data["name"] = (req.name or meta.get("title") or "無題のサウンド").strip()
    data["image_path"] = image_path
    data["source_type"] = meta.get("source_type", "file")
    data["source_url"] = meta.get("source_url")
    data["source_start"] = req.start
    data["source_end"] = req.end
    data["source_file"] = audio.keep_source(req.tmp_id)
    return db.create_sound(data, req.tags or [])


@app.get("/api/sounds")
def list_sounds(q: str | None = None, tag: str | None = None, category: str | None = None):
    return db.list_sounds(q, tag, category)


@app.get("/api/sounds/{sound_id}")
def get_sound(sound_id: int) -> dict[str, Any]:
    sound = db.get_sound(sound_id)
    if not sound:
        raise HTTPException(404, "サウンドが見つかりません")
    return sound


@app.patch("/api/sounds/{sound_id}")
async def update_sound(sound_id: int, req: SoundInfo) -> dict[str, Any]:
    current = db.get_sound(sound_id)
    if not current:
        raise HTTPException(404, "サウンドが見つかりません")
    data = req.model_dump(exclude_unset=True, exclude={"tags", "image_source_url", "remove_image"})
    old_image = current.get("image_path")
    if req.image_source_url:
        new_image = await run_in_threadpool(_image_from_url, req.image_source_url)
        if new_image:
            data["image_path"] = new_image
    elif req.remove_image:
        data["image_path"] = None
    sound = db.update_sound(sound_id, data, req.tags)
    if old_image and "image_path" in data and data["image_path"] != old_image:
        (db.IMAGE_DIR / old_image).unlink(missing_ok=True)
    return sound


@app.delete("/api/sounds/{sound_id}")
def delete_sound(sound_id: int) -> dict[str, bool]:
    sound = db.delete_sound(sound_id)
    if not sound:
        raise HTTPException(404, "サウンドが見つかりません")
    (db.AUDIO_DIR / sound["file_path"]).unlink(missing_ok=True)
    if sound.get("source_file"):
        (db.SOURCE_DIR / sound["source_file"]).unlink(missing_ok=True)
    if sound.get("image_path"):
        (db.IMAGE_DIR / sound["image_path"]).unlink(missing_ok=True)
    return {"ok": True}


@app.get("/api/sounds/{sound_id}/audio")
def sound_audio(sound_id: int) -> FileResponse:
    sound = db.get_sound(sound_id)
    if not sound:
        raise HTTPException(404, "サウンドが見つかりません")
    return FileResponse(db.AUDIO_DIR / sound["file_path"], media_type="audio/wav")


@app.get("/api/sounds/{sound_id}/source")
def sound_source(sound_id: int) -> FileResponse:
    sound = db.get_sound(sound_id)
    if not sound or not sound.get("source_file"):
        raise HTTPException(404, "元の音声がありません")
    return FileResponse(db.SOURCE_DIR / sound["source_file"])


@app.post("/api/sounds/{sound_id}/source")
async def fetch_sound_source(sound_id: int) -> dict[str, Any]:
    """元の音声を残していないサウンド（YouTube から取り込んだもの）の元の音声を取得し直す"""
    sound = db.get_sound(sound_id)
    if not sound:
        raise HTTPException(404, "サウンドが見つかりません")
    if sound.get("source_file"):
        return sound
    if sound["source_type"] != "youtube" or not sound.get("source_url"):
        raise HTTPException(400, "ローカルファイルから取り込んだサウンドは、元の音声を取得し直せません")
    try:
        name = await run_in_threadpool(audio.download_source, sound["source_url"])
    except yt_dlp.utils.DownloadError as e:
        raise HTTPException(400, f"YouTube から音声を取得できませんでした: {e}") from e
    return db.update_sound(sound_id, {"source_file": name}, None)


class TrimRequest(BaseModel):
    # base が "source" なら元の音声の時刻、"saved" なら保存済みの音声の時刻で指定する
    base: str = Field(pattern="^(source|saved)$")
    start: float = Field(ge=0)
    end: float = Field(gt=0)


@app.post("/api/sounds/{sound_id}/trim")
async def retrim_sound(sound_id: int, req: TrimRequest) -> dict[str, Any]:
    """保存済みサウンドの区間を切り出し直す"""
    sound = db.get_sound(sound_id)
    if not sound:
        raise HTTPException(404, "サウンドが見つかりません")
    if req.end <= req.start:
        raise HTTPException(400, "終了位置は開始位置より後にしてください")
    if req.base == "source":
        if not sound.get("source_file"):
            raise HTTPException(400, "元の音声がありません")
        src = db.SOURCE_DIR / sound["source_file"]
        start, end = req.start, req.end
    else:
        src = db.AUDIO_DIR / sound["file_path"]
        offset = sound.get("source_start") or 0
        start, end = offset + req.start, offset + req.end
    try:
        trimmed = await run_in_threadpool(audio.trim_file, src, req.start, req.end)
    except FileNotFoundError as e:
        raise HTTPException(404, "音声ファイルが見つかりません") from e
    except subprocess.CalledProcessError as e:
        raise HTTPException(500, f"音声の切り出しに失敗しました: {e.stderr}") from e
    updated = db.update_sound(sound_id, {**trimmed, "source_start": start, "source_end": end}, None)
    (db.AUDIO_DIR / sound["file_path"]).unlink(missing_ok=True)
    return updated


@app.get("/api/tags")
def list_tags():
    return db.list_tags()


# ---------- Web 情報取得 ----------

@app.get("/api/info/search")
async def info_search(q: str):
    if not q.strip():
        raise HTTPException(400, "検索語を入力してください")
    return await run_in_threadpool(webinfo.search, q)


@app.get("/api/info/page")
async def info_page(url: str):
    try:
        return await run_in_threadpool(webinfo.fetch_page_info, url)
    except httpx.HTTPError as e:
        raise HTTPException(400, f"ページを取得できませんでした: {e}") from e


# ---------- 設定・LLM 分析 ----------

class SettingsUpdate(BaseModel):
    llm_provider: str | None = Field(default=None, pattern="^(chrome|claude)$")
    claude_model: str | None = None
    # 空文字を送ると、保存したキーを削除する
    claude_api_key: str | None = None


@app.get("/api/settings")
def get_settings() -> dict[str, Any]:
    return settings.public()


@app.put("/api/settings")
def put_settings(req: SettingsUpdate) -> dict[str, Any]:
    changes = req.model_dump(exclude_unset=True)
    if "claude_model" in changes and changes["claude_model"] not in settings.CLAUDE_MODELS:
        raise HTTPException(400, "対応していないモデルです")
    if "claude_api_key" in changes:
        changes["claude_api_key"] = (changes["claude_api_key"] or "").strip()
    settings.save(changes)
    return settings.public()


class AnalyzeRequest(BaseModel):
    system: str
    prompt: str


@app.post("/api/llm/claude")
async def analyze_with_claude(req: AnalyzeRequest) -> StreamingResponse:
    """比較結果の分析を Claude に依頼し、生成された文章を順に返す"""
    conf = settings.load()
    model = conf["claude_model"]
    key = settings.claude_api_key()
    # キーが未設定でも、`ant auth login` のプロフィールなどがあれば SDK が使う
    client = anthropic.AsyncAnthropic(api_key=key) if key else anthropic.AsyncAnthropic()
    params: dict[str, Any] = {
        "model": model,
        "max_tokens": 16000,
        "system": req.system,
        "messages": [{"role": "user", "content": req.prompt}],
        "output_config": {"effort": "medium"},
    }
    if model != "claude-haiku-5-5":
        # 安全のための判定で断られた場合に、別のモデルで続ける
        params["betas"] = ["server-side-fallback-2026-07-01"]
        params["fallbacks"] = "default"

    async def generate():
        try:
            async with client.beta.messages.stream(**params) as stream:
                async for text in stream.text_stream:
                    yield text
                final = await stream.get_final_message()
            if final.stop_reason == "refusal":
                yield "\n\n[分析を完了できませんでした（Claude が回答を控えました）]"
            elif final.stop_reason == "max_tokens":
                yield "\n\n[出力が長すぎるため途中で終了しました]"
        except anthropic.AuthenticationError:
            yield "[エラー] Claude API キーが無効か、設定されていません。設定画面でキーを確認してください。"
        except anthropic.PermissionDeniedError:
            yield "[エラー] この API キーでは選んだモデルを使えません。"
        except anthropic.RateLimitError:
            yield "[エラー] Claude API の利用上限に達しました。しばらく待ってから試してください。"
        except anthropic.APIStatusError as e:
            yield f"[エラー] Claude API がエラーを返しました（{e.status_code}）: {e.message}"
        except anthropic.APIConnectionError:
            yield "[エラー] Claude API に接続できませんでした。ネットワークを確認してください。"
        except TypeError:
            # 認証情報がまったく見つからない場合
            yield "[エラー] Claude API キーが設定されていません。設定画面でキーを入力してください。"

    return StreamingResponse(generate(), media_type="text/plain; charset=utf-8")


app.mount("/media/images", StaticFiles(directory=db.IMAGE_DIR), name="images")
app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
