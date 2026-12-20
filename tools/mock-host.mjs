// Fake host for working on client/ without Windows, Apple Music or a phone.
//   node tools/mock-host.mjs
//   open http://localhost:8799/?t=mock  (pairing code 123456)
// Lyrics are made-up filler with word timing, a second singer and background vocals. Set
// MOCK_LYRICS to a folder of real answers saved from the host's /api/lyrics to use those.
// Test hooks: /mock/drop kills sockets, /mock/mute-socket keeps them open but silent,
// /mock/revoke makes the token invalid, /mock/notice?m=text sends a toast,
// /mock/track?i=2 jumps to a track, /mock/seek?s=40 jumps to a time, /mock/volume?v=0.2 changes volume from "outside".
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT || 8799);
const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "client");
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png",
  ".woff2": "font/woff2", ".webmanifest": "application/manifest+json", ".txt": "text/plain",
};

const COVERS = [
  { a: "#101a3c", b: "#ff5a36", c: "#ffd166" },
  { a: "#f6efd9", b: "#e9c46a", c: "#f4a261" },
  { a: "#0a0a0a", b: "#2b2b2b", c: "#e5e5e5" },
  { a: "#0f766e", b: "#a7f3d0", c: "#134e4a" },
  { a: "#581c87", b: "#f0abfc", c: "#1e1b4b" },
  { a: "#fefefe", b: "#dbeafe", c: "#93c5fd" },
];

const coverSvg = (i) => {
  const { a, b, c } = COVERS[i % COVERS.length];
  const bars = Array.from({ length: 14 }, (_, n) =>
    `<rect x="${n * 44 - 10}" y="${60 + (n * 73) % 220}" width="30" height="${140 + (n * 97) % 300}" rx="15" fill="${n % 2 ? b : c}" opacity="0.9"/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600" width="600" height="600"><rect width="600" height="600" fill="${a}"/>${bars}<circle cx="430" cy="170" r="110" fill="${c}"/><text x="40" y="540" font-family="Georgia" font-size="88" font-weight="700" fill="${b}">Vol.${i + 1}</text></svg>`;
};

const track = (id, title, artist, album, duration) => ({ id: `mock:${id}`, title, artist, album, duration, art: `/art/${id}.svg`, url: "https://music.apple.com/" });
const TRACKS = [
  track(0, "Nights on the Overpass", "Sumalee & The Long Hallway", "Bang Na Tapes", 214),
  track(1, "Paper Sun", "Ivory Coastline", "Pale Records", 187),
  track(2, "ฝนตกที่บางนา ก่อนเที่ยงคืน", "ธนา สุขใจ", "เพลงหน้าฝน", 243),
  track(3, "An Extraordinarily Long Song Title That Has To Scroll Across The Screen", "The Band With The Equally Long Name", "Deluxe", 305),
  track(4, "Glasshouse", "Orchid Static", "Lens", 198),
  track(5, "White Noise Machine", "Snowfield", "Quiet", 166),
];

const state = {
  history: { queries: ["study me", "blinding lights"], picks: [] },
  index: 0, playing: true, position: 42, shuffle: false, repeat: "Off", appVolume: 0.72, systemVolume: 0.48, muted: false,
  output: "spk", local: [], revoked: false, silent: false,
  queue: Array.from({ length: 14 }, (_, n) => ({ key: `q${n}`, track: { ...TRACKS[(n + 1) % TRACKS.length], art: n % 3 === 2 ? undefined : TRACKS[(n + 1) % TRACKS.length].art } })),
};
const OUTPUTS = [["spk", "Speakers (Realtek Audio)", "speaker"], ["hp", "WH-1000XM5", "bluetooth"], ["tv", "LG TV (HDMI)", "display"], ["usb", "USB Headphones", "headphones"]];
const sockets = new Set();
let lastTick = Date.now();

const buildState = () => {
  const t = TRACKS[state.index];
  return {
    connected: true, playing: state.playing, status: state.playing ? "Playing" : "Paused", position: state.position, duration: t.duration, track: t,
    shuffle: state.shuffle, repeat: state.repeat, appVolume: state.appVolume, systemVolume: state.systemVolume, muted: state.muted,
    outputName: OUTPUTS.find((o) => o[0] === state.output)[1],
    outputs: OUTPUTS.map(([id, name, kind]) => ({ id, name, kind, isDefault: id === state.output })),
    queue: state.local, version: 1, sentAt: new Date().toISOString(),
  };
};

const frame = (text) => {
  const body = Buffer.from(text);
  const head = body.length < 126 ? Buffer.from([0x81, body.length])
    : body.length < 65536 ? Buffer.from([0x81, 126, body.length >> 8, body.length & 255])
      : Buffer.concat([Buffer.from([0x81, 127, 0, 0, 0, 0]), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(body.length); return b; })()]);
  return Buffer.concat([head, body]);
};
const broadcast = (payload) => { if (!state.silent) for (const s of sockets) s.write(frame(JSON.stringify(payload))); };
const pushState = () => broadcast({ type: "state", state: buildState() });
const notice = (message, kind = "info") => broadcast({ type: "notice", message, kind });

