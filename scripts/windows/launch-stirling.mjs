import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const PORT = Number(process.env.STIRLING_PORT) || 4175;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SERVER_SCRIPT = path.join(__dirname, "serve-dist.mjs");
const DIST_INDEX = path.join(REPO_ROOT, "frontend", "dist", "index.html");
const PROFILE_DIR = path.join(REPO_ROOT, ".stirling-app-profile");
const LOCAL_TOKEN_FILE = path.join(PROFILE_DIR, ".local-token");

function request(method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: PORT,
        path: urlPath,
        method,
        headers,
        timeout: 2500,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode || 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function isServerReady() {
  try {
    const res = await request("GET", "/api/v1/info/status");
    return res.statusCode === 200;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureServer() {
  if (await isServerReady()) {
    return null;
  }
  if (!fs.existsSync(DIST_INDEX)) {
    throw new Error(`Frontend build not found at ${DIST_INDEX}`);
  }
  const serverProc = spawn(process.execPath, [SERVER_SCRIPT], {
    cwd: REPO_ROOT,
    windowsHide: true,
    detached: true,
    stdio: "ignore",
  });
  serverProc.unref();

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await isServerReady()) {
      return serverProc;
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for Stirling-PDF server at ${BASE_URL}`);
}

function findChromiumBrowser() {
  const roots = [
    process.env["ProgramFiles(x86)"],
    process.env.ProgramFiles,
    process.env.LOCALAPPDATA,
  ].filter(Boolean);

  for (const root of roots) {
    const edge = path.join(root, "Microsoft", "Edge", "Application", "msedge.exe");
    if (fs.existsSync(edge)) return edge;
  }
  for (const root of roots) {
    const chrome = path.join(root, "Google", "Chrome", "Application", "chrome.exe");
    if (fs.existsSync(chrome)) return chrome;
  }
  return null;
}

async function registerLocalFiles(filePaths) {
  const ids = [];
  let deliveredCount = 0;
  if (!filePaths.length || !fs.existsSync(LOCAL_TOKEN_FILE)) {
    return { ids, deliveredCount };
  }
  const token = fs.readFileSync(LOCAL_TOKEN_FILE, "utf8").trim();
  if (!token) return { ids, deliveredCount };

  for (const rawPath of filePaths) {
    if (!rawPath) continue;
    const resolved = path.resolve(rawPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) continue;

    const payload = Buffer.from(JSON.stringify({ path: resolved }), "utf8");
    try {
      const res = await request(
        "POST",
        "/__local/open",
        {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": payload.length,
          "x-stirling-local-token": token,
        },
        payload,
      );
      if (res.statusCode === 200) {
        const parsed = JSON.parse(res.body);
        if (parsed?.id) {
          ids.push(String(parsed.id));
          if (parsed.delivered) deliveredCount++;
        }
      }
    } catch {
      // Ignore individual registration failures and still open the app
    }
  }
  return { ids, deliveredCount };
}

async function main() {
  const filePaths = process.argv.slice(2);
  await ensureServer();

  const { ids, deliveredCount } = await registerLocalFiles(filePaths);
  if (ids.length > 0 && deliveredCount === ids.length) {
    // Already delivered as new tab(s) into the running Stirling window.
    // Exit with code 42 so launch-stirling.vbs brings the existing window to front.
    process.exit(42);
  }

  const targetUrl =
    ids.length > 0
      ? `${BASE_URL}/editor?localFile=${ids.map(encodeURIComponent).join(",")}`
      : BASE_URL;

  const browserExe = findChromiumBrowser();
  if (!browserExe) {
    throw new Error("Could not find Microsoft Edge or Google Chrome.");
  }

  const browserProc = spawn(
    browserExe,
    [
      `--app=${targetUrl}`,
      `--user-data-dir=${PROFILE_DIR}`,
      "--window-size=1360,860",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-mode",
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    },
  );
  browserProc.unref();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
