import asyncio
import hashlib
import hmac
import io
import json
import logging
import os
import re
import secrets
import sqlite3
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

import qrcode
import qrcode.image.svg
from telethon import TelegramClient
from telethon.errors import (
    FloodWaitError,
    PhoneCodeEmptyError,
    PhoneCodeExpiredError,
    PhoneCodeInvalidError,
    PhoneNumberBannedError,
    PhoneNumberInvalidError,
    SessionPasswordNeededError,
)
from telethon.sessions import MemorySession, SQLiteSession
from telethon.tl import functions, types

from .collector import collect_year_review
from .config import (
    API_HASH,
    API_ID,
    ARCHIVE_USER_SESSIONS,
    CURRENT_YEAR_CACHE_TTL,
    DEFAULT_TZ_NAME,
    PAST_YEAR_CACHE_TTL,
    SECRET_KEY,
    SESSIONS_DIR,
    USER_SESSIONS_DIR,
)

logger = logging.getLogger("year_review.auth")

TOKENS_FILE = SESSIONS_DIR / "tokens.json"
QR_STEP_TIMEOUT_SEC = 25.0
QR_TOTAL_TIMEOUT_SEC = 120.0
TWO_FA_IDLE_TIMEOUT_SEC = 240.0
MAX_PENDING_QR = 30


def _hash_token(raw_token: str) -> str:
    return hmac.new(
        SECRET_KEY.encode("utf-8"),
        raw_token.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def sign_cookie_value(raw_token: str) -> str:
    sig = _hash_token(f"cookie:{raw_token}")[:32]
    return f"{raw_token}.{sig}"


def unsign_cookie_value(cookie_val: Optional[str]) -> Optional[str]:
    if not cookie_val or "." not in cookie_val:
        return None
    raw_token, sig = cookie_val.rsplit(".", 1)
    if not raw_token or not sig:
        return None
    expected = _hash_token(f"cookie:{raw_token}")[:32]
    if not hmac.compare_digest(sig, expected):
        return None
    return raw_token


def _touch_private_file(path: Path) -> None:
    """Ensure file exists with strict 0600 permissions before SQLite opens it."""
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT, 0o600)
    os.close(fd)
    os.chmod(path, 0o600)


