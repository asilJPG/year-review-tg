const STOP_WORDS_JS = new Set([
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
]);

function extractPlainText(msgText) {
  if (!msgText) return "";
  if (typeof msgText === "string") return msgText;
  if (Array.isArray(msgText)) {
    return msgText
      .map((part) => (typeof part === "string" ? part : (part && part.text ? part.text : "")))
      .join(" ");
  }
  return "";
}

function extractWordsJs(rawText) {
  if (!rawText) return [];
  const cleaned = rawText
    .replace(/(?:https?:\/\/\S+|www\.\S+|t\.me\/\S+|@\w+)/gi, " ")
    .toLowerCase();
  const matches = cleaned.match(/[а-яёa-z]{3,}/gi) || [];
  return matches.filter((w) => !STOP_WORDS_JS.has(w));
}

function computeLongestStreak(dayKeys) {
  if (!dayKeys.length) return 0;
  const sorted = [...dayKeys].sort();
  let longest = 1;
  let current = 1;
  for (let i = 1; i < sorted.length; i++) {
    const prev = new Date(sorted[i - 1] + "T00:00:00Z");
    const curr = new Date(sorted[i] + "T00:00:00Z");
    const diffDays = Math.round((curr - prev) / 86400000);
    if (diffDays === 1) {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 1;
    }
  }
  return longest;
}

function estimateActiveMinutes(timestampsSec, gapSeconds = 600) {
  if (!timestampsSec.length) return 0;
  const ts = [...timestampsSec].sort((a, b) => a - b);
  let totalSeconds = 0;
  let sessionStart = ts[0];
  let prev = ts[0];
  for (let i = 1; i < ts.length; i++) {
    const t = ts[i];
    if (t - prev <= gapSeconds) {
      prev = t;
    } else {
      totalSeconds += Math.max(120, Math.round(prev - sessionStart));
      sessionStart = t;
      prev = t;
    }
  }
  totalSeconds += Math.max(120, Math.round(prev - sessionStart));
  return Math.round(totalSeconds / 60);
}

function classifyExportMedia(msg) {
  if (msg.media_type === "sticker") return "sticker";
  if (msg.media_type === "animation") return "gif";
  if (msg.media_type === "voice_message") return "voice";
  if (msg.media_type === "video_message") return "video_note";
  if (msg.media_type === "video_file") return "video";
  if (msg.photo) return "photo";
  if (msg.file) return "file";
  return "text";
}

function inferSelfFromChats(chatList) {
  const counts = {};
  const names = {};
  for (const chat of chatList) {
    if (chat.type !== "personal_chat" || !chat.id || Number(chat.id) === 777000) continue;
    const peerId = `user${chat.id}`;
    const messages = Array.isArray(chat.messages) ? chat.messages : [];
    for (let i = 0; i < Math.min(messages.length, 200); i++) {
      const m = messages[i];
      if (m.type === "message" && m.from_id && m.from_id.startsWith("user") && m.from_id !== peerId) {
        counts[m.from_id] = (counts[m.from_id] || 0) + 1;
        if (m.from && !names[m.from_id]) names[m.from_id] = m.from;
      }
    }
  }
  let bestId = null;
  let bestCnt = 0;
  for (const [id, cnt] of Object.entries(counts)) {
    if (cnt > bestCnt) {
      bestId = id;
      bestCnt = cnt;
    }
  }
  return { id: bestId, name: bestId ? names[bestId] : null };
}

