import asyncio
import collections
import contextlib
import base64
import logging
import re
import time
from datetime import datetime, timezone
from typing import Callable, Optional
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from telethon import TelegramClient
from telethon.errors import FloodWaitError, RPCError
from telethon.tl import functions, types
from telethon.tl.types import (
    DocumentAttributeAnimated,
    DocumentAttributeAudio,
    DocumentAttributeSticker,
    DocumentAttributeVideo,
    InputMessagesFilterGif,
    InputMessagesFilterPhoneCalls,
    InputMessagesFilterPhotoVideo,
    InputPeerEmpty,
    InputPeerUser,
    MessageActionPhoneCall,
    MessageEmpty,
    MessageMediaDocument,
    MessageMediaPhoto,
    MessageService,
    PeerUser,
    PhoneCallDiscardReasonBusy,
    PhoneCallDiscardReasonMissed,
    PhotoCachedSize,
    PhotoPathSize,
    PhotoSize,
    PhotoSizeEmpty,
    PhotoSizeProgressive,
    PhotoStrippedSize,
    User,
    UserProfilePhotoEmpty,
)

from .config import DEFAULT_TZ_NAME

logger = logging.getLogger("year_review.collector")

# Chats up to FULL_SCAN_LIMIT (2,000 msgs/year, <= 20 pages) are scanned 100% completely.
# Larger chats (> 2,000 msgs/year) use 12 exact monthly boundary probes + 2 stratified
# slices per active month (~34 RPCs instead of 200–500 RPCs), cutting RPC volume ~10x.
FULL_SCAN_LIMIT = 2_000
SAMPLES_PER_ACTIVE_MONTH = 1
MAX_MEGA_SLICES = 8  # cap sampled pages per mega-chat; busiest months win
GLOBAL_MAX_INFLIGHT_RPCS = 4
MAX_CONCURRENT_CHATS = 4
DEFAULT_MIN_RPC_INTERVAL_SEC = 0.15  # ~6.5 RPCs/sec; pacer backs off automatically on FloodWait
SAFETY_DEADLINE_SEC = 420.0
EXACT_DEADLINE_SEC = 900.0  # background exact pass: reads every message of the big chats

WORD_RE = re.compile(r"[а-яёa-z]{3,}", re.IGNORECASE)
URL_MENTION_RE = re.compile(r"(?:https?://\S+|www\.\S+|t\.me/\S+|@\w+)", re.IGNORECASE)

STOP_WORDS = frozenset({
    "это", "как", "что", "чтоб", "чтобы", "через", "когда", "если", "просто", "только",
    "даже", "очень", "вообще", "кстати", "потом", "сейчас", "щас", "сегодня", "завтра", "вчера",
    "меня", "мне", "мной", "тебя", "тебе", "тобой", "него", "нее", "неё", "них", "ему", "ней",
    "нам", "вам", "нас", "вас", "мой", "моя", "мое", "моё", "мои", "моих", "твой", "твоя", "твои",
    "свой", "своя", "свои", "наш", "наша", "наши", "ваш", "ваша", "ваши", "кто", "кого", "кому",
    "кем", "чем", "чего", "чему", "эта", "этот", "эти", "этих", "этом", "этого", "этой", "эту",
    "того", "тому", "тем", "такой", "такая", "такое", "такие", "какой", "какая", "какое", "какие",
    "который", "которая", "которое", "которые", "есть", "нет", "нету", "был", "была", "было",
    "были", "будет", "буду", "будешь", "будем", "будут", "быть", "надо", "нужно", "можно",
    "нельзя", "могу", "можешь", "может", "можем", "хочу", "хочешь", "хочет", "знаю", "знаешь",
    "думаю", "там", "тут", "здесь", "куда", "откуда", "зачем", "почему", "потому", "поэтому",
    "тоже", "также", "или", "либо", "зато", "ведь", "раз", "еще", "ещё", "уже", "все", "всё",
    "всех", "всем", "всего", "вся", "весь", "вот", "вон", "так", "при", "про", "без", "под",
    "над", "для", "после", "перед", "между", "около", "изза", "лишь", "пока", "хотя", "будто",
    "типа", "типо", "вроде", "короче", "ладно", "давай", "окей", "норм", "понял", "поняла",
    "лан", "чет", "чёт", "че", "чё", "ктото", "чтото", "гдето", "както", "сам", "сама", "сами",
    "они", "она", "оно", "его", "где", "три", "два", "один", "одна",
    "the", "and", "for", "you", "your", "that", "this", "with", "have", "from", "not", "are",
    "was", "were", "but", "what", "just", "like", "know", "can", "will", "about", "there",
    "they", "their", "them", "when", "who", "how", "out", "all", "one", "get", "got", "yes",
})


class EtaTracker:
    """Honest time estimate: requests still needed / throughput actually measured.

    Every chat contributes the number of Telegram requests it still needs. Chats whose size is
    not known yet (before their first page + size probe) make the estimate "not ready" instead
    of guessing.
    """

    def __init__(self):
        self.left: dict[str, int] = {}
        self.unknown: set[str] = set()
        self.done_ts: collections.deque = collections.deque(maxlen=80)
        self.flood_until = 0.0
        self.media_left = 12  # avatars + sticker/GIF previews at the end

    def set(self, key: str, n: int) -> None:
        self.left[key] = max(0, int(n))
        self.unknown.discard(key)

    def mark_unknown(self, key: str) -> None:
        self.unknown.add(key)

    def step(self, key: str, n: int = 1) -> None:
        if key in self.left:
            self.left[key] = max(0, self.left[key] - n)

    def note_rpc(self) -> None:
        self.done_ts.append(time.monotonic())

    def _rate(self, pacer_interval: float) -> float:
        now = time.monotonic()
        recent = [t for t in self.done_ts if now - t <= 20.0]
        if len(recent) >= 8:
            return len(recent) / max(2.0, now - recent[0])
        return 1.0 / max(pacer_interval, 0.05)

    def snapshot(self, pacer_interval: float) -> dict:
        flood = max(0.0, self.flood_until - time.monotonic())
        remaining = sum(self.left.values()) + self.media_left
        if self.unknown:
            return {"eta_sec": None, "eta_ready": False, "flood_wait_sec": round(flood), "rpc_left": remaining}
        eta = remaining / max(self._rate(pacer_interval), 0.2) + flood
        return {"eta_sec": round(eta), "eta_ready": True, "flood_wait_sec": round(flood), "rpc_left": remaining}


class RpcPacer:
    """Smooth leaky-bucket rate limiter spacing MTProto requests evenly (~4.5 req/s)."""

    def __init__(self, interval_sec: float):
        self.interval = max(0.0, interval_sec)
        self._lock = asyncio.Lock()
        self._next_ts = 0.0
        self.eta: Optional["EtaTracker"] = None

    async def wait_turn(self, deadline: float) -> bool:
        if self.interval <= 0:
            return time.monotonic() < deadline - 0.3
        async with self._lock:
            now = time.monotonic()
            slot = max(now, self._next_ts)
            if slot >= deadline - 0.3:
                return False
            self._next_ts = slot + self.interval
            delay = slot - now
        if delay > 0:
            await asyncio.sleep(delay)
        return True

    def slow_down(self) -> None:
        if self.interval > 0:
            self.interval = min(0.55, self.interval * 1.25)


def _extract_words(text: Optional[str]) -> list[str]:
    if not text:
        return []
    cleaned = URL_MENTION_RE.sub(" ", text).lower()
    return [w for w in WORD_RE.findall(cleaned) if w not in STOP_WORDS]


GIF_VIDEO_MAX_BYTES = 700_000  # Telegram "GIFs" are mp4; small ones are shipped as looping video


def _bytes_to_mp4_data_url(raw: Optional[bytes]) -> Optional[str]:
    if not raw or len(raw) < 16 or raw[4:8] != b"ftyp":
        return None
    return f"data:video/mp4;base64,{base64.b64encode(raw).decode('ascii')}"


def _stripped_thumb_data_url(thumbs) -> Optional[str]:
    """Last resort: the tiny blurred inline preview every document carries."""
    from telethon.utils import stripped_photo_to_jpg
    for th in thumbs or []:
        if isinstance(th, PhotoStrippedSize) and getattr(th, "bytes", None):
            try:
                return _bytes_to_image_data_url(stripped_photo_to_jpg(th.bytes))
            except Exception:
                return None
    return None


