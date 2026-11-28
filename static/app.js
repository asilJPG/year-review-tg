const $ = (id) => document.getElementById(id);

let currentQrId = null;
let lastQrVersion = 0;
let qrPollInFlight = false;
let collectPollInFlight = false;
let hasAuthorizedSession = false;
let lastReportData = null;
let lastJsonFile = null;
let exportWorker = null;
let qrPollTimer = null;
let collectPollTimer = null;
let autoResumeLeft = 0; // background "continue from checkpoint" passes when Telegram limits cut a run short

// Smooth odometer state for Processing stage
let displayedMsgCount = 0;
let targetMsgCount = 0;
let counterRafId = null;
let vibeTimer = null;
let vibeIdx = 0;

const PROCESSING_VIBES = [
  "Поднимаем архивы твоих переписок...",
  "Считаем часы и минуты в звонках...",
  "Ищем человека №1 твоего года...",
  "Собираем твой словарь и стикеры...",
  "Верстаем зиновый выпуск итогов...",
];

// Bespoke Editorial SVG Icon System (Zero Emojis)
const ICONS = {
  crownStar: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 18h18l-2-11-5 4-2-6-2 6-5-4-2 11Z"/><path d="M3 21h18"/></svg>`,
  stickerPeel: `<svg viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v9l-8 8H8a3 3 0 0 1-3-3V6Z"/><path d="M15 23v-6a2 2 0 0 1 2-2h6"/><circle cx="10.5" cy="11" r="1.3" fill="currentColor"/><circle cx="16.5" cy="11" r="1.3" fill="currentColor"/></svg>`,
  filmPrism: `<svg viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="22" height="18" rx="2.5"/><path d="M8 5v18M20 5v18M3 10h5M3 18h5M20 10h5M20 18h5"/><path d="M12 11l5 3-5 3v-6Z" fill="currentColor"/></svg>`,
  vinylWave: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M12 6.5a5.5 5.5 0 0 1 5.5 5.5"/></svg>`,
  micReel: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8"/></svg>`,
  moonAstrolabe: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z"/><path d="M17 4l1 2.5L20.5 7.5 18 8.5 17 11l-1-2.5-2.5-1 2.5-1L17 4Z"/></svg>`,
  flameSpark: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2c1.5 3.5 4.5 5.5 4.5 10a5.5 5.5 0 1 1-11 0c0-2.5 1.2-4.5 2.5-6 0 2 1.5 3 2.5 3-.5-2.5.2-5 1.5-7Z"/></svg>`,
  boltPrism: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2L4 14h7l-1 8 9-12h-7l1-8Z"/></svg>`,
  compassStar: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l2.6 6.8L21.5 12l-6.9 3.2L12 22l-2.6-6.8L2.5 12l6.9-3.2L12 2Z"/></svg>`,
  download: `<svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 3v8.5M5.5 8.5L9 12l3.5-3.5M3.5 14.5h11"/></svg>`,
  share: `<svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 11.5V3M5.5 6.5L9 3l3.5 3.5M4 11v3.5h10V11"/></svg>`,
};

// Decorative Self-Drawing Zine Vector Art
const DECO = {
  topLoopPaper: `
    <svg class="zine-deco-svg" style="top:38px; left:0; width:100%; height:130px;" viewBox="0 0 420 130" fill="none">
      <path class="zine-draw-path" d="M-10 85 C 75 15, 145 115, 115 55 C 90 10, 205 15, 215 70 C 225 118, 315 20, 435 55" stroke="#161616" stroke-width="1.35"/>
    </svg>`,
  topLoopInk: `
    <svg class="zine-deco-svg" style="top:34px; left:0; width:100%; height:140px;" viewBox="0 0 420 140" fill="none">
      <path class="zine-draw-path" d="M-20 110 C 120 35, 290 10, 260 45 C 230 80, 95 75, 440 15" stroke="#f3f2ed" stroke-width="1.3"/>
    </svg>`,
  sketchStarLeft: `
    <svg class="zine-deco-svg" style="top:54px; left:18px; width:130px; height:130px;" viewBox="0 0 120 120" fill="none">
      <path class="zine-draw-path" d="M60 6 L76 98 L10 38 L108 42 L24 98 Z" stroke="#161616" stroke-width="1.4"/>
    </svg>`,
  cylinderDots: `
    <svg class="zine-deco-svg" style="bottom:16px; right:10px; width:165px; height:175px;" viewBox="0 0 165 175" fill="none">
      <g class="rev-pop d-3">
        <ellipse cx="95" cy="48" rx="14" ry="8" fill="#161616"/><ellipse cx="95" cy="42" rx="14" ry="8" fill="#ff3b2f"/>
        <ellipse cx="135" cy="82" rx="14" ry="8" fill="#161616"/><ellipse cx="135" cy="76" rx="14" ry="8" fill="#ff3b2f"/>
        <ellipse cx="75" cy="118" rx="14" ry="8" fill="#161616"/><ellipse cx="75" cy="112" rx="14" ry="8" fill="#ff3b2f"/>
        <ellipse cx="122" cy="142" rx="14" ry="8" fill="#ff3b2f"/><ellipse cx="122" cy="136" rx="14" ry="8" fill="#161616"/>
      </g>
    </svg>`,
};

// Stories Player state
const TOTAL_SLIDES = 8;
const SLIDE_DURATION_MS = 7000;
// Spotify-style full-bleed colour per slide: tone = text colour scheme, bg = field, b1..b3 = floating shapes
const SLIDE_THEMES = [
  { tone: "paper", bg: "#c4f542", b1: "#ff5fa2", b2: "#8b7bf5", b3: "#ffd026" },
  { tone: "ink", bg: "#1d0b3a", b1: "#6c3cff", b2: "#ff3b8d", b3: "#3a1a7a" },
  { tone: "paper", bg: "#ff6fae", b1: "#ffd026", b2: "#ff3b2f", b3: "#ffc2dc" },
  { tone: "paper", bg: "#ffd026", b1: "#ff7a1a", b2: "#80e500", b3: "#fff1a8" },
  { tone: "ink", bg: "#062a1e", b1: "#1ed760", b2: "#0d6b47", b3: "#94f719" },
  { tone: "ink", bg: "#2f47e8", b1: "#ff5fa2", b2: "#7ea0ff", b3: "#1a2bb0" },
  { tone: "paper", bg: "#b9a8ff", b1: "#ff6fae", b2: "#ffffff", b3: "#7b63ff" },
  { tone: "paper", bg: "#f3f2ed", b1: "#c4f542", b2: "#ff6fae", b3: "#b9a8ff" },
];
const SLIDE_TONES = SLIDE_THEMES.map((t) => t.tone);
let lastTapPoint = null;
let holdTimer = null;
let holdPaused = false;
let suppressTapClick = false;

let currentSlideIdx = 0;
let storyPaused = false;
let storyRafId = null;
let numberAnimRafIds = [];
let slideStartTs = 0;
let slideElapsedBeforePause = 0;
let touchStartX = null;

// --- Theme Switcher ---
const THEME_KEY = "yr_theme";
function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem(THEME_KEY, theme);
  $("iconMoon").classList.toggle("hidden", theme === "dark");
  $("iconSun").classList.toggle("hidden", theme !== "dark");
}
applyTheme(localStorage.getItem(THEME_KEY) || "light");
$("btnThemeToggle").addEventListener("click", () => {
  const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
  applyTheme(next);
});

$("brandHomeLink").addEventListener("click", (e) => {
  e.preventDefault();
  closeStories();
  resetToLanding();
});

// --- Auth Tabs ---
function switchAuthTab(mode) {
  const isQr = mode === "qr";
  $("tabBtnQr").classList.toggle("active", isQr);
  $("tabBtnQr").setAttribute("aria-selected", String(isQr));
  $("tabBtnJson").classList.toggle("active", !isQr);
  $("tabBtnJson").setAttribute("aria-selected", String(!isQr));
  $("panelQr").classList.toggle("hidden", !isQr);
  $("panelJson").classList.toggle("hidden", isQr);
}
$("tabBtnQr").addEventListener("click", () => switchAuthTab("qr"));
$("tabBtnJson").addEventListener("click", () => switchAuthTab("json"));

function syncHeroYearLabel() {
  $("heroYearLabel").textContent = `ВЫПУСК ${$("yearSelect").value}`;
}
syncHeroYearLabel();

function getUserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Tashkent";
  } catch {
    return "Asia/Tashkent";
  }
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h} ч ${m} мин`;
  if (m > 0) return `${m} мин`;
  return `${s} сек`;
}

function formatMinutes(minutes) {
  const mTotal = Math.max(0, Math.round(minutes));
  const h = Math.floor(mTotal / 60);
  const m = mTotal % 60;
  if (h > 0) return `${h} ч ${m} мин`;
  return `${m} мин`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const ZINE_AVATAR_COLORS = [
  "#ff3b2f",
  "#ffd026",
  "#80e500",
  "#a594f9",
  "#38bdf8",
  "#fb7185",
  "#34d399",
];

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

function safeImageSrc(url) {
  return typeof url === "string" && SAFE_DATA_IMAGE_RE.test(url) ? url : null;
}

const SAFE_DATA_VIDEO_RE = /^data:video\/mp4;base64,[A-Za-z0-9+/=]+$/;

// GIF previews arrive either as a still image or as a small looping mp4
function gifMediaHtml(url, cls, alt) {
  if (typeof url === "string" && SAFE_DATA_VIDEO_RE.test(url)) {
    return `<video class="${cls}" src="${url}" autoplay muted loop playsinline aria-label="${escapeHtml(alt)}"></video>`;
  }
  const img = safeImageSrc(url);
  return img ? `<img class="${cls}" src="${img}" alt="${escapeHtml(alt)}" />` : null;
}

function avatarFor(name, idx = 0, avatarUrl = null) {
  const safeSrc = safeImageSrc(avatarUrl);
  if (safeSrc) {
    return `<img class="tg-avatar tg-avatar-img" src="${safeSrc}" alt="${escapeHtml(name || "")}" />`;
  }
  const clean = String(name || "?").trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  const initials = parts.length >= 2
    ? (Array.from(parts[0])[0] + Array.from(parts[1])[0])
    : Array.from(clean).slice(0, 2).join("");
  const bg = ZINE_AVATAR_COLORS[idx % ZINE_AVATAR_COLORS.length];
  return `<div class="tg-avatar" style="background: ${bg}; color:#161616;">${escapeHtml(initials || "?")}</div>`;
}

function formatNameWithHandle(name, username, handleClass = "contact-handle") {
  const safeName = escapeHtml(name || "Без имени");
  if (!username) return safeName;
  return `${safeName} <span class="${handleClass}">@${escapeHtml(username)}</span>`;
}

function computePersona(data) {
  const s = data.summary || {};
  const callsSec = data.calls?.total_seconds || 0;
  const voiceTotal = (data.media?.voice || 0) + (data.media?.video_note || 0);
  const hours = data.activity?.by_hour || [];
  const nightMsgs = (hours[23] || 0) + (hours[0] || 0) + (hours[1] || 0) + (hours[2] || 0) + (hours[3] || 0) + (hours[4] || 0);

  if (callsSec >= 3600 * 12) {
    return {
      title: "Мастер созвонов",
      icon: ICONS.vinylWave,
      echoColor: "#80e500",
      desc: "Зачем печатать длинные абзацы, если можно созвониться и обсудить всё вживую? Твой эфир звучал часами.",
    };
  }
  if (voiceTotal >= 300 && voiceTotal > (s.total_messages || 1) * 0.1) {
    return {
      title: "Голосовой режиссёр",
      icon: ICONS.micReel,
      echoColor: "#ffd026",
      desc: "Твои голосовые и кружочки — это полноценные авторские подкасты и живые включения для друзей.",
    };
  }
  if (nightMsgs > (s.total_messages || 1) * 0.26) {
    return {
      title: "Ночной философ",
      icon: ICONS.moonAstrolabe,
      echoColor: "#a594f9",
      desc: "Самые глубокие мысли и длинные переписки просыпаются у тебя тогда, когда весь город выключает свет.",
    };
  }
  if ((s.longest_streak || 0) >= 60) {
    return {
      title: "Железный стрик",
      icon: ICONS.flameSpark,
      echoColor: "#ff3b2f",
      desc: "Редкое постоянство: ты выходил на связь день за днём без единого перерыва.",
    };
  }
  if ((s.total_messages || 0) >= 25000) {
    return {
      title: "Легенда лички",
      icon: ICONS.boltPrism,
      echoColor: "#ff3b2f",
      desc: "Десятки тысяч реплик за один год — твои чаты не замирают ни на минуту.",
    };
  }
  return {
    title: "Душа диалогов",
    icon: ICONS.compassStar,
    echoColor: "#a594f9",
    desc: "Ты ценишь точные слова, живой отклик и всегда остаёшься рядом для своего круга людей.",
  };
}

function showMainScreen(screenId) {
  ["landingSection", "processingSection", "dashboardSection"].forEach((id) => {
    $(id).classList.toggle("hidden", id !== screenId);
  });
}

function showQrState(state) {
  ["qrIdle", "qrSaved", "qrLoading", "qrDisplay", "qr2fa", "qrPhone"].forEach((id) => {
    $(id).classList.toggle("hidden", id !== state);
  });
}

// --- Smooth Processing Stage Controller ---
function startProcessingStage() {
  showMainScreen("processingSection");
  displayedMsgCount = 0;
  targetMsgCount = 0;
  $("procMessagesCount").textContent = "0";
  $("progressBar").style.width = "8%";
  $("progressTitle").textContent = "Подключаемся к диалогам...";
  $("progressMeta").textContent = "0 из 0 чатов · 0.0 сек";

  vibeIdx = 0;
  const vibeEl = $("procVibeText");
  vibeEl.style.opacity = "1";
  vibeEl.textContent = PROCESSING_VIBES[0];
  clearInterval(vibeTimer);
  vibeTimer = setInterval(() => {
    vibeEl.style.opacity = "0";
    let swapped = false;
    const swap = () => {
      if (swapped) return;
      swapped = true;
      vibeIdx = (vibeIdx + 1) % PROCESSING_VIBES.length;
      vibeEl.replaceChildren(document.createTextNode(PROCESSING_VIBES[vibeIdx]));
      requestAnimationFrame(() => { vibeEl.style.opacity = "1"; });
    };
    vibeEl.addEventListener("transitionend", swap, { once: true });
    setTimeout(swap, 600); // fallback if no transition fires (reduced motion, hidden tab)
  }, 5500);

  cancelAnimationFrame(counterRafId);
  function tickCounter() {
    if (displayedMsgCount < targetMsgCount) {
      const diff = targetMsgCount - displayedMsgCount;
      const step = Math.max(1, Math.ceil(diff * 0.16));
      displayedMsgCount = Math.min(targetMsgCount, displayedMsgCount + step);
      $("procMessagesCount").textContent = displayedMsgCount.toLocaleString("ru-RU");
    }
    counterRafId = requestAnimationFrame(tickCounter);
  }
  counterRafId = requestAnimationFrame(tickCounter);
}

function stopProcessingStage() {
  clearInterval(vibeTimer);
  cancelAnimationFrame(counterRafId);
}

// =========================================================
// KINETIC NUMBER COUNT-UP FOR STORY SLIDES
// =========================================================
function clearSlideCountUps() {
  numberAnimRafIds.forEach((id) => cancelAnimationFrame(id));
  numberAnimRafIds = [];
}

function runSlideCountUps(container) {
  clearSlideCountUps();
  const nodes = container.querySelectorAll("[data-countup]");
  nodes.forEach((el) => {
    const target = Number(el.getAttribute("data-countup") || "0");
    const suffix = el.getAttribute("data-suffix") || "";
    const prefix = el.getAttribute("data-prefix") || "";
    if (!Number.isFinite(target) || target <= 0) {
      el.textContent = `${prefix}0${suffix}`;
      return;
    }
    const start = performance.now();
    const duration = 900;
    function frame(now) {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 4);
      const cur = Math.round(target * eased);
      el.textContent = `${prefix}${cur.toLocaleString("ru-RU")}${suffix}`;
      if (t < 1) {
        numberAnimRafIds.push(requestAnimationFrame(frame));
      }
    }
    numberAnimRafIds.push(requestAnimationFrame(frame));
  });
}

// =========================================================
// SPOTIFY 2025 MIXTAPE / ZINE STORIES BUILDER
// =========================================================
function stickerFallbackHtml(st) {
  const emoji = st && typeof st.emoji === "string" ? st.emoji.trim() : "";
  if (emoji && emoji !== "sticker" && emoji.length <= 8) {
    return `<span class="sg-emoji" aria-hidden="true">${escapeHtml(emoji)}</span>`;
  }
  return ICONS.stickerPeel;
}

function getPeakIndex(arr) {
  let idx = 0;
  for (let i = 1; i < arr.length; i++) {
    if ((arr[i] || 0) > (arr[idx] || 0)) idx = i;
  }
  return idx;
}

function buildStoriesSlides(data) {
  const s = data.summary || {};
  const calls = data.calls || {};
  const m = data.media || {};
  const top = data.top_contacts || [];
  const topWords = (data.top_words || []).slice(0, 5);
  const top3Words = topWords.slice(0, 3);
  const topStickers = (data.top_stickers || []).slice(0, 3);
  const topGifs = (data.top_gifs || []).slice(0, 3);
  const persona = computePersona(data);
  const userName = escapeHtml(data.user?.name || "Друг");
  const mePortraitHtml = avatarFor(data.user?.name || "Ты", 0, data.user?.avatar_url);

  const booksEq = Math.max(0.1, ((s.total_messages * 45) / 500000)).toFixed(1);
  const peakHour = getPeakIndex(data.activity?.by_hour || [0]);
  const monthNames = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
  const peakMonth = monthNames[getPeakIndex(data.activity?.by_month || [0])];

  const hoursArr = data.activity?.by_hour || new Array(24).fill(0);
  const maxHr = Math.max(1, ...hoursArr);
  const miniHoursHtml = hoursArr
    .map((v, i) => {
      const hPct = v > 0 ? Math.max(8, Math.round((v / maxHr) * 100)) : 4;
      const delay = (i * 0.018).toFixed(2);
      return `<span class="${i === peakHour && v > 0 ? "peak" : ""}" style="height:${hPct}%; animation-delay:${delay}s;"></span>`;
    })
    .join("");

  // ---- Slide 2: word of the year (one hero word + runners-up with bars) ----
  const ruNum = (n) => Number(n || 0).toLocaleString("ru-RU");
  const pluralRaz = (n) => {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return "раз";
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "раза";
    return "раз";
  };
  const heroWord = topWords[0];
  let wordsSlideBody;
  if (heroWord) {
    const hw = escapeHtml(heroWord.word);
    const rep = Array.from({ length: 6 }, () => hw).join(" · ");
    const maxCnt = Math.max(1, heroWord.count);
    const restRows = topWords.slice(1, 5).map((w, i) => `
        <div class="wd-item rev-up d-${Math.min(5, i + 3)}">
          <span class="wd-n">${i + 2}</span>
          <span class="wd-w">${escapeHtml(w.word)}</span>
          <span class="wd-bar"><i style="--w:${Math.max(6, Math.round((w.count / maxCnt) * 100))}%"></i></span>
          <span class="wd-c">${ruNum(w.count)}</span>
        </div>`).join("");
    wordsSlideBody = `
      <div class="z-layer" style="text-align:center; padding-top:6px;">
        <span class="z-black-tag rev-tape d-1">Твой словарь · ${data.year}</span>
      </div>
      <div class="z-layer wd-hero">
        <div class="wd-marquee" aria-hidden="true">
          <div class="wd-row"><span>${rep} · </span><span>${rep} · </span></div>
          <div class="wd-row is-rev"><span>${rep} · </span><span>${rep} · </span></div>
        </div>
        <div class="wd-label rev-up d-1">Слово года</div>
        <div class="wd-word rev-pop d-2" style="--len:${Math.max(3, Array.from(heroWord.word).length)}">${hw}</div>
        <div class="wd-count rev-up d-3"><strong data-countup="${heroWord.count}">0</strong> ${pluralRaz(heroWord.count)} за год</div>
      </div>
      <div class="z-layer wd-rest">${restRows}</div>`;
  } else {
    wordsSlideBody = `
      <div class="z-layer" style="text-align:center; padding-top:6px;">
        <span class="z-black-tag rev-tape d-1">Твой словарь · ${data.year}</span>
      </div>
      <p class="z-caption rev-up d-2">В этом году ты общался в основном медиа и короткими репликами.</p>
      <div></div>`;
  }

  // ---- Slide 3: sticker of the year hero + runners-up + GIF polaroids ----
  const stickerVis = (st, i, cls = "") => {
    const src = safeImageSrc(st && st.thumb_url);
    return src
      ? `<img class="${cls}" src="${src}" alt="Стикер №${i + 1}" />`
      : `<div class="sk-fallback ${cls}">${stickerFallbackHtml(st)}</div>`;
  };
  const gifVis = (gf, i) =>
    gifMediaHtml(gf && gf.thumb_url, "", `GIF №${i + 1}`) || `<div class="sk-fallback">${ICONS.filmPrism}</div>`;
  const st1 = topStickers[0];
  const stickerHeroHtml = st1
    ? `
      <div class="sk-hero rev-pop d-2">
        <div class="sk-ring" aria-hidden="true"></div>
        <div class="sk-disc">${stickerVis(st1, 0, "sk-hero-img")}</div>
        <span class="sk-badge">№1 · ${ruNum(st1.count)} ${pluralRaz(st1.count)}</span>
      </div>
      ${topStickers.length > 1 ? `<div class="sk-runners">
        ${topStickers.slice(1, 3).map((st, i) => `
          <div class="sk-runner rev-up d-${i + 3}">
            <div class="sk-runner-img">${stickerVis(st, i + 1)}</div>
            <div class="sk-runner-meta"><b>№${i + 2}</b><span>${ruNum(st.count)} ${pluralRaz(st.count)}</span></div>
          </div>`).join("")}
      </div>` : ""}`
    : `<p class="z-caption rev-up d-2">Стикеров в этом году почти не было.</p>`;
  const gifStripHtml = topGifs.length
    ? `<div class="sk-gifs rev-up d-4">
        <div class="sk-gifs-head">GIF года <span>${ruNum(m.gif || 0)} всего</span></div>
        <div class="sk-polaroids">
          ${topGifs.slice(0, 3).map((gf, i) => `
            <figure class="sk-polaroid">
              <div class="sk-polaroid-img">${gifVis(gf, i)}</div>
              <figcaption>№${i + 1} · ${ruNum(gf.count)}×</figcaption>
            </figure>`).join("")}
        </div>
      </div>`
    : "";

  const top1 = top[0];
  const top3ContactsHtml = top.length
    ? top.slice(0, 3).map((c, i) => `
        <div class="z-contact-card ${i === 0 ? "is-first" : ""} rev-up d-${i + 2}">
          <span class="z-contact-rank">${i + 1}</span>
          ${avatarFor(c.name, i, c.avatar_url)}
          <div class="z-contact-meta">
            <div class="z-contact-name">${formatNameWithHandle(c.name, c.username)}</div>
            <div class="z-contact-sub">${c.total.toLocaleString("ru-RU")} сообщ. · ты написал ${c.sent.toLocaleString("ru-RU")}</div>
          </div>
        </div>
      `).join("")
    : `<p class="z-caption">За ${data.year} год личных переписок не найдено.</p>`;

  const callMinutesTotal = Math.round((calls.total_seconds || 0) / 60);
  const shareBtnHtml = `<button class="z-story-pill-btn js-share-slide rev-up d-4" type="button">${ICONS.share}<span>Поделиться историей</span></button>`;

  // Mixtape card lists for Slide 7 (matching Reference #2 & #6 Slide 3)
  const mixContactsHtml = top.slice(0, 5).length
    ? top.slice(0, 5).map((c, i) => `<div class="mixtape-list-item">${i + 1} ${escapeHtml(c.name)}</div>`).join("")
    : `<div class="mixtape-list-item">—</div>`;
  const mixWordsHtml = topWords.slice(0, 5).length
    ? topWords.slice(0, 5).map((w, i) => `<div class="mixtape-list-item">${i + 1} ${escapeHtml(w.word)}</div>`).join("")
    : `<div class="mixtape-list-item">—</div>`;
  const coverPortraitHtml = top1
    ? avatarFor(top1.name, 0, top1.avatar_url)
    : mePortraitHtml;

  const isLowerBoundDays = (s.sampled_mega_chats || 0) > 0 || (s.incomplete_chats || 0) > 0;
  const gePrefix = isLowerBoundDays ? "≥ " : "";

  return [
    // Slide 0 (PAPER): Mixtape Cover Intro
    `
      ${DECO.sketchStarLeft}
      <div class="op-corner-stripes"></div>
      <div class="z-layer" style="text-align:center; padding-top:8px;">
        <span class="z-black-tag rev-tape d-1">TELEGRAM WRAPPED · ${data.year}</span>
      </div>
      <div class="z-layer">
        <div class="z-portrait-stage rev-pop d-2">
          <div class="z-portrait-dots"></div>
          <div class="z-portrait-box">${mePortraitHtml}</div>
        </div>
        <div class="z-giant-outlined red rev-pop d-3">${data.year}</div>
        <p class="z-caption rev-up d-4"><strong>${userName}</strong>, за этот год у тебя было <strong>${s.total_chats}</strong> активных чатов и <strong>${gePrefix}${s.active_days}</strong> дней на связи.</p>
      </div>
      <div class="z-layer" style="text-align:center;">
        <span style="font-size:0.76rem; font-weight:800; opacity:0.7;">Жми справа, чтобы листать выпуск →</span>
      </div>
    `,

    // Slide 1 (INK — Reference #1 Slide 2 "78,432"): Total Messages
    `
      ${DECO.topLoopInk}
      <div class="op-corner-stripes"></div>
      <div class="z-layer" style="text-align:center; padding-top:12px;">
        <span class="z-black-tag rev-tape d-1">МАСШТАБ ПЕРЕПИСОК</span>
      </div>
      <div class="z-layer" style="text-align:center;">
        <div class="z-giant-outlined lilac rev-pop d-2" data-countup="${s.total_messages}">0</div>
        <p class="z-caption rev-up d-3">
          Столько сообщений пролетело в твоих личных чатах (${s.sent_messages.toLocaleString("ru-RU")} от тебя и ${s.received_messages.toLocaleString("ru-RU")} в ответ). Это как <strong>${booksEq}</strong> тома книги!
        </p>
      </div>
      <div class="z-layer" style="text-align:center;">
        ${shareBtnHtml}
      </div>
    `,

    // Slide 2: Word of the year
    `
      ${wordsSlideBody}
      <div class="z-layer" style="text-align:center;">
        ${shareBtnHtml}
      </div>
    `,

    // Slide 3: Sticker of the year + GIFs
    `
      <div class="z-layer" style="text-align:center; padding-top:6px;">
        <span class="z-black-tag rev-tape d-1">Стикер года</span>
      </div>
      <div class="z-layer sk-stage">
        ${stickerHeroHtml}
      </div>
      ${gifStripHtml ? `<div class="z-layer">${gifStripHtml}</div>` : ""}
      <div class="z-layer" style="text-align:center;">
        ${shareBtnHtml}
      </div>
    `,

    // Slide 4 (INK — Voice & Calls): Minutes/Hours in Calls + Voice Notes
    `
      ${DECO.topLoopInk}
      <div class="op-corner-stripes"></div>
      <div class="z-layer" style="text-align:center; padding-top:10px;">
        <span class="z-black-tag rev-tape d-1">ГОЛОСОВОЙ ЭФИР</span>
      </div>
      <div class="z-layer" style="text-align:center;">
        <div class="z-giant-outlined lilac rev-pop d-2" data-countup="${callMinutesTotal}" data-suffix=" мин">0 мин</div>
        <p class="z-caption rev-up d-3">
          Ты провёл <strong>${formatDuration(calls.total_seconds || 0)}</strong> в личных звонках (${calls.total_calls || 0} созвонов), записал <strong>${(m.voice || 0).toLocaleString("ru-RU")}</strong> голосовых и <strong>${(m.video_note || 0).toLocaleString("ru-RU")}</strong> кружочков.
        </p>
      </div>
      <div class="z-layer" style="text-align:center;">
        ${shareBtnHtml}
      </div>
    `,

    // Slide 5 (PAPER — Reference #6 Slide 2 "Your listening age 56"): Peak Hour & Streak
    `
      ${DECO.topLoopPaper}
      <div class="op-corner-stripes"></div>
      <div class="z-layer" style="text-align:center; padding-top:10px;">
        <div class="z-section-title rev-up d-1">Твой пиковый час и ритм</div>
      </div>
      <div class="z-layer" style="text-align:center;">
        <div class="z-giant-outlined red rev-pop d-2" data-countup="${peakHour}" data-suffix=":00">0:00</div>
        <p class="z-caption rev-up d-3">
          Самый активный месяц — <strong>${peakMonth}</strong>, а лучшая серия дней подряд без пауз — <strong>${gePrefix}${s.longest_streak} дн.</strong>
        </p>
        <div class="story-mini-bars">${miniHoursHtml}</div>
      </div>
      <div class="z-layer" style="text-align:center;">
        ${shareBtnHtml}
      </div>
    `,

    // Slide 6 (PAPER — Reference #6 Slide 1 + Top-3 Contacts with Avatars & @handles)
    `
      ${DECO.sketchStarLeft}
      <div class="z-layer" style="text-align:center; padding-top:6px;">
        <span class="z-black-tag rev-tape d-1">ГЛАВНЫЕ ЛЮДИ ГОДА</span>
        <div class="z-section-title rev-up d-1" style="margin-top:6px;">Топ-3 собеседника</div>
      </div>
      <div class="z-layer">
        ${top3ContactsHtml}
      </div>
      <div class="z-layer" style="text-align:center;">
        ${shareBtnHtml}
      </div>
    `,

    // Slide 7 (PAPER — Reference #5 Echo Award + Reference #2/#6 Mixtape Summary Card!)
    `
      <div class="z-layer" style="text-align:center;">
        <div class="z-echo-stack rev-pop d-1" style="--echo-color:${persona.echoColor};">
          <div class="z-echo-layer e-1">${escapeHtml(persona.title)}</div>
          <div class="z-echo-layer e-2">${escapeHtml(persona.title)}</div>
          <div class="z-echo-layer e-3">${escapeHtml(persona.title)}</div>
          <div class="z-echo-front">${escapeHtml(persona.title)}</div>
        </div>
      </div>

      <div class="z-layer mixtape-card rev-up d-2">
        <div class="mixtape-top">
          <div class="mixtape-vert-year">${data.year}</div>
          <div class="mixtape-photo">${coverPortraitHtml}</div>
        </div>
        <div class="mixtape-bottom">
          <div class="mixtape-cols">
            <div>
              <div class="mixtape-col-lbl">Топ собеседников</div>
              ${mixContactsHtml}
            </div>
            <div>
              <div class="mixtape-col-lbl">Топ слов</div>
              ${mixWordsHtml}
            </div>
          </div>
          <div class="mixtape-kpis">
            <div>
              <div class="mixtape-col-lbl">Сообщений за год</div>
              <div class="mixtape-big">${s.total_messages.toLocaleString("ru-RU")}</div>
            </div>
            <div>
              <div class="mixtape-col-lbl">В звонках</div>
              <div class="mixtape-big">${formatDuration(calls.total_seconds || 0)}</div>
            </div>
          </div>
        </div>
      </div>

      <div class="z-layer story-cta-row rev-up d-3">
        <button id="btnStoryDownloadPng" class="z-story-pill-btn" type="button">${ICONS.download}<span>Скачать карточку</span></button>
        <button id="btnStoryOpenFullDash" class="story-minimal-pill" style="padding:9px 15px;" type="button">Все графики</button>
      </div>
    `,
  ];
}

let cachedSlideHtmlList = [];

function syncPauseIcons() {
  $("storyPauseSvg").classList.toggle("hidden", storyPaused);
  $("storyPlaySvg").classList.toggle("hidden", !storyPaused);
}

function openStories(data) {
  cachedSlideHtmlList = buildStoriesSlides(data);
  $("storyHeaderTag").textContent = `TELEGRAM WRAPPED · ${data.year}`;

  $("storyProgressBars").innerHTML = Array.from({ length: TOTAL_SLIDES }, (_, i) => `
    <div class="story-seg" data-seg="${i}">
      <div class="story-seg-fill" id="storySegFill_${i}"></div>
    </div>
  `).join("");

  $("storyProgressBars").querySelectorAll(".story-seg").forEach((seg) => {
    seg.addEventListener("click", () => goToSlide(Number(seg.dataset.seg)));
  });

  $("storyViewport").removeAttribute("data-ready");
  currentSlideIdx = 0;
  $("storiesOverlay").classList.remove("hidden");
  storyPaused = false;
  syncPauseIcons();
  goToSlide(0);
}

function closeStories() {
  cancelAnimationFrame(storyRafId);
  clearSlideCountUps();
  $("storiesOverlay").classList.add("hidden");
}

function splitHeadlineWords(container) {
  container.querySelectorAll(".z-section-title, .z-echo-front").forEach((el) => {
    const text = el.textContent.trim();
    if (!text || text.split(/\s+/).length > 8 || el.dataset.split) return;
    el.dataset.split = "1";
    el.setAttribute("aria-label", text);
    el.innerHTML = text
      .split(/\s+/)
      .map((w, i) => `<span class="kw" aria-hidden="true" style="--i:${i}"><span>${escapeHtml(w)}</span></span>`)
      .join(" ");
  });
}

function applySlideTheme(vp, theme, animate, origin) {
  const overlay = $("storiesOverlay");
  overlay.style.setProperty("--slide-bg", theme.bg);
  vp.style.setProperty("--b1", theme.b1);
  vp.style.setProperty("--b2", theme.b2);
  vp.style.setProperty("--b3", theme.b3);

  const wipe = $("storyWipe");
  const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!animate || !wipe || reduce) {
    vp.style.setProperty("--slide-bg", theme.bg);
    return;
  }
  wipe.style.setProperty("--wipe-x", `${origin.x}%`);
  wipe.style.setProperty("--wipe-y", `${origin.y}%`);
  wipe.style.background = theme.bg;
  wipe.classList.remove("is-wiping");
  void wipe.offsetWidth;
  wipe.classList.add("is-wiping");
  clearTimeout(wipe._t);
  wipe._t = setTimeout(() => {
    vp.style.setProperty("--slide-bg", theme.bg);
    wipe.classList.remove("is-wiping");
  }, 620);
}

function goToSlide(idx) {
  cancelAnimationFrame(storyRafId);
  const prevIdx = currentSlideIdx;
  const vp = $("storyViewport");
  const isOpenAnim = !vp.hasAttribute("data-ready");
  currentSlideIdx = Math.max(0, Math.min(TOTAL_SLIDES - 1, idx));
  const dir = currentSlideIdx >= prevIdx ? 1 : -1;
  const changed = currentSlideIdx !== prevIdx || isOpenAnim;
  vp.setAttribute("data-ready", "1");
  vp.setAttribute("data-slide", String(currentSlideIdx));
  vp.setAttribute("data-dir", dir > 0 ? "next" : "prev");

  const theme = SLIDE_THEMES[currentSlideIdx] || SLIDE_THEMES[0];
  const origin = lastTapPoint || { x: dir > 0 ? 88 : 12, y: 55 };
  lastTapPoint = null;
  applySlideTheme(vp, theme, changed && !isOpenAnim, origin);
  vp.setAttribute("data-tone", theme.tone);

  const container = $("storySlideContent");

  // Outgoing layer: freeze the old slide and animate it away while the new one builds in
  if (changed && !isOpenAnim && container.innerHTML.trim()) {
    vp.querySelectorAll(".story-slide-exit").forEach((n) => n.remove());
    const ghost = container.cloneNode(true);
    ghost.removeAttribute("id");
    ghost.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
    ghost.setAttribute("aria-hidden", "true");
    ghost.className = `story-slide-content story-slide-exit ${dir > 0 ? "exit-next" : "exit-prev"}`;
    ghost.style.top = `${container.offsetTop}px`;
    ghost.style.height = `${container.offsetHeight}px`;
    container.parentNode.insertBefore(ghost, container);
    setTimeout(() => ghost.remove(), 520);
  }

  container.innerHTML = cachedSlideHtmlList[currentSlideIdx] || "";
  container.classList.remove("slide-enter");
  void container.offsetWidth;
  container.classList.add("slide-enter");
  splitHeadlineWords(container);
  runSlideCountUps(container);
  vp.setAttribute("aria-label", `Слайд ${currentSlideIdx + 1} из ${TOTAL_SLIDES}`);

  for (let i = 0; i < TOTAL_SLIDES; i++) {
    const fill = $(`storySegFill_${i}`);
    if (fill) fill.style.width = i < currentSlideIdx ? "100%" : "0%";
  }

  const slideForShare = currentSlideIdx;
  container.querySelectorAll(".js-share-slide").forEach((btn) => {
    btn.addEventListener("click", () => exportStoryCards([slideForShare], btn));
  });
  const btnPng = $("btnStoryDownloadPng");
  if (btnPng) {
    btnPng.querySelector("span").textContent = `Скачать все ${TOTAL_SLIDES} карточек`;
    btnPng.addEventListener("click", () => exportStoryCards(Array.from({ length: TOTAL_SLIDES }, (_, i) => i), btnPng));
  }
  const btnDash = $("btnStoryOpenFullDash");
  if (btnDash) btnDash.addEventListener("click", closeStories);

  slideElapsedBeforePause = 0;
  slideStartTs = performance.now();
  if (!storyPaused && currentSlideIdx < TOTAL_SLIDES - 1) {
    storyRafId = requestAnimationFrame(stepStoryProgress);
  } else if (currentSlideIdx === TOTAL_SLIDES - 1) {
    const lastFill = $(`storySegFill_${TOTAL_SLIDES - 1}`);
    if (lastFill) lastFill.style.width = "100%";
  }
}

function stepStoryProgress(now) {
  if (storyPaused) return;
  const elapsed = slideElapsedBeforePause + (now - slideStartTs);
  const pct = Math.min(100, (elapsed / SLIDE_DURATION_MS) * 100);
  const fill = $(`storySegFill_${currentSlideIdx}`);
  if (fill) fill.style.width = `${pct}%`;

  if (elapsed >= SLIDE_DURATION_MS) {
    if (currentSlideIdx < TOTAL_SLIDES - 1) {
      goToSlide(currentSlideIdx + 1);
    }
    return;
  }
  storyRafId = requestAnimationFrame(stepStoryProgress);
}

function toggleStoryPause() {
  if (currentSlideIdx === TOTAL_SLIDES - 1) return;
  storyPaused = !storyPaused;
  syncPauseIcons();
  if (storyPaused) {
    slideElapsedBeforePause += performance.now() - slideStartTs;
    cancelAnimationFrame(storyRafId);
  } else {
    slideStartTs = performance.now();
    storyRafId = requestAnimationFrame(stepStoryProgress);
  }
}

function rememberTapPoint(e) {
  const r = $("storyViewport").getBoundingClientRect();
  if (!r.width || !r.height || e.clientX == null) return;
  lastTapPoint = {
    x: Math.round(((e.clientX - r.left) / r.width) * 100),
    y: Math.round(((e.clientY - r.top) / r.height) * 100),
  };
}

// Press-and-hold anywhere on the slide pauses (like Spotify / Instagram), release resumes
["tapZonePrev", "tapZoneNext"].forEach((id) => {
  const zone = $(id);
  zone.addEventListener("pointerdown", (e) => {
    rememberTapPoint(e);
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      $("storyViewport").classList.add("is-holding");
      if (!storyPaused && currentSlideIdx < TOTAL_SLIDES - 1) {
        holdPaused = true;
        toggleStoryPause();
      }
      suppressTapClick = true;
    }, 220);
  });
  const release = () => {
    clearTimeout(holdTimer);
    $("storyViewport").classList.remove("is-holding");
    if (holdPaused) {
      holdPaused = false;
      if (storyPaused) toggleStoryPause();
    }
  };
  zone.addEventListener("pointerup", release);
  zone.addEventListener("pointerleave", release);
  zone.addEventListener("pointercancel", release);
});

$("tapZonePrev").addEventListener("click", () => {
  if (suppressTapClick) { suppressTapClick = false; return; }
  goToSlide(currentSlideIdx - 1);
});
$("tapZoneNext").addEventListener("click", () => {
  if (suppressTapClick) { suppressTapClick = false; return; }
  if (currentSlideIdx < TOTAL_SLIDES - 1) goToSlide(currentSlideIdx + 1);
});
$("btnStoryPrevDesktop").addEventListener("click", () => goToSlide(currentSlideIdx - 1));
$("btnStoryNextDesktop").addEventListener("click", () => {
  if (currentSlideIdx < TOTAL_SLIDES - 1) goToSlide(currentSlideIdx + 1);
});
$("btnStoryPause").addEventListener("click", toggleStoryPause);
$("btnStoryClose").addEventListener("click", closeStories);
$("btnStoryToDash").addEventListener("click", closeStories);
$("btnOpenStories").addEventListener("click", () => {
  if (lastReportData) openStories(lastReportData);
});

$("storyViewport").addEventListener("touchstart", (e) => {
  touchStartX = e.changedTouches[0].clientX;
  $("storySlideContent").classList.add("is-dragging");
}, { passive: true });
$("storyViewport").addEventListener("touchmove", (e) => {
  if (touchStartX === null) return;
  const dx = e.changedTouches[0].clientX - touchStartX;
  const atEdge = (dx > 0 && currentSlideIdx === 0) || (dx < 0 && currentSlideIdx === TOTAL_SLIDES - 1);
  const pull = atEdge ? dx * 0.15 : dx * 0.45;
  $("storySlideContent").style.transform = `translateX(${pull}px) rotate(${pull * 0.02}deg)`;
}, { passive: true });
["touchend", "touchcancel"].forEach((ev) => $("storyViewport").addEventListener(ev, () => {
  const c = $("storySlideContent");
  c.classList.remove("is-dragging");
  c.style.transform = "";
}, { passive: true }));
$("storyViewport").addEventListener("touchend", (e) => {
  if (touchStartX === null) return;
  const dx = e.changedTouches[0].clientX - touchStartX;
  touchStartX = null;
  if (Math.abs(dx) > 45) {
    if (dx < 0 && currentSlideIdx < TOTAL_SLIDES - 1) goToSlide(currentSlideIdx + 1);
    if (dx > 0 && currentSlideIdx > 0) goToSlide(currentSlideIdx - 1);
  }
}, { passive: true });

document.addEventListener("keydown", (e) => {
  if ($("storiesOverlay").classList.contains("hidden")) return;
  if (e.key === "ArrowRight") {
    if (currentSlideIdx < TOTAL_SLIDES - 1) goToSlide(currentSlideIdx + 1);
  } else if (e.key === "ArrowLeft") {
    goToSlide(currentSlideIdx - 1);
  } else if (e.key === "Escape") {
    closeStories();
  } else if (e.key === " ") {
    e.preventDefault();
    toggleStoryPause();
  }
});

// =========================================================
// SPOTIFY 2025 MIXTAPE CARD PNG EXPORTER (1080x1920, ZERO EMOJIS)
// =========================================================
function loadImageAsync(src) {
  return new Promise((resolve) => {
    const safe = safeImageSrc(src);
    if (!safe) return resolve(null);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = safe;
  });
}


// =========================================================
// STORY CARD EXPORT: every slide → 1080×1920 PNG (Stories format)
// Rendered in the browser; html-to-image is loaded on demand only.
// =========================================================
const EXPORT_W = 405;
const EXPORT_H = 720;
let htmlToImageMod = null;
let exportBusy = false;

async function loadHtmlToImage() {
  if (!htmlToImageMod) {
    htmlToImageMod = await import("https://cdn.jsdelivr.net/npm/html-to-image@1.11.11/+esm");
  }
  return htmlToImageMod;
}

function finalizeCountUps(root) {
  root.querySelectorAll("[data-countup]").forEach((el) => {
    const target = Number(el.getAttribute("data-countup") || "0");
    const prefix = el.getAttribute("data-prefix") || "";
    const suffix = el.getAttribute("data-suffix") || "";
    el.textContent = `${prefix}${(Number.isFinite(target) ? target : 0).toLocaleString("ru-RU")}${suffix}`;
  });
}

async function waitForMedia(root) {
  const imgs = [...root.querySelectorAll("img")].map((img) =>
    img.complete ? Promise.resolve() : new Promise((r) => { img.onload = img.onerror = r; })
  );
  const vids = [...root.querySelectorAll("video")].map((v) =>
    new Promise((r) => {
      if (v.readyState >= 2) return r();
      v.addEventListener("loadeddata", r, { once: true });
      v.addEventListener("error", r, { once: true });
      setTimeout(r, 1500);
    })
  );
  await Promise.all([...imgs, ...vids]);
}

function buildExportStage(host, idx, year) {
  const theme = SLIDE_THEMES[idx] || SLIDE_THEMES[0];
  host.innerHTML = `
    <div class="story-viewport story-export" data-tone="${theme.tone}" data-slide="${idx}"
         style="--slide-bg:${theme.bg};--b1:${theme.b1};--b2:${theme.b2};--b3:${theme.b3};">
      <div class="story-bg-fx" aria-hidden="true">
        <span class="fx-blob fx-1"></span><span class="fx-blob fx-2"></span><span class="fx-blob fx-3"></span>
      </div>
      <div class="story-slide-content">${cachedSlideHtmlList[idx] || ""}</div>
      <div class="export-mark">TELEGRAM WRAPPED · ${year}</div>
    </div>`;
  const stage = host.firstElementChild;
  const content = stage.querySelector(".story-slide-content");
  splitHeadlineWords(content);
  finalizeCountUps(content);
  content.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
  return { stage, theme };
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function exportStoryCards(indices, btn) {
  if (exportBusy || !lastReportData || !cachedSlideHtmlList.length) return;
  exportBusy = true;
  const label = btn ? btn.querySelector("span") : null;
  const prevLabel = label ? label.textContent : "";
  const setLabel = (t) => { if (label) label.textContent = t; };
  if (btn) btn.disabled = true;
  const wasPaused = storyPaused;
  if (!storyPaused) toggleStoryPause();

  const host = document.createElement("div");
  host.className = "export-host";
  host.setAttribute("aria-hidden", "true");
  document.body.appendChild(host);

  try {
    setLabel("Готовим карточки…");
    const lib = await loadHtmlToImage();
    const year = lastReportData.year;
    const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
    const files = [];
    for (let n = 0; n < indices.length; n++) {
      const idx = indices[n];
      setLabel(indices.length > 1 ? `Рисуем ${n + 1} из ${indices.length}…` : "Рисуем карточку…");
      const { stage, theme } = buildExportStage(host, idx, year);
      await waitForMedia(stage);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const opts = {
        width: EXPORT_W,
        height: EXPORT_H,
        pixelRatio: 1080 / EXPORT_W,
        backgroundColor: theme.bg,
        cacheBust: false,
        skipFonts: true,
      };
      if (isSafari) await lib.toBlob(stage, opts); // Safari paints foreignObject images only on the 2nd pass
      const blob = await lib.toBlob(stage, opts);
      if (blob) {
        const name = `telegram-wrapped-${year}-${String(idx + 1).padStart(2, "0")}.png`;
        files.push(new File([blob], name, { type: "image/png" }));
      }
    }
    if (!files.length) throw new Error("Не удалось нарисовать карточки");

    const isTouch = matchMedia("(pointer: coarse)").matches;
    if (isTouch && navigator.canShare && navigator.canShare({ files })) {
      setLabel("Открываем «Поделиться»…");
      try {
        await navigator.share({ files, title: `Telegram Wrapped ${year}` });
      } catch (e) {
        if (e && e.name !== "AbortError") files.forEach((f) => saveBlob(f, f.name));
      }
    } else {
      for (const f of files) {
        saveBlob(f, f.name);
        await new Promise((r) => setTimeout(r, 350));
      }
    }
    setLabel(files.length > 1 ? `Готово: ${files.length} карточек` : "Готово");
  } catch (err) {
    console.error(err);
    setLabel("Не получилось, попробуй ещё раз");
  } finally {
    host.remove();
    exportBusy = false;
    if (btn) btn.disabled = false;
    setTimeout(() => setLabel(prevLabel), 2500);
    if (!wasPaused && storyPaused) toggleStoryPause();
  }
}

async function downloadWrappedPoster(data) {
  if (!data) return;
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1920;
  const ctx = canvas.getContext("2d");

  const s = data.summary || {};
  const persona = computePersona(data);
  const top = (data.top_contacts || []).slice(0, 5);
  const topWords = (data.top_words || []).slice(0, 5);
  const heroSubject = top[0] || data.user || { name: "TG" };

  const portraitImg = await loadImageAsync(heroSubject.avatar_url || data.user?.avatar_url);

  // Top Half: Editorial Paper (#F3F2ED)
  ctx.fillStyle = "#f3f2ed";
  ctx.fillRect(0, 0, 1080, 960);

  // Op-art checkerboard & vertical stripes top decorative bands (like Reference #2)
  for (let x = 0; x < 1080; x += 54) {
    ctx.fillStyle = (x / 54) % 2 === 0 ? "#161616" : "#f3f2ed";
    ctx.fillRect(x, 0, 54, 42);
    ctx.fillStyle = (x / 54) % 2 === 1 ? "#161616" : "#f3f2ed";
    ctx.fillRect(x, 42, 54, 42);
  }

  // Right-side decorative black/white dots
  ctx.fillStyle = "#161616";
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 3; c++) {
      ctx.beginPath();
      ctx.arc(900 + c * 62, 220 + r * 110, 18, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Giant Vertical Rotated Outlined Year on Left (Reference #2 "2025")
  ctx.save();
  ctx.translate(215, 860);
  ctx.rotate(-Math.PI / 2);
  ctx.font = "900 250px 'Helvetica Neue', -apple-system, sans-serif";
  ctx.lineWidth = 14;
  ctx.strokeStyle = "#161616";
  ctx.fillStyle = "#ff3b2f";
  ctx.strokeText(String(data.year), 0, 0);
  ctx.fillText(String(data.year), 0, 0);
  ctx.restore();

  // Framed Square Portrait in Center
  const px = 290;
  const py = 185;
  const pSize = 600;
  ctx.fillStyle = "#161616";
  ctx.fillRect(px + 14, py + 14, pSize, pSize);
  ctx.fillStyle = "#ffd026";
  ctx.fillRect(px, py, pSize, pSize);
  if (portraitImg) {
    ctx.drawImage(portraitImg, px, py, pSize, pSize);
  } else {
    ctx.fillStyle = "#161616";
    ctx.font = "900 210px 'Helvetica Neue', -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const init = Array.from(String(heroSubject.name || "TG").trim()).slice(0, 2).join("").toUpperCase();
    ctx.fillText(init, px + pSize / 2, py + pSize / 2);
    ctx.textAlign = "start";
    ctx.textBaseline = "alphabetic";
  }
  ctx.lineWidth = 8;
  ctx.strokeStyle = "#161616";
  ctx.strokeRect(px, py, pSize, pSize);

  // Bottom Half: Matte Charcoal (#1D1D1D)
  ctx.fillStyle = "#1d1d1d";
  ctx.fillRect(0, 960, 1080, 960);

  // 2-Column Editorial Lists: Top Contacts & Top Words
  ctx.fillStyle = "#a3a39c";
  ctx.font = "700 28px 'Helvetica Neue', -apple-system, sans-serif";
  ctx.fillText("Топ собеседников", 88, 1055);
  ctx.fillText("Топ любимых слов", 570, 1055);

  ctx.fillStyle = "#f3f2ed";
  ctx.font = "800 36px 'Helvetica Neue', -apple-system, sans-serif";
  for (let i = 0; i < 5; i++) {
    const c = top[i];
    const y = 1118 + i * 56;
    if (c) {
      const label = `${i + 1} ${String(c.name || "").slice(0, 18)}`;
      ctx.fillText(label, 88, y);
    }
    const w = topWords[i];
    if (w) {
      ctx.fillText(`${i + 1} ${String(w.word).slice(0, 18)}`, 570, y);
    }
  }

  // Bottom Big KPIs (Messages & Archetype)
  ctx.fillStyle = "#a3a39c";
  ctx.font = "700 28px 'Helvetica Neue', -apple-system, sans-serif";
  ctx.fillText("Сообщений за год", 88, 1500);
  ctx.fillText("Архетип общения", 570, 1500);

  ctx.fillStyle = "#f3f2ed";
  ctx.font = "900 76px 'Helvetica Neue', -apple-system, sans-serif";
  ctx.fillText(s.total_messages.toLocaleString("ru-RU"), 88, 1588);

  ctx.font = "900 50px 'Helvetica Neue', -apple-system, sans-serif";
  ctx.fillText(persona.title, 570, 1580);

  // Extra Sub-row (Calls & Streak)
  ctx.fillStyle = "#a3a39c";
  ctx.font = "700 26px 'Helvetica Neue', -apple-system, sans-serif";
  const gePfx = ((s.sampled_mega_chats || 0) > 0 || (s.incomplete_chats || 0) > 0) ? "≥ " : "";
  ctx.fillText(`В звонках: ${formatDuration(data.calls?.total_seconds || 0)}`, 88, 1665);
  ctx.fillText(`Макс. стрик: ${gePfx}${s.longest_streak} дн.`, 570, 1665);

  // Footer Brand Mark (Paper Plane Circle + TELEGRAM / WRAPPED)
  ctx.fillStyle = "#f3f2ed";
  ctx.beginPath();
  ctx.arc(118, 1815, 30, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "#1d1d1d";
  ctx.beginPath();
  ctx.moveTo(132, 1802);
  ctx.lineTo(102, 1814);
  ctx.lineTo(112, 1818);
  ctx.lineTo(125, 1808);
  ctx.lineTo(116, 1821);
  ctx.lineTo(126, 1828);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = "#f3f2ed";
  ctx.font = "900 28px 'Helvetica Neue', -apple-system, sans-serif";
  ctx.textAlign = "right";
  ctx.fillText("TELEGRAM / WRAPPED", 992, 1825);

  const link = document.createElement("a");
  link.download = `telegram-wrapped-${data.year}.png`;
  link.href = canvas.toDataURL("image/png");
  link.click();
}

$("btnDownloadPosterDash").addEventListener("click", () => downloadWrappedPoster(lastReportData));

// =========================================================
// DASHBOARD RENDERING
// =========================================================
function renderBarChart(containerId, values, labels, peakHintId, unitNames) {
  const el = $(containerId);
  const max = Math.max(1, ...values);
  const peakIdx = getPeakIndex(values);

  if (peakHintId && $(peakHintId)) {
    const peakVal = values[peakIdx] || 0;
    const labelFull = unitNames ? unitNames[peakIdx] : labels[peakIdx];
    $(peakHintId).textContent = peakVal > 0 ? `Пик: ${labelFull} (${peakVal.toLocaleString("ru-RU")})` : "";
  }

  el.innerHTML = values
    .map((val, idx) => {
      const pct = val > 0 ? Math.max(4, Math.round((val / max) * 100)) : 2;
      const isPeak = val > 0 && idx === peakIdx ? "is-peak" : "";
      const fullLbl = unitNames ? unitNames[idx] : labels[idx];
      return `
        <div class="bar-col ${isPeak}" title="${fullLbl}: ${val.toLocaleString("ru-RU")} сообщ.">
          <div class="bar-fill" style="height: ${pct}%"></div>
          <div class="bar-label">${labels[idx]}</div>
        </div>
      `;
    })
    .join("");
}

function renderDashboard(data, autoOpenStories = true) {
  stopProcessingStage();
  lastReportData = data;
  showMainScreen("dashboardSection");

  const isJson = data.source === "json_export";
  const speedTag = data.elapsed_sec ? ` · ${data.elapsed_sec} сек` : "";
  const persona = computePersona(data);

  $("sourceBadge").textContent = isJson
    ? "RESULT.JSON · БРАУЗЕР"
    : (data.from_cache ? "TELETHON · КЭШ" : `TELETHON${speedTag.toUpperCase()}`);
  $("archetypeBadge").innerHTML = `${persona.icon}<span>${escapeHtml(persona.title)}</span>`;
  $("btnRescanDash").classList.toggle("hidden", isJson || !hasAuthorizedSession);

  const userName = data.user?.name || "Твой профиль";
  const userHandle = data.user?.username ? `@${data.user.username} · ` : "";
  $("heroAvatar").innerHTML = avatarFor(userName, 4, data.user?.avatar_url);
  $("dashTitle").textContent = `${userName} — Выпуск ${data.year}`;
  $("dashSubtitle").textContent = `${userHandle}Часовой пояс: ${data.timezone || getUserTimezone()} · Активных диалогов: ${data.summary.total_chats}`;

  const s = data.summary;
  const notices = [];
  if (s.sampled_mega_chats > 0) {
    notices.push(`Для ${s.sampled_mega_chats} крупных чатов (>2 000 сообщ.) общие суммы за год и по каждому месяцу взяты точно с сервера Telegram, а распределение по часам и словарю рассчитано по выборке (дни и стрик — нижняя оценка).`);
  }
  if (s.incomplete_chats > 0) {
    notices.push(`Не догружено ${s.incomplete_chats} чат(ов) из-за лимитов Telegram API — нажмите «Обновить» / «Пересканировать», чтобы продолжить с места остановки.`);
  }
  const qBanner = $("qualityBanner");
  if (notices.length) {
    qBanner.textContent = notices.join(" ");
    qBanner.classList.remove("hidden");
  } else {
    qBanner.classList.add("hidden");
  }

  $("kpiMessages").textContent = s.total_messages.toLocaleString("ru-RU");
  $("kpiMessagesSub").textContent = `${s.sent_messages.toLocaleString("ru-RU")} отправлено · ${s.received_messages.toLocaleString("ru-RU")} получено`;

  $("kpiCalls").textContent = formatDuration(data.calls.total_seconds);
  const videoPart = data.calls.video_calls > 0 ? `, ${data.calls.video_calls} видео` : "";
  $("kpiCallsSub").textContent = `${data.calls.total_calls} звонков (${data.calls.missed_calls} пропущ.${videoPart})`;

  const isLowerBoundDays = (s.sampled_mega_chats || 0) > 0 || (s.incomplete_chats || 0) > 0;
  const gePrefix = isLowerBoundDays ? "≥ " : "";
  $("kpiDays").textContent = `${gePrefix}${s.active_days}`;
  const bestDay = s.most_active_day ? ` · рекорд ${s.most_active_day.date} (${gePrefix}${s.most_active_day.count})` : "";
  $("kpiDaysSub").textContent = `Макс. стрик: ${gePrefix}${s.longest_streak} дн.${bestDay}`;

  $("kpiActiveTime").textContent = formatMinutes(s.estimated_active_minutes || 0);
  $("kpiActiveTimeSub").textContent = "Оценка по 10-минутным сессиям сообщений";

  const top = data.top_contacts || [];
  const maxContact = Math.max(1, ...top.map((c) => c.total));
  $("topContactsList").innerHTML = top.length
    ? top.slice(0, 10).map((c, i) => {
        const sentPct = (c.sent / maxContact) * 100;
        const recvPct = (c.received / maxContact) * 100;
        const extra = [];
        if (c.voice_count) extra.push(`${c.voice_count} ГС`);
        if (c.video_note_count) extra.push(`${c.video_note_count} круж.`);
        const extraStr = extra.length ? ` · ${extra.join(", ")}` : "";
        return `
          <div class="contact-row">
            ${avatarFor(c.name, i, c.avatar_url)}
            <div class="contact-body">
              <div class="contact-top">
                <span class="contact-name">${i + 1}. ${formatNameWithHandle(c.name, c.username)}</span>
                <span class="contact-count">${c.total.toLocaleString("ru-RU")} сообщ.${extraStr}</span>
              </div>
              <div class="contact-bar-bg">
                <div class="contact-bar-sent" style="width: ${sentPct}%" title="Ты написал: ${c.sent.toLocaleString("ru-RU")}"></div>
                <div class="contact-bar-recv" style="width: ${recvPct}%" title="Тебе написали: ${c.received.toLocaleString("ru-RU")}"></div>
              </div>
            </div>
          </div>
        `;
      }).join("")
    : `<p class="muted">Сообщений за ${data.year} год не найдено.</p>`;

  const topCalls = data.calls?.top_contacts || [];
  $("callsTotalChatsHint").textContent = topCalls.length ? `Собеседников: ${topCalls.length}` : "";
  const maxCall = Math.max(1, ...topCalls.map((c) => c.call_seconds));
  $("topCallsList").innerHTML = topCalls.length
    ? topCalls.map((c, i) => {
        const pct = (c.call_seconds / maxCall) * 100;
        return `
          <div class="contact-row">
            ${avatarFor(c.name, i + 2, c.avatar_url)}
            <div class="contact-body">
              <div class="contact-top">
                <span class="contact-name">${i + 1}. ${formatNameWithHandle(c.name, c.username)}</span>
                <span class="contact-count">${formatDuration(c.call_seconds)} (${c.call_count} зв.)</span>
              </div>
              <div class="contact-bar-bg">
                <div class="contact-bar-sent" style="width: ${pct}%"></div>
              </div>
            </div>
          </div>
        `;
      }).join("")
    : `<p class="muted">Личных звонков за ${data.year} год не найдено.</p>`;

  const topWords = (data.top_words || []).slice(0, 3);
  $("topWordsList").innerHTML = topWords.length
    ? topWords.map((w, i) => `
        <div class="word-row">
          <span class="word-rank-badge">#${i + 1}</span>
          <span class="word-text">${escapeHtml(w.word)}</span>
          <span class="word-cnt">${w.count.toLocaleString("ru-RU")} раз</span>
        </div>
      `).join("")
    : `<p class="muted">Недостаточно текстовых сообщений для топа слов.</p>`;

  const topStickers = (data.top_stickers || []).slice(0, 3);
  const topGifs = (data.top_gifs || []).slice(0, 3);
  const stickersBlock = topStickers.length
    ? `<div class="sg-grid-3">
        ${topStickers.map((st, i) => {
          const src = safeImageSrc(st.thumb_url);
          const vis = src
            ? `<img class="sg-thumb" src="${src}" alt="Стикер ${i + 1}" />`
            : `<div class="sg-icon-fallback">${stickerFallbackHtml(st)}</div>`;
          return `<div class="sg-card">${vis}<span class="sg-count">#${i + 1} · ${st.count.toLocaleString("ru-RU")}×</span></div>`;
        }).join("")}
      </div>`
    : `<p class="muted">Стикеры не найдены.</p>`;

  const gifsBlock = topGifs.length
    ? `<div class="sg-grid-3">
        ${topGifs.map((gf, i) => {
          const vis = gifMediaHtml(gf.thumb_url, "sg-thumb is-gif", `GIF ${i + 1}`)
            || `<div class="sg-icon-fallback">${ICONS.filmPrism}</div>`;
          return `<div class="sg-card">${vis}<span class="sg-count">#${i + 1} · ${gf.count.toLocaleString("ru-RU")}×</span></div>`;
        }).join("")}
      </div>`
    : `<p class="muted">GIF-анимации не найдены.</p>`;

  $("topStickersGifs").innerHTML = `
    <div>
      <div class="sg-subhead">Стикеры</div>
      ${stickersBlock}
    </div>
    <div>
      <div class="sg-subhead">GIF-анимации</div>
      ${gifsBlock}
    </div>
  `;

  const hourLabels = Array.from({ length: 24 }, (_, i) => (i % 2 === 0 ? String(i) : ""));
  const hourNames = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, "0")}:00`);
  renderBarChart("hourChart", data.activity.by_hour, hourLabels, "hourPeakHint", hourNames);

  const monthShort = ["Янв", "Фев", "Мар", "Апр", "Май", "Июн", "Июл", "Авг", "Сен", "Окт", "Ноя", "Дек"];
  renderBarChart("monthChart", data.activity.by_month, monthShort, "monthPeakHint", monthShort);

  const weekShort = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
  const weekFull = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"];
  renderBarChart("weekdayChart", data.activity.by_weekday, weekShort, "weekdayPeakHint", weekFull);

  const m = data.media || {};
  const totalForPct = Math.max(1, s.total_messages);
  const mediaLabels = [
    ["text", "Текст"],
    ["photo", "Фото"],
    ["voice", "Голосовые"],
    ["video_note", "Кружочки"],
    ["video", "Видео"],
    ["gif", "GIF"],
    ["sticker", "Стикеры"],
    ["file", "Файлы"],
  ];
  $("mediaBreakdown").innerHTML = mediaLabels
    .map(([key, label]) => {
      const val = m[key] || 0;
      const pct = val > 0 ? Math.max(0.1, Math.round((val / totalForPct) * 1000) / 10) : 0;
      return `
        <div class="media-item${val === 0 ? " is-zero" : ""}" style="--pct:${Math.min(100, pct)}%">
          <div class="m-val">${val.toLocaleString("ru-RU")}</div>
          <div class="m-lbl"><span>${label}</span><span>${pct}%</span></div>
        </div>
      `;
    })
    .join("");

  if (autoOpenStories) {
    openStories(data);
  }
}

