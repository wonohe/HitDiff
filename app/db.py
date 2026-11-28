"""SQLite によるサウンド・タグの保存処理"""

from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
AUDIO_DIR = DATA_DIR / "audio"
IMAGE_DIR = DATA_DIR / "images"
TMP_DIR = DATA_DIR / "tmp"
SOURCE_DIR = DATA_DIR / "sources"
DB_PATH = DATA_DIR / "drum_sounds.db"

SOUND_FIELDS = [
    "name",
    "category",
    "maker",
    "model",
    "size",
    "memo",
    "description",
    "info_url",
    "image_path",
    "source_type",
    "source_url",
    "source_start",
    "source_end",
    "file_path",
    "source_file",
    "duration",
    "sample_rate",
    "channels",
]

SCHEMA = """
CREATE TABLE IF NOT EXISTS sounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT,
    maker TEXT,
    model TEXT,
    size TEXT,
    memo TEXT,
    description TEXT,
    info_url TEXT,
    image_path TEXT,
    source_type TEXT NOT NULL,
    source_url TEXT,
    source_start REAL,
    source_end REAL,
    file_path TEXT NOT NULL,
    source_file TEXT,
    duration REAL,
    sample_rate INTEGER,
    channels INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS sound_tags (
    sound_id INTEGER NOT NULL REFERENCES sounds(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (sound_id, tag_id)
);
"""


def init_db() -> None:
    for d in (AUDIO_DIR, IMAGE_DIR, TMP_DIR, SOURCE_DIR):
        d.mkdir(parents=True, exist_ok=True)
    with connect() as conn:
        conn.executescript(SCHEMA)
        # 既存の DB に、後から追加した列を足す
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(sounds)")}
        if "source_file" not in cols:
            conn.execute("ALTER TABLE sounds ADD COLUMN source_file TEXT")


@contextmanager
def connect() -> Iterator[sqlite3.Connection]:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def _tags_of(conn: sqlite3.Connection, sound_id: int) -> list[str]:
    rows = conn.execute(
        "SELECT t.name FROM tags t JOIN sound_tags st ON st.tag_id = t.id "
        "WHERE st.sound_id = ? ORDER BY t.name",
        (sound_id,),
    ).fetchall()
    return [r["name"] for r in rows]


def _to_dict(conn: sqlite3.Connection, row: sqlite3.Row) -> dict[str, Any]:
    d = dict(row)
    d["tags"] = _tags_of(conn, d["id"])
    # 切り出し直すとファイル名が変わるため、URL にファイル名を含めて古い解析結果を使わないようにする
    d["audio_url"] = f"/api/sounds/{d['id']}/audio?v={Path(d['file_path']).stem[:8]}"
    d["source_audio_url"] = f"/api/sounds/{d['id']}/source" if d.get("source_file") else None
    d["image_url"] = f"/media/images/{d['image_path']}" if d.get("image_path") else None
    return d


def set_tags(conn: sqlite3.Connection, sound_id: int, tags: list[str]) -> None:
    conn.execute("DELETE FROM sound_tags WHERE sound_id = ?", (sound_id,))
    for name in {t.strip() for t in tags if t and t.strip()}:
        conn.execute("INSERT OR IGNORE INTO tags(name) VALUES (?)", (name,))
        tag_id = conn.execute("SELECT id FROM tags WHERE name = ?", (name,)).fetchone()["id"]
        conn.execute(
            "INSERT OR IGNORE INTO sound_tags(sound_id, tag_id) VALUES (?, ?)", (sound_id, tag_id)
        )
    # どのサウンドにも付いていないタグは削除する
    conn.execute("DELETE FROM tags WHERE id NOT IN (SELECT DISTINCT tag_id FROM sound_tags)")


def create_sound(data: dict[str, Any], tags: list[str]) -> dict[str, Any]:
    cols = [f for f in SOUND_FIELDS if f in data]
    with connect() as conn:
        cur = conn.execute(
            f"INSERT INTO sounds ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
            [data[c] for c in cols],
        )
        sound_id = cur.lastrowid
        set_tags(conn, sound_id, tags)
        row = conn.execute("SELECT * FROM sounds WHERE id = ?", (sound_id,)).fetchone()
        return _to_dict(conn, row)


def update_sound(sound_id: int, data: dict[str, Any], tags: list[str] | None) -> dict[str, Any] | None:
    cols = [f for f in SOUND_FIELDS if f in data]
    with connect() as conn:
        if not conn.execute("SELECT 1 FROM sounds WHERE id = ?", (sound_id,)).fetchone():
            return None
        if cols:
            conn.execute(
                f"UPDATE sounds SET {', '.join(f'{c} = ?' for c in cols)}, "
                "updated_at = datetime('now', 'localtime') WHERE id = ?",
                [data[c] for c in cols] + [sound_id],
            )
        if tags is not None:
            set_tags(conn, sound_id, tags)
        row = conn.execute("SELECT * FROM sounds WHERE id = ?", (sound_id,)).fetchone()
        return _to_dict(conn, row)


def get_sound(sound_id: int) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM sounds WHERE id = ?", (sound_id,)).fetchone()
        return _to_dict(conn, row) if row else None


def list_sounds(q: str | None, tag: str | None, category: str | None) -> list[dict[str, Any]]:
    sql = "SELECT s.* FROM sounds s WHERE 1=1"
    params: list[Any] = []
    if q:
        sql += (
            " AND (s.name LIKE ? OR s.maker LIKE ? OR s.model LIKE ? OR s.memo LIKE ?"
            " OR s.description LIKE ?)"
        )
        params += [f"%{q}%"] * 5
    if category:
        sql += " AND s.category = ?"
        params.append(category)
    if tag:
        sql += (
            " AND s.id IN (SELECT st.sound_id FROM sound_tags st JOIN tags t ON t.id = st.tag_id"
            " WHERE t.name = ?)"
        )
        params.append(tag)
    sql += " ORDER BY s.created_at DESC, s.id DESC"
    with connect() as conn:
        return [_to_dict(conn, r) for r in conn.execute(sql, params).fetchall()]


def delete_sound(sound_id: int) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM sounds WHERE id = ?", (sound_id,)).fetchone()
        if not row:
            return None
        d = dict(row)
        conn.execute("DELETE FROM sounds WHERE id = ?", (sound_id,))
        conn.execute("DELETE FROM tags WHERE id NOT IN (SELECT DISTINCT tag_id FROM sound_tags)")
        return d


def list_tags() -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT t.name, COUNT(st.sound_id) AS count FROM tags t "
            "LEFT JOIN sound_tags st ON st.tag_id = t.id GROUP BY t.id ORDER BY t.name"
        ).fetchall()
        return [dict(r) for r in rows]
