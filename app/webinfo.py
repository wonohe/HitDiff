"""Web から機材情報（タイトル・説明・画像）を取得する処理"""

from __future__ import annotations

import mimetypes
import os
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlencode, urljoin, urlparse

import httpx
from bs4 import BeautifulSoup

UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/130.0 Safari/537.36"
)
HEADERS = {"User-Agent": UA, "Accept-Language": "ja,en;q=0.8"}
TIMEOUT = httpx.Timeout(10.0)


def _search_duckduckgo(client: httpx.Client, query: str) -> list[dict[str, str]]:
    res = client.post("https://html.duckduckgo.com/html/", data={"q": query})
    res.raise_for_status()
    soup = BeautifulSoup(res.text, "html.parser")
    results = []
    for item in soup.select(".result"):
        a = item.select_one("a.result__a")
        if not a or not a.get("href"):
            continue
        href = a["href"]
        if href.startswith("//"):
            href = "https:" + href
        parsed = urlparse(href)
        if "duckduckgo.com" in parsed.netloc and parsed.path.startswith("/l/"):
            href = unquote(parse_qs(parsed.query).get("uddg", [href])[0])
        if "duckduckgo.com/y.js" in href:  # 広告
            continue
        snippet = item.select_one(".result__snippet")
        results.append(
            {
                "title": a.get_text(strip=True),
                "url": href,
                "snippet": snippet.get_text(" ", strip=True) if snippet else "",
            }
        )
    return results


def _search_brave(client: httpx.Client, query: str, api_key: str) -> list[dict[str, str]]:
    res = client.get(
        "https://api.search.brave.com/res/v1/web/search",
        params={"q": query, "count": 10},
        headers={"X-Subscription-Token": api_key, "Accept": "application/json"},
    )
    res.raise_for_status()
    return [
        {
            "title": r.get("title", ""),
            "url": r.get("url", ""),
            "snippet": BeautifulSoup(r.get("description", ""), "html.parser").get_text(" ", strip=True),
        }
        for r in res.json().get("web", {}).get("results", [])
    ]


def search(query: str, limit: int = 8) -> dict[str, Any]:
    """機材名で Web 検索し、候補ページの一覧を返す。

    BRAVE_SEARCH_API_KEY が設定されていれば Brave Search API を使う。
    未設定の場合は DuckDuckGo を試し、結果が得られなければブラウザで開く検索 URL だけを返す。
    """
    search_url = "https://www.google.com/search?" + urlencode({"q": query})
    api_key = os.environ.get("BRAVE_SEARCH_API_KEY")
    with httpx.Client(headers=HEADERS, timeout=TIMEOUT, follow_redirects=True) as client:
        try:
            if api_key:
                results, engine = _search_brave(client, query, api_key), "brave"
            else:
                results, engine = _search_duckduckgo(client, query), "duckduckgo"
        except httpx.HTTPError:
            results, engine = [], None
    return {"results": results[:limit], "engine": engine if results else None, "search_url": search_url}


def _meta(soup: BeautifulSoup, *keys: str) -> str | None:
    for key in keys:
        tag = soup.find("meta", attrs={"property": key}) or soup.find("meta", attrs={"name": key})
        if tag and tag.get("content"):
            return tag["content"].strip()
    return None


def fetch_page_info(url: str) -> dict[str, str | None]:
    """ページの OGP / meta 情報からタイトル・説明・画像を取り出す"""
    with httpx.Client(headers=HEADERS, timeout=TIMEOUT, follow_redirects=True) as client:
        res = client.get(url)
        res.raise_for_status()
    soup = BeautifulSoup(res.text, "html.parser")
    title = _meta(soup, "og:title", "twitter:title") or (
        soup.title.get_text(strip=True) if soup.title else None
    )
    description = _meta(soup, "og:description", "description", "twitter:description")
    if not description:
        # meta 情報がない場合は本文の最初の段落を使う
        for p in soup.find_all("p"):
            text = p.get_text(" ", strip=True)
            if len(text) >= 40:
                description = text[:600]
                break
    image = _meta(soup, "og:image", "og:image:url", "twitter:image")
    if not image:
        # OGP 画像がない場合はページ内の大きそうな画像を探す
        for img in soup.find_all("img"):
            src = img.get("src") or img.get("data-src")
            if src and not src.startswith("data:") and not src.endswith(".svg"):
                image = src
                break
    if image:
        image = urljoin(str(res.url), image)
    return {
        "title": title,
        "description": description,
        "image": image,
        "site_name": _meta(soup, "og:site_name"),
        "url": str(res.url),
    }


def download_image(url: str, dest_dir: Path) -> str:
    """画像を保存し、保存したファイル名を返す"""
    with httpx.Client(headers=HEADERS, timeout=TIMEOUT, follow_redirects=True) as client:
        res = client.get(url)
        res.raise_for_status()
    ctype = res.headers.get("content-type", "").split(";")[0].strip()
    if not ctype.startswith("image/"):
        raise ValueError(f"画像ではありません: {ctype}")
    ext = mimetypes.guess_extension(ctype) or Path(urlparse(url).path).suffix or ".jpg"
    if ext == ".jpe":
        ext = ".jpg"
    name = f"{uuid.uuid4().hex}{ext}"
    (dest_dir / name).write_bytes(res.content)
    return name