async function copyShareSummary(btnEl) {
  if (!lastReportData) return;
  const d = lastReportData;
  const s = d.summary;
  const persona = computePersona(d);
  const top1 = d.top_contacts?.[0];
  const lines = [
    `Telegram Wrapped ${d.year} — ${persona.title}`,
    `• Сообщений: ${s.total_messages.toLocaleString("ru-RU")} (отправлено ${s.sent_messages.toLocaleString("ru-RU")})`,
    `• В звонках: ${formatDuration(d.calls.total_seconds)} (${d.calls.total_calls} зв.)`,
    `• Активных дней: ${s.active_days} (стрик ${s.longest_streak} дн.)`,
    `• ГС и кружочков: ${((d.media.voice || 0) + (d.media.video_note || 0)).toLocaleString("ru-RU")}`,
  ];
  if (top1) {
    lines.push(`• №1 собеседник: ${top1.name}${top1.username ? ` (@${top1.username})` : ""} (${top1.total.toLocaleString("ru-RU")} сообщ.)`);
  }
  if (d.top_words?.[0]) {
    lines.push(`• Любимое слово: «${d.top_words[0].word}» (${d.top_words[0].count.toLocaleString("ru-RU")}×)`);
  }
  try {
    await navigator.clipboard.writeText(lines.join("\n"));
    const prevHtml = btnEl.innerHTML;
    btnEl.textContent = "Скопировано";
    setTimeout(() => { btnEl.innerHTML = prevHtml; }, 2000);
  } catch {
    alert(lines.join("\n"));
  }
}

