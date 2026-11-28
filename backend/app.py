import time
from collections import deque
from contextlib import asynccontextmanager
from typing import Optional

from fastapi import Cookie, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .auth_manager import auth_manager, sign_cookie_value, unsign_cookie_value
from .config import COOKIE_SECURE, DEFAULT_TZ_NAME, ENABLE_DOCS, HOST, PORT, STATIC_DIR, TARGET_YEAR

AUTH_COOKIE_NAME = "yr_token"
QR_COOKIE_NAME = "yr_qr_secret"
COOKIE_MAX_AGE = 30 * 24 * 3600

# Sliding-window rate limit buckets (per client IP)
_qr_start_hits: dict[str, deque[float]] = {}
_qr_2fa_hits: dict[str, deque[float]] = {}


def _check_rate_limit(bucket_map: dict[str, deque[float]], key: str, max_hits: int, window_sec: float) -> None:
    now = time.monotonic()
    dq = bucket_map.setdefault(key, deque())
    while dq and now - dq[0] > window_sec:
        dq.popleft()
    if len(dq) >= max_hits:
        raise HTTPException(
            status_code=429,
            detail="Слишком много запросов. Подождите минуту и попробуйте снова.",
        )
    dq.append(now)
    # Periodic cleanup of stale IP keys
    if len(bucket_map) > 500:
        stale = [k for k, v in bucket_map.items() if not v or now - v[-1] > window_sec]
        for k in stale:
            bucket_map.pop(k, None)


def _client_ip(request: Request) -> str:
    return (request.client.host if request.client else None) or "unknown"


@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    await auth_manager.shutdown()


app = FastAPI(
    title="Telegram Year Review",
    lifespan=lifespan,
    docs_url="/docs" if ENABLE_DOCS else None,
    redoc_url="/redoc" if ENABLE_DOCS else None,
    openapi_url="/openapi.json" if ENABLE_DOCS else None,
)

STATIC_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


class PhoneStartRequest(BaseModel):
    phone: str = Field(min_length=5, max_length=32)


class PhoneCodeRequest(BaseModel):
    qr_id: str
    code: str = Field(min_length=3, max_length=12)


class TwoFARequest(BaseModel):
    qr_id: str
    password: str = Field(min_length=1, max_length=256)


class CollectRequest(BaseModel):
    year: int = Field(default=TARGET_YEAR, ge=2013, le=2100)
    tz_name: str = Field(default=DEFAULT_TZ_NAME, max_length=64)
    force: bool = False


def _set_auth_cookie(response: Response, raw_token: str) -> None:
    response.set_cookie(
        key=AUTH_COOKIE_NAME,
        value=sign_cookie_value(raw_token),
        max_age=COOKIE_MAX_AGE,
        httponly=True,
        samesite="lax",
        secure=COOKIE_SECURE,
        path="/",
    )


def _set_qr_cookie(response: Response, raw_secret: str) -> None:
    response.set_cookie(
        key=QR_COOKIE_NAME,
        value=sign_cookie_value(raw_secret),
        max_age=600,
        httponly=True,
        samesite="lax",
        secure=COOKIE_SECURE,
        path="/",
    )


@app.get("/")
async def index():
    return FileResponse(str(STATIC_DIR / "index.html"))


@app.get("/api/health")
async def health():
    return {"ok": True, "default_year": TARGET_YEAR, "default_tz": DEFAULT_TZ_NAME}


@app.get("/api/auth/session")
async def get_my_session(yr_token: Optional[str] = Cookie(default=None)):
    raw_token = unsign_cookie_value(yr_token)
    sess = await auth_manager.restore_by_token(raw_token)
    if not sess:
        return {"authorized": False}
    return {
        "authorized": True,
        "user": sess.user_info,
    }


@app.post("/api/auth/forget")
async def forget_my_session(
    response: Response,
    yr_token: Optional[str] = Cookie(default=None),
):
    raw_token = unsign_cookie_value(yr_token)
    await auth_manager.forget_browser_session(raw_token)
    response.delete_cookie(key=AUTH_COOKIE_NAME, path="/")
    response.delete_cookie(key=QR_COOKIE_NAME, path="/")
    return {"ok": True}


