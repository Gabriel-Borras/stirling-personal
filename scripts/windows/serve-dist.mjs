import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const DIST_DIR = path.resolve(REPO_ROOT, "frontend/dist");
const PROFILE_DIR = path.resolve(REPO_ROOT, ".stirling-app-profile");
const LOCAL_TOKEN_FILE = path.join(PROFILE_DIR, ".local-token");
const AGY_CAPTURES_DIR = path.join(PROFILE_DIR, "agy-captures");
const HOST = "127.0.0.1";
const PORT = Number(process.env.STIRLING_PORT) || 4175;
const BACKEND_HOST = process.env.STIRLING_BACKEND_HOST || "127.0.0.1";
const BACKEND_PORT = Number(process.env.STIRLING_BACKEND_PORT) || 8080;

const LOCAL_TOKEN = crypto.randomBytes(32).toString("hex");
const LOCAL_FILE_TTL_MS = 10 * 60 * 1000;
const AGY_MAX_BODY_BYTES = 12 * 1024 * 1024; // 12 MB cap for slide PNG payloads
const AGY_MODEL = (process.env.STIRLING_AGY_MODEL || "gemini-helium-medium").trim();
const AGY_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function isAllowedHostHeader(req) {
  const host = req.headers.host;
  if (typeof host !== "string") return false;
  const normalized = host.trim().toLowerCase();
  return normalized === `${HOST}:${PORT}` || normalized === `localhost:${PORT}`;
}
const localFiles = new Map();
const recentLocalPathsByName = new Map();
const sseClients = new Set();
const activeAgyChildren = new Set();

function handleLocalEvents(req, res) {
  if (req.method !== "GET") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  if (!isAllowedLocalOrigin(req, { requireOrigin: false })) {
    sendJson(res, 403, { ok: false, error: "Forbidden origin" });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  res.write(": connected\n\n");
  sseClients.add(res);

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(": ping\n\n");
    }
  }, 25000);

  const cleanup = () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  };
  req.on("close", cleanup);
  res.on("error", cleanup);
}

