import { createServer as createHttpServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { readFile, stat } from "node:fs/promises";
import "dotenv/config";
import { WebSocketServer, WebSocket } from "ws";

const rootDir = process.cwd();
const port = Number(process.env.PORT ?? 5175);
const mode = process.argv[2] ?? "dev";
const isDev = mode === "dev";
const host = process.env.HOST ?? (isDev ? "127.0.0.1" : "0.0.0.0");

const NO_CRAWL_ROBOTS_TAG =
  "noindex, nofollow, noarchive, nosnippet, noimageindex";

function applyNoCrawlHeaders(response) {
  response.setHeader("X-Robots-Tag", NO_CRAWL_ROBOTS_TAG);
  response.setHeader("X-Robots-NoAI", "noai, noimageai");
  response.setHeader("Referrer-Policy", "no-referrer");
}

const deepgramApiKey = process.env.DEEPGRAM_API_KEY ?? "";
const deeplApiKey = process.env.DEEPL_API_KEY ?? "";
const deeplBaseUrl =
  process.env.DEEPL_API_BASE_URL ?? "https://api-free.deepl.com";

const languages = ["de", "en", "pt"];
const languageConfig = {
  de: { deepgram: "de", deeplSource: "DE", deeplTarget: "DE" },
  en: { deepgram: "en", deeplSource: "EN", deeplTarget: "EN-US" },
  pt: { deepgram: "pt", deeplSource: "PT", deeplTarget: "PT-BR" },
};

const mimeTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".json", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".ico", "image/x-icon"],
]);

const liveSocketServer = new WebSocketServer({ noServer: true });

function sendJson(response, statusCode, payload) {
  applyNoCrawlHeaders(response);
  response.statusCode = statusCode;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(payload));
}

function logApiRequest(request, url) {
  console.log(
    `[api] ${request.method} ${url.pathname}${url.search || ""}`,
  );
}

function logApiError(request, url, statusCode, message, extra = {}) {
  const details = Object.entries(extra)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
  console.warn(
    `[api] ${request.method} ${url.pathname}${url.search || ""} -> ${statusCode}${message ? `: ${message}` : ""}${details ? ` (${details})` : ""}`,
  );
}

async function readRequestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function parseLanguage(value) {
  return languages.includes(value) ? value : "de";
}

function parseTargetLanguage(value, sourceLanguage) {
  if (typeof value === "string") {
    const normalizedValue = value.toLowerCase();
    if (normalizedValue === "de") return "de";
    if (normalizedValue === "en" || normalizedValue.startsWith("en-")) {
      return "en";
    }
    if (normalizedValue === "pt" || normalizedValue.startsWith("pt-")) {
      return "pt";
    }
  }

  return languages.find((language) => language !== sourceLanguage);
}

function targetLanguages(sourceLanguage) {
  return languages.filter((language) => language !== sourceLanguage);
}