function go(delta) {
  state.index = (state.index + delta + TRACKS.length) % TRACKS.length;
  state.position = 0;
}

// Filler lyrics shaped like the host's answer: word timing, a duet, background vocals,
// split syllables and a long pause, so every part of the lyrics tab has something to show.
function fakeLyrics(duration, mode) {
  if (mode === "none") return { timing: "none", lines: [] };
  const BANK = ["la la la over the over pass".split(" "), "pa per sun is ri sing slow".split(" "), "hold the line and count to ten".split(" "),
    "glass house heart beat ech o ing".split(" "), "white noise wash es me a way".split(" "), "one more night on the long way home".split(" ")];
  const lines = [];
  let t = 6;
  for (let n = 0; t < duration - 8; n++) {
    const words = BANK[n % BANK.length];
    const side = n % 6 >= 4 ? 1 : undefined;
    const row = { t, e: 0, side, words: [] };
    words.forEach((x, i) => {
      const len = i === words.length - 1 ? 1.1 : 0.34;
      // Short pieces stand in for syllables: joined to the next piece with no space.
      row.words.push({ t, e: t + len, x, j: x.length <= 2 && i < words.length - 1 ? true : undefined });
      t += len;
    });
    row.e = t;
    row.text = row.words.map((w) => w.x + (w.j ? "" : " ")).join("").trim();
    if (n % 4 === 1) row.bg = { t: t - 0.9, e: t + 0.8, text: "ooh yeah", words: [{ t: t - 0.9, e: t - 0.2, x: "ooh" }, { t: t - 0.1, e: t + 0.8, x: "yeah" }] };
    if (mode === "line") { delete row.words; delete row.bg; }
    lines.push(row);
    t += n % 9 === 8 ? 12 : 0.5;
  }
  if (mode === "plain") return { timing: "plain", source: "Mock", lines: lines.map((l) => ({ text: l.text })) };
  return { timing: mode === "line" ? "line" : "word", source: "Mock", duet: mode !== "line", writers: ["A. Mock", "B. Filler"], lines };
}

async function lyricsFor(index) {
  const dir = process.env.MOCK_LYRICS;
  if (dir) {
    const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
    if (files.length) return JSON.parse(await readFile(join(dir, files[index % files.length]), "utf8"));
  }
  return fakeLyrics(TRACKS[index].duration, ["word", "word", "line", "plain", "word", "none"][index % 6]);
}

function command(c) {
  switch (c.cmd) {
    case "toggle": state.playing = !state.playing; break;
    case "next": go(1); break;
    case "prev": go(-1); break;
    case "seek": state.position = c.value * TRACKS[state.index].duration; break;
    case "volume": state.appVolume = c.value; break;
    case "sysvolume": state.systemVolume = c.value; break;
    case "mute": state.muted = !state.muted; break;
    case "shuffle": state.shuffle = !state.shuffle; break;
    case "repeat": state.repeat = { Off: "All", All: "One", One: "Off" }[state.repeat]; break;
    case "output": state.output = c.id; notice(`Output switched to ${OUTPUTS.find((o) => o[0] === c.id)[1]}`); break;
    case "openApp": break;
    case "playPlaylist": go(1); state.playing = true; notice(`Shuffling ${c.query}`); break;
    case "queue.add": notice(`${c.position === "next" ? "Playing next" : "Added to queue"}: ${c.track.title}`); state.queue.push({ key: `q${Date.now()}`, track: c.track }); break;
    case "queue.playApple": state.queue.splice(0, (c.index ?? 0) + 1); go(1); break;
    case "queue.playNow": notice(`Playing ${c.track.title}`); break;
    case "queue.removeApple":
      // Slow like the real UI automation, so the gap before the song leaves is testable.
      setTimeout(() => {
        if (state.failRemove) { notice("Could not remove that item from Apple Music", "error"); return; }
        const at = state.queue.findIndex((q) => q.track.title === c.track.title);
        if (at >= 0) state.queue.splice(at, 1);
        notice("Removed from Apple Music's queue");
      }, 3000);
      break;
    default: break;
  }
  pushState();
}