function broadcastLocalOpen(payload) {
  let delivered = 0;
  const frame = `event: local-file\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of Array.from(sseClients)) {
    if (client.writableEnded) {
      sseClients.delete(client);
      continue;
    }
    try {
      client.write(frame);
      delivered++;
    } catch {
      sseClients.delete(client);
    }
  }
  return delivered > 0;
}

function writeLocalTokenFile() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  fs.writeFileSync(LOCAL_TOKEN_FILE, LOCAL_TOKEN, "utf8");
}

function pruneExpiredLocalFiles() {
  const now = Date.now();
  for (const [id, entry] of localFiles.entries()) {
    if (entry.expiresAt <= now) {
      localFiles.delete(id);
    }
  }
}

function handleLocalOpen(req, res) {
  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  const token = req.headers["x-stirling-local-token"];
  if (typeof token !== "string" || token !== LOCAL_TOKEN) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }

  const chunks = [];
  let totalBytes = 0;
  req.on("data", (chunk) => {
    totalBytes += chunk.length;
    if (totalBytes <= 65536) {
      chunks.push(chunk);
    }
  });
  req.on("end", () => {
    if (totalBytes > 65536) {
      sendJson(res, 413, { error: "Payload too large" });
      return;
    }

    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "Invalid JSON" });
      return;
    }

    const filePath = typeof body?.path === "string" ? body.path.trim() : "";
    if (!filePath) {
      sendJson(res, 400, { error: "Missing path" });
      return;
    }

    fs.stat(filePath, (err, stats) => {
      if (err || !stats.isFile()) {
        sendJson(res, 404, { error: "File not found" });
        return;
      }

      pruneExpiredLocalFiles();
      const id = crypto.randomUUID();
      const fileName = path.basename(filePath);
      localFiles.set(id, {
        filePath,
        fileName,
        expiresAt: Date.now() + LOCAL_FILE_TTL_MS,
      });
      recentLocalPathsByName.set(fileName, filePath);

      const delivered = broadcastLocalOpen({ id, fileName });
      sendJson(res, 200, { id, fileName, delivered });
    });
  });
}

function handleLocalFileFetch(req, res, id) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  if (!isAllowedLocalOrigin(req, { requireOrigin: false })) {
    sendJson(res, 403, { ok: false, error: "Forbidden origin" });
    return;
  }

  pruneExpiredLocalFiles();
  const entry = localFiles.get(id);
  if (!entry) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  fs.stat(entry.filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      localFiles.delete(id);
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const encodedName = encodeURIComponent(entry.fileName);
    res.writeHead(200, {
      "Content-Type": getMimeType(entry.filePath),
      "Content-Length": stats.size,
      "Content-Disposition": `inline; filename*=UTF-8''${encodedName}`,
      "X-Stirling-File-Name": encodedName,
      "Cache-Control": "no-store",
    });

    if (req.method === "HEAD") {
      res.end();
      return;
    }

    const stream = fs.createReadStream(entry.filePath);
    stream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      res.end("Internal Server Error");
    });
    stream.pipe(res);
  });
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".toml": "application/toml; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".properties": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".pdf": "application/pdf",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
};

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

function sendJson(res, statusCode, payload) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const OFFLINE_GET_FALLBACKS = {
  "/api/v1/info/status": { status: "UP" },
  "/api/v1/config/app-config": {
    enableLogin: false,
    isAdmin: false,
    enableAnalytics: false,
    languages: ["es-ES", "en-GB", "en-US"],
    defaultLocale: "es-ES",
  },
  "/api/v1/config/public-config": {
    enableLogin: false,
    languages: ["es-ES", "en-GB", "en-US"],
    defaultLocale: "es-ES",
  },
  "/api/v1/auth/me": {
    user: { username: "local", email: "", roles: ["ROLE_USER"] },
  },
  "/api/v1/team/my": [],
  "/api/v1/policies": [],
  "/api/v1/policies/runs": [],
  "/api/v1/notifications": { notifications: [], unreadCount: 0 },
  "/api/v1/config/endpoints-availability": {},
  "/api/v1/config/endpoints-enabled": {},
  "/api/v1/config/endpoint-enabled": true,
  "/api/v1/config/group-enabled": true,
  "/api/v1/config/login-disclaimer": { enabled: false },
  "/api/v1/ui-data/footer-info": {},
  "/api/v1/proprietary/ui-data/login": {
    enabled: false,
    enableLogin: false,
    loginMethod: "form",
  },
  "/api/v1/proprietary/ui-data/account": {
    username: "local",
    email: "",
    roles: ["ROLE_USER"],
  },
  "/api/v1/admin/license-info": {
    licenseType: "FREE",
    valid: true,
    maxUsers: 5,
  },
};

function getOfflineFallback(pathname) {
  if (Object.prototype.hasOwnProperty.call(OFFLINE_GET_FALLBACKS, pathname)) {
    return OFFLINE_GET_FALLBACKS[pathname];
  }
  if (pathname.startsWith("/api/v1/proprietary/")) {
    return {};
  }
  return undefined;
}

function proxyToBackend(req, res) {
  const headers = { ...req.headers, host: `${BACKEND_HOST}:${BACKEND_PORT}` };
  const proxyReq = http.request(
    {
      hostname: BACKEND_HOST,
      port: BACKEND_PORT,
      path: req.url,
      method: req.method,
      headers,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on("error", () => {
    if (req.method === "GET") {
      const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
      const fallback = getOfflineFallback(pathname);
      if (fallback !== undefined) {
        sendJson(res, 200, fallback);
        return;
      }
    }
    sendJson(res, 503, {
      error: "Backend unavailable",
      message: `Stirling-PDF backend is not reachable at http://${BACKEND_HOST}:${BACKEND_PORT}`,
    });
  });

  req.pipe(proxyReq);
}

