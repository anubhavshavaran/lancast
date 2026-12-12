#!/usr/bin/env node
// LANcast: cast your PC screen to any browser on the same WiFi.
// PC side: ffmpeg grabs the screen -> JPEG frames -> MJPEG over HTTP.
// TV side: open http://<pc-ip>:<port> in the TV browser.

const http = require("http");
const os = require("os");
const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

// ---------- config ----------
const args = parseArgs(process.argv.slice(2));
if (args.help || args.h) {
  console.log(`
LANcast - cast your screen to a TV browser over WiFi

Usage: lancast [options]

  --port <n>       HTTP port (default 8080)
  --fps <n>        frames per second (default 15)
  --width <px>     max output width, keeps aspect ratio (default 1280)
  --quality <n>    JPEG quality 2 (best) .. 31 (worst) (default 6)
  --input <spec>   capture input override, e.g. ":0.0" (Linux) or "1:none" (macOS)
  --ffmpeg <path>  path to ffmpeg binary (default: ffmpeg on PATH, else bundled)
  --no-cursor      hide the mouse cursor
`);
  process.exit(0);
}

const PORT = int(args.port, 8080);
const FPS = int(args.fps, 15);
const WIDTH = int(args.width, 1280);
const QUALITY = Math.min(31, Math.max(2, int(args.quality, 6)));
const CURSOR = !args["no-cursor"];
const IDLE_STOP_MS = 5000; // stop capturing this long after the last viewer leaves

// WSL looks like Linux, but its X display (WSLg) is an empty virtual screen, not the
// Windows desktop, and its network is NAT'd so the TV can't reach it. Run on Windows instead.
const IS_WSL = process.platform === "linux" &&
  (!!process.env.WSL_DISTRO_NAME || /microsoft/i.test(os.release()));
if (IS_WSL && !args.input) {
  console.error(`
  LANcast is running inside WSL, which can't cast your Windows screen:
    - it would capture WSL's empty virtual display, not your Windows desktop (black screen)
    - WSL's IP address isn't reachable from your TV

  Run it from Windows instead, with Node 18+ for Windows, in PowerShell or cmd:
    ${/^\/mnt\/[a-z]\//.test(__dirname)
      ? "cd " + __dirname.replace(/^\/mnt\/([a-z])\//, (_, d) => d.toUpperCase() + ":\\").replace(/\//g, "\\")
      : "copy this folder to a Windows drive (e.g. C:\\lancast, skip node_modules), then cd into it"}
    npm install
    npm start

  (To capture a specific X display inside WSL anyway, pass --input, e.g. --input :0.0)
`);
  process.exit(1);
}

// ---------- ffmpeg ----------
function findFfmpeg() {
  if (args.ffmpeg) return args.ffmpeg;
  const probe = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  if (!probe.error && probe.status === 0) return "ffmpeg";
  try {
    const bundled = require("ffmpeg-static");
    if (bundled && fs.existsSync(bundled)) return bundled;
  } catch {}
  console.error(
    "ffmpeg not found. Run `npm install` (bundles ffmpeg) or install ffmpeg and add it to PATH."
  );
  process.exit(1);
}
const FFMPEG = findFfmpeg();

function captureArgs() {
  const fps = String(FPS);
  switch (process.platform) {
    case "win32":
      return ["-f", "gdigrab", "-framerate", fps, "-draw_mouse", CURSOR ? "1" : "0",
              "-i", args.input || "desktop"];
    case "darwin":
      // "1:none" = screen device 1, no audio. Run `ffmpeg -f avfoundation -list_devices true -i ""` to list.
      return ["-f", "avfoundation", "-framerate", fps, "-capture_cursor", CURSOR ? "1" : "0",
              "-i", args.input || "1:none"];
    default:
      // X11 only. Wayland sessions need XWayland or a different backend.
      return ["-f", "x11grab", "-framerate", fps, "-draw_mouse", CURSOR ? "1" : "0",
              "-i", args.input || process.env.DISPLAY || ":0.0"];
  }
}

// ---------- capture: one ffmpeg shared by all viewers ----------
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

let ff = null;
let pending = Buffer.alloc(0);
let latestFrame = null;
let frameCount = 0;
let stopTimer = null;
const clients = new Set(); // { res, busy }
const frameWaiters = new Set(); // callbacks waiting for the next frame

function startCapture() {
  if (ff) return;
  const ffArgs = [
    "-hide_banner", "-loglevel", "error",
    ...captureArgs(),
    "-vf", `scale=w='min(${WIDTH},iw)':h=-2:flags=fast_bilinear,format=yuvj420p`,
    "-an",
    "-c:v", "mjpeg", "-q:v", String(QUALITY),
    "-f", "image2pipe", "pipe:1",
  ];
  const proc = spawn(FFMPEG, ffArgs, { stdio: ["ignore", "pipe", "pipe"] });
  ff = proc;
  pending = Buffer.alloc(0);
  log(`capture started (${FPS} fps, max width ${WIDTH}px, quality ${QUALITY})`);

  // A stopped ffmpeg can still flush data or exit after a new one has started:
  // ignore it, or its bytes corrupt the new stream and its exit orphans the new process.
  proc.stdout.on("data", (d) => { if (ff === proc) onData(d); });
  proc.stderr.on("data", (d) => process.stderr.write(`[ffmpeg] ${d}`));
  proc.on("error", (e) => {
    console.error(`could not start ffmpeg: ${e.message}`);
    if (ff === proc) ff = null;
  });
  proc.on("exit", (code) => {
    if (ff !== proc) return;
    log(`capture stopped (ffmpeg exit ${code})`);
    ff = null;
    // restart if viewers are still watching and ffmpeg died on its own
    if (code !== 0 && code !== null && clients.size > 0) setTimeout(startCapture, 2000);
  });
}