function readFrames(socket, chunk) {
  socket.buffer = socket.buffer ? Buffer.concat([socket.buffer, chunk]) : chunk;
  for (;;) {
    const b = socket.buffer;
    if (b.length < 6) return;
    const opcode = b[0] & 15;
    let len = b[1] & 127;
    let at = 2;
    if (len === 126) { len = b.readUInt16BE(2); at = 4; }
    if (b.length < at + 4 + len) return;
    const mask = b.subarray(at, at + 4);
    const data = Buffer.from(b.subarray(at + 4, at + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    socket.buffer = b.subarray(at + 4 + len);
    if (opcode === 8) { socket.destroy(); return; }
    if (opcode === 1) command(JSON.parse(data.toString()));
  }
}

const authorized = (url, req) => !state.revoked && (url.searchParams.get("t") === "mock" || req.headers["x-token"] === "mock");
const json = (res, body, status = 200) => {
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" });
  res.end(JSON.stringify(body));
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const path = url.pathname;
  if (req.method === "OPTIONS") return json(res, {});
  if (path === "/mock/drop") { for (const s of sockets) s.destroy(); sockets.clear(); return json(res, { ok: true }); }
  if (path === "/mock/mute-socket") { state.silent = url.searchParams.get("on") !== "0"; return json(res, { silent: state.silent }); }
  if (path === "/mock/revoke") { state.revoked = url.searchParams.get("on") !== "0"; for (const s of sockets) s.destroy(); sockets.clear(); return json(res, { revoked: state.revoked }); }
  if (path === "/mock/notice") { notice(url.searchParams.get("m") || "Hello", url.searchParams.get("k") || "info"); return json(res, { ok: true }); }
  if (path === "/mock/track") { state.index = Number(url.searchParams.get("i")) % TRACKS.length; state.position = 30; pushState(); return json(res, { ok: true }); }
  if (path === "/mock/seek") { state.position = Number(url.searchParams.get("s")) || 0; pushState(); return json(res, { ok: true }); }
  if (path === "/mock/volume") { state.appVolume = Number(url.searchParams.get("v")); pushState(); return json(res, { ok: true }); }
  if (path === "/mock/fail-remove") { state.failRemove = url.searchParams.get("on") !== "0"; return json(res, { failRemove: state.failRemove }); }
  if (path === "/mock/play") { state.playing = url.searchParams.get("on") !== "0"; pushState(); return json(res, { ok: true }); }
  if (path === "/api/pair") {
    return url.searchParams.get("code") === "123456" ? (state.revoked = false, json(res, { token: "mock", name: "MOCK-PC", port: PORT })) : json(res, { error: "wrong code" }, 403);
  }
  const art = path.match(/^\/art\/(\d+)\.svg$/);
  if (art) { res.writeHead(200, { "Content-Type": "image/svg+xml", "Access-Control-Allow-Origin": "*" }); return res.end(coverSvg(Number(art[1]))); }
  if (path.startsWith("/api/")) {
    if (!authorized(url, req)) return json(res, {}, 401);
    if (path === "/api/state") return json(res, buildState());
    if (path === "/api/applequeue") return json(res, { items: state.queue, deferred: false });
    if (path === "/api/art") return json(res, { art: "/art/4.svg" });
    if (path === "/api/lyrics") {
      // Slow enough to see the loading state.
      await new Promise((done) => setTimeout(done, 500));
      return json(res, await lyricsFor(state.index));
    }
    if (path === "/api/search") {
      const q = (url.searchParams.get("q") || "").toLowerCase();
      const items = q === "zzz" ? [] : TRACKS.concat(TRACKS).map((t, i) => ({ ...t, id: `s${i}` }));
      return json(res, { items, suggestions: items.slice(0, 3).map((t) => `${t.title} ${t.artist}`) });
    }
    if (path === "/api/search/history") {
      if (req.method === "GET") return json(res, state.history);
      if (req.method === "DELETE") {
        const q = url.searchParams.get("q");
        if (q) state.history.queries = state.history.queries.filter((x) => x.toLowerCase() !== q.toLowerCase());
        else state.history = { queries: [], picks: [] };
        return json(res, { ok: true });
      }
      if (req.method === "POST") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const { q, track } = JSON.parse(raw || "{}");
        if (q) state.history.queries = [q, ...state.history.queries.filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 25);
        if (track) state.history.picks = [track, ...state.history.picks.filter((p) => p.title !== track.title)].slice(0, 15);
        return json(res, { ok: true });
      }
    }
  }
  try {
    const file = normalize(join(ROOT, path === "/" ? "index.html" : path));
    if (!file.startsWith(normalize(ROOT))) throw new Error("outside root");
    const body = await readFile(file);
    res.writeHead(200, { "Content-Type": TYPES[extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(body);
  } catch {
    res.writeHead(404); res.end();
  }
});

server.on("upgrade", (req, socket) => {
  const url = new URL(req.url, "http://x");
  if (!authorized(url, req)) { socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n"); return; }
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sockets.add(socket);
  socket.on("data", (chunk) => readFrames(socket, chunk));
  socket.on("close", () => sockets.delete(socket));
  socket.on("error", () => sockets.delete(socket));
  socket.write(frame(JSON.stringify({ type: "state", state: buildState() })));
});

setInterval(() => {
  const now = Date.now();
  if (state.playing) state.position = Math.min(TRACKS[state.index].duration, state.position + (now - lastTick) / 1000);
  lastTick = now;
  pushState();
}, 250);

server.listen(PORT, () => console.log(`mock host on http://localhost:${PORT}/?t=mock`));