function serveFile(req, res, filePath) {
  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const headers = {
      "Content-Type": getMimeType(filePath),
      "Content-Length": stats.size,
      "Cache-Control": filePath.endsWith(".html") ? "no-cache" : "public, max-age=3600",
    };

    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }

    const stream = fs.createReadStream(filePath);
    stream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      res.end("Internal Server Error");
    });
    stream.pipe(res);
  });
}

function resolveStaticPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }

  const relativePath = decoded.replace(/^\/+/, "");
  const resolved = path.resolve(DIST_DIR, relativePath);
  const distPrefix = DIST_DIR.endsWith(path.sep) ? DIST_DIR : `${DIST_DIR}${path.sep}`;
  if (resolved !== DIST_DIR && !resolved.startsWith(distPrefix)) {
    return null;
  }
  return resolved;
}

const ALLOWED_LOCAL_ORIGINS = new Set([
  `http://${HOST}:${PORT}`,
  `http://localhost:${PORT}`,
]);

let cachedAgyAvailable = null;

function checkAgyAvailable() {
  if (cachedAgyAvailable !== null) {
    return cachedAgyAvailable;
  }
  try {
    const localAppData = process.env.LOCALAPPDATA || "";
    if (localAppData) {
      const candidate = path.join(localAppData, "agy", "bin", "agy.exe");
      if (fs.existsSync(candidate)) {
        cachedAgyAvailable = true;
        return true;
      }
    }
    const cmd = process.platform === "win32" ? "where" : "which";
    const result = spawnSync(cmd, ["agy"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 2000,
    });
    cachedAgyAvailable = !result.error && result.status === 0;
    return cachedAgyAvailable;
  } catch {
    cachedAgyAvailable = false;
    return false;
  }
}

function isAllowedLocalOrigin(req, { requireOrigin = false } = {}) {
  const secFetchSite = req.headers["sec-fetch-site"];
  if (secFetchSite !== undefined) {
    if (typeof secFetchSite !== "string" || secFetchSite.toLowerCase() !== "same-origin") {
      return false;
    }
  }

  const origin = req.headers.origin;
  if (origin !== undefined && origin !== "") {
    return typeof origin === "string" && ALLOWED_LOCAL_ORIGINS.has(origin);
  }

  return !requireOrigin;
}

function handleAgyHealth(req, res) {
  if (req.method !== "GET") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  if (!isAllowedLocalOrigin(req, { requireOrigin: false })) {
    sendJson(res, 403, { ok: false, error: "Forbidden origin" });
    return;
  }

  sendJson(res, 200, { ok: true, available: checkAgyAvailable() });
}

function resolveAgyExecutable() {
  const localAppData = process.env.LOCALAPPDATA || "";
  if (localAppData) {
    const candidate = path.join(localAppData, "agy", "bin", "agy.exe");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "agy";
}

function safeDeleteSlideCapture(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    const resolvedDir = path.resolve(AGY_CAPTURES_DIR);
    const resolvedFile = path.resolve(filePath);
    const base = path.basename(resolvedFile);
    if (
      path.dirname(resolvedFile) !== resolvedDir ||
      !base.startsWith("slide-") ||
      !base.endsWith(".png")
    ) {
      return false;
    }
    if (fs.existsSync(resolvedFile)) {
      fs.unlinkSync(resolvedFile);
      return true;
    }
  } catch {
    // Ignore already-deleted or locked capture files
  }
  return false;
}

function sweepLeftoverSlideCaptures() {
  try {
    if (!fs.existsSync(AGY_CAPTURES_DIR)) return;
    for (const name of fs.readdirSync(AGY_CAPTURES_DIR)) {
      if (name.startsWith("slide-") && name.endsWith(".png")) {
        safeDeleteSlideCapture(path.join(AGY_CAPTURES_DIR, name));
      }
    }
  } catch {
    // Ignore sweep errors on startup/shutdown
  }
}