function stopCapture() {
  if (!ff) return;
  const p = ff;
  ff = null;
  p.kill();
  log("capture paused (no viewers)");
}

// ffmpeg writes JPEGs back to back; split on start/end markers.
// 0xFFD9 can't occur inside JPEG scan data (0xFF is byte-stuffed), so this is safe.
function onData(chunk) {
  pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
  for (;;) {
    const start = pending.indexOf(SOI);
    if (start < 0) { pending = Buffer.alloc(0); return; }
    const end = pending.indexOf(EOI, start + 2);
    if (end < 0) {
      if (start > 0) pending = pending.subarray(start);
      return;
    }
    const frame = Buffer.from(pending.subarray(start, end + 2));
    pending = pending.subarray(end + 2);
    broadcast(frame);
  }
}

function broadcast(frame) {
  latestFrame = frame;
  frameCount++;
  for (const c of clients) sendFrame(c, frame);
  for (const cb of frameWaiters) cb(frame);
  frameWaiters.clear();
}

const BOUNDARY = "lancastframe";
function sendFrame(c, frame) {
  // If the TV hasn't taken the last frame yet, drop this one instead of queueing.
  // Queueing is what makes MJPEG lag grow over time on slow WiFi.
  if (c.busy) return;
  const head = `--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`;
  c.res.write(head);
  const ok = c.res.write(frame);
  c.res.write("\r\n");
  if (!ok) {
    c.busy = true;
    c.res.once("drain", () => { c.busy = false; });
  }
}

function viewerJoined() {
  if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
  startCapture();
}
function viewerLeft() {
  if (clients.size > 0 || stopTimer) return;
  stopTimer = setTimeout(() => {
    stopTimer = null;
    if (clients.size === 0) stopCapture();
  }, IDLE_STOP_MS);
}

// ---------- http ----------
const viewerHtml = fs.readFileSync(path.join(__dirname, "public", "viewer.html"));
const noCache = { "Cache-Control": "no-cache, no-store, must-revalidate", Pragma: "no-cache" };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const who = req.socket.remoteAddress?.replace(/^::ffff:/, "");

  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...noCache });
    return res.end(viewerHtml);
  }

  if (url.pathname === "/stream") {
    res.writeHead(200, {
      "Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
      Connection: "close",
      ...noCache,
    });
    req.socket.setNoDelay(true);
    const c = { res, busy: false };
    clients.add(c);
    log(`viewer connected: ${who} (${clients.size} watching)`);
    viewerJoined();
    if (latestFrame) sendFrame(c, latestFrame);
    req.on("close", () => {
      clients.delete(c);
      log(`viewer left: ${who} (${clients.size} watching)`);
      viewerLeft();
    });
    return;
  }

  // Single frame, for TV browsers that can't show a multipart stream.
  // Waits for the next fresh frame so polling clients don't get repeats.
  if (url.pathname === "/frame.jpg") {
    viewerJoined();
    const send = (frame) => {
      res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": frame.length, ...noCache });
      res.end(frame);
      if (clients.size === 0) viewerLeft();
    };
    const waiter = (f) => { clearTimeout(timer); send(f); };
    const timer = setTimeout(() => {
      frameWaiters.delete(waiter);
      if (latestFrame) send(latestFrame);
      else { res.writeHead(503); res.end("no frame yet"); viewerLeft(); }
    }, 2000);
    frameWaiters.add(waiter);
    req.on("close", () => { if (!res.writableEnded) { clearTimeout(timer); frameWaiters.delete(waiter); } });
    return;
  }

  if (url.pathname === "/status") {
    res.writeHead(200, { "Content-Type": "application/json", ...noCache });
    return res.end(JSON.stringify({
      capturing: !!ff, viewers: clients.size, frames: frameCount,
      fps: FPS, width: WIDTH, quality: QUALITY,
    }));
  }

  res.writeHead(404);
  res.end("not found");
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") console.error(`Port ${PORT} is busy. Try --port ${PORT + 1}`);
  else console.error(e.message);
  process.exit(1);
});

server.listen(PORT, "0.0.0.0", () => {
  const ips = lanIps();
  console.log("\n  LANcast is running\n");
  if (ips.length === 0) console.log(`  No LAN address found. Are you connected to WiFi?`);
  for (const ip of ips) console.log(`  Open on your TV:  http://${ip}:${PORT}`);
  console.log(`  On this PC:       http://localhost:${PORT}`);
  console.log("\n  Capture starts when a viewer connects. Ctrl+C to stop.\n");
});

process.on("SIGINT", () => { stopCapture(); process.exit(0); });
process.on("SIGTERM", () => { stopCapture(); process.exit(0); });

// ---------- helpers ----------
function lanIps() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/vEthernet|VirtualBox|VMware|docker|br-|veth|WSL|Hyper-V/i.test(name)) continue;
    for (const a of addrs || []) {
      if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")) out.push(a.address);
    }
  }
  // Put typical home-router ranges first
  return out.sort((a, b) => rank(a) - rank(b));
  function rank(ip) { return ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : 2; }
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--") && !(a.startsWith("-") && a.length === 2)) continue;
    const key = a.replace(/^-+/, "");
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("-")) { o[key] = next; i++; }
    else o[key] = true;
  }
  return o;
}

function int(v, d) { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; }
function log(msg) { console.log(`  [${new Date().toLocaleTimeString()}] ${msg}`); }
