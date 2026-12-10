/* The Voice lab for development, on this machine only: serves website/ (after npm run build) on 127.0.0.1, as
   npm run serve does, and adds one thing to voice-lab.html: a "Save this recording" button
   (scripts/voice-lab-dev-save.js, injected here, never built into website/). It writes the exact samples the quality
   gate judged (16 kHz, 32-bit float WAV) and a JSON of every gate input, threshold and verdict to SAVE_DIR, with a
   timestamped name. Nothing is written inside the repository, and the published page has no button and saves
   nothing: it only announces its verdict on the page (the "voicelab:judged" event), which nothing there listens to.

   Run: npm run lab:dev   then open http://localhost:8080/voice-lab */

import http from "node:http";
import { mkdirSync, readFile, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SITE = path.join(ROOT, "website");
const CLIENT = path.join(ROOT, "scripts", "voice-lab-dev-save.js");
const SAVE_DIR = "C:\\tmp\\voice-lab";
const PORT = Number(process.env.PORT || 8080);
const MAX_BYTES = 64 * 1024 * 1024;
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json", ".ico": "image/x-icon", ".webp": "image/webp", ".jpg": "image/jpeg", ".woff2": "font/woff2" };
const INJECT = '<script type="module" src="/__dev/voice-lab-save.js"></script>';

const send = (res, code, body, type = "text/plain; charset=utf-8") => { res.writeHead(code, { "content-type": type, "cache-control": "no-store" }); res.end(body); };

/* A file of website/, by URL path: /x serves x.html when there is one, as serve's clean URLs do. */
function fileOf(urlPath) {
  const clean = path.normalize(decodeURIComponent(urlPath)).replace(/^([/\\])+/, "");
  const file = path.join(SITE, clean || "index.html");
  if (!file.startsWith(SITE)) return null;
  return path.extname(file) ? file : `${file}.html`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "POST" && url.pathname === "/__dev/save") {
    // ?name=<stamp>-<what>.<wav|json>: the name is the page's, checked here; the folder is fixed.
    const name = url.searchParams.get("name") || "";
    if (!/^[0-9TZ-]+-(recording\.wav|gate\.json)$/.test(name)) { send(res, 400, "bad name"); return; }
    const parts = [];
    let size = 0;
    req.on("data", (c) => { size += c.length; if (size > MAX_BYTES) req.destroy(); else parts.push(c); });
    req.on("end", () => {
      mkdirSync(SAVE_DIR, { recursive: true });
      const file = path.join(SAVE_DIR, name);
      writeFileSync(file, Buffer.concat(parts));
      console.log(`saved ${file} (${size} bytes)`);
      send(res, 200, file);
    });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") { send(res, 405, "GET only"); return; }
  if (url.pathname === "/__dev/voice-lab-save.js") {
    readFile(CLIENT, (err, buf) => (err ? send(res, 404, "") : send(res, 200, buf, MIME[".js"])));
    return;
  }
  const file = url.pathname.endsWith("/") ? fileOf(`${url.pathname}index.html`) : fileOf(url.pathname);
  if (!file) { send(res, 404, ""); return; }
  readFile(file, (err, buf) => {
    if (err) { send(res, 404, "not found"); return; }
    let body = buf;
    if (path.basename(file) === "voice-lab.html") body = Buffer.from(buf.toString("utf8").replace("</body>", `${INJECT}\n</body>`));
    send(res, 200, body, MIME[path.extname(file)] || "application/octet-stream");
  });
});
// This machine only: the save endpoint writes files.
server.listen(PORT, "127.0.0.1", () => console.log(`Voice lab (development, with Save this recording): http://localhost:${PORT}/voice-lab\nsaves to ${SAVE_DIR}`));