$("btnShareSummary").addEventListener("click", () => copyShareSummary($("btnShareSummary")));

// --- Option 1: Client-side result.json via Web Worker (never blocks UI thread) ---
function runJsonWorker(file, year, autoOpenStories = true) {
  if (!file) return;
  lastJsonFile = file;
  startProcessingStage();
  $("progressTitle").textContent = `Читаем ${file.name}...`;

  if (exportWorker) {
    exportWorker.terminate();
    exportWorker = null;
  }

  if (typeof Worker !== "undefined") {
    const startTs = performance.now();
    exportWorker = new Worker("/static/worker.js");
    exportWorker.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.type === "progress") {
        const done = msg.done || 0;
        const total = msg.total || 0;
        const pct = total > 0 ? Math.max(10, Math.round((done / total) * 100)) : 15;
        const sec = ((performance.now() - startTs) / 1000).toFixed(1);
        targetMsgCount = msg.messagesScanned || 0;
        $("progressBar").style.width = `${pct}%`;
        $("progressTitle").textContent = msg.currentChat || "Обработка...";
        $("progressMeta").textContent = `${done} из ${total} чатов · ${sec} сек`;
      } else if (msg.type === "done" && msg.report) {
        exportWorker.terminate();
        exportWorker = null;
        renderDashboard(msg.report, autoOpenStories);
      } else if (msg.type === "error") {
        exportWorker.terminate();
        exportWorker = null;
        stopProcessingStage();
        showMainScreen("landingSection");
        switchAuthTab("json");
        alert("Не удалось прочитать result.json: " + (msg.message || "Ошибка формата"));
      }
    };
    exportWorker.onerror = (err) => {
      exportWorker.terminate();
      exportWorker = null;
      stopProcessingStage();
      showMainScreen("landingSection");
      switchAuthTab("json");
      alert("Ошибка обработчика файла: " + (err.message || ""));
    };
    exportWorker.postMessage({ file, year });
    return;
  }

  // Fallback if Web Workers are disabled
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(reader.result);
      renderDashboard(parseTelegramExport(parsed, year), autoOpenStories);
    } catch (err) {
      stopProcessingStage();
      showMainScreen("landingSection");
      switchAuthTab("json");
      alert("Не удалось прочитать result.json: " + err.message);
    }
  };
  reader.readAsText(file, "utf-8");
}