def _bytes_to_image_data_url(raw: Optional[bytes]) -> Optional[str]:
    if not raw or len(raw) < 16:
        return None
    if raw[:2] == b"\xff\xd8":
        mime = "image/jpeg"
    elif raw[:8] == b"\x89PNG\r\n\x1a\n":
        mime = "image/png"
    elif raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        mime = "image/webp"
    else:
        return None
    return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"


async def _download_avatar_data_url(
    client: TelegramClient,
    entity,
    rpc_sem: asyncio.Semaphore,
    pacer: RpcPacer,
    deadline: float,
) -> Optional[str]:
    photo = getattr(entity, "photo", None)
    if not photo or isinstance(photo, UserProfilePhotoEmpty):
        return None
    try:
        if not await pacer.wait_turn(deadline):
            return None
        async with rpc_sem:
            raw = await asyncio.wait_for(
                client.download_profile_photo(entity, file=bytes, download_big=False),
                timeout=4.0,
            )
        return _bytes_to_image_data_url(raw if isinstance(raw, bytes) else None)
    except Exception:
        return None


async def _download_doc_preview_data_url(
    client: TelegramClient,
    doc,
    is_sticker: bool,
    rpc_sem: asyncio.Semaphore,
    pacer: RpcPacer,
    deadline: float,
) -> Optional[str]:
    if not doc:
        return None
    try:
        mime = getattr(doc, "mime_type", "") or ""
        size = getattr(doc, "size", 0) or 0
        if is_sticker and mime == "image/webp" and 0 < size <= 160_000:
            if not await pacer.wait_turn(deadline):
                return None
            async with rpc_sem:
                raw = await asyncio.wait_for(client.download_media(doc, file=bytes), timeout=8.0)
            url = _bytes_to_image_data_url(raw if isinstance(raw, bytes) else None)
            if url:
                return url

        # GIFs are mp4 clips: ship small ones as a looping video (many have no still thumbnail at all)
        if not is_sticker and mime == "video/mp4" and 0 < size <= GIF_VIDEO_MAX_BYTES:
            if await pacer.wait_turn(deadline):
                try:
                    async with rpc_sem:
                        raw = await asyncio.wait_for(client.download_media(doc, file=bytes), timeout=12.0)
                    url = _bytes_to_mp4_data_url(raw if isinstance(raw, bytes) else None)
                    if url:
                        return url
                except Exception as e:
                    logger.warning("GIF video download failed for %s: %s", getattr(doc, "id", "?"), e)

        thumbs = getattr(doc, "thumbs", None) or []
        for th in thumbs:
            if isinstance(th, PhotoCachedSize) and getattr(th, "bytes", None):
                url = _bytes_to_image_data_url(th.bytes)
                if url:
                    return url

        candidates = [th for th in thumbs if isinstance(th, (PhotoSize, PhotoSizeProgressive))]
        if not candidates:
            candidates = [
                th for th in thumbs
                if not isinstance(th, (PhotoPathSize, PhotoSizeEmpty, PhotoStrippedSize))
            ]
        if not candidates:
            return _stripped_thumb_data_url(thumbs)

        best_thumb = candidates[-1]
        if not await pacer.wait_turn(deadline):
            return _stripped_thumb_data_url(thumbs)
        async with rpc_sem:
            raw = await asyncio.wait_for(
                client.download_media(doc, file=bytes, thumb=best_thumb),
                timeout=8.0,
            )
        return _bytes_to_image_data_url(raw if isinstance(raw, bytes) else None) or _stripped_thumb_data_url(thumbs)
    except Exception as e:
        logger.warning("Preview error for doc %s: %s", getattr(doc, "id", "?"), e)
        return _stripped_thumb_data_url(getattr(doc, "thumbs", None))


def _resolve_tz(tz_name: Optional[str]):
    for candidate in (tz_name, DEFAULT_TZ_NAME, "UTC"):
        if not candidate:
            continue
        try:
            return ZoneInfo(candidate), candidate
        except (ZoneInfoNotFoundError, Exception):
            continue
    return timezone.utc, "UTC"


def _compute_longest_streak(day_keys: list[str]) -> int:
    if not day_keys:
        return 0
    dates = sorted(datetime.strptime(d, "%Y-%m-%d").date() for d in day_keys)
    longest = 1
    current = 1
    for i in range(1, len(dates)):
        if (dates[i] - dates[i - 1]).days == 1:
            current += 1
            if current > longest:
                longest = current
        else:
            current = 1
    return longest


def _estimate_active_minutes(outgoing_timestamps: list[float], gap_seconds: int = 600) -> int:
    if not outgoing_timestamps:
        return 0
    ts = sorted(outgoing_timestamps)
    total_seconds = 0
    session_start = ts[0]
    prev = ts[0]
    for t in ts[1:]:
        if t - prev <= gap_seconds:
            prev = t
        else:
            total_seconds += max(120, int(prev - session_start))
            session_start = t
            prev = t
    total_seconds += max(120, int(prev - session_start))
    return round(total_seconds / 60)


def _classify_media(msg) -> str:
    media = getattr(msg, "media", None)
    if media is None:
        return "text"
    if isinstance(media, MessageMediaPhoto):
        return "photo"
    if isinstance(media, MessageMediaDocument) and media.document:
        attrs = getattr(media.document, "attributes", []) or []
        if any(isinstance(a, DocumentAttributeSticker) for a in attrs):
            return "sticker"
        if any(isinstance(a, DocumentAttributeAnimated) for a in attrs):
            return "gif"
        for a in attrs:
            if isinstance(a, DocumentAttributeAudio):
                return "voice" if getattr(a, "voice", False) else "file"
        for a in attrs:
            if isinstance(a, DocumentAttributeVideo):
                return "video_note" if getattr(a, "round_message", False) else "video"
        return "file"
    return "text"


def _as_utc(dt: Optional[datetime]) -> Optional[datetime]:
    if dt is None:
        return None
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def _format_user_name(u: User) -> str:
    name = " ".join(filter(None, [getattr(u, "first_name", ""), getattr(u, "last_name", "")])).strip()
    if name:
        return name
    if getattr(u, "username", None):
        return u.username
    if getattr(u, "deleted", False):
        return "Удалённый аккаунт"
    return f"User {u.id}"


async def _rpc(
    client: TelegramClient,
    request,
    rpc_sem: asyncio.Semaphore,
    pacer: RpcPacer,
    deadline: float,
    on_flood: Optional[Callable[[int], None]] = None,
) -> tuple[object, bool]:
    while True:
        if not await pacer.wait_turn(deadline):
            return None, True
        try:
            async with rpc_sem:
                req_timeout = min(25.0, max(1.0, deadline - time.monotonic()))
                res = await asyncio.wait_for(client(request), timeout=req_timeout)
            if pacer.eta is not None:
                pacer.eta.note_rpc()
            return res, False
        except FloodWaitError as e:
            pacer.slow_down()
            if pacer.eta is not None:
                pacer.eta.flood_until = time.monotonic() + e.seconds + 0.5
            remaining = deadline - time.monotonic()
            if e.seconds + 1.0 > remaining:
                logger.warning("FloodWait %ss exceeds remaining budget (%.1fs)", e.seconds, remaining)
                return None, True
            if on_flood:
                on_flood(e.seconds)
            await asyncio.sleep(e.seconds + 0.5)
        except asyncio.TimeoutError:
            logger.warning("Timeout on %s", type(request).__name__)
            return None, True
        except RPCError as e:
            logger.warning("Telegram RPCError on %s: %s", type(request).__name__, e)
            return None, True
        except Exception as e:
            logger.warning("Unexpected error on %s: %s", type(request).__name__, e)
            return None, True


def InputPeerChannelCompat(c):
    return types.InputPeerChannel(c.id, getattr(c, "access_hash", 0) or 0)