function formatLocalDayKey(dt) {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseTelegramExport(data, targetYear, progressCb = null) {
  const chatList = (data.chats && Array.isArray(data.chats.list)) ? data.chats.list : [];
  const personal = data.personal_information || {};

  let myId = personal.user_id ? `user${personal.user_id}` : null;
  let myName = [personal.first_name, personal.last_name].filter(Boolean).join(" ").trim();
  const myUsername = personal.username ? String(personal.username).replace(/^@/, "") : null;

  if (!myId) {
    const inferred = inferSelfFromChats(chatList);
    myId = inferred.id;
    if (!myName && inferred.name) myName = inferred.name;
  }
  if (!myName) myName = "Ты";

  let totalMessages = 0;
  let sentMessages = 0;
  let receivedMessages = 0;
  let totalCalls = 0;
  let totalCallSeconds = 0;
  let videoCalls = 0;
  let missedCalls = 0;

  const mediaCounts = {
    text: 0,
    photo: 0,
    voice: 0,
    video_note: 0,
    video: 0,
    gif: 0,
    sticker: 0,
    file: 0,
  };

  const wordCounts = {};
  const stickerCountsOut = {};
  const stickerCountsAll = {};
  const stickerEmojiByKey = {};
  const gifCountsOut = {};
  const gifCountsAll = {};

  const byHour = new Array(24).fill(0);
  const byWeekday = new Array(7).fill(0);
  const byMonth = new Array(12).fill(0);
  const byDay = {};
  const outgoingTimestamps = [];
  const contactsStats = [];

  const personalChats = chatList.filter((c) => c.type === "personal_chat" && Number(c.id) !== 777000);
  const totalChatsToScan = personalChats.length;

  for (let chatIdx = 0; chatIdx < totalChatsToScan; chatIdx++) {
    const chat = personalChats[chatIdx];

    const name = chat.name || "Без имени";
    if (progressCb && chatIdx % 8 === 0) {
      progressCb({
        done: chatIdx,
        total: totalChatsToScan,
        currentChat: name,
        messagesScanned: totalMessages,
      });
    }
    const peerUserId = chat.id ? `user${chat.id}` : null;
    let cSent = 0;
    let cReceived = 0;
    let cCallSeconds = 0;
    let cCallCount = 0;
    let cVoice = 0;
    let cVideoNote = 0;

    const messages = Array.isArray(chat.messages) ? chat.messages : [];
    for (const msg of messages) {
      if (!msg.date || typeof msg.date !== "string") continue;
      const dt = new Date(msg.date);
      if (Number.isNaN(dt.getTime()) || dt.getFullYear() !== targetYear) continue;

      if (msg.type === "service" && msg.action === "phone_call") {
        totalCalls += 1;
        cCallCount += 1;
        const rawDur = Number(msg.duration_seconds ?? msg.duration ?? 0);
        const dur = Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur) : 0;
        totalCallSeconds += dur;
        cCallSeconds += dur;
        if (msg.video === true || msg.media_type === "video_call") {
          videoCalls += 1;
        }
        if (msg.discard_reason === "missed" || msg.discard_reason === "busy" || dur === 0) {
          missedCalls += 1;
        }
        continue;
      }

      if (msg.type !== "message") continue;

      totalMessages += 1;
      const isOut = myId
        ? msg.from_id === myId
        : (peerUserId && msg.from_id ? msg.from_id !== peerUserId : msg.from === myName);

      if (isOut) {
        sentMessages += 1;
        cSent += 1;
        outgoingTimestamps.push(dt.getTime() / 1000);
        const plain = extractPlainText(msg.text);
        if (plain) {
          for (const w of extractWordsJs(plain)) {
            wordCounts[w] = (wordCounts[w] || 0) + 1;
          }
        }
      } else {
        receivedMessages += 1;
        cReceived += 1;
      }

      const mType = classifyExportMedia(msg);
      mediaCounts[mType] = (mediaCounts[mType] || 0) + 1;
      if (mType === "voice") cVoice += 1;
      if (mType === "video_note") cVideoNote += 1;

      if (mType === "sticker") {
        const sKey = (msg.file && !String(msg.file).startsWith("("))
          ? String(msg.file)
          : (msg.sticker_emoji || "🎭");
        stickerEmojiByKey[sKey] = msg.sticker_emoji || "🎭";
        stickerCountsAll[sKey] = (stickerCountsAll[sKey] || 0) + 1;
        if (isOut) stickerCountsOut[sKey] = (stickerCountsOut[sKey] || 0) + 1;
      } else if (mType === "gif") {
        const gKey = (msg.file && !String(msg.file).startsWith("("))
          ? String(msg.file)
          : (msg.width && msg.height ? `GIF ${msg.width}×${msg.height}` : "GIF");
        gifCountsAll[gKey] = (gifCountsAll[gKey] || 0) + 1;
        if (isOut) gifCountsOut[gKey] = (gifCountsOut[gKey] || 0) + 1;
      }

      byHour[dt.getHours()] += 1;
      const jsDay = dt.getDay();
      const monDay = (jsDay + 6) % 7;
      byWeekday[monDay] += 1;
      byMonth[dt.getMonth()] += 1;

      const dayKey = formatLocalDayKey(dt);
      byDay[dayKey] = (byDay[dayKey] || 0) + 1;
    }

    const cTotal = cSent + cReceived;
    if (cTotal > 0 || cCallCount > 0) {
      contactsStats.push({
        id: String(chat.id || name),
        name,
        username: null,
        avatar_url: null,
        sent: cSent,
        received: cReceived,
        total: cTotal,
        call_seconds: cCallSeconds,
        call_count: cCallCount,
        voice_count: cVoice,
        video_note_count: cVideoNote,
        sampled: false,
      });
    }
  }

  const topContacts = [...contactsStats].sort((a, b) => b.total - a.total).slice(0, 15);
  const topCallContacts = contactsStats
    .filter((c) => c.call_seconds > 0)
    .sort((a, b) => b.call_seconds - a.call_seconds)
    .slice(0, 10);

  const topWords = Object.entries(wordCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([word, count]) => ({ word, count }));

  const sPool = Object.keys(stickerCountsOut).length ? stickerCountsOut : stickerCountsAll;
  const topStickers = Object.entries(sPool)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([k, count]) => ({
      id: k,
      emoji: stickerEmojiByKey[k] || "🎭",
      count,
      thumb_url: null,
    }));

  const gPool = Object.keys(gifCountsOut).length ? gifCountsOut : gifCountsAll;
  const topGifs = Object.entries(gPool)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([k, count], i) => ({
      id: k,
      label: k.startsWith("GIF") ? k : `GIF #${i + 1}`,
      count,
      thumb_url: null,
    }));

  let mostActiveDay = null;
  for (const [day, count] of Object.entries(byDay)) {
    if (!mostActiveDay || count > mostActiveDay.count) {
      mostActiveDay = { date: day, count };
    }
  }

  return {
    source: "json_export",
    year: targetYear,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Local",
    user: { name: myName, username: myUsername, avatar_url: null },
    summary: {
      total_messages: totalMessages,
      sent_messages: sentMessages,
      received_messages: receivedMessages,
      total_chats: contactsStats.length,
      active_days: Object.keys(byDay).length,
      longest_streak: computeLongestStreak(Object.keys(byDay)),
      most_active_day: mostActiveDay,
      estimated_active_minutes: estimateActiveMinutes(outgoingTimestamps),
      sampled_mega_chats: 0,
      incomplete_chats: 0,
    },
    calls: {
      total_calls: totalCalls,
      total_seconds: totalCallSeconds,
      video_calls: videoCalls,
      missed_calls: missedCalls,
      top_contacts: topCallContacts,
    },
    media: mediaCounts,
    activity: {
      by_hour: byHour,
      by_weekday: byWeekday,
      by_month: byMonth,
    },
    top_contacts: topContacts,
    top_words: topWords,
    top_stickers: topStickers,
    top_gifs: topGifs,
  };
}