function buildAgyPrompt({
  mode,
  userPrompt,
  pageNumber,
  pdfPath,
  selectedText,
  imagePath,
  isFollowUp,
}) {
  const question =
    (typeof userPrompt === "string" ? userPrompt.trim() : "") ||
    (mode === "selection"
      ? "Explica con claridad este fragmento."
      : "Explica y resume esta diapositiva.");

  if (isFollowUp) {
    return question;
  }

  const lines = [
    "Escribe una nota de estudio breve en español para pegar sobre un PDF.",
    "Reglas estrictas: 0 saludos, 0 intros ('Claro', 'Aquí tienes', 'En resumen'), 0 despedidas ni preguntas de cierre, 0 rodeos.",
    "Empieza directamente con la explicación usando viñetas muy concisas y fórmulas limpias solo si aportan claridad.",
    "",
    "[CONTEXTO]",
    `- PDF: ${pdfPath || "(ruta local no disponible)"} | Página: ${pageNumber}`,
    "- Solo consulta otras páginas del PDF si es estrictamente imprescindible para evitar un error de notación o definición.",
    "",
  ];

  if (mode === "selection") {
    lines.push(
      "[TEXTO SELECCIONADO POR EL ESTUDIANTE]",
      (typeof selectedText === "string" ? selectedText.trim() : "") || "(sin texto)",
      "",
    );
  } else {
    lines.push(
      "[DIAPOSITIVA CAPTURADA]",
      `Lee la imagen de la diapositiva en: ${imagePath}`,
      "",
    );
  }

  lines.push("[CONSULTA DEL ESTUDIANTE]", question);
  return lines.join("\n");
}

function parseAgyJsonOutput(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (candidate.startsWith("{") && candidate.endsWith("}")) {
        try {
          return JSON.parse(candidate);
        } catch {
          // keep trying earlier lines
        }
      }
    }
    return null;
  }
}