function handleJsonFile(file) {
  if (!file) return;
  runJsonWorker(file, Number($("yearSelect").value), true);
}

const dropZone = $("dropZone");
const fileInput = $("jsonFileInput");
dropZone.addEventListener("click", () => fileInput.click());
dropZone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fileInput.click();
  }
});
fileInput.addEventListener("change", (e) => {
  handleJsonFile(e.target.files[0]);
  fileInput.value = "";
});
dropZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropZone.classList.add("dragover");
});
dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
dropZone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropZone.classList.remove("dragover");
  handleJsonFile(e.dataTransfer.files[0]);
});

// --- Option 2: QR Login + Telethon ---
// --- API helpers: never hang on a dead backend, never choke on an HTML error page ---
const API_UNAVAILABLE_MSG = "Сервер сейчас недоступен. Попробуй позже или загрузи result.json — он считается прямо в браузере.";

async function apiFetch(url, opts = {}, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { credentials: "same-origin", ...opts, signal: ctrl.signal });
  } catch (err) {
    throw new Error(err && err.name === "AbortError" ? API_UNAVAILABLE_MSG : "Нет соединения с сервером. Проверь интернет.");
  } finally {
    clearTimeout(timer);
  }
}

async function safeJson(res) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    if (res.status >= 500 || res.status === 0) throw new Error(API_UNAVAILABLE_MSG);
    throw new Error(`Неожиданный ответ сервера (${res.status}).`);
  }
}

