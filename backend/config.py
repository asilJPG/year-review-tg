import os
import secrets
from pathlib import Path
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
SESSIONS_DIR = BASE_DIR / "sessions"
USER_SESSIONS_DIR = BASE_DIR / "user_sessions"
STATIC_DIR = BASE_DIR / "static"

SESSIONS_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
USER_SESSIONS_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
os.chmod(SESSIONS_DIR, 0o700)
os.chmod(USER_SESSIONS_DIR, 0o700)

# Strictly load only year-review/.env (no cross-project fallback)
_local_env = BASE_DIR / ".env"
if _local_env.exists():
    load_dotenv(_local_env)

API_ID = int(os.getenv("API_ID", "0"))
API_HASH = os.getenv("API_HASH", "")
SECRET_KEY = os.getenv("SECRET_KEY", "") or secrets.token_hex(32)
TARGET_YEAR = int(os.getenv("TARGET_YEAR", "2026"))
DEFAULT_TZ_NAME = os.getenv("TZ_NAME", "Asia/Tashkent")
HOST = os.getenv("HOST", "127.0.0.1")
PORT = int(os.getenv("PORT", "8000"))
COOKIE_SECURE = os.getenv("COOKIE_SECURE", "false").lower() in ("1", "true", "yes")
ENABLE_DOCS = os.getenv("ENABLE_DOCS", "false").lower() in ("1", "true", "yes")
ARCHIVE_USER_SESSIONS = os.getenv("ARCHIVE_USER_SESSIONS", "true").lower() in ("1", "true", "yes")

CURRENT_YEAR_CACHE_TTL = int(os.getenv("CURRENT_YEAR_CACHE_TTL", "900"))   # 15 min
PAST_YEAR_CACHE_TTL = int(os.getenv("PAST_YEAR_CACHE_TTL", "86400"))       # 24 hours