function handleAgyAsk(req, res) {
  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  if (!isAllowedLocalOrigin(req, { requireOrigin: true })) {
    sendJson(res, 403, { ok: false, error: "Forbidden origin" });
    return;
  }

  const chunks = [];
  let totalBytes = 0;
  let aborted = false;

  req.on("data", (chunk) => {
    totalBytes += chunk.length;
    if (totalBytes <= AGY_MAX_BODY_BYTES) {
      chunks.push(chunk);
    }
  });

  req.on("end", () => {
    if (aborted) return;
    if (totalBytes > AGY_MAX_BODY_BYTES) {
      sendJson(res, 413, { error: "Payload too large" });
      return;
    }

    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "Invalid JSON" });
      return;
    }

    const mode = body?.mode === "selection" ? "selection" : "slide";
    const pageNumber = Number(body?.pageNumber) || 1;
    const fileName = typeof body?.fileName === "string" ? body.fileName.trim() : "";
    const userPrompt = typeof body?.userPrompt === "string" ? body.userPrompt : "";
    const selectedText = typeof body?.selectedText === "string" ? body.selectedText : "";
    const conversationId =
      typeof body?.conversationId === "string" ? body.conversationId.trim() : "";
    if (conversationId && !AGY_CONVERSATION_ID_RE.test(conversationId)) {
      sendJson(res, 400, { ok: false, error: "Invalid conversationId" });
      return;
    }
    const isFollowUp = Boolean(body?.isFollowUp && conversationId);
    const wantsStream =
      body?.stream === true ||
      String(req.headers.accept || "").includes("text/event-stream");

    const knownPdfPath = (fileName ? recentLocalPathsByName.get(fileName) : "") || "";
    const pdfPath = knownPdfPath && fs.existsSync(knownPdfPath) ? knownPdfPath : "";

    let capturePath = "";
    try {
      fs.mkdirSync(AGY_CAPTURES_DIR, { recursive: true });
      if (mode === "slide" && !isFollowUp && typeof body?.imageDataUrl === "string") {
        const match = body.imageDataUrl.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
        if (match) {
          const pngBuffer = Buffer.from(match[1], "base64");
          capturePath = path.join(AGY_CAPTURES_DIR, `slide-${crypto.randomUUID()}.png`);
          fs.writeFileSync(capturePath, pngBuffer);
        }
      }
    } catch (err) {
      safeDeleteSlideCapture(capturePath);
      sendJson(res, 500, {
        error: `No se pudo preparar la captura temporal: ${err?.message || err}`,
      });
      return;
    }

    if (mode === "slide" && !isFollowUp && !capturePath) {
      sendJson(res, 400, { error: "Falta la captura PNG de la diapositiva." });
      return;
    }

    const finalPrompt = buildAgyPrompt({
      mode,
      userPrompt,
      pageNumber,
      pdfPath,
      selectedText,
      imagePath: capturePath,
      isFollowUp,
    });

    const agyArgs = [];
    if (conversationId) {
      agyArgs.push("--conversation", conversationId);
    }
    if (pdfPath) {
      agyArgs.push("--add-dir", path.dirname(pdfPath));
    }
    if (AGY_MODEL) {
      agyArgs.push("--model", AGY_MODEL);
    }
    agyArgs.push(
      "--mode",
      "auto",
      "--disable-slash-commands",
      "--output-format",
      wantsStream ? "stream-json" : "json",
      "--print-timeout",
      "120s",
      "-p",
      finalPrompt,
    );

    const agyExe = resolveAgyExecutable();
    let child;
    try {
      child = spawn(agyExe, agyArgs, {
        cwd: AGY_CAPTURES_DIR,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      safeDeleteSlideCapture(capturePath);
      sendJson(res, 500, {
        error: `No se pudo iniciar agy: ${err?.message || err}`,
      });
      return;
    }

    activeAgyChildren.add(child);
    let stdout = "";
    let stderr = "";
    let settled = false;

    const cleanup = () => {
      activeAgyChildren.delete(child);
      return safeDeleteSlideCapture(capturePath);
    };

    const sendSseEvent = (payload) => {
      if (aborted || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => {
      stderr += d;
    });

    if (wantsStream) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.flushHeaders?.();

      let lineBuffer = "";
      let streamConvId = conversationId || "";
      let accumulatedText = "";
      let finalResult = null;

      const processLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line) return;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          return;
        }
        if (evt.event === "init") {
          const cid = evt.conversation_id || evt.init?.conversation_id || "";
          if (cid) {
            streamConvId = cid;
            sendSseEvent({ type: "init", conversationId: streamConvId });
          }
          return;
        }
        if (evt.event === "step_update" && evt.step_update) {
          const su = evt.step_update;
          if (su.conversation_id && !streamConvId) {
            streamConvId = su.conversation_id;
          }
          if (
            su.step_type === "agent_response" &&
            typeof su.text_delta === "string" &&
            su.text_delta.length > 0
          ) {
            accumulatedText += su.text_delta;
            sendSseEvent({ type: "delta", delta: su.text_delta });
          }
          return;
        }
        if (evt.event === "result" && evt.result) {
          finalResult = evt.result;
          if (evt.result.conversation_id) {
            streamConvId = evt.result.conversation_id;
          }
        }
      };

      child.stdout.on("data", (chunk) => {
        lineBuffer += chunk;
        let idx;
        while ((idx = lineBuffer.indexOf("\n")) !== -1) {
          const line = lineBuffer.slice(0, idx);
          lineBuffer = lineBuffer.slice(idx + 1);
          processLine(line);
        }
      });

      res.on("close", () => {
        if (res.writableEnded) return;
        aborted = true;
        if (!settled) {
          settled = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          cleanup();
        }
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        console.error(`[serve-dist] agy spawn error:`, err?.message || err);
        const captureDeleted = cleanup();
        sendSseEvent({
          type: "error",
          ok: false,
          error: "Error ejecutando agy CLI local.",
          captureDeleted,
        });
        if (!res.writableEnded) res.end();
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        if (lineBuffer.trim()) {
          processLine(lineBuffer);
          lineBuffer = "";
        }
        const captureDeleted = cleanup();
        const finalText =
          (typeof finalResult?.response === "string" && finalResult.response.trim()) ||
          accumulatedText.trim();

        if (
          (finalResult && finalResult.status === "SUCCESS" && finalText) ||
          (code === 0 && finalText)
        ) {
          sendSseEvent({
            type: "done",
            ok: true,
            response: finalText,
            conversationId: streamConvId,
            captureDeleted,
          });
        } else {
          const errMsg =
            finalResult?.error ||
            stderr.trim() ||
            `agy terminó con código ${code ?? "desconocido"}`;
          sendSseEvent({
            type: "error",
            ok: false,
            error: errMsg,
            captureDeleted,
          });
        }
        if (!res.writableEnded) res.end();
      });
      return;
    }

    child.stdout.on("data", (d) => {
      stdout += d;
    });

    res.on("close", () => {
      if (res.writableEnded) return;
      aborted = true;
      if (!settled) {
        settled = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        cleanup();
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      console.error(`[serve-dist] agy spawn error:`, err?.message || err);
      cleanup();
      sendJson(res, 500, {
        error: "Error ejecutando agy CLI local.",
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      const captureDeleted = cleanup();
      const parsed = parseAgyJsonOutput(stdout);

      if (parsed && parsed.status === "SUCCESS" && typeof parsed.response === "string") {
        sendJson(res, 200, {
          ok: true,
          response: parsed.response.trim(),
          conversationId: parsed.conversation_id || conversationId || "",
          captureDeleted,
        });
        return;
      }

      if (code === 0 && stdout.trim()) {
        sendJson(res, 200, {
          ok: true,
          response: stdout.trim(),
          conversationId: conversationId || "",
          captureDeleted,
        });
        return;
      }

      const errMsg =
        parsed?.error ||
        stderr.trim() ||
        `agy terminó con código ${code ?? "desconocido"}`;
      sendJson(res, 502, {
        ok: false,
        error: errMsg,
        captureDeleted,
      });
    });
  });
}