async function transcribeAudio(audioBuffer, sourceLanguage, contentType) {
  if (!deepgramApiKey) {
    const error = new Error("DEEPGRAM_API_KEY is missing");
    error.code = "missing_key";
    throw error;
  }

  const deepgramUrl = new URL("https://api.deepgram.com/v1/listen");
  deepgramUrl.searchParams.set("model", "nova-3");
  deepgramUrl.searchParams.set("smart_format", "true");
  deepgramUrl.searchParams.set("punctuate", "true");
  deepgramUrl.searchParams.set(
    "language",
    languageConfig[sourceLanguage].deepgram,
  );

  const response = await fetch(deepgramUrl, {
    method: "POST",
    headers: {
      Authorization: `Token ${deepgramApiKey}`,
      "Content-Type": contentType || "application/octet-stream",
    },
    body: audioBuffer,
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const error = new Error(
      `Deepgram transcription failed (${response.status}) ${text}`,
    );
    error.statusCode = response.status;
    throw error;
  }

  const payload = await response.json();
  const transcript =
    payload?.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() ??
    "";
  return transcript;
}

async function translateText(text, sourceLanguage, targetLanguage) {
  if (!deeplApiKey) {
    const error = new Error("DEEPL_API_KEY is missing");
    error.code = "missing_key";
    throw error;
  }

  const form = new URLSearchParams({
    text,
    source_lang: languageConfig[sourceLanguage].deeplSource,
    target_lang: languageConfig[targetLanguage].deeplTarget,
    split_sentences: "1",
    preserve_formatting: "1",
    model_type: "latency_optimized",
  });

  const response = await fetch(`${deeplBaseUrl}/v2/translate`, {
    method: "POST",
    headers: {
      Authorization: `DeepL-Auth-Key ${deeplApiKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form,
  });

  if (!response.ok) {
    const textResponse = await response.text().catch(() => "");
    const error = new Error(
      `DeepL translation failed (${response.status}) ${textResponse}`,
    );
    error.statusCode = response.status;
    throw error;
  }

  const payload = await response.json();
  return payload?.translations?.[0]?.text?.trim() ?? "";
}

async function translateToTargets(text, sourceLanguage) {
  const translations = await Promise.all(
    targetLanguages(sourceLanguage).map(async (targetLanguage) => [
      targetLanguage,
      await translateText(text, sourceLanguage, targetLanguage),
    ]),
  );
  return Object.fromEntries(translations);
}

function buildDeepgramLiveUrl(sourceLanguage) {
  const deepgramUrl = new URL("wss://api.deepgram.com/v1/listen");
  deepgramUrl.searchParams.set("model", "nova-3");
  deepgramUrl.searchParams.set("smart_format", "true");
  deepgramUrl.searchParams.set("punctuate", "true");
  deepgramUrl.searchParams.set("interim_results", "true");
  deepgramUrl.searchParams.set("endpointing", "300");
  deepgramUrl.searchParams.set(
    "language",
    languageConfig[sourceLanguage].deepgram,
  );
  return deepgramUrl;
}

function sendBrowserEvent(browserSocket, payload) {
  if (browserSocket.readyState !== WebSocket.OPEN) return;
  browserSocket.send(JSON.stringify(payload));
}

function attachLiveBridge(request, browserSocket, sourceLanguage) {
  if (!deepgramApiKey) {
    sendBrowserEvent(browserSocket, {
      type: "error",
      message: "DEEPGRAM_API_KEY is missing",
    });
    browserSocket.close(1011, "missing Deepgram key");
    return;
  }

  const deepgramSocket = new WebSocket(buildDeepgramLiveUrl(sourceLanguage), {
    headers: {
      Authorization: `Token ${deepgramApiKey}`,
    },
  });

  let closedByBrowser = false;

  const finishWithError = (message) => {
    sendBrowserEvent(browserSocket, { type: "error", message });
    if (browserSocket.readyState === WebSocket.OPEN) {
      browserSocket.close(1011, message);
    }
  };

  deepgramSocket.on("open", () => {
    sendBrowserEvent(browserSocket, { type: "ready" });
  });

  deepgramSocket.on("message", async (rawMessage) => {
    let message;
    try {
      message = JSON.parse(rawMessage.toString());
    } catch {
      return;
    }

    if (message?.type !== "Results") return;

    const transcript =
      message?.channel?.alternatives?.[0]?.transcript?.trim() ?? "";
    if (!transcript) return;

    const isFinal = Boolean(message?.is_final || message?.speech_final);
    if (!isFinal) {
      sendBrowserEvent(browserSocket, {
        type: "interim",
        transcript,
        sourceLanguage,
      });
      return;
    }

    try {
      const translations = await translateToTargets(
        transcript,
        sourceLanguage,
      );
      sendBrowserEvent(browserSocket, {
        type: "final",
        transcript,
        translations,
        sourceLanguage,
      });
    } catch (error) {
      const statusCode = error.statusCode ?? 503;
      logApiError(request, new URL(request.url ?? "/", "http://127.0.0.1"), statusCode, error.message, {
        route: "/api/live",
      });
      finishWithError(error.message);
    }
  });

  deepgramSocket.on("error", (error) => {
    finishWithError(error.message || "Deepgram socket error");
  });

  deepgramSocket.on("close", () => {
    if (closedByBrowser) return;
    if (browserSocket.readyState === WebSocket.OPEN) {
      browserSocket.close(1000, "Deepgram closed the stream");
    }
  });

  browserSocket.on("message", (data, isBinary) => {
    if (deepgramSocket.readyState !== WebSocket.OPEN) return;
    if (!isBinary) return;
    deepgramSocket.send(data, { binary: true });
  });

  browserSocket.on("close", () => {
    closedByBrowser = true;
    if (deepgramSocket.readyState === WebSocket.OPEN) {
      deepgramSocket.close();
    }
  });
}

async function handleApiRequest(request, response, url) {
  logApiRequest(request, url);

  if (url.pathname === "/api/health" && request.method === "GET") {
    sendJson(response, 200, {
      ok: true,
      transcriptionConfigured: Boolean(deepgramApiKey),
      translationConfigured: Boolean(deeplApiKey),
      mode,
    });
    return true;
  }

  if (url.pathname === "/api/translate" && request.method === "POST") {
    const body = await readRequestBody(request);
    let parsed = {};
    try {
      parsed = body.length > 0 ? JSON.parse(body.toString("utf8")) : {};
    } catch {
      sendJson(response, 400, { error: "invalid JSON body" });
      return true;
    }
    const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
    const sourceLanguage = parseLanguage(parsed.source);
    const targetLanguage = parseTargetLanguage(parsed.target, sourceLanguage);

    if (!text) {
      sendJson(response, 400, { error: "text is required" });
      return true;
    }

    try {
      const translation = await translateText(
        text,
        sourceLanguage,
        targetLanguage,
      );
      sendJson(response, 200, {
        translation,
        sourceLanguage,
        targetLanguage,
      });
    } catch (error) {
      const statusCode = error.statusCode ?? 503;
      logApiError(request, url, statusCode, error.message, {
        route: "/api/translate",
      });
      sendJson(response, statusCode, { error: error.message });
    }
    return true;
  }

  if (url.pathname === "/api/transcribe" && request.method === "POST") {
    const sourceLanguage = parseLanguage(url.searchParams.get("source"));
    const contentType = request.headers["content-type"];
    const audioBuffer = await readRequestBody(request);

    if (!audioBuffer.length) {
      logApiError(request, url, 400, "audio chunk is empty", {
        contentType,
      });
      sendJson(response, 400, { error: "audio chunk is required" });
      return true;
    }

    try {
      const transcript = await transcribeAudio(
        audioBuffer,
        sourceLanguage,
        contentType,
      );
      if (!transcript) {
        sendJson(response, 200, {
          transcript: "",
          translations: {},
          sourceLanguage,
        });
        return true;
      }

      const translations = await translateToTargets(
        transcript,
        sourceLanguage,
      );
      sendJson(response, 200, {
        transcript,
        translations,
        sourceLanguage,
      });
    } catch (error) {
      const statusCode = error.statusCode ?? 503;
      logApiError(request, url, statusCode, error.message, {
        route: "/api/transcribe",
        contentType,
        bytes: audioBuffer.length,
      });
      sendJson(response, statusCode, { error: error.message });
    }
    return true;
  }

  return false;
}

async function serveStaticFile(response, filePath) {
  const fileBuffer = await readFile(filePath);
  applyNoCrawlHeaders(response);
  response.statusCode = 200;
  response.setHeader(
    "Content-Type",
    mimeTypes.get(extname(filePath)) ?? "application/octet-stream",
  );
  response.end(fileBuffer);
}

function attachLiveSocketServer(server) {
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/api/live") {
      return;
    }

    liveSocketServer.handleUpgrade(request, socket, head, (browserSocket) => {
      liveSocketServer.emit("connection", browserSocket, request);
    });
  });

  liveSocketServer.on("connection", (browserSocket, request) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const sourceLanguage = parseLanguage(url.searchParams.get("source"));
    attachLiveBridge(request, browserSocket, sourceLanguage);
  });
}

async function createDevServer() {
  const server = createHttpServer();
  const { createServer: createViteServer } = await import("vite");
  const vite = await createViteServer({
    appType: "custom",
    server: {
      middlewareMode: { server },
      hmr: { server },
    },
  });

  attachLiveSocketServer(server);

  server.on("request", async (request, response) => {
    applyNoCrawlHeaders(response);
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (await handleApiRequest(request, response, url)) return;

    if (url.pathname.startsWith("/api/")) {
      response.statusCode = 404;
      response.end("Not found");
      return;
    }

    vite.middlewares(request, response, async () => {
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.statusCode = 405;
        response.end("Method not allowed");
        return;
      }

      const html = await readFile(resolve(rootDir, "index.html"), "utf8");
      const transformed = await vite.transformIndexHtml(url.pathname, html);
      response.statusCode = 200;
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(transformed);
    });
  });

  server.listen(port, host, () => {
    console.log(
      `LiveTranslate dev server running at http://${host}:${port}/`,
    );
  });
}

async function createProductionServer() {
  const distDir = resolve(rootDir, "dist");

  const server = createHttpServer(async (request, response) => {
    applyNoCrawlHeaders(response);
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (await handleApiRequest(request, response, url)) return;

    if (url.pathname.startsWith("/api/")) {
      response.statusCode = 404;
      response.end("Not found");
      return;
    }

    const safePath = url.pathname === "/" ? "/index.html" : url.pathname;
    const filePath = resolve(distDir, `.${safePath}`);

    try {
      const fileInfo = await stat(filePath);
      if (fileInfo.isFile()) {
        await serveStaticFile(response, filePath);
        return;
      }
    } catch {
      // fall through to index.html
    }

    await serveStaticFile(response, join(distDir, "index.html"));
  });

  attachLiveSocketServer(server);

  server.listen(port, host, () => {
    console.log(`LiveTranslate server running at http://${host}:${port}/`);
  });
}

if (isDev) {
  await createDevServer();
} else {
  await createProductionServer();
}