async function startQrLogin() {
  clearInterval(qrPollTimer);
  clearInterval(collectPollTimer);
  $("qrError").classList.add("hidden");
  $("btnRefreshQr").classList.add("hidden");
  showQrState("qrLoading");

  try {
    const res = await apiFetch("/api/auth/qr/start", { method: "POST", credentials: "same-origin" });
    const data = await safeJson(res);
    if (!res.ok) throw new Error(data.detail || "Ошибка запуска QR");

    currentQrId = data.qr_id;
    lastQrVersion = data.qr_version || 1;
    $("qrSvgWrap").innerHTML = data.qr_svg;
    $("qrStatusText").textContent = "Наведи камеру в Telegram";
    showQrState("qrDisplay");

    qrPollTimer = setInterval(pollQrStatus, 1400);
  } catch (err) {
    showQrState("qrIdle");
    $("qrError").textContent = err.message;
    $("qrError").classList.remove("hidden");
  }
}

async function pollQrStatus() {
  if (!currentQrId || qrPollInFlight) return;
  const polledId = currentQrId;
  qrPollInFlight = true;
  try {
    const res = await apiFetch(`/api/auth/qr/status/${encodeURIComponent(polledId)}`, {
      credentials: "same-origin",
    });
    const data = await safeJson(res);
    if (!currentQrId || currentQrId !== polledId) return;
    if (!res.ok) throw new Error(data.detail || "Ошибка проверки QR");

    if (data.status === "waiting") {
      if (data.qr_svg && data.qr_version && data.qr_version !== lastQrVersion) {
        lastQrVersion = data.qr_version;
        $("qrSvgWrap").innerHTML = data.qr_svg;
          }
    } else if (data.status === "authorized") {
      clearInterval(qrPollTimer);
      hasAuthorizedSession = true;
      currentQrId = null;
      await startCollection(false);
    } else if (data.status === "2fa_required") {
      clearInterval(qrPollTimer);
      showQrState("qr2fa");
      if (!IS_TOUCH) $("input2fa").focus();
    } else if (data.status === "expired" || data.status === "error") {
      clearInterval(qrPollTimer);
      $("qrStatusText").textContent = data.error || "QR-код истёк";
      $("btnRefreshQr").classList.remove("hidden");
    }
  } catch (err) {
    if (!currentQrId || hasAuthorizedSession) return;
    clearInterval(qrPollTimer);
    showQrState("qrIdle");
    $("qrError").textContent = err.message;
    $("qrError").classList.remove("hidden");
  } finally {
    qrPollInFlight = false;
  }
}