async def _fetch_active_user_dialogs(
    client: TelegramClient,
    rpc_sem: asyncio.Semaphore,
    pacer: RpcPacer,
    start_utc: datetime,
    deadline: float,
    progress_cb: Optional[Callable[[dict], None]],
) -> tuple[list[tuple[User, InputPeerUser, int]], bool]:
    """Return list of (User, InputPeerUser, top_msg_id) for active dialogs since start_utc."""
    found: dict[int, tuple[User, InputPeerUser, int]] = {}
    offset_date = None
    offset_id = 0
    offset_peer = InputPeerEmpty()
    exclude_pinned = False
    had_any_error = False

    max_pages = 30
    completed_cleanly = False
    for _ in range(max_pages):
        if time.monotonic() >= deadline:
            had_any_error = True
            break
        res, err = await _rpc(
            client,
            functions.messages.GetDialogsRequest(
                offset_date=offset_date,
                offset_id=offset_id,
                offset_peer=offset_peer,
                limit=100,
                hash=0,
                exclude_pinned=exclude_pinned,
            ),
            rpc_sem,
            pacer,
            deadline,
        )
        if err:
            had_any_error = True
            break
        if not res or not getattr(res, "dialogs", None):
            completed_cleanly = True
            break

        users_by_id = {u.id: u for u in getattr(res, "users", []) if isinstance(u, User)}
        chats_by_id = {c.id: c for c in getattr(res, "chats", []) if hasattr(c, "id")}
        msgs_by_key = {}
        for m in getattr(res, "messages", []):
            p = getattr(m, "peer_id", None)
            chan_id = p.channel_id if isinstance(p, types.PeerChannel) else None
            msgs_by_key[(chan_id, m.id)] = m

        hit_older_unpinned = False
        last_msg = None

        for d in res.dialogs:
            peer = d.peer
            is_pinned = bool(getattr(d, "pinned", False))
            chan_id = peer.channel_id if isinstance(peer, types.PeerChannel) else None
            top_msg = msgs_by_key.get((chan_id, d.top_message))
            msg_dt = _as_utc(getattr(top_msg, "date", None))
            if top_msg is not None and not is_pinned:
                last_msg = top_msg
            elif top_msg is not None and last_msg is None:
                last_msg = top_msg

            if msg_dt and msg_dt < start_utc:
                if is_pinned:
                    continue
                hit_older_unpinned = True
                continue

            if isinstance(peer, PeerUser):
                u = users_by_id.get(peer.user_id)
                if not u or getattr(u, "bot", False) or getattr(u, "is_self", False) or u.id == 777000:
                    continue
                if u.id not in found and getattr(u, "access_hash", None) is not None:
                    found[u.id] = (u, InputPeerUser(u.id, u.access_hash), int(getattr(d, "top_message", 0) or 0))

        if progress_cb:
            progress_cb({
                "dialogs_done": 0,
                "dialogs_total": len(found),
                "current_chat": f"Найдено личных чатов за год: {len(found)}...",
                "messages_scanned": 0,
            })

        if hit_older_unpinned or len(res.dialogs) < 100 or not isinstance(res, types.messages.DialogsSlice):
            completed_cleanly = True
            break
        if last_msg is None:
            completed_cleanly = True
            break

        exclude_pinned = True
        offset_id = last_msg.id
        offset_date = last_msg.date
        lp = last_msg.peer_id
        if isinstance(lp, PeerUser) and lp.user_id in users_by_id:
            u = users_by_id[lp.user_id]
            offset_peer = InputPeerUser(u.id, u.access_hash or 0)
        elif isinstance(lp, types.PeerChannel) and lp.channel_id in chats_by_id:
            c = chats_by_id[lp.channel_id]
            offset_peer = InputPeerChannelCompat(c)
        elif isinstance(lp, types.PeerChat):
            offset_peer = types.InputPeerChat(lp.chat_id)
        else:
            break

    if not completed_cleanly:
        had_any_error = True

    return list(found.values()), had_any_error


async def _fetch_global_calls(
    client: TelegramClient,
    rpc_sem: asyncio.Semaphore,
    pacer: RpcPacer,
    start_utc: datetime,
    end_utc: datetime,
    deadline: float,
) -> tuple[bool, dict]:
    offset_id = 0
    max_date: Optional[datetime] = end_utc
    total_calls = 0
    total_seconds = 0
    video_calls = 0
    missed_calls = 0
    by_user: dict[int, dict] = {}
    seen_call_ids: set[int] = set()

    for _ in range(30):
        if time.monotonic() >= deadline:
            return False, {}
        res, err = await _rpc(
            client,
            functions.messages.SearchRequest(
                peer=InputPeerEmpty(),
                q="",
                filter=InputMessagesFilterPhoneCalls(),
                min_date=None,
                max_date=max_date,
                offset_id=offset_id,
                add_offset=0,
                limit=100,
                max_id=0,
                min_id=0,
                hash=0,
            ),
            rpc_sem,
            pacer,
            deadline,
        )
        if err or res is None:
            return False, {}
        msgs = getattr(res, "messages", None) or []
        if not msgs:
            break

        users_by_id = {u.id: u for u in getattr(res, "users", []) if isinstance(u, User)}
        reached_before_start = False

        for m in msgs:
            dt = _as_utc(getattr(m, "date", None))
            if not dt:
                continue
            if dt >= end_utc:
                continue
            if dt < start_utc:
                reached_before_start = True
                break
            if m.id in seen_call_ids:
                continue
            seen_call_ids.add(m.id)

            action = getattr(m, "action", None)
            if not isinstance(action, MessageActionPhoneCall):
                continue

            dur = getattr(action, "duration", 0) or 0
            is_video = bool(getattr(action, "video", False))
            reason = getattr(action, "reason", None)
            is_missed = isinstance(reason, (PhoneCallDiscardReasonMissed, PhoneCallDiscardReasonBusy)) or dur == 0

            total_calls += 1
            total_seconds += dur
            if is_video:
                video_calls += 1
            if is_missed:
                missed_calls += 1

            peer = getattr(m, "peer_id", None)
            if isinstance(peer, PeerUser):
                uid = peer.user_id
                u = users_by_id.get(uid)
                entry = by_user.setdefault(uid, {
                    "count": 0,
                    "seconds": 0,
                    "video_count": 0,
                    "name": _format_user_name(u) if u else f"User {uid}",
                    "username": getattr(u, "username", None) if u else None,
                    "user_obj": u,
                })
                entry["count"] += 1
                entry["seconds"] += dur
                if is_video:
                    entry["video_count"] += 1

        if reached_before_start or len(msgs) < 100 or isinstance(res, types.messages.Messages):
            break
        offset_id = msgs[-1].id
        max_date = None

    return True, {
        "total_calls": total_calls,
        "total_seconds": total_seconds,
        "video_calls": video_calls,
        "missed_calls": missed_calls,
        "by_user": by_user,
    }


async def _probe_offset_at(
    client: TelegramClient,
    input_peer: InputPeerUser,
    boundary_utc: datetime,
    now_utc: datetime,
    rpc_sem: asyncio.Semaphore,
    pacer: RpcPacer,
    deadline: float,
    on_flood: Optional[Callable[[int], None]] = None,
) -> tuple[Optional[int], bool]:
    if boundary_utc >= now_utc:
        return 0, False
    r, err = await _rpc(
        client,
        functions.messages.GetHistoryRequest(
            peer=input_peer,
            offset_id=0,
            offset_date=boundary_utc,
            add_offset=0,
            limit=1,
            max_id=0,
            min_id=0,
            hash=0,
        ),
        rpc_sem,
        pacer,
        deadline,
        on_flood=on_flood,
    )
    if err or r is None:
        return None, True
    msgs = getattr(r, "messages", None) or []
    if not msgs:
        tot = getattr(r, "count", None)
        return (tot if tot is not None else None), False
    off = getattr(r, "offset_id_offset", None)
    return off, False


async def _probe_monthly_raw_counts(
    client: TelegramClient,
    input_peer: InputPeerUser,
    month_bounds_utc: list[datetime],
    start_off: int,
    end_offset: int,
    now_utc: datetime,
    rpc_sem: asyncio.Semaphore,
    pacer: RpcPacer,
    deadline: float,
    on_flood: Optional[Callable[[int], None]] = None,
) -> tuple[list[int], bool]:
    probe_tasks = [
        _probe_offset_at(client, input_peer, month_bounds_utc[m], now_utc, rpc_sem, pacer, deadline, on_flood)
        for m in range(1, 12)
    ]
    probe_results = await asyncio.gather(*probe_tasks)
    had_err = any(p[1] or p[0] is None for p in probe_results)

    filled = [start_off] + [p[0] for p in probe_results] + [end_offset]
    i_m = 0
    while i_m < 12:
        if filled[i_m + 1] is None:
            j_m = i_m + 1
            while j_m < 12 and filled[j_m] is None:
                j_m += 1
            hi_v = filled[i_m]
            lo_v = filled[j_m]
            if hi_v is not None and lo_v is not None:
                steps = j_m - i_m
                for k_m in range(1, steps):
                    filled[i_m + k_m] = round(hi_v - (hi_v - lo_v) * (k_m / steps))
            i_m = j_m
        else:
            i_m += 1

    raw_counts = [0] * 12
    for m_idx in range(12):
        hi = filled[m_idx]
        lo = filled[m_idx + 1]
        if hi is not None and lo is not None and hi > lo:
            raw_counts[m_idx] = hi - lo
    return raw_counts, had_err