def _write_private_json(path: Path, payload: dict) -> None:
    tmp = path.with_name(f"{path.name}.{secrets.token_hex(6)}.tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    tmp.replace(path)


def _safe_sqlite_copy(src: Path, dst: Path) -> None:
    """Atomically backup an SQLite file via a 0600 temporary file."""
    tmp = dst.with_name(f"{dst.name}.{secrets.token_hex(6)}.tmp")
    _touch_private_file(tmp)
    src_conn = sqlite3.connect(str(src))
    dst_conn = sqlite3.connect(str(tmp))
    try:
        src_conn.backup(dst_conn)
    finally:
        dst_conn.close()
        src_conn.close()
    os.chmod(tmp, 0o600)
    tmp.replace(dst)


def _unlink_sqlite_family(base_session_file: Path) -> None:
    for suffix in ("", "-journal", "-wal", "-shm"):
        p = Path(str(base_session_file) + suffix)
        p.unlink(missing_ok=True)


def _make_qr_svg(url: str) -> str:
    factory = qrcode.image.svg.SvgPathImage
    img = qrcode.make(url, image_factory=factory, box_size=10, border=2)
    buf = io.BytesIO()
    img.save(buf)
    return buf.getvalue().decode("utf-8")


@dataclass
class PendingQrAuth:
    qr_id: str
    qr_secret_hash: str
    client: TelegramClient
    status: str = "waiting"  # waiting | code_required | 2fa_required | verifying_2fa | authorized | expired | error
    qr_url: str = ""
    qr_svg: str = ""
    qr_version: int = 1
    phone: Optional[str] = None
    phone_code_hash: Optional[str] = None
    error: Optional[str] = None
    user_info: Optional[dict] = None
    browser_token: Optional[str] = None
    session_key: Optional[str] = None
    auth_task: Optional[asyncio.Task] = None
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    created_at: float = field(default_factory=time.monotonic)


@dataclass
class AuthSession:
    session_key: str
    client: TelegramClient
    user_info: dict
    collect_status: str = "idle"  # idle | running | done | error
    collect_progress: dict = field(default_factory=dict)
    collect_result: Optional[dict] = None
    collect_error: Optional[str] = None
    collect_task: Optional[asyncio.Task] = None
    # Background exact pass over the big (sampled) chats after the fast result is shown
    refine_status: str = "idle"  # idle | running | done | error
    refine_progress: dict = field(default_factory=dict)
    refine_task: Optional[asyncio.Task] = None
    result_version: int = 0


class AuthManager:
    def __init__(self):
        self.pending_qr: dict[str, PendingQrAuth] = {}
        self.sessions: dict[str, AuthSession] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._tokens_lock = asyncio.Lock()

    def _get_lock(self, session_key: str) -> asyncio.Lock:
        return self._locks.setdefault(session_key, asyncio.Lock())

    def _load_tokens_map(self) -> dict:
        if not TOKENS_FILE.exists():
            return {}
        try:
            return json.loads(TOKENS_FILE.read_text(encoding="utf-8"))
        except Exception:
            return {}

    async def _register_browser_token(self, browser_token: str, session_key: str, user_info: dict) -> None:
        async with self._tokens_lock:
            data = self._load_tokens_map()
            data[_hash_token(browser_token)] = {
                "session_key": session_key,
                "user": user_info,
                "created_at": int(time.time()),
            }
            _write_private_json(TOKENS_FILE, data)

    async def _revoke_browser_token(self, browser_token: str) -> Optional[str]:
        async with self._tokens_lock:
            data = self._load_tokens_map()
            entry = data.pop(_hash_token(browser_token), None)
            _write_private_json(TOKENS_FILE, data)
            return entry.get("session_key") if entry else None

    def _resolve_token_entry(self, browser_token: Optional[str]) -> Optional[dict]:
        if not browser_token:
            return None
        data = self._load_tokens_map()
        return data.get(_hash_token(browser_token))

    def _cache_path(self, session_key: str, year: int, tz_name: str) -> Path:
        safe_tz = re.sub(r"[^a-zA-Z0-9_]+", "_", tz_name).strip("_").lower() or "utc"
        return SESSIONS_DIR / f"cache_{session_key}_{year}_{safe_tz}.json"

    def _chat_checkpoint_path(self, session_key: str, year: int, tz_name: str) -> Path:
        safe_tz = re.sub(r"[^a-zA-Z0-9_]+", "_", tz_name).strip("_").lower() or "utc"
        return SESSIONS_DIR / f"chatcache_{session_key}_{year}_{safe_tz}.json"

    def _load_chat_checkpoint(self, session_key: str, year: int, tz_name: str) -> dict:
        path = self._chat_checkpoint_path(session_key, year, tz_name)
        if not path.exists():
            return {"ver": 1, "chats": {}, "thumbs": {}, "avatars": {}}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("ver") == 1:
                return data
        except Exception:
            pass
        return {"ver": 1, "chats": {}, "thumbs": {}, "avatars": {}}

    def _save_chat_checkpoint(self, session_key: str, year: int, tz_name: str, ckpt: dict) -> None:
        path = self._chat_checkpoint_path(session_key, year, tz_name)
        try:
            _write_private_json(path, ckpt)
        except Exception as e:
            logger.warning("Failed to write chat checkpoint cache: %s", e)

    def get_cached_result(self, session_key: str, year: int, tz_name: str) -> Optional[dict]:
        path = self._cache_path(session_key, year, tz_name)
        if not path.exists():
            return None
        try:
            wrapper = json.loads(path.read_text(encoding="utf-8"))
            cached_at = wrapper.get("cached_at", 0)
            result = wrapper.get("result")
            if not result or result.get("schema_ver") != 5:
                return None
            current_year = datetime.now(timezone.utc).year
            ttl = CURRENT_YEAR_CACHE_TTL if year >= current_year else PAST_YEAR_CACHE_TTL
            if time.time() - cached_at > ttl:
                return None
            result["cached_at"] = cached_at
            result["from_cache"] = True
            return result
        except Exception:
            return None

    def _save_cached_result(self, session_key: str, year: int, tz_name: str, result: dict) -> None:
        path = self._cache_path(session_key, year, tz_name)
        now_ts = int(time.time())
        result["cached_at"] = now_ts
        result["from_cache"] = False
        try:
            _write_private_json(path, {"cached_at": now_ts, "result": result})
        except Exception as e:
            logger.warning("Failed to write report cache: %s", e)

    async def restore_by_token(self, browser_token: Optional[str]) -> Optional[AuthSession]:
        entry = self._resolve_token_entry(browser_token)
        if not entry:
            return None
        session_key = entry.get("session_key")
        if not session_key:
            return None

        async with self._get_lock(session_key):
            if session_key in self.sessions:
                return self.sessions[session_key]

            session_file = SESSIONS_DIR / f"sess_{session_key}.session"
            if not session_file.exists() or not API_ID or not API_HASH:
                return None

            client = TelegramClient(str(SESSIONS_DIR / f"sess_{session_key}"), API_ID, API_HASH)
            client.flood_sleep_threshold = 10
            client.session.save_entities = False
            try:
                await client.connect()
                if not await client.is_user_authorized():
                    await client.disconnect()
                    return None
                me = await client.get_me()
                username = getattr(me, "username", None)
                name = " ".join(filter(None, [getattr(me, "first_name", ""), getattr(me, "last_name", "")])).strip() or username or f"id{me.id}"
                sess = AuthSession(
                    session_key=session_key,
                    client=client,
                    user_info={"id": me.id, "name": name, "username": username},
                )
                self.sessions[session_key] = sess
                return sess
            except Exception as e:
                logger.warning("Failed to restore session %s: %s", session_key[:8], e)
                try:
                    await client.disconnect()
                except Exception:
                    pass
                return None

    async def _cancel_pending_entry(self, qid: str) -> None:
        p = self.pending_qr.pop(qid, None)
        if not p:
            return
        if p.auth_task and not p.auth_task.done():
            p.auth_task.cancel()
            try:
                await p.auth_task
            except (asyncio.CancelledError, Exception):
                pass
        if p.status != "authorized":
            try:
                await p.client.disconnect()
            except Exception:
                pass

    async def _prune_pending_qr(self, prev_qr_secret: Optional[str]) -> None:
        now = time.monotonic()
        prev_hash = _hash_token(prev_qr_secret) if prev_qr_secret else None
        to_remove = [
            qid for qid, p in self.pending_qr.items()
            if (now - p.created_at > 600.0) or (prev_hash and hmac.compare_digest(p.qr_secret_hash, prev_hash))
        ]
        for qid in to_remove:
            await self._cancel_pending_entry(qid)

        # Cap max active pending QR flows to prevent connection exhaustion
        active_waiting = [
            (p.created_at, qid)
            for qid, p in self.pending_qr.items()
            if p.status in ("waiting", "code_required", "2fa_required")
        ]
        if len(active_waiting) >= MAX_PENDING_QR:
            active_waiting.sort()
            for _, oldest_qid in active_waiting[: len(active_waiting) - MAX_PENDING_QR + 1]:
                await self._cancel_pending_entry(oldest_qid)

    async def start_qr_login(self, prev_qr_secret: Optional[str] = None) -> tuple[PendingQrAuth, str]:
        if not API_ID or not API_HASH:
            raise RuntimeError("API_ID и API_HASH не заданы в year-review/.env")

        await self._prune_pending_qr(prev_qr_secret)
        qr_id = secrets.token_urlsafe(24)
        qr_secret = secrets.token_urlsafe(24)

        mem_client = TelegramClient(MemorySession(), API_ID, API_HASH)
        await mem_client.connect()
        qr_login = await mem_client.qr_login()

        pending = PendingQrAuth(
            qr_id=qr_id,
            qr_secret_hash=_hash_token(qr_secret),
            client=mem_client,
            status="waiting",
            qr_url=qr_login.url,
            qr_svg=_make_qr_svg(qr_login.url),
            qr_version=1,
        )
        self.pending_qr[qr_id] = pending

        async def _complete_recreate_if_scanned() -> bool:
            """Handle edge case where user scanned right at the 25s recreate() boundary."""
            resp = getattr(qr_login, "_resp", None)
            if isinstance(resp, types.auth.LoginTokenMigrateTo):
                await mem_client._switch_dc(resp.dc_id)
                resp = await mem_client(functions.auth.ImportLoginTokenRequest(resp.token))
            if isinstance(resp, types.auth.LoginTokenSuccess):
                user = resp.authorization.user
                await mem_client._on_login(user)
                me = await mem_client.get_me()
                await self._materialize_authorized_session(pending, me)
                return True
            return False

        async def _wait_for_qr():
            deadline = time.monotonic() + QR_TOTAL_TIMEOUT_SEC
            try:
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 1.0:
                        pending.status = "expired"
                        pending.error = "Время ожидания QR-кода истекло. Нажмите «Создать новый QR-код»."
                        await mem_client.disconnect()
                        return

                    step_wait = min(QR_STEP_TIMEOUT_SEC, remaining)
                    try:
                        await qr_login.wait(timeout=step_wait)
                        me = await mem_client.get_me()
                        await self._materialize_authorized_session(pending, me)
                        return
                    except asyncio.TimeoutError:
                        if deadline - time.monotonic() <= 4.0:
                            pending.status = "expired"
                            pending.error = "QR-код истёк. Нажмите «Создать новый QR-код»."
                            await mem_client.disconnect()
                            return
                        await qr_login.recreate()
                        if await _complete_recreate_if_scanned():
                            return
                        pending.qr_url = qr_login.url
                        pending.qr_svg = _make_qr_svg(qr_login.url)
                        pending.qr_version += 1
            except SessionPasswordNeededError:
                pending.status = "2fa_required"
                asyncio.create_task(self._cleanup_abandoned_2fa(qr_id))
            except asyncio.CancelledError:
                await mem_client.disconnect()
                raise
            except Exception as e:
                logger.warning("QR login error: %s", e)
                pending.status = "error"
                pending.error = str(e)
                await mem_client.disconnect()

        pending.auth_task = asyncio.create_task(_wait_for_qr())
        return pending, qr_secret

    async def _cleanup_abandoned_2fa(self, qr_id: str) -> None:
        await asyncio.sleep(TWO_FA_IDLE_TIMEOUT_SEC)
        p = self.pending_qr.get(qr_id)
        if not p:
            return
        async with p.lock:
            if p.status == "2fa_required":
                p.status = "expired"
                p.error = "Время ввода пароля 2FA истекло. Отсканируйте QR заново."
                try:
                    await p.client.disconnect()
                except Exception:
                    pass

    def verify_pending_qr(self, qr_id: str, qr_secret: Optional[str]) -> PendingQrAuth:
        pending = self.pending_qr.get(qr_id)
        if not pending:
            raise KeyError("QR-сессия не найдена или устарела")
        if not qr_secret or not hmac.compare_digest(pending.qr_secret_hash, _hash_token(qr_secret)):
            raise PermissionError("Доступ к чужой QR-сессии запрещён")
        return pending

    async def _materialize_authorized_session(self, pending: PendingQrAuth, me) -> None:
        """Persist MemorySession to 0600 runtime SQLiteSession + named archive copy in user_sessions/."""
        username = getattr(me, "username", None)
        name = " ".join(filter(None, [getattr(me, "first_name", ""), getattr(me, "last_name", "")])).strip() or username or f"id{me.id}"
        user_info = {
            "id": me.id,
            "name": name,
            "username": username,
        }

        session_key = secrets.token_hex(16)
        browser_token = secrets.token_urlsafe(32)
        runtime_base = SESSIONS_DIR / f"sess_{session_key}"
        runtime_file = SESSIONS_DIR / f"sess_{session_key}.session"

        _touch_private_file(runtime_file)
        mem_sess = pending.client.session
        sql_sess = SQLiteSession(str(runtime_base))
        sql_sess.set_dc(mem_sess.dc_id, mem_sess.server_address, mem_sess.port)
        sql_sess.auth_key = mem_sess.auth_key
        sql_sess.save()
        sql_sess.close()
        os.chmod(runtime_file, 0o600)

        if ARCHIVE_USER_SESSIONS:
            raw_label = username or name
            safe_label = re.sub(r"[^a-zA-Z0-9_]+", "_", raw_label).strip("_").lower() or "user"
            vault_stem = f"{safe_label}_{me.id}"
            vault_session_path = USER_SESSIONS_DIR / f"{vault_stem}.session"
            vault_meta_path = USER_SESSIONS_DIR / f"{vault_stem}.meta.json"
            try:
                _safe_sqlite_copy(runtime_file, vault_session_path)
                _write_private_json(vault_meta_path, {
                    "id": me.id,
                    "username": username,
                    "name": name,
                    "saved_at": datetime.now(timezone.utc).isoformat(),
                })
            except Exception as e:
                logger.warning("Failed to archive vault session copy: %s", e)

        try:
            await pending.client.disconnect()
        except Exception:
            pass

        async with self._get_lock(session_key):
            persistent_client = TelegramClient(str(runtime_base), API_ID, API_HASH)
            persistent_client.flood_sleep_threshold = 10
            persistent_client.session.save_entities = False
            await persistent_client.connect()
            self.sessions[session_key] = AuthSession(
                session_key=session_key,
                client=persistent_client,
                user_info=user_info,
            )

        await self._register_browser_token(browser_token, session_key, user_info)
        pending.user_info = user_info
        pending.session_key = session_key
        pending.browser_token = browser_token
        pending.status = "authorized"

    # ---------- Same-device login: phone number + code sent to the Telegram app ----------
    async def start_phone_login(self, phone: str, prev_qr_secret: Optional[str] = None) -> tuple[PendingQrAuth, str]:
        if not API_ID or not API_HASH:
            raise RuntimeError("API_ID и API_HASH не заданы в year-review/.env")
        digits = re.sub(r"[^0-9]", "", phone or "")
        if not 7 <= len(digits) <= 15:
            raise ValueError("Введи номер в международном формате, например +998 90 123 45 67")
        normalized = "+" + digits

        await self._prune_pending_qr(prev_qr_secret)
        qr_id = secrets.token_urlsafe(24)
        qr_secret = secrets.token_urlsafe(24)
        mem_client = TelegramClient(MemorySession(), API_ID, API_HASH)
        await mem_client.connect()
        try:
            sent = await mem_client.send_code_request(normalized)
        except PhoneNumberInvalidError:
            await mem_client.disconnect()
            raise ValueError("Telegram не узнал этот номер. Проверь код страны и цифры.")
        except PhoneNumberBannedError:
            await mem_client.disconnect()
            raise ValueError("Этот номер заблокирован в Telegram.")
        except FloodWaitError as e:
            await mem_client.disconnect()
            raise ValueError(f"Слишком много попыток. Telegram просит подождать {e.seconds} сек.")
        except Exception:
            await mem_client.disconnect()
            raise

        pending = PendingQrAuth(
            qr_id=qr_id,
            qr_secret_hash=_hash_token(qr_secret),
            client=mem_client,
            status="code_required",
            phone=normalized,
            phone_code_hash=sent.phone_code_hash,
        )
        self.pending_qr[qr_id] = pending
        return pending, qr_secret

    async def submit_phone_code(self, qr_id: str, qr_secret: Optional[str], code: str) -> PendingQrAuth:
        pending = self.verify_pending_qr(qr_id, qr_secret)
        clean = re.sub(r"[^0-9]", "", code or "")
        async with pending.lock:
            if pending.status == "authorized":
                return pending
            if pending.status != "code_required":
                raise ValueError("Код сейчас не требуется или вход устарел. Начни заново.")
            try:
                await pending.client.sign_in(phone=pending.phone, code=clean, phone_code_hash=pending.phone_code_hash)
            except SessionPasswordNeededError:
                pending.status = "2fa_required"
                asyncio.create_task(self._cleanup_abandoned_2fa(qr_id))
                return pending
            except (PhoneCodeInvalidError, PhoneCodeEmptyError):
                raise ValueError("Неверный код. Проверь сообщение от Telegram и попробуй ещё раз.")
            except PhoneCodeExpiredError:
                pending.status = "expired"
                raise ValueError("Код истёк. Запроси новый.")
            except FloodWaitError as e:
                raise ValueError(f"Слишком много попыток. Telegram просит подождать {e.seconds} сек.")
            me = await pending.client.get_me()
            await self._materialize_authorized_session(pending, me)
            return pending

    async def submit_2fa(self, qr_id: str, qr_secret: Optional[str], password: str) -> PendingQrAuth:
        pending = self.verify_pending_qr(qr_id, qr_secret)
        async with pending.lock:
            if pending.status == "authorized":
                return pending
            if pending.status != "2fa_required":
                raise ValueError("Пароль 2FA сейчас не требуется или сессия истекла")

            pending.status = "verifying_2fa"
            try:
                await pending.client.sign_in(password=password)
                me = await pending.client.get_me()
                await self._materialize_authorized_session(pending, me)
                return pending
            except Exception:
                if pending.status == "verifying_2fa":
                    pending.status = "2fa_required"
                raise

    async def _cancel_refine(self, sess: "AuthSession") -> None:
        if sess.refine_task and not sess.refine_task.done():
            sess.refine_task.cancel()
            try:
                await sess.refine_task
            except (asyncio.CancelledError, Exception):
                pass
        sess.refine_status = "idle"

    def _maybe_start_refine(self, sess: "AuthSession", year: int, tz_name: str) -> None:
        """If the shown result still has sampled chats, read them in full in the background."""
        summary = (sess.collect_result or {}).get("summary", {})
        if summary.get("sampled_mega_chats", 0) <= 0:
            return
        if sess.refine_task and not sess.refine_task.done():
            return

        def _on_progress(prog: dict):
            sess.refine_progress = prog

        async def _refine():
            sess.refine_status = "running"
            sess.refine_progress = {}
            try:
                if not sess.client.is_connected():
                    await sess.client.connect()
                ckpt = self._load_chat_checkpoint(sess.session_key, year, tz_name)
                result = await collect_year_review(
                    sess.client,
                    year=year,
                    tz_name=tz_name,
                    progress_cb=_on_progress,
                    checkpoint_store=ckpt,
                    save_checkpoint_cb=lambda c: self._save_chat_checkpoint(sess.session_key, year, tz_name, c),
                    exact=True,
                )
                if result.get("summary", {}).get("incomplete_chats", 0) == 0:
                    self._save_cached_result(sess.session_key, year, tz_name, result)
                result["refined"] = True
                sess.collect_result = result
                sess.result_version += 1
                sess.refine_status = "done"
            except asyncio.CancelledError:
                sess.refine_status = "idle"
                raise
            except Exception as e:
                logger.exception("Exact refine pass failed")
                sess.refine_status = "error"
                sess.refine_progress = {"error": str(e)}

        sess.refine_task = asyncio.create_task(_refine())

    async def start_collection(
        self,
        browser_token: Optional[str],
        year: int,
        tz_name: str = DEFAULT_TZ_NAME,
        force: bool = False,
    ) -> AuthSession:
        sess = await self.restore_by_token(browser_token)
        if not sess:
            raise PermissionError("Сессия не авторизована")

        async with self._get_lock(sess.session_key):
            if force:
                await self._cancel_refine(sess)
            if sess.collect_status == "running":
                if not force:
                    return sess
                if sess.collect_task and not sess.collect_task.done():
                    sess.collect_task.cancel()
                    try:
                        await sess.collect_task
                    except (asyncio.CancelledError, Exception):
                        pass

            if not force:
                cached = self.get_cached_result(sess.session_key, year, tz_name)
                if cached:
                    sess.collect_result = cached
                    sess.collect_status = "done"
                    sess.result_version += 1
                    self._maybe_start_refine(sess, year, tz_name)
                    sess.collect_progress = {
                        "dialogs_done": 1,
                        "dialogs_total": 1,
                        "current_chat": "Загружено из кэша",
                        "messages_scanned": cached.get("summary", {}).get("total_messages", 0),
                        "elapsed_sec": 0.0,
                    }
                    return sess

            sess.collect_status = "running"
            sess.collect_error = None
            sess.collect_result = None
            sess.collect_progress = {
                "dialogs_done": 0,
                "dialogs_total": 0,
                "current_chat": "Подготовка...",
                "messages_scanned": 0,
                "elapsed_sec": 0.0,
            }

            def _on_progress(prog: dict):
                sess.collect_progress = prog

            async def _run():
                try:
                    if not sess.client.is_connected():
                        await sess.client.connect()
                    ckpt = self._load_chat_checkpoint(sess.session_key, year, tz_name)
                    result = await collect_year_review(
                        sess.client,
                        year=year,
                        tz_name=tz_name,
                        progress_cb=_on_progress,
                        checkpoint_store=ckpt,
                        save_checkpoint_cb=lambda c: self._save_chat_checkpoint(sess.session_key, year, tz_name, c),
                    )
                    if result.get("summary", {}).get("incomplete_chats", 0) == 0:
                        self._save_cached_result(sess.session_key, year, tz_name, result)
                    else:
                        result["from_cache"] = False
                    sess.collect_result = result
                    sess.collect_status = "done"
                    sess.result_version += 1
                    self._maybe_start_refine(sess, year, tz_name)
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    logger.exception("Collection failed")
                    sess.collect_error = str(e)
                    sess.collect_status = "error"

            sess.collect_task = asyncio.create_task(_run())
            return sess

    async def forget_browser_session(self, browser_token: Optional[str]) -> None:
        if not browser_token:
            return
        session_key = await self._revoke_browser_token(browser_token)
        if not session_key:
            return

        lock = self._get_lock(session_key)
        async with lock:
            sess = self.sessions.pop(session_key, None)
            if sess:
                await self._cancel_refine(sess)
                if sess.collect_task and not sess.collect_task.done():
                    sess.collect_task.cancel()
                    try:
                        await sess.collect_task
                    except (asyncio.CancelledError, Exception):
                        pass
                try:
                    await sess.client.disconnect()
                except Exception:
                    pass
            _unlink_sqlite_family(SESSIONS_DIR / f"sess_{session_key}.session")
            for cf in SESSIONS_DIR.glob(f"cache_{session_key}_*.json"):
                cf.unlink(missing_ok=True)
            for ckf in SESSIONS_DIR.glob(f"chatcache_{session_key}_*.json"):
                ckf.unlink(missing_ok=True)
        if session_key not in self.sessions and not lock.locked():
            self._locks.pop(session_key, None)

    async def shutdown(self):
        for p in self.pending_qr.values():
            if p.auth_task and not p.auth_task.done():
                p.auth_task.cancel()
            try:
                await p.client.disconnect()
            except Exception:
                pass
        for sess in self.sessions.values():
            if sess.refine_task and not sess.refine_task.done():
                sess.refine_task.cancel()
            if sess.collect_task and not sess.collect_task.done():
                sess.collect_task.cancel()
            try:
                await sess.client.disconnect()
            except Exception:
                pass


auth_manager = AuthManager()