const server = http.createServer((req, res) => {
  if (!isAllowedHostHeader(req)) {
    sendJson(res, 403, { ok: false, error: "Forbidden host" });
    return;
  }

  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);

  if (url.pathname === "/__local/agy/health") {
    handleAgyHealth(req, res);
    return;
  }

  if (url.pathname === "/__local/agy/ask") {
    handleAgyAsk(req, res);
    return;
  }

  if (url.pathname === "/__local/open") {
    handleLocalOpen(req, res);
    return;
  }

  if (url.pathname === "/__local/events") {
    handleLocalEvents(req, res);
    return;
  }

  if (url.pathname.startsWith("/__local/file/")) {
    const id = url.pathname.slice("/__local/file/".length);
    handleLocalFileFetch(req, res, id);
    return;
  }

  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
    proxyToBackend(req, res);
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  const targetPath = resolveStaticPath(url.pathname);
  if (!targetPath) {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return;
  }

  fs.stat(targetPath, (err, stats) => {
    if (!err && stats.isFile()) {
      serveFile(req, res, targetPath);
      return;
    }

    if (!err && stats.isDirectory()) {
      const nestedIndex = path.join(targetPath, "index.html");
      if (fs.existsSync(nestedIndex)) {
        serveFile(req, res, nestedIndex);
        return;
      }
    }

    if (!path.extname(url.pathname)) {
      serveFile(req, res, path.join(DIST_DIR, "index.html"));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  });
});

writeLocalTokenFile();
sweepLeftoverSlideCaptures();

server.listen(PORT, HOST, () => {
  console.log(`Stirling-PDF static server listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  for (const child of activeAgyChildren) {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
  activeAgyChildren.clear();
  sweepLeftoverSlideCaptures();
  try {
    fs.unlinkSync(LOCAL_TOKEN_FILE);
  } catch {
    // Ignore missing token file on shutdown
  }
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
