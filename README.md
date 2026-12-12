# LANcast

Cast your PC screen to a TV over the same WiFi. No app on the TV, just its web browser.

```
PC: ffmpeg grabs screen -> JPEG frames -> Node HTTP server (MJPEG)
TV: browser opens http://<pc-ip>:8080
```

## Setup

Needs Node 18+.

```
npm install        # also downloads a bundled ffmpeg
npm start
```

It prints something like:

```
  Open on your TV:  http://192.168.1.5:8080
```

Type that address into the TV's browser. Press OK on the remote (or tap) for fullscreen.

If you already have ffmpeg on PATH, LANcast uses that and the bundled one is ignored.

## Options

```
node server.js --port 8080 --fps 15 --width 1280 --quality 6
```

| Option | Default | Notes |
|---|---|---|
| `--port` | 8080 | |
| `--fps` | 15 | 10 is smoother on weak WiFi, 20-25 if your network is good |
| `--width` | 1280 | Max width; height follows aspect ratio. 960 for weak WiFi |
| `--quality` | 6 | JPEG quality, 2 = best/largest, 31 = worst/smallest |
| `--input` | auto | Linux: `:0.0`. macOS: `1:none` (list screens with `ffmpeg -f avfoundation -list_devices true -i ""`) |
| `--ffmpeg` | auto | Path to a specific ffmpeg binary |
| `--no-cursor` | off | Hide the mouse pointer |

## Endpoints

- `/` viewer page for the TV
- `/stream` live MJPEG stream (multipart/x-mixed-replace)
- `/frame.jpg` single latest frame
- `/status` JSON: capturing, viewers, frame count

The viewer automatically falls back to fetching `/frame.jpg` one frame at a time if the TV browser can't show a multipart stream. Force it with `http://<pc-ip>:8080/?mode=poll`.

## How it works

- One ffmpeg process is shared by all viewers. It starts when the first viewer connects and stops 5 s after the last one leaves.
- ffmpeg writes JPEGs back to back on stdout; the server splits them on the JPEG start/end markers (`FFD8` / `FFD9`).
- Each frame is written to every viewer as one part of a multipart response. If a viewer hasn't finished receiving the previous frame, it skips this one instead of queueing it, so lag doesn't build up on slow WiFi.

## Troubleshooting

**TV can't open the page**
1. Windows Firewall: when Node asks for network access, allow it on **Private** networks. If you dismissed it: Windows Security > Firewall > Allow an app > Node.js > tick Private. Also make sure your WiFi is set to *Private* network, not *Public*.
2. PC and TV must be on the same WiFi (same router, not a guest network). Guest networks and some routers use "AP/client isolation", which blocks devices from talking to each other.
3. Test from your phone's browser on the same WiFi first. If the phone works and the TV doesn't, it's the TV browser.

**Black screen / page loads but no picture**
Try `?mode=poll`. Some TV browsers don't support MJPEG streams.

**Laggy or choppy**
Lower `--width` and `--fps`, raise `--quality` number (e.g. 10). Use 5 GHz WiFi if both devices support it.

**Black screen, or TV can't connect, when started from WSL**
Run LANcast with Windows Node (PowerShell/cmd), not inside WSL. WSL's display is an empty virtual screen rather than your Windows desktop, and its `172.x` address isn't reachable from the TV. LANcast now refuses to start in WSL unless you pass `--input`.

**Linux shows nothing**
x11grab only works on X11. On Wayland, log in with an X11 session or use XWayland.

## Limits of v1

No audio, and roughly 0.2-1 s of latency. Fine for slides, docs and code, not great for video.
The next step is a WebRTC mode (browser `getDisplayMedia` + a WebSocket signaling server) for low latency and audio.