$("form2fa").addEventListener("submit", async (e) => {
  e.preventDefault();
  const submitBtn = $("form2fa").querySelector("button[type='submit']");
  if (submitBtn.disabled) return;
  submitBtn.disabled = true;
  $("error2fa").classList.add("hidden");
  const password = $("input2fa").value;
  try {
    const res = await apiFetch("/api/auth/qr/2fa", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ qr_id: currentQrId, password }),
    });
    const data = await safeJson(res);
    if (!res.ok) throw new Error(data.detail || "Неверный пароль");
    $("input2fa").value = "";
    hasAuthorizedSession = true;
    currentQrId = null;
    await startCollection(false);
  } catch (err) {
    $("error2fa").textContent = err.message;
    $("error2fa").classList.remove("hidden");
  } finally {
    submitBtn.disabled = false;
  }
});

async function startCollection(force = false, isAutoResume = false) {
  clearInterval(collectPollTimer);
  stopRefineWatch();
  if (!isAutoResume) autoResumeLeft = 2;
  closeStories();
  $("qrError").classList.add("hidden");
  startProcessingStage();
  if (isAutoResume) $("progressTitle").textContent = "Догружаем оставшиеся чаты…";
  etaShownHigh = null;
  $("progressEta").textContent = "Оцениваем оставшееся время…";

  try {
    const year = Number($("yearSelect").value);
    const tz_name = getUserTimezone();
    const res = await apiFetch("/api/collect/start", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ year, tz_name, force }),
    });
    const data = await safeJson(res);
    if (!res.ok) {
      throw new Error(data.detail || "Ошибка запуска сбора");
    }
    const finished = await pollCollectStatus();
    if (!finished) {
      collectPollTimer = setInterval(pollCollectStatus, 450);
    }
  } catch (err) {
    stopProcessingStage();
    showMainScreen("landingSection");
    showQrState(hasAuthorizedSession ? "qrSaved" : "qrIdle");
    $("qrError").textContent = err.message || "Ошибка соединения с сервером";
    $("qrError").classList.remove("hidden");
  }
}


// Honest remaining-time label: a rounded-up range from requests left / measured speed.
// Before every chat's size is known we say so instead of guessing.
let etaShownHigh = null;
const refineEtaMemo = { high: null };
function formatEta(p, memo) {
  if (!p) return "";
  if (p.flood_wait_sec > 0) return `Telegram попросил паузу · ${p.flood_wait_sec} сек`;
  if (!p.eta_ready || p.eta_sec == null) return "Оцениваем оставшееся время…";
  const sec = Math.max(0, p.eta_sec);
  if (sec <= 10) return "Почти готово";
  let lo = Math.max(5, Math.floor((sec * 0.85) / 5) * 5);
  let hi = Math.ceil((sec * 1.3) / 5) * 5;
  // Do not let the upper bound creep up from tick to tick by small jitter
  const prevHigh = memo ? memo.high : etaShownHigh;
  if (prevHigh != null && hi > prevHigh && hi - prevHigh < 20) hi = prevHigh;
  if (memo) memo.high = hi; else etaShownHigh = hi;
  if (hi < 60) return `Осталось ≈ ${lo}–${hi} сек`;
  const mLo = Math.max(1, Math.floor(lo / 60));
  const mHi = Math.max(mLo + 1, Math.ceil(hi / 60));
  return `Осталось ≈ ${mLo}–${mHi} мин`;
}

// --- Background exact pass: big chats are re-read in full, then the dashboard updates itself ---
let refinePollTimer = null;
let shownResultVersion = 0;

function stopRefineWatch() {
  clearInterval(refinePollTimer);
  refinePollTimer = null;
}

function showRefineBanner(text, tone) {
  const el = $("refineBanner");
  if (!el) return;
  if (!text) { el.classList.add("hidden"); return; }
  el.dataset.tone = tone || "busy";
  el.querySelector(".refine-text").textContent = text;
  el.classList.remove("hidden");
}

function refineLabel(prog) {
  const eta = formatEta(prog || {}, refineEtaMemo);
  const done = prog?.dialogs_done || 0;
  const total = prog?.dialogs_total || 0;
  const part = total ? ` · ${done} из ${total} чатов` : "";
  return `Уточняем крупные чаты до точных цифр${part}. ${eta}`;
}