@app.post("/api/auth/qr/start")
async def qr_start(
    request: Request,
    response: Response,
    yr_qr_secret: Optional[str] = Cookie(default=None),
):
    _check_rate_limit(_qr_start_hits, _client_ip(request), max_hits=5, window_sec=60.0)
    try:
        raw_prev = unsign_cookie_value(yr_qr_secret)
        pending, qr_secret = await auth_manager.start_qr_login(prev_qr_secret=raw_prev)
        _set_qr_cookie(response, qr_secret)
        return {
            "qr_id": pending.qr_id,
            "qr_svg": pending.qr_svg,
            "qr_url": pending.qr_url,
            "qr_version": pending.qr_version,
            "status": pending.status,
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/auth/qr/status/{qr_id}")
async def qr_status(
    qr_id: str,
    response: Response,
    yr_qr_secret: Optional[str] = Cookie(default=None),
):
    try:
        raw_secret = unsign_cookie_value(yr_qr_secret)
        pending = auth_manager.verify_pending_qr(qr_id, raw_secret)
    except KeyError as e:
        msg = e.args[0] if e.args else "QR-сессия не найдена"
        raise HTTPException(status_code=404, detail=msg)
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))

    if pending.status == "authorized" and pending.browser_token:
        _set_auth_cookie(response, pending.browser_token)

    return {
        "qr_id": pending.qr_id,
        "status": pending.status,
        "qr_version": pending.qr_version,
        "qr_svg": pending.qr_svg if pending.status == "waiting" else None,
        "qr_url": pending.qr_url if pending.status == "waiting" else None,
        "error": pending.error,
        "user": pending.user_info,
    }


_phone_start_hits: dict[str, deque[float]] = {}
_phone_code_hits: dict[str, deque[float]] = {}


@app.post("/api/auth/phone/start")
async def phone_start(
    body: PhoneStartRequest,
    request: Request,
    response: Response,
    yr_qr_secret: Optional[str] = Cookie(default=None),
):
    _check_rate_limit(_phone_start_hits, _client_ip(request), max_hits=3, window_sec=120.0)
    try:
        raw_prev = unsign_cookie_value(yr_qr_secret)
        pending, secret = await auth_manager.start_phone_login(body.phone, prev_qr_secret=raw_prev)
        _set_qr_cookie(response, secret)
        return {"qr_id": pending.qr_id, "status": pending.status}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception:
        raise HTTPException(status_code=500, detail="Не удалось отправить код. Попробуй ещё раз.")


@app.post("/api/auth/phone/code")
async def phone_code(
    body: PhoneCodeRequest,
    request: Request,
    response: Response,
    yr_qr_secret: Optional[str] = Cookie(default=None),
):
    _check_rate_limit(_phone_code_hits, _client_ip(request), max_hits=8, window_sec=60.0)
    try:
        raw_secret = unsign_cookie_value(yr_qr_secret)
        pending = await auth_manager.submit_phone_code(body.qr_id, raw_secret, body.code)
        if pending.browser_token:
            _set_auth_cookie(response, pending.browser_token)
            response.delete_cookie(key=QR_COOKIE_NAME, path="/")
        return {"qr_id": pending.qr_id, "status": pending.status, "user": pending.user_info}
    except KeyError as e:
        raise HTTPException(status_code=404, detail=e.args[0] if e.args else "Вход устарел")
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/auth/qr/2fa")
async def qr_2fa(
    request: Request,
    body: TwoFARequest,
    response: Response,
    yr_qr_secret: Optional[str] = Cookie(default=None),
):
    _check_rate_limit(_qr_2fa_hits, _client_ip(request), max_hits=8, window_sec=60.0)
    try:
        raw_secret = unsign_cookie_value(yr_qr_secret)
        pending = await auth_manager.submit_2fa(body.qr_id, raw_secret, body.password)
        if pending.browser_token:
            _set_auth_cookie(response, pending.browser_token)
            response.delete_cookie(key=QR_COOKIE_NAME, path="/")
        return {
            "qr_id": pending.qr_id,
            "status": pending.status,
            "user": pending.user_info,
        }
    except KeyError as e:
        msg = e.args[0] if e.args else "QR-сессия не найдена"
        raise HTTPException(status_code=404, detail=msg)
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Ошибка 2FA: {e}")


@app.post("/api/collect/start")
async def collect_start(
    body: CollectRequest,
    yr_token: Optional[str] = Cookie(default=None),
):
    try:
        raw_token = unsign_cookie_value(yr_token)
        sess = await auth_manager.start_collection(
            browser_token=raw_token,
            year=body.year,
            tz_name=body.tz_name,
            force=body.force,
        )
        return {
            "collect_status": sess.collect_status,
            "progress": sess.collect_progress,
        }
    except PermissionError as e:
        raise HTTPException(status_code=401, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.get("/api/collect/status")
async def collect_status(have: int = -1, yr_token: Optional[str] = Cookie(default=None)):
    raw_token = unsign_cookie_value(yr_token)
    sess = await auth_manager.restore_by_token(raw_token)
    if not sess:
        raise HTTPException(status_code=401, detail="Сессия не авторизована")
    return {
        "collect_status": sess.collect_status,
        "progress": sess.collect_progress,
        "error": sess.collect_error,
        "result": sess.collect_result if (sess.collect_status == "done" and have != sess.result_version) else None,
        "result_version": sess.result_version,
        "refine_status": sess.refine_status,
        "refine_progress": sess.refine_progress,
    }


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("backend.app:app", host=HOST, port=PORT)
