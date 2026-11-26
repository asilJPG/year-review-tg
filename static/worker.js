/* eslint-env worker */
importScripts("/static/parser.js");

self.onmessage = async (e) => {
  const { file, rawData, year } = e.data || {};
  try {
    let parsed = rawData;
    if (!parsed && file) {
      self.postMessage({
        type: "progress",
        done: 0,
        total: 0,
        currentChat: `Читаем ${file.name}...`,
        messagesScanned: 0,
      });
      const text = await file.text();
      parsed = JSON.parse(text);
    }

    const report = parseTelegramExport(parsed, Number(year), (prog) => {
      self.postMessage({ type: "progress", ...prog });
    });

    self.postMessage({ type: "done", report });
  } catch (err) {
    self.postMessage({ type: "error", message: err?.message || String(err) });
  }
};