function startRefineWatch(data) {
  stopRefineWatch();
  shownResultVersion = data.result_version || 0;
  const sampled = data.result?.summary?.sampled_mega_chats || 0;
  if (data.refine_status !== "running" && !(sampled > 0 && data.refine_status !== "error")) {
    showRefineBanner(null);
    return;
  }
  refineEtaMemo.high = null;
  showRefineBanner(refineLabel(data.refine_progress), "busy");
  refinePollTimer = setInterval(async () => {
    try {
      const res = await apiFetch(`/api/collect/status?have=${shownResultVersion}`, {}, 15000);
      if (!res.ok) return;
      const d = await safeJson(res);
      if (d.result && d.result_version !== shownResultVersion) {
        shownResultVersion = d.result_version;
        renderDashboard(d.result, false); // stories keep running if open; next open uses new numbers
        if (d.refine_status !== "running") {
          stopRefineWatch();
          showRefineBanner("Готово: все цифры теперь точные, по каждому сообщению.", "done");
          setTimeout(() => showRefineBanner(null), 8000);
        }
        return;
      }
      if (d.refine_status === "running") {
        showRefineBanner(refineLabel(d.refine_progress), "busy");
      } else if (d.refine_status === "error" || d.refine_status === "idle") {
        stopRefineWatch();
        showRefineBanner(null);
      }
    } catch {
      /* transient network issue: keep watching */
    }
  }, 3000);
}

// A single slow or failed poll must not kill a run that keeps going on the server
let pollFailSince = 0;
const POLL_GIVE_UP_MS = 60000;

function notePollFailure(err) {
  if (!pollFailSince) pollFailSince = Date.now();
  if (Date.now() - pollFailSince < POLL_GIVE_UP_MS) {
    $("progressTitle").textContent = "Связь с сервером прервалась, переподключаемся…";
    return false; // keep polling, the collection continues server-side
  }
  pollFailSince = 0;
  clearInterval(collectPollTimer);
  stopProcessingStage();
  showMainScreen("landingSection");
  showQrState(hasAuthorizedSession ? "qrSaved" : "qrIdle");
  $("qrError").textContent = (err && err.message) || "Ошибка сети";
  $("qrError").classList.remove("hidden");
  return true;
}

async function pollCollectStatus() {
  if (collectPollInFlight) return false;
  collectPollInFlight = true;
  try {
    const res = await apiFetch("/api/collect/status", { credentials: "same-origin" }, 15000);
    if (res.status >= 500) return notePollFailure(new Error(API_UNAVAILABLE_MSG));
    const data = await safeJson(res);
    pollFailSince = 0;
    if (!res.ok) {
      clearInterval(collectPollTimer);
      stopProcessingStage();
      hasAuthorizedSession = res.status !== 401 && hasAuthorizedSession;
      showMainScreen("landingSection");
      showQrState(hasAuthorizedSession ? "qrSaved" : "qrIdle");
      $("qrError").textContent = data.detail || "Сессия истекла или недоступна";
      $("qrError").classList.remove("hidden");
      return true;
    }

    const p = data.progress || {};
    const total = p.dialogs_total || 0;
    const done = p.dialogs_done || 0;
    const pct = total > 0 ? Math.max(8, Math.round((done / total) * 100)) : 10;
    const elapsedStr = p.elapsed_sec != null ? `${p.elapsed_sec} сек` : "0.0 сек";

    targetMsgCount = p.messages_scanned || 0;
    $("progressBar").style.width = `${pct}%`;
    $("progressTitle").textContent = p.current_chat || "Сканируем диалоги...";
    $("progressMeta").textContent = `${done} из ${total} чатов · ${elapsedStr}`;
    $("progressEta").textContent = formatEta(p);

    if (data.collect_status === "done" && data.result) {
      clearInterval(collectPollTimer);
      const left = data.result.summary?.incomplete_chats || 0;
      if (left > 0 && autoResumeLeft > 0 && !data.result.from_cache) {
        autoResumeLeft -= 1;
        startCollection(true, true); // resumes from the per-chat checkpoint, finished chats cost 0 requests
        return true;
      }
      renderDashboard(data.result, true);
      startRefineWatch(data);
      return true;
    }
    if (data.collect_status === "idle" && autoResumeLeft > 0) {
      // The server restarted mid-run: start again, the per-chat checkpoint keeps finished chats
      clearInterval(collectPollTimer);
      autoResumeLeft -= 1;
      startCollection(false, true);
      return true;
    }
    if (data.collect_status === "error") {
      clearInterval(collectPollTimer);
      stopProcessingStage();
      showMainScreen("landingSection");
      showQrState(hasAuthorizedSession ? "qrSaved" : "qrIdle");
      $("qrError").textContent = data.error || "Ошибка при сборе данных";
      $("qrError").classList.remove("hidden");
      return true;
    }
    return false;
  } catch (err) {
    return notePollFailure(err);
  } finally {
    collectPollInFlight = false;
  }
}

function resetToLanding() {
  clearInterval(qrPollTimer);
  clearInterval(collectPollTimer);
  stopRefineWatch();
  stopProcessingStage();
  closeStories();
  showMainScreen("landingSection");
  restoreSavedSession();
}


// --- Login by phone number + code (for people on the same phone as Telegram) ---
const IS_TOUCH = !!(window.matchMedia && matchMedia("(pointer: coarse)").matches);
function showPhoneStep(step) {
  const isCode = step === "code";
  $("formPhone").classList.toggle("hidden", isCode);
  $("formCode").classList.toggle("hidden", !isCode);
  $("btnPhoneOpenTg").classList.toggle("hidden", !isCode);
  $("phoneTitle").textContent = isCode ? "Введи код" : "Вход по номеру";
  $("phoneDesc").textContent = isCode
    ? "Код пришёл в Telegram, в чат «Telegram». Скопируй его и вставь сюда."
    : "Введи номер, к которому привязан Telegram. Код придёт в само приложение, в чат «Telegram».";
  $("errorPhone").classList.add("hidden");
  // No auto-focus on touch screens: it pops the keyboard and jumps the page before the user is ready
  if (!IS_TOUCH) setTimeout(() => (isCode ? $("inputCode") : $("inputPhone")).focus(), 50);
}

function openPhoneLogin() {
  clearInterval(qrPollTimer);
  currentQrId = null;
  $("qrError").classList.add("hidden");
  showQrState("qrPhone");
  showPhoneStep("phone");
}

function phoneError(msg) {
  $("errorPhone").textContent = msg;
  $("errorPhone").classList.remove("hidden");
}

$("btnPhoneLogin").addEventListener("click", openPhoneLogin);
$("btnPhoneBack").addEventListener("click", () => {
  if (!$("formCode").classList.contains("hidden")) showPhoneStep("phone");
  else showQrState(hasAuthorizedSession ? "qrSaved" : "qrIdle");
});
$("btnPhoneOpenTg").addEventListener("click", () => { window.location.href = "tg://"; });

$("formPhone").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("formPhone").querySelector("button[type='submit']");
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const res = await apiFetch("/api/auth/phone/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: $("inputPhone").value }),
    }, 20000);
    const data = await safeJson(res);
    if (!res.ok) throw new Error(data.detail || "Не удалось отправить код");
    currentQrId = data.qr_id;
    $("inputCode").value = "";
    showPhoneStep("code");
  } catch (err) {
    phoneError(err.message);
  } finally {
    btn.disabled = false;
  }
});

$("formCode").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("formCode").querySelector("button[type='submit']");
  if (btn.disabled || !currentQrId) return;
  btn.disabled = true;
  try {
    const res = await apiFetch("/api/auth/phone/code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ qr_id: currentQrId, code: $("inputCode").value }),
    }, 20000);
    const data = await safeJson(res);
    if (!res.ok) throw new Error(data.detail || "Неверный код");
    if (data.status === "2fa_required") {
      showQrState("qr2fa");
      if (!IS_TOUCH) $("input2fa").focus();
    } else if (data.status === "authorized") {
      hasAuthorizedSession = true;
      currentQrId = null;
      await startCollection(false);
    }
  } catch (err) {
    phoneError(err.message);
  } finally {
    btn.disabled = false;
  }
});

// Auto-submit once a full code is pasted / autofilled
$("inputCode").addEventListener("input", () => {
  const digits = $("inputCode").value.replace(/\D/g, "");
  if (digits.length === 5) $("formCode").requestSubmit();
});

// On a phone the QR can't be scanned by the same device: lead with phone login there
if (window.matchMedia && matchMedia("(pointer: coarse)").matches) {
  const qrBtn = $("btnStartQr");
  const phoneBtn = $("btnPhoneLogin");
  qrBtn.classList.replace("btn-cta", "btn-ghost");
  phoneBtn.classList.replace("btn-ghost", "btn-cta");
  phoneBtn.parentNode.insertBefore(phoneBtn, qrBtn);
  const idle = $("qrIdle");
  const h = idle.querySelector("h3");
  const d = idle.querySelector(".auth-desc");
  if (h) h.textContent = "Твой выпуск за пару минут";
  if (d) d.textContent = "Войди по номеру — код придёт прямо в Telegram. QR пригодится, если сайт открыт на другом устройстве.";
}

$("btnStartQr").addEventListener("click", startQrLogin);
$("btnRefreshQr").addEventListener("click", startQrLogin);
$("btnOpenSaved").addEventListener("click", () => startCollection(false));
$("btnRescanSaved").addEventListener("click", () => startCollection(true));
$("btnRescanDash").addEventListener("click", () => startCollection(true));

$("btnForgetSaved").addEventListener("click", async () => {
  try {
    await apiFetch("/api/auth/forget", { method: "POST", credentials: "same-origin" });
  } catch {
    // ignore network error
  }
  hasAuthorizedSession = false;
  showQrState("qrIdle");
});

$("yearSelect").addEventListener("change", () => {
  syncHeroYearLabel();
  const isDashVisible = !$("dashboardSection").classList.contains("hidden");
  const isStoriesVisible = !$("storiesOverlay").classList.contains("hidden");
  if ((!isDashVisible && !isStoriesVisible) || !lastReportData) return;

  const year = Number($("yearSelect").value);
  if (lastReportData.source === "json_export" && lastJsonFile) {
    closeStories();
    runJsonWorker(lastJsonFile, year, isStoriesVisible);
  } else if (lastReportData.source === "telethon" && hasAuthorizedSession) {
    startCollection(false);
  }
});

$("btnReset").addEventListener("click", resetToLanding);

async function restoreSavedSession() {
  try {
    const res = await apiFetch("/api/auth/session", { credentials: "same-origin" }, 12000);
    const data = await safeJson(res);
    if (data.authorized && data.user) {
      hasAuthorizedSession = true;
      const u = data.user;
      const handle = u.username ? ` (@${u.username})` : "";
      $("savedUserAvatar").innerHTML = avatarFor(u.name, 4);
      $("savedUserText").textContent = `${u.name || "Пользователь"}${handle}`;
      showQrState("qrSaved");
    } else {
      hasAuthorizedSession = false;
      showQrState("qrIdle");
    }
  } catch {
    hasAuthorizedSession = false;
    showQrState("qrIdle");
  }
}

restoreSavedSession();