async def collect_year_review(
    client: TelegramClient,
    year: int,
    tz_name: str = DEFAULT_TZ_NAME,
    progress_cb: Optional[Callable[[dict], None]] = None,
    checkpoint_store: Optional[dict] = None,
    save_checkpoint_cb: Optional[Callable[[dict], None]] = None,
    min_rpc_interval: float = DEFAULT_MIN_RPC_INTERVAL_SEC,
    exact: bool = False,
) -> dict:
    """exact=False: fast pass (big chats sampled). exact=True: every chat is read in full.

    Chats read in full are cached with their newest message id; later runs only fetch
    messages newer than that, so repeated runs are fast and give identical numbers.
    """
    t0 = time.monotonic()
    deadline = t0 + (EXACT_DEADLINE_SEC if exact else SAFETY_DEADLINE_SEC)

    client.flood_sleep_threshold = 10
    if getattr(client, "session", None) is not None:
        client.session.save_entities = False

    tz_local, resolved_tz_name = _resolve_tz(tz_name)
    month_bounds_utc = [
        datetime(year, m, 1, 0, 0, 0, tzinfo=tz_local).astimezone(timezone.utc)
        for m in range(1, 13)
    ] + [datetime(year + 1, 1, 1, 0, 0, 0, tzinfo=tz_local).astimezone(timezone.utc)]

    start_utc = month_bounds_utc[0]
    end_utc = month_bounds_utc[12]
    now_utc = datetime.now(timezone.utc)
    is_current_or_future_end = now_utc <= end_utc

    rpc_sem = asyncio.Semaphore(GLOBAL_MAX_INFLIGHT_RPCS)
    chat_sem = asyncio.Semaphore(MAX_CONCURRENT_CHATS)
    pacer = RpcPacer(min_rpc_interval)
    eta = EtaTracker()
    eta.mark_unknown("__dialogs__")  # nothing to estimate until the chat list is known
    pacer.eta = eta

    # Every progress update carries the current honest ETA; a ticker refreshes it between events
    raw_progress_cb = progress_cb
    last_progress: dict = {}

    def progress_cb(prog: dict) -> None:  # noqa: F811 - intentional wrapper
        if raw_progress_cb is None:
            return
        last_progress.clear()
        last_progress.update(prog)
        raw_progress_cb({**prog, **eta.snapshot(pacer.interval)})

    async def _eta_ticker():
        while True:
            await asyncio.sleep(1.0)
            if last_progress and raw_progress_cb is not None:
                raw_progress_cb({**last_progress, "elapsed_sec": round(time.monotonic() - t0, 1), **eta.snapshot(pacer.interval)})

    ckpt = checkpoint_store if checkpoint_store is not None else {}
    cached_chats: dict[str, dict] = ckpt.setdefault("chats", {})
    cached_thumbs: dict[str, str] = ckpt.setdefault("thumbs", {})
    cached_avatars: dict[str, str] = ckpt.setdefault("avatars", {})

    me = await client.get_me()
    me_name = " ".join(filter(None, [getattr(me, "first_name", ""), getattr(me, "last_name", "")])).strip()
    if not me_name:
        me_name = getattr(me, "username", None) or "Ты"

    if progress_cb:
        progress_cb({
            "dialogs_done": 0,
            "dialogs_total": 0,
            "current_chat": "Поиск активных чатов и звонков...",
            "messages_scanned": 0,
            "elapsed_sec": round(time.monotonic() - t0, 1),
        })

    (user_dialogs, dialogs_had_err), (calls_ok, global_calls) = await asyncio.gather(
        _fetch_active_user_dialogs(client, rpc_sem, pacer, start_utc, deadline, progress_cb),
        _fetch_global_calls(client, rpc_sem, pacer, start_utc, end_utc, deadline),
    )

    total_dialogs = len(user_dialogs)
    calls_by_user = dict(global_calls.get("by_user", {})) if calls_ok else {}

    state = {
        "dialogs_done": 0,
        "incomplete_chats": 1 if dialogs_had_err else 0,
        "sampled_mega_chats": 0,
        "live_scanned_messages": 0,
        "total_messages": 0,
        "sent_messages": 0,
        "received_messages": 0,
        "total_calls": global_calls.get("total_calls", 0) if calls_ok else 0,
        "total_call_seconds": global_calls.get("total_seconds", 0) if calls_ok else 0,
        "video_calls": global_calls.get("video_calls", 0) if calls_ok else 0,
        "missed_calls": global_calls.get("missed_calls", 0) if calls_ok else 0,
        "media_counts": {
            "text": 0,
            "photo": 0,
            "voice": 0,
            "video_note": 0,
            "video": 0,
            "gif": 0,
            "sticker": 0,
            "file": 0,
        },
        "by_hour": [0] * 24,
        "by_weekday": [0] * 7,
        "by_month": [0] * 12,
        "by_day": {},
        "outgoing_timestamps": [],
        "extra_scaled_minutes": 0.0,
        "contacts_stats": [],
        "word_counts": {},
        "sticker_counts_out": {},
        "sticker_counts_all": {},
        "sticker_meta": {},
        "gif_counts_out": {},
        "gif_counts_all": {},
        "gif_meta": {},
        "media_refs": {},
    }

    user_entities_by_id: dict[int, User] = {u.id: u for u, _, _ in user_dialogs}
    for uid, u_call in calls_by_user.items():
        if u_call.get("user_obj") and uid not in user_entities_by_id:
            user_entities_by_id[uid] = u_call["user_obj"]

    new_checkpoints_since_save = 0

    def _notify_flood(wait_s: int):
        if progress_cb:
            progress_cb({
                "dialogs_done": state["dialogs_done"],
                "dialogs_total": total_dialogs,
                "current_chat": f"Пауза Telegram API ({wait_s} сек)...",
                "messages_scanned": state["live_scanned_messages"],
                "elapsed_sec": round(time.monotonic() - t0, 1),
            })

    def _merge_chat_result(
        user: User,
        name: str,
        username: Optional[str],
        c_sent: int,
        c_received: int,
        c_total: int,
        c_media: dict,
        c_hour: list[int],
        c_weekday: list[int],
        c_month: list[int],
        c_day: dict[str, int],
        c_out_ts: list[float],
        c_extra_min: float,
        c_words: dict[str, int],
        c_stickers_out: dict,
        c_stickers_all: dict,
        c_gifs_out: dict,
        c_gifs_all: dict,
        c_call_count: int,
        c_call_seconds: int,
        c_video_calls: int,
        c_missed_calls: int,
        chat_sampled: bool,
        chat_incomplete: bool,
    ):
        if calls_ok and user.id in calls_by_user:
            u_call = calls_by_user.pop(user.id)
            c_call_count = u_call["count"]
            c_call_seconds = u_call["seconds"]

        state["dialogs_done"] += 1
        if chat_incomplete:
            state["incomplete_chats"] += 1
        if chat_sampled:
            state["sampled_mega_chats"] += 1

        state["total_messages"] += c_total
        state["sent_messages"] += c_sent
        state["received_messages"] += c_received
        state["live_scanned_messages"] = max(state["live_scanned_messages"], state["total_messages"])
        state["extra_scaled_minutes"] += c_extra_min

        if not calls_ok:
            state["total_calls"] += c_call_count
            state["total_call_seconds"] += c_call_seconds
            state["video_calls"] += c_video_calls
            state["missed_calls"] += c_missed_calls

        for k, v in c_media.items():
            state["media_counts"][k] = state["media_counts"].get(k, 0) + v
        for i in range(24):
            state["by_hour"][i] += c_hour[i]
        for i in range(7):
            state["by_weekday"][i] += c_weekday[i]
        for i in range(12):
            state["by_month"][i] += c_month[i]
        for d_key, cnt in c_day.items():
            state["by_day"][d_key] = state["by_day"].get(d_key, 0) + cnt
        for w, cnt in c_words.items():
            state["word_counts"][w] = state["word_counts"].get(w, 0) + cnt
        for did_s, cnt in c_stickers_out.items():
            did = str(did_s)
            state["sticker_counts_out"][did] = state["sticker_counts_out"].get(did, 0) + cnt
        for did_s, cnt in c_stickers_all.items():
            did = str(did_s)
            state["sticker_counts_all"][did] = state["sticker_counts_all"].get(did, 0) + cnt
        for did_s, cnt in c_gifs_out.items():
            did = str(did_s)
            state["gif_counts_out"][did] = state["gif_counts_out"].get(did, 0) + cnt
        for did_s, cnt in c_gifs_all.items():
            did = str(did_s)
            state["gif_counts_all"][did] = state["gif_counts_all"].get(did, 0) + cnt
        state["outgoing_timestamps"].extend(c_out_ts)

        if c_total > 0 or c_call_count > 0:
            state["contacts_stats"].append({
                "id": str(user.id),
                "name": name,
                "username": username,
                "sent": c_sent,
                "received": c_received,
                "total": c_total,
                "call_seconds": c_call_seconds,
                "call_count": c_call_count,
                "voice_count": c_media.get("voice", 0),
                "video_note_count": c_media.get("video_note", 0),
                "sampled": chat_sampled,
            })

        if progress_cb:
            progress_cb({
                "dialogs_done": state["dialogs_done"],
                "dialogs_total": total_dialogs,
                "current_chat": name,
                "messages_scanned": state["live_scanned_messages"],
                "elapsed_sec": round(time.monotonic() - t0, 1),
            })

    async def _scan_chat(user: User, input_peer: InputPeerUser, top_msg_id: int):
        nonlocal new_checkpoints_since_save
        uid_str = str(user.id)
        name = _format_user_name(user)
        username = getattr(user, "username", None)

        # Check resumable per-chat checkpoint cache first (0 RPCs if top_msg_id unchanged!)
        cached_entry = cached_chats.get(uid_str)
        if (
            cached_entry
            and top_msg_id > 0
            and cached_entry.get("top_msg_id") == top_msg_id
            and (not exact or cached_entry.get("exact"))
        ):
            for did, emoji_val in (cached_entry.get("sticker_emojis") or {}).items():
                state["sticker_meta"].setdefault(did, {"emoji": emoji_val, "doc": None})
            for did in (cached_entry.get("gif_ids") or []):
                state["gif_meta"].setdefault(did, {"doc": None})
            for did, mid in (cached_entry.get("media_refs") or {}).items():
                state["media_refs"].setdefault(did, (user.id, int(mid)))

            _merge_chat_result(
                user=user,
                name=name,
                username=username,
                c_sent=cached_entry["c_sent"],
                c_received=cached_entry["c_received"],
                c_total=cached_entry["c_total"],
                c_media=cached_entry["c_media"],
                c_hour=cached_entry["c_hour"],
                c_weekday=cached_entry["c_weekday"],
                c_month=cached_entry["c_month"],
                c_day=cached_entry["c_day"],
                c_out_ts=cached_entry["c_out_ts"],
                c_extra_min=cached_entry.get("c_extra_min", 0.0),
                c_words=cached_entry["c_words"],
                c_stickers_out=cached_entry["c_stickers_out"],
                c_stickers_all=cached_entry["c_stickers_all"],
                c_gifs_out=cached_entry["c_gifs_out"],
                c_gifs_all=cached_entry["c_gifs_all"],
                c_call_count=cached_entry.get("c_call_count", 0),
                c_call_seconds=cached_entry.get("c_call_seconds", 0),
                c_video_calls=cached_entry.get("c_video_calls", 0),
                c_missed_calls=cached_entry.get("c_missed_calls", 0),
                chat_sampled=bool(cached_entry.get("sampled", False)),
                chat_incomplete=False,
            )
            return

        seen_ids: set[int] = set()
        raw_in_range = 0
        sample_sent = 0
        sample_recv = 0
        c_call_count = 0
        c_call_seconds = 0
        c_video_calls = 0
        c_missed_calls = 0
        c_media = {k: 0 for k in state["media_counts"]}
        c_hour = [0] * 24
        c_weekday = [0] * 7
        c_month = [0] * 12
        c_day: dict[str, int] = {}
        c_out_ts: list[float] = []
        c_words: dict[str, int] = {}
        c_stickers_out: dict[str, int] = {}
        c_stickers_all: dict[str, int] = {}
        c_sticker_emojis: dict[str, str] = {}
        c_gifs_out: dict[str, int] = {}
        c_gifs_all: dict[str, int] = {}
        c_media_refs: dict[str, int] = {}
        chat_incomplete = False
        chat_sampled = False

        def _ingest_messages(messages, count_days: bool = True) -> bool:
            nonlocal raw_in_range, sample_sent, sample_recv
            nonlocal c_call_count, c_call_seconds, c_video_calls, c_missed_calls
            hit_start = False
            newly_added_reg = 0
            for m in messages:
                if isinstance(m, MessageEmpty):
                    continue
                dt = _as_utc(getattr(m, "date", None))
                if not dt:
                    continue
                if dt >= end_utc:
                    continue
                if dt < start_utc:
                    hit_start = True
                    continue
                if m.id in seen_ids:
                    continue
                seen_ids.add(m.id)
                raw_in_range += 1

                if isinstance(m, MessageService):
                    action = getattr(m, "action", None)
                    if not calls_ok and isinstance(action, MessageActionPhoneCall):
                        c_call_count += 1
                        dur = getattr(action, "duration", 0) or 0
                        c_call_seconds += dur
                        if getattr(action, "video", False):
                            c_video_calls += 1
                        reason = getattr(action, "reason", None)
                        if isinstance(reason, (PhoneCallDiscardReasonMissed, PhoneCallDiscardReasonBusy)) or dur == 0:
                            c_missed_calls += 1
                    continue

                newly_added_reg += 1
                is_out = bool(getattr(m, "out", False))
                if is_out:
                    sample_sent += 1
                    c_out_ts.append(round(dt.timestamp()))
                    msg_text = getattr(m, "message", None)
                    if msg_text:
                        for w in _extract_words(msg_text):
                            c_words[w] = c_words.get(w, 0) + 1
                else:
                    sample_recv += 1

                m_type = _classify_media(m)
                c_media[m_type] = c_media.get(m_type, 0) + 1

                if m_type in ("sticker", "gif"):
                    doc = getattr(getattr(m, "media", None), "document", None)
                    doc_id = getattr(doc, "id", None)
                    if doc and doc_id:
                        did = str(doc_id)
                        c_media_refs.setdefault(did, m.id)
                        state["media_refs"].setdefault(did, (user.id, m.id))
                        if m_type == "sticker":
                            c_stickers_all[did] = c_stickers_all.get(did, 0) + 1
                            if is_out:
                                c_stickers_out[did] = c_stickers_out.get(did, 0) + 1
                            alt_emoji = "sticker"
                            for a in getattr(doc, "attributes", []) or []:
                                if isinstance(a, DocumentAttributeSticker) and getattr(a, "alt", None):
                                    alt_emoji = a.alt
                                    break
                            c_sticker_emojis[did] = alt_emoji
                            state["sticker_meta"][did] = {"emoji": alt_emoji, "doc": doc}
                        else:
                            c_gifs_all[did] = c_gifs_all.get(did, 0) + 1
                            if is_out:
                                c_gifs_out[did] = c_gifs_out.get(did, 0) + 1
                            state["gif_meta"][did] = {"doc": doc}

                local_dt = dt.astimezone(tz_local)
                c_hour[local_dt.hour] += 1
                c_weekday[local_dt.weekday()] += 1
                c_month[local_dt.month - 1] += 1
                if count_days:
                    d_key = local_dt.strftime("%Y-%m-%d")
                    c_day[d_key] = c_day.get(d_key, 0) + 1

            if newly_added_reg > 0:
                state["live_scanned_messages"] += newly_added_reg
                if progress_cb and state["live_scanned_messages"] % 300 < 100:
                    progress_cb({
                        "dialogs_done": state["dialogs_done"],
                        "dialogs_total": total_dialogs,
                        "current_chat": name,
                        "messages_scanned": state["live_scanned_messages"],
                        "elapsed_sec": round(time.monotonic() - t0, 1),
                    })
            return hit_start

        scale = 1.0
        exact_regular_total: Optional[int] = None
        exact_month_overrides: Optional[list[int]] = None

        # Incremental top-up: this chat was already read in full earlier -> fetch only newer messages
        topup_entry = None
        if (
            cached_entry
            and cached_entry.get("exact")
            and cached_entry.get("last_msg_id")
            and top_msg_id > int(cached_entry["last_msg_id"])
        ):
            topup_entry = cached_entry
        newest_seen_id = 0

        if topup_entry is not None:
            e = topup_entry
            sample_sent = int(e["c_sent"])
            sample_recv = int(e["c_received"])
            c_media = dict(e["c_media"])
            c_hour = list(e["c_hour"])
            c_weekday = list(e["c_weekday"])
            c_month = list(e["c_month"])
            c_day = dict(e["c_day"])
            c_out_ts = list(e["c_out_ts"])
            c_words = dict(e["c_words"])
            c_stickers_out = dict(e["c_stickers_out"])
            c_stickers_all = dict(e["c_stickers_all"])
            c_sticker_emojis.update(e.get("sticker_emojis") or {})
            c_gifs_out = dict(e["c_gifs_out"])
            c_gifs_all = dict(e["c_gifs_all"])
            c_media_refs.update({k: int(v) for k, v in (e.get("media_refs") or {}).items()})
            c_call_count = int(e.get("c_call_count", 0))
            c_call_seconds = int(e.get("c_call_seconds", 0))
            c_video_calls = int(e.get("c_video_calls", 0))
            c_missed_calls = int(e.get("c_missed_calls", 0))
            for did, emoji_val in c_sticker_emojis.items():
                state["sticker_meta"].setdefault(did, {"emoji": emoji_val, "doc": None})
            for did in c_gifs_all:
                state["gif_meta"].setdefault(did, {"doc": None})
            for did, mid in c_media_refs.items():
                state["media_refs"].setdefault(did, (user.id, int(mid)))

            last_known = int(e["last_msg_id"])
            newest_seen_id = last_known
            offset_id = 0
            eta.set(uid_str, 1)
            while True:
                rn, err_n = await _rpc(
                    client,
                    functions.messages.GetHistoryRequest(
                        peer=input_peer,
                        offset_id=offset_id,
                        offset_date=None,
                        add_offset=0,
                        limit=100,
                        max_id=0,
                        min_id=last_known,
                        hash=0,
                    ),
                    rpc_sem,
                    pacer,
                    deadline,
                    on_flood=_notify_flood,
                )
                if err_n:
                    chat_incomplete = True
                    break
                mn = [m for m in (getattr(rn, "messages", None) or []) if getattr(m, "id", 0) > last_known]
                if not mn:
                    break
                newest_seen_id = max(newest_seen_id, max(m.id for m in mn))
                _ingest_messages(mn)
                if len(mn) < 100:
                    break
                offset_id = mn[-1].id
        else:
            # First page of EVERY chat is requested right away (the pacer queues them fairly), so the
            # many small chats finish in the first seconds instead of waiting behind deep scans of big ones.
            pre_r0, pre_err0, pre_timed_out = None, True, False
            if time.monotonic() >= deadline:
                pre_timed_out = True
            else:
                pre_r0, pre_err0 = await _rpc(
                    client,
                    functions.messages.GetHistoryRequest(
                        peer=input_peer,
                        offset_id=0,
                        offset_date=None if is_current_or_future_end else end_utc,
                        add_offset=0,
                        limit=100,
                        max_id=0,
                        min_id=0,
                        hash=0,
                    ),
                    rpc_sem,
                    pacer,
                    deadline,
                    on_flood=_notify_flood,
                )
            pre_msgs = getattr(pre_r0, "messages", None) or []
            newest_seen_id = max((getattr(m, "id", 0) for m in pre_msgs), default=0)
            pre_hit_start = bool(pre_msgs) and (_as_utc(getattr(pre_msgs[-1], "date", None)) or start_utc) < start_utc
            needs_deep = len(pre_msgs) == 100 and not pre_hit_start
            eta.step(uid_str)  # first page done

            # Size probe (1 request) also happens up front, so the ETA knows every chat's cost early
            pre_probe = None
            if needs_deep and not pre_timed_out:
                eta.mark_unknown(uid_str)
                pre_probe = await _probe_offset_at(
                    client, input_peer, start_utc, now_utc, rpc_sem, pacer, deadline, _notify_flood
                )
                p_off = pre_probe[0]
                p_end = 0 if is_current_or_future_end else getattr(pre_r0, "offset_id_offset", None)
                if p_off is not None and p_end is not None:
                    raw_est = max(len(pre_msgs), p_off - p_end)
                    cost = (-(-max(0, raw_est - len(pre_msgs)) // 100)) if (exact or raw_est <= FULL_SCAN_LIMIT) else 21
                else:
                    cost = 20  # size unknown: assume a medium full scan
                eta.set(uid_str, cost)
            elif not needs_deep:
                eta.set(uid_str, 0)

            # Only chats that need more pages compete for the deep-scan slots
            async with (chat_sem if needs_deep else contextlib.nullcontext()):
                if pre_timed_out:
                    chat_incomplete = True
                else:
                    r0, err0 = pre_r0, pre_err0
                    if err0:
                        chat_incomplete = True
                    msgs0 = getattr(r0, "messages", None) or []
                    if msgs0:
                        end_offset = 0 if is_current_or_future_end else getattr(r0, "offset_id_offset", None)
                        hit_start = _ingest_messages(msgs0)

                        if not hit_start and len(msgs0) == 100:
                            start_off, err_s = pre_probe if pre_probe is not None else await _probe_offset_at(
                                client, input_peer, start_utc, now_utc, rpc_sem, pacer, deadline, _notify_flood
                            )
                            if err_s:
                                chat_incomplete = True

                            exact_raw_count: Optional[int] = None
                            if start_off is not None and end_offset is not None:
                                exact_raw_count = max(len(msgs0), start_off - end_offset)

                            if exact or exact_raw_count is None or exact_raw_count <= FULL_SCAN_LIMIT:
                                last_id = msgs0[-1].id
                                while True:
                                    if time.monotonic() >= deadline:
                                        chat_incomplete = True
                                        break
                                    rn, err_n = await _rpc(
                                        client,
                                        functions.messages.GetHistoryRequest(
                                            peer=input_peer,
                                            offset_id=last_id,
                                            offset_date=None,
                                            add_offset=0,
                                            limit=100,
                                            max_id=0,
                                            min_id=0,
                                            hash=0,
                                        ),
                                        rpc_sem,
                                        pacer,
                                        deadline,
                                        on_flood=_notify_flood,
                                    )
                                    if err_n:
                                        chat_incomplete = True
                                        break
                                    mn = getattr(rn, "messages", None) or []
                                    if not mn:
                                        break
                                    eta.step(uid_str)
                                    if _ingest_messages(mn) or len(mn) < 100:
                                        break
                                    last_id = mn[-1].id

                                sample_reg = sample_sent + sample_recv
                                if chat_incomplete and exact_raw_count and sample_reg > 0 and 0 < raw_in_range < exact_raw_count:
                                    reg_ratio = sample_reg / raw_in_range
                                    exact_regular_total = max(sample_reg, round(exact_raw_count * reg_ratio))
                                    scale = exact_regular_total / sample_reg
                                    if start_off is not None and end_offset is not None:
                                        probed_months, _ = await _probe_monthly_raw_counts(
                                            client, input_peer, month_bounds_utc, start_off, end_offset,
                                            now_utc, rpc_sem, pacer, max(deadline, time.monotonic() + 6.0), _notify_flood
                                        )
                                        if probed_months and sum(probed_months) > 0:
                                            exact_month_overrides = [round(mc * reg_ratio) for mc in probed_months]
                            else:
                                # Mega-chat (> 2,000 msgs): 12 exact monthly boundaries + 2 slices per active month
                                chat_sampled = True
                                anchor_id = msgs0[0].id
                                raw_month_counts, m_err = await _probe_monthly_raw_counts(
                                    client, input_peer, month_bounds_utc, start_off, end_offset,
                                    now_utc, rpc_sem, pacer, deadline, _notify_flood
                                )
                                if m_err:
                                    chat_incomplete = True

                                # Date-anchored slices: the page just before the middle of each of the busiest
                                # months. Unlike message-offset slices these land on the same messages every run,
                                # so repeated runs give the same numbers (only the current month moves).
                                busiest = [m for m in sorted(range(12), key=lambda i: raw_month_counts[i], reverse=True)
                                           if raw_month_counts[m] > 0][:MAX_MEGA_SLICES]
                                sample_dates: list[datetime] = []
                                for m_idx in sorted(busiest):
                                    lo_b = month_bounds_utc[m_idx]
                                    hi_b = min(month_bounds_utc[m_idx + 1], now_utc)
                                    if hi_b > lo_b:
                                        mid = lo_b + (hi_b - lo_b) / 2
                                        sample_dates.append(mid.replace(minute=0, second=0, microsecond=0))

                                slice_tasks = [
                                    _rpc(
                                        client,
                                        functions.messages.GetHistoryRequest(
                                            peer=input_peer,
                                            offset_id=0,
                                            offset_date=d,
                                            add_offset=0,
                                            limit=100,
                                            max_id=0,
                                            min_id=0,
                                            hash=0,
                                        ),
                                        rpc_sem,
                                        pacer,
                                        deadline,
                                        on_flood=_notify_flood,
                                    )
                                    for d in sample_dates
                                ]
                                cal_task = _rpc(
                                    client,
                                    functions.messages.GetSearchResultsCalendarRequest(
                                        peer=input_peer,
                                        filter=InputMessagesFilterPhotoVideo(),
                                        offset_id=0,
                                        offset_date=end_utc,
                                    ),
                                    rpc_sem,
                                    pacer,
                                    deadline,
                                    on_flood=_notify_flood,
                                )
                                results = await asyncio.gather(*slice_tasks, cal_task)
                                for sl, sl_err in results[:-1]:
                                    if sl_err:
                                        chat_incomplete = True
                                    elif sl and getattr(sl, "messages", None):
                                        _ingest_messages(sl.messages, count_days=True)

                                cal_res, _ = results[-1]
                                if cal_res and getattr(cal_res, "periods", None):
                                    for p in cal_res.periods:
                                        p_dt = _as_utc(getattr(p, "date", None))
                                        if p_dt and start_utc <= p_dt < end_utc:
                                            d_key = p_dt.astimezone(tz_local).strftime("%Y-%m-%d")
                                            c_day[d_key] = max(c_day.get(d_key, 0), getattr(p, "count", 1) or 1)

                                sample_reg = sample_sent + sample_recv
                                if exact_raw_count and sample_reg > 0 and raw_in_range > 0:
                                    reg_ratio = sample_reg / raw_in_range
                                    exact_regular_total = max(sample_reg, round(exact_raw_count * reg_ratio))
                                    scale = exact_regular_total / sample_reg
                                    if sum(raw_month_counts) > 0:
                                        exact_month_overrides = [round(mc * reg_ratio) for mc in raw_month_counts]

        c_extra_min = 0.0
        if exact_regular_total is not None and scale > 1.0:
            c_total = exact_regular_total
            c_sent = min(c_total, round(sample_sent * scale))
            c_received = max(0, c_total - c_sent)
            c_media = {k: round(v * scale) for k, v in c_media.items()}
            c_hour = [round(v * scale) for v in c_hour]
            c_weekday = [round(v * scale) for v in c_weekday]
            c_month = exact_month_overrides if exact_month_overrides is not None else [round(v * scale) for v in c_month]
            c_words = {k: round(v * scale) for k, v in c_words.items()}
            c_stickers_out = {k: round(v * scale) for k, v in c_stickers_out.items()}
            c_stickers_all = {k: round(v * scale) for k, v in c_stickers_all.items()}
            c_gifs_out = {k: round(v * scale) for k, v in c_gifs_out.items()}
            c_gifs_all = {k: round(v * scale) for k, v in c_gifs_all.items()}
            if c_out_ts:
                c_extra_min = (scale - 1.0) * _estimate_active_minutes(c_out_ts)
        else:
            c_sent = sample_sent
            c_received = sample_recv
            c_total = c_sent + c_received
            if exact_month_overrides is not None:
                c_month = exact_month_overrides

        # Save completed chat checkpoint so interrupted runs resume seamlessly!
        if not chat_incomplete and top_msg_id > 0:
            cached_chats[uid_str] = {
                "top_msg_id": top_msg_id,
                "sampled": chat_sampled,
                "exact": not chat_sampled,
                "last_msg_id": max(newest_seen_id, top_msg_id if not chat_sampled else 0),
                "c_sent": c_sent,
                "c_received": c_received,
                "c_total": c_total,
                "c_media": c_media,
                "c_hour": c_hour,
                "c_weekday": c_weekday,
                "c_month": c_month,
                "c_day": c_day,
                "c_out_ts": c_out_ts,
                "c_extra_min": c_extra_min,
                "c_words": c_words,
                "c_stickers_out": c_stickers_out,
                "c_stickers_all": c_stickers_all,
                "sticker_emojis": c_sticker_emojis,
                "c_gifs_out": c_gifs_out,
                "c_gifs_all": c_gifs_all,
                "gif_ids": list(c_gifs_all.keys()),
                "media_refs": c_media_refs,
                "c_call_count": c_call_count,
                "c_call_seconds": c_call_seconds,
                "c_video_calls": c_video_calls,
                "c_missed_calls": c_missed_calls,
            }
            new_checkpoints_since_save += 1
            if save_checkpoint_cb and new_checkpoints_since_save >= 8:
                new_checkpoints_since_save = 0
                save_checkpoint_cb(ckpt)

        eta.set(uid_str, 0)
        _merge_chat_result(
            user=user,
            name=name,
            username=username,
            c_sent=c_sent,
            c_received=c_received,
            c_total=c_total,
            c_media=c_media,
            c_hour=c_hour,
            c_weekday=c_weekday,
            c_month=c_month,
            c_day=c_day,
            c_out_ts=c_out_ts,
            c_extra_min=c_extra_min,
            c_words=c_words,
            c_stickers_out=c_stickers_out,
            c_stickers_all=c_stickers_all,
            c_gifs_out=c_gifs_out,
            c_gifs_all=c_gifs_all,
            c_call_count=c_call_count,
            c_call_seconds=c_call_seconds,
            c_video_calls=c_video_calls,
            c_missed_calls=c_missed_calls,
            chat_sampled=chat_sampled,
            chat_incomplete=chat_incomplete,
        )

    eta.set("__dialogs__", 0)
    for u, _, top_id in user_dialogs:
        ce = cached_chats.get(str(u.id))
        hit = ce and top_id > 0 and ce.get("top_msg_id") == top_id and (not exact or ce.get("exact"))
        eta.set(str(u.id), 0 if hit else 1)
    ticker = asyncio.create_task(_eta_ticker()) if raw_progress_cb else None
    try:
        if user_dialogs:
            await asyncio.gather(*(_scan_chat(u, ip, top_id) for u, ip, top_id in user_dialogs))
    finally:
        if ticker:
            ticker.cancel()

    for uid, u_call in calls_by_user.items():
        if u_call["count"] > 0:
            state["contacts_stats"].append({
                "id": str(uid),
                "name": u_call["name"],
                "username": u_call["username"],
                "sent": 0,
                "received": 0,
                "total": 0,
                "call_seconds": u_call["seconds"],
                "call_count": u_call["count"],
                "voice_count": 0,
                "video_note_count": 0,
                "sampled": False,
            })

    top_contacts = sorted(state["contacts_stats"], key=lambda x: x["total"], reverse=True)[:15]
    top_call_contacts = sorted(
        [c for c in state["contacts_stats"] if c["call_seconds"] > 0],
        key=lambda x: x["call_seconds"],
        reverse=True,
    )[:10]

    top_words = [
        {"word": w, "count": cnt}
        for w, cnt in sorted(state["word_counts"].items(), key=lambda x: x[1], reverse=True)[:5]
    ]

    sticker_pool = state["sticker_counts_out"] or state["sticker_counts_all"]
    top_sticker_ids = sorted(sticker_pool.items(), key=lambda x: x[1], reverse=True)[:3]

    gif_pool = state["gif_counts_out"] or state["gif_counts_all"]
    top_gif_ids = sorted(gif_pool.items(), key=lambda x: x[1], reverse=True)[:3]

    if progress_cb:
        progress_cb({
            "dialogs_done": total_dialogs,
            "dialogs_total": total_dialogs,
            "current_chat": "Загружаем аватарки и превью стикеров...",
            "messages_scanned": state["total_messages"],
            "elapsed_sec": round(time.monotonic() - t0, 1),
        })

    avatar_target_ids: list[int] = []
    for c in top_contacts[:5]:
        uid = int(c["id"])
        if uid in user_entities_by_id and uid not in avatar_target_ids:
            avatar_target_ids.append(uid)
    for c in top_call_contacts[:3]:
        uid = int(c["id"])
        if uid in user_entities_by_id and uid not in avatar_target_ids:
            avatar_target_ids.append(uid)

    async def _get_or_dl_avatar(uid_key: str, ent) -> Optional[str]:
        if uid_key in cached_avatars:
            return cached_avatars[uid_key]
        url = await _download_avatar_data_url(client, ent, rpc_sem, pacer, deadline)
        if url:
            cached_avatars[uid_key] = url
        return url

    # Media previews get their own short budget so a long scan can't starve them
    media_deadline = max(deadline, time.monotonic() + 25.0)
    input_peer_by_id = {u.id: ip for u, ip, _ in user_dialogs}

    def _doc_from_msg(msg, did: str):
        doc = getattr(getattr(msg, "media", None), "document", None)
        return doc if doc is not None and str(getattr(doc, "id", "")) == did else None

    library_docs: dict[str, object] = {}
    library_loaded = {"done": False}
    library_lock = asyncio.Lock()

    async def _load_account_library():
        """Recent + faved stickers and saved GIFs: the account's most-used media, 3 cheap RPCs."""
        async with library_lock:
            if library_loaded["done"]:
                return
            library_loaded["done"] = True
            for req, attr in (
                (functions.messages.GetRecentStickersRequest(hash=0), "stickers"),
                (functions.messages.GetFavedStickersRequest(hash=0), "stickers"),
                (functions.messages.GetSavedGifsRequest(hash=0), "gifs"),
            ):
                res, err = await _rpc(client, req, rpc_sem, pacer, media_deadline)
                if err or res is None:
                    continue
                for d in getattr(res, attr, None) or []:
                    if getattr(d, "id", None) is not None:
                        library_docs.setdefault(str(d.id), d)

    def _remember_ref(owner_uid: int, did: str, msg_id: int):
        state["media_refs"][did] = (owner_uid, msg_id)
        entry = cached_chats.get(str(owner_uid))
        if entry is not None:
            entry.setdefault("media_refs", {})[did] = msg_id

    async def _locate_doc(did: str, is_stk: bool):
        """Re-fetch a sticker/GIF document whose chat came from the checkpoint cache."""
        ref = state["media_refs"].get(did)
        if ref and ref[0] in input_peer_by_id:
            res, err = await _rpc(
                client,
                functions.messages.GetMessagesRequest(id=[types.InputMessageID(ref[1])]),
                rpc_sem, pacer, media_deadline,
            )
            if not err and res is not None:
                for msg in getattr(res, "messages", []) or []:
                    doc = _doc_from_msg(msg, did)
                    if doc is not None:
                        return doc
        # Account library (recent/faved stickers, saved GIFs) covers almost every frequently sent item
        await _load_account_library()
        if did in library_docs:
            return library_docs[did]
        # Legacy cache entries without refs: look in the chat that used it most
        owners = [
            (entry.get("c_stickers_all" if is_stk else "c_gifs_all", {}).get(did, 0), int(uid))
            for uid, entry in cached_chats.items()
        ]
        owners = [o for o in owners if o[0] > 0 and o[1] in input_peer_by_id]
        if not owners:
            return None
        _, owner_uid = max(owners)
        peer = input_peer_by_id[owner_uid]
        offset_id = 0
        for _ in range(8):
            if is_stk:
                req = functions.messages.GetHistoryRequest(
                    peer=peer, offset_id=offset_id, offset_date=None, add_offset=0,
                    limit=100, max_id=0, min_id=0, hash=0,
                )
            else:
                req = functions.messages.SearchRequest(
                    peer=peer, q="", filter=InputMessagesFilterGif(), min_date=None, max_date=None,
                    offset_id=offset_id, add_offset=0, limit=100, max_id=0, min_id=0, hash=0,
                )
            res, err = await _rpc(client, req, rpc_sem, pacer, media_deadline)
            msgs = getattr(res, "messages", None) or []
            if err or not msgs:
                return None
            for msg in msgs:
                doc = _doc_from_msg(msg, did)
                if doc is not None:
                    _remember_ref(owner_uid, did, msg.id)
                    return doc
            offset_id = msgs[-1].id
        return None

    async def _get_or_dl_thumb(did: str, doc, is_stk: bool) -> Optional[str]:
        if did in cached_thumbs:
            return cached_thumbs[did]
        if doc is None:
            doc = await _locate_doc(did, is_stk)
        if doc is None:
            logger.info("No document found for %s preview %s", "sticker" if is_stk else "gif", did)
            return None
        url = await _download_doc_preview_data_url(client, doc, is_stk, rpc_sem, pacer, media_deadline)
        if not url:
            logger.warning("Preview download failed for %s %s", "sticker" if is_stk else "gif", did)
        if url:
            cached_thumbs[did] = url
        return url

    eta.media_left = 1 + len(avatar_target_ids) + len(top_sticker_ids) + len(top_gif_ids)
    media_dl_results = await asyncio.gather(
        _get_or_dl_avatar(f"me_{me.id}", me),
        *(_get_or_dl_avatar(str(uid), user_entities_by_id[uid]) for uid in avatar_target_ids),
        *(_get_or_dl_thumb(did, state["sticker_meta"].get(did, {}).get("doc"), True) for did, _ in top_sticker_ids),
        *(_get_or_dl_thumb(did, state["gif_meta"].get(did, {}).get("doc"), False) for did, _ in top_gif_ids),
    )

    if save_checkpoint_cb:
        save_checkpoint_cb(ckpt)

    me_avatar_url = media_dl_results[0]
    offset_idx = 1
    avatar_map: dict[str, Optional[str]] = {}
    for uid in avatar_target_ids:
        avatar_map[str(uid)] = media_dl_results[offset_idx]
        offset_idx += 1

    for c in top_contacts:
        c["avatar_url"] = avatar_map.get(c["id"])
    for c in top_call_contacts:
        c["avatar_url"] = avatar_map.get(c["id"])

    top_stickers = []
    for did, cnt in top_sticker_ids:
        thumb_url = media_dl_results[offset_idx]
        offset_idx += 1
        top_stickers.append({
            "id": str(did),
            "emoji": state["sticker_meta"].get(did, {}).get("emoji", ""),
            "count": cnt,
            "thumb_url": thumb_url,
        })

    top_gifs = []
    for rank_idx, (did, cnt) in enumerate(top_gif_ids, start=1):
        thumb_url = media_dl_results[offset_idx]
        offset_idx += 1
        top_gifs.append({
            "id": str(did),
            "label": f"GIF #{rank_idx}",
            "count": cnt,
            "thumb_url": thumb_url,
        })

    elapsed = round(time.monotonic() - t0, 1)
    if progress_cb:
        progress_cb({
            "dialogs_done": total_dialogs,
            "dialogs_total": total_dialogs,
            "current_chat": f"Готово за {elapsed} сек",
            "messages_scanned": state["total_messages"],
            "elapsed_sec": elapsed,
        })

    most_active_day = None
    if state["by_day"]:
        best_day, best_count = max(state["by_day"].items(), key=lambda x: x[1])
        most_active_day = {"date": best_day, "count": best_count}

    est_minutes = _estimate_active_minutes(state["outgoing_timestamps"]) + round(state["extra_scaled_minutes"])

    return {
        "schema_ver": 5,
        "source": "telethon",
        "year": year,
        "timezone": resolved_tz_name,
        "elapsed_sec": elapsed,
        "user": {
            "name": me_name,
            "username": getattr(me, "username", None),
            "avatar_url": me_avatar_url,
        },
        "summary": {
            "total_messages": state["total_messages"],
            "sent_messages": state["sent_messages"],
            "received_messages": state["received_messages"],
            "total_chats": len(state["contacts_stats"]),
            "active_days": len(state["by_day"]),
            "longest_streak": _compute_longest_streak(list(state["by_day"].keys())),
            "most_active_day": most_active_day,
            "estimated_active_minutes": est_minutes,
            "sampled_mega_chats": state["sampled_mega_chats"],
            "incomplete_chats": state["incomplete_chats"],
        },
        "calls": {
            "total_calls": state["total_calls"],
            "total_seconds": state["total_call_seconds"],
            "video_calls": state["video_calls"],
            "missed_calls": state["missed_calls"],
            "top_contacts": top_call_contacts,
        },
        "media": state["media_counts"],
        "activity": {
            "by_hour": state["by_hour"],
            "by_weekday": state["by_weekday"],
            "by_month": state["by_month"],
        },
        "top_contacts": top_contacts,
        "top_words": top_words,
        "top_stickers": top_stickers,
        "top_gifs": top_gifs,
    }
