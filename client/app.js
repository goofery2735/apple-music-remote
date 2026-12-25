(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const nowMs = () => performance.now();
  // iPad / iPhone Safari. Its GPU and animation workarounds (frame-loop title scroll, no
  // CSS transitions on lyrics, no per-letter layers) follow the device, not the layout:
  // an upright iPad uses the tall (phone) layout and still needs them.
  const IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) || (() => { try { return localStorage.getItem("amr.forceIos") === "1"; } catch (e) { return false; } })(); // test the iPad paths in a desktop browser
  if (IOS) document.documentElement.classList.add("ios");
  // ?embed=lyrics: only the lyrics, on a see-through page, for the copy that sits inside
  // Apple Music's own lyrics panel (am-lyrics). No player, tab bar or moving background.
  const EMBED = new URLSearchParams(location.search).get("embed") === "lyrics";
  if (EMBED) document.documentElement.classList.add("embed");

  // ==========================================================================
  // Remote log: sends errors, heartbeats and "last session ended abruptly"
  // reports to the PC (logs\remote.log) so an intermittent iPad crash leaves a trail.
  // Also keeps the last events in localStorage, so they survive the crash.
  // ==========================================================================
  const RLOG = (() => {
    const sid = Math.random().toString(36).slice(2, 8);
    const ua = (navigator.userAgent.match(/\(([^)]*)\)/) || [, ""])[1] +
      (window.navigator.standalone ? " homescreen" : "") + (window.Android ? " android-app" : "");
    const t0 = Date.now();
    const ring = [];
    let queue = [];
    let sendTimer = 0;
    let lastBeat = Date.now();
    let wasHidden = document.visibilityState === "hidden";
    let getCtx = () => ({});
    const KEY = "amr.rlog.last";
    const store = (v) => { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch (e) { /* storage blocked */ } };
    const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || "null"); } catch (e) { return null; } };
    const stamp = () => new Date().toISOString().slice(11, 23);

    function add(k, m) {
      const e = { t: stamp(), k, m: String(m).slice(0, 1200) };
      ring.push(e);
      if (ring.length > 60) ring.shift();
      queue.push(e);
      if (queue.length > 400) queue = queue.slice(-300);
      if (!sendTimer) sendTimer = setTimeout(flush, k === "error" || k === "crash" ? 0 : 4000);
    }

    function flush() {
      sendTimer = 0;
      if (!queue.length) return;
      let host = "", token = "";
      try { host = baseUrl(); token = state.token; } catch (e) { /* page not ready yet */ }
      if (!host || !token) { sendTimer = setTimeout(flush, 4000); return; }
      const batch = queue.splice(0, 200);
      fetch(host + "/api/clientlog", {
        method: "POST",
        keepalive: true,
        headers: { "X-Token": token, "Content-Type": "application/json" },
        body: JSON.stringify({ sid, ua, events: batch }),
      }).then((r) => { if (!r.ok) throw new Error(String(r.status)); })
        .catch(() => { queue = batch.concat(queue).slice(-300); if (!sendTimer) sendTimer = setTimeout(flush, 8000); });
    }

    function snapshot() {
      const o = { up: Math.round((Date.now() - t0) / 1000), vis: document.visibilityState };
      try { o.nodes = document.getElementsByTagName("*").length; } catch (e) { /* ignore */ }
      try { if (performance.memory) o.heapMB = Math.round(performance.memory.usedJSHeapSize / 1048576); } catch (e) { /* not in Safari */ }
      try { Object.assign(o, getCtx()); } catch (e) { /* ignore */ }
      return o;
    }

    function beat() {
      const now = Date.now();
      const lag = now - lastBeat - 5000; // timers run late when the page is starved or frozen
      lastBeat = now;
      const snap = snapshot();
      if (lag > 2500) add("stall", `timer ran ${Math.round(lag)} ms late ` + JSON.stringify(snap));
      if (!(Math.round((now - t0) / 5000) % 6)) add("beat", JSON.stringify(snap)); // one line per 30 s
      store({ sid, at: now, vis: document.visibilityState, clean: false, snap, ring: ring.slice(-25) });
    }

    function start() {
      const prev = load();
      add("start", `page loaded, vis=${document.visibilityState}, ${screen.width}x${screen.height}, dpr=${window.devicePixelRatio}`);
      // The browser hides the iPad's build number; this is everything it does give away.
      add("agent", navigator.userAgent);
      if (prev && prev.sid !== sid && !prev.clean) {
        const ago = Math.round((Date.now() - prev.at) / 1000);
        const how = prev.vis === "visible"
          ? "CRASH OR RELOAD WHILE VISIBLE"
          : "killed in background (normal iOS memory cleanup)";
        add("crash", `previous page ${prev.sid}: ${how}; last heartbeat ${ago} s before this load; its last state ${JSON.stringify(prev.snap)}`);
        (prev.ring || []).forEach((e) => add("prev", `${e.t} ${e.k} ${e.m}`));
      }
      beat();
      setInterval(beat, 5000);
      // Canvas memory at start and then every 2 minutes (it changes with resizes and the lyrics view).
      setTimeout(() => add("canvas", canvasReport()), 6000);
      setInterval(() => add("canvas", canvasReport()), 120000);
      window.addEventListener("error", (ev) =>
        add("error", `${ev.message} at ${String(ev.filename || "").split("/").pop()}:${ev.lineno}:${ev.colno} ${ev.error && ev.error.stack ? String(ev.error.stack).split("\n").slice(0, 4).join(" | ") : ""}`));
      window.addEventListener("unhandledrejection", (ev) => {
        const r = ev.reason;
        add("error", `unhandled rejection: ${r && r.stack ? String(r.stack).split("\n").slice(0, 4).join(" | ") : r}`);
      });
      for (const lvl of ["warn", "error"]) {
        const orig = console[lvl];
        console[lvl] = function (...args) {
          try { add("console." + lvl, args.map((a) => (a && a.stack) || (typeof a === "object" ? JSON.stringify(a) : String(a))).join(" ")); } catch (e) { /* ignore */ }
          return orig.apply(this, args);
        };
      }
      document.addEventListener("visibilitychange", () => {
        add("vis", document.visibilityState + " " + JSON.stringify(snapshot()));
        wasHidden = document.visibilityState === "hidden";
        beat();
        if (wasHidden) flush();
      });
      window.addEventListener("pagehide", (ev) => {
        add("pagehide", `persisted=${ev.persisted}`);
        store({ sid, at: Date.now(), vis: "hidden", clean: true, snap: snapshot(), ring: ring.slice(-25) });
        flush();
      });
      window.addEventListener("pageshow", (ev) => add("pageshow", `persisted=${ev.persisted}`));
      window.addEventListener("online", () => add("net", "online"));
      window.addEventListener("offline", () => add("net", "offline"));
      document.addEventListener("freeze", () => add("freeze", "page frozen by the browser"));
      document.addEventListener("resume", () => add("resume", "page resumed"));
      window.addEventListener("resize", () => add("resize", `${innerWidth}x${innerHeight}`));
      if (window.PerformanceObserver) {
        try {
          new PerformanceObserver((list) => {
            for (const en of list.getEntries()) if (en.duration > 400) add("longtask", `${Math.round(en.duration)} ms`);
          }).observe({ entryTypes: ["longtask"] });
        } catch (e) { /* unsupported */ }
      }
      flush();
    }

    // Every canvas with its pixel size; width*height*4 bytes is roughly its graphics memory.
    function canvasReport() {
      try {
        let total = 0;
        const parts = [];
        for (const c of document.getElementsByTagName("canvas")) {
          const mb = (c.width * c.height * 4) / 1048576;
          total += mb;
          if (mb >= 0.5) parts.push(`${c.id || c.className || "canvas"}=${c.width}x${c.height}(${mb.toFixed(1)}MB)`);
        }
        return `canvases ~${total.toFixed(1)}MB total; big: ${parts.join(", ") || "none"}`;
      } catch (e) { return "canvas report failed"; }
    }

    return { add, start, flush, canvasReport, setContext: (fn) => { getCtx = fn; } };
  })();
  RLOG.start();

  const ICONS = {
    note: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    speaker: '<path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18 6a8 8 0 0 1 0 12"/>',
    play: '<path d="M8.2 5.7c0-1.05 1.15-1.7 2.05-1.2l9.3 5.9c.85.55.85 1.8 0 2.35l-9.3 5.9c-.9.5-2.05-.15-2.05-1.2V5.7z" fill="currentColor" stroke="none"/>',
    next: '<path d="M3 7.2v9.6c0 .9 1 1.45 1.75 1L11.4 13a1.15 1.15 0 0 0 0-1.8L4.75 6.2C4 5.75 3 6.3 3 7.2z" fill="currentColor" stroke="none"/><path d="M12.6 7.2v9.6c0 .9 1 1.45 1.75 1L21 13a1.15 1.15 0 0 0 0-1.8l-6.65-4.8c-.75-.45-1.75.1-1.75 1z" fill="currentColor" stroke="none"/>',
    prev: '<path d="M21 7.2v9.6c0 .9-1 1.45-1.75 1L12.6 13a1.15 1.15 0 0 1 0-1.8l6.65-4.8c.75-.45 1.75.1 1.75 1z" fill="currentColor" stroke="none"/><path d="M11.4 7.2v9.6c0 .9-1 1.45-1.75 1L3 13a1.15 1.15 0 0 1 0-1.8l6.65-4.8c.75-.45 1.75.1 1.75 1z" fill="currentColor" stroke="none"/>',
    shuffle: '<path d="M4 7h3.2c1.2 0 2.3.6 3 1.6l3.6 6.8c.7 1 1.8 1.6 3 1.6H20"/><path d="m17.4 14.2 2.8 2.8-2.8 2.8"/><path d="M4 17h3.2c1.2 0 2.3-.6 3-1.6l3.6-6.8c.7-1 1.8-1.6 3-1.6H20"/><path d="m17.4 4.2 2.8 2.8-2.8 2.8"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    playnext: '<path d="M4 6.5h8M4 12h8M4 17.5h8"/><path d="M14.5 8.2v7.6l6-3.8-6-3.8z" fill="currentColor" stroke="none"/>',
    trash: '<path d="M4 7h16M9 7V5h6v2M6.5 7l1 13h9l1-13"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-3.8-3.8"/>',
    history: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    devices: '<rect x="3" y="4.5" width="18" height="13" rx="3"/><path d="M8 20h8M12 17.5V20"/>',
    queue: '<path d="M4.5 6.5h15M4.5 12h15M4.5 17.5h9"/>',
    headphones: '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="14" width="4" height="7" rx="1.5"/><rect x="17" y="14" width="4" height="7" rx="1.5"/>',
    tv: '<rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>',
    bluetooth: '<path d="m7 7 10 10-5 4V3l5 4L7 17"/>',
    repeat: '<path d="m17 2.8 3.2 3.2L17 9.2"/><path d="M4 11V9.5A3.5 3.5 0 0 1 7.5 6h12.2"/><path d="m7 21.2-3.2-3.2L7 14.8"/><path d="M20 13v1.5a3.5 3.5 0 0 1-3.5 3.5H4.3"/>',
    speakerLow: '<path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 9.5a4 4 0 0 1 0 5"/>',
    // A real box speaker (tweeter above, woofer below) for the speaker output; "speaker"
    // stays the volume symbol used by the sliders.
    speakerBox: '<rect x="5.5" y="2.5" width="13" height="19" rx="2.5"/><circle cx="12" cy="7" r="1.6"/><circle cx="12" cy="15" r="3.6"/>',
    mute: '<path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>',
    lyrics: '<path d="M5 4.5h14a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5h-6.6L8 21v-3.5H5A2.5 2.5 0 0 1 2.5 15V7A2.5 2.5 0 0 1 5 4.5z"/><path d="M7.5 9.3h9M7.5 12.8h5.5"/>',
    more: '<circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  };

  function icon(name) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ""}</svg>`;
  }

  function renderIcons(root = document) {
    root.querySelectorAll("[data-icon]").forEach((node) => {
      node.innerHTML = icon(node.dataset.icon);
    });
  }

  let lastHapticAt = 0;
  // `extra` (0..1) only ever adds weight on top of the kind's normal feel.
  function haptic(kind, extra = 0) {
    const now = performance.now();
    if (now - lastHapticAt < 45) return;
    lastHapticAt = now;
    try {
      if (extra > 0 && window.Android && typeof window.Android.hapticExtra === "function") {
        window.Android.hapticExtra(kind, extra);
        return;
      }
      if (window.Android && typeof window.Android.haptic === "function") {
        window.Android.haptic(kind);
        return;
      }
    } catch (e) { /* bridge unavailable */ }
    try {
      if (navigator.vibrate) navigator.vibrate(kind === "snap" || kind === "press" || kind === "confirm" ? 14 : kind === "tap" || kind === "unsnap" ? 6 : 10);
    } catch (e) { /* vibration unavailable */ }
  }

  document.addEventListener("contextmenu", (event) => {
    if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable='true']")) return;
    event.preventDefault();
  });
  document.addEventListener("selectstart", (event) => {
    if (event.target instanceof Element && event.target.closest("input, textarea")) return;
    event.preventDefault();
  });
  document.addEventListener("dragstart", (event) => event.preventDefault());

  // ==========================================================================
  // Springs. Closed-form, so they behave the same at 60 and 120 Hz and a retarget
  // keeps its velocity. `pop` is fitted to the reference recording: peak near
  // 270 ms, 5% overshoot, settled by 530 ms.
  // ==========================================================================
  const SPRINGS = {
    pop: { response: 0.4, ratio: 0.68 },
    dismiss: { response: 0.27, ratio: 1 },
    // Presses settle without overshoot (ratio 0.5 wobbled visibly). Switches get a
    // small bounce on release so a state change still feels like one.
    press: { response: 0.22, ratio: 0.9 },
    toggle: { response: 0.3, ratio: 0.6 },
    snappy: { response: 0.34, ratio: 0.76 },
    soft: { response: 0.62, ratio: 0.72 },
    spread: { response: 0.5, ratio: 0.66 },
    gather: { response: 0.34, ratio: 1 },
    tail: { response: 0.17, ratio: 0.85 },
    icon: { response: 0.36, ratio: 0.58 },
    jelly: { response: 0.42, ratio: 0.42 },
  };

  function stepSpring(x, v, preset, t) {
    const w0 = (Math.PI * 2) / preset.response;
    const z = preset.ratio;
    if (z >= 1) {
      const b = v + w0 * x;
      const e = Math.exp(-w0 * t);
      return [(x + b * t) * e, (b - w0 * (x + b * t)) * e];
    }
    const a = z * w0;
    const wd = w0 * Math.sqrt(1 - z * z);
    const b = (v + a * x) / wd;
    const e = Math.exp(-a * t);
    const c = Math.cos(wd * t);
    const s = Math.sin(wd * t);
    return [e * (x * c + b * s), e * (v * c - (a * b + wd * x) * s)];
  }

  const Motion = {
    live: new Set(),
    raf: 0,
    last: 0,
    wake() {
      if (Motion.raf) return;
      Motion.last = nowMs();
      Motion.raf = requestAnimationFrame(Motion.frame);
    },
    frame(now) {
      Motion.raf = 0;
      const dt = clamp((now - Motion.last) / 1000, 0, 0.1);
      Motion.last = now;
      for (const spring of [...Motion.live]) spring.tick(dt);
      if (Motion.live.size) {
        uploadBackdrop(now, false, true);
        if (!Motion.raf) Motion.raf = requestAnimationFrame(Motion.frame);
        // Frames are measured between rAF stamps. Stamping after this frame's work
        // would eat the elapsed time and stall every spring on a busy phone.
        Motion.last = now;
      }
      if (GLASS.dirty) renderGlass();
    },
  };

  class Spring {
    constructor(value, preset, onChange, onRest, eps = 0.001) {
      this.value = value;
      this.target = value;
      this.velocity = 0;
      this.preset = preset;
      this.onChange = onChange;
      this.onRest = onRest;
      this.eps = eps;
    }

    to(target, velocity, preset) {
      this.target = target;
      if (velocity !== undefined) this.velocity = velocity;
      if (preset) this.preset = preset;
      if (reducedMotion) { this.jump(target); this.onRest?.(this); return this; }
      Motion.live.add(this);
      Motion.wake();
      return this;
    }

    jump(value) {
      this.value = value;
      this.target = value;
      this.velocity = 0;
      Motion.live.delete(this);
      this.onChange?.(value, this);
      return this;
    }

    tick(dt) {
      const [x, v] = stepSpring(this.value - this.target, this.velocity, this.preset, dt);
      this.value = this.target + x;
      this.velocity = v;
      const rest = Math.abs(x) < this.eps && Math.abs(v) < this.eps * 12;
      if (rest) {
        this.value = this.target;
        this.velocity = 0;
        Motion.live.delete(this);
      }
      this.onChange?.(this.value, this);
      if (rest) this.onRest?.(this);
    }
  }

  // Fire-and-forget CSS animation shares the same curves through linear().
  function bakeSpringCss() {
    if (!CSS.supports("animation-timing-function", "linear(0, 1)")) return;
    const root = document.documentElement.style;
    for (const name of ["pop", "snappy"]) {
      const preset = SPRINGS[name];
      const stepMs = 16;
      const points = [];
      let x = -1;
      let v = 0;
      let quiet = 0;
      while (quiet < 3 && points.length < 90) {
        points.push(1 + x);
        [x, v] = stepSpring(x, v, preset, stepMs / 1000);
        quiet = Math.abs(x) < 0.003 && Math.abs(v) < 0.04 ? quiet + 1 : 0;
      }
      points.push(1);
      root.setProperty(`--sp-${name}`, `linear(${points.map((p) => p.toFixed(4)).join(",")})`);
      root.setProperty(`--sp-${name}-d`, `${(points.length - 1) * stepMs}ms`);
    }
  }

  let lastTouch = null;

  // A morph starts where the finger is. A keyboard press has no point, so it uses the control.
  function touchRect(rect) {
    if (!lastTouch || nowMs() - lastTouch.at > 700) return { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
    const size = Math.min(rect.width, rect.height);
    return { x: clamp(lastTouch.x - size / 2, rect.left, rect.right - size), y: rect.y, w: size, h: rect.height };
  }

  const pressSprings = new WeakMap();
  function pressTo(node, value, preset = SPRINGS.press) {
    let spring = pressSprings.get(node);
    if (!spring) {
      spring = new Spring(1, preset, (v) => node.style.setProperty("--press", v.toFixed(4)));
      pressSprings.set(node, spring);
    }
    spring.to(value, undefined, preset);
  }

  // ==========================================================================
  // Colour helpers
  // ==========================================================================
  const DEFAULT_PALETTE = ["#8f1a2e", "#47101b", "#6a2a18", "#20202a", "#3e0c17"];
  const DEFAULT_ACCENT = "#ff5a6e";
  const DEFAULT_WEIGHTS = [0.42, 0.24, 0.15, 0.11, 0.08];
  const BLOB_COUNT = 5;

  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    const d = max - min;
    let h = 0, s = 0;
    if (d > 0.0001) {
      s = d / (1 - Math.abs(2 * l - 1));
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h = Math.round(h * 60);
      if (h < 0) h += 360;
    }
    return [h, s, l];
  }

  // The field stays dark enough for off-white text on any cover, but keeps real
  // colour variation: glass over a flat field has nothing to bend.
  function fieldCss(r, g, b) {
    let [h, s, l] = rgbToHsl(r, g, b);
    if (s < 0.12) {
      s = 0.07;
      l = clamp(l * 0.56, 0.16, 0.33);
    } else {
      s = clamp(s * 1.05, 0.42, 0.84);
      l = clamp(l * 0.7, 0.23, 0.48);
    }
    return `hsl(${Math.round(h)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%)`;
  }

  function accentCss(colors, weights) {
    let best = null;
    let score = 0.1;
    colors.forEach(([r, g, b], i) => {
      const [h, s, l] = rgbToHsl(r, g, b);
      const value = s * Math.min(l * 2, 1) * Math.pow(weights[i], 0.25);
      if (s > 0.2 && value > score) { score = value; best = h; }
    });
    return best === null ? "#f4f1ec" : `hsl(${best} 88% 73%)`;
  }

  function hexToHslTriplet(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec((hex || "").trim());
    if (!m) return [350, 0.7, 0.5];
    const n = parseInt(m[1], 16);
    return rgbToHsl((n >> 16) & 255, (n >> 8) & 255, n & 255);
  }

  function parseHslCss(css) {
    const m = /^hsl\(\s*(-?\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%\s*\)/.exec(css || "");
    if (!m) return null;
    return [((Number(m[1]) % 360) + 360) % 360, clamp(Number(m[2]) / 100, 0, 1), clamp(Number(m[3]) / 100, 0, 1)];
  }

  function hslCss(t, alpha) {
    const h = Math.round(((t[0] % 360) + 360) % 360);
    const s = Math.round(t[1] * 100);
    const l = Math.round(t[2] * 100);
    return alpha === undefined ? `hsl(${h} ${s}% ${l}%)` : `hsla(${h}, ${s}%, ${l}%, ${alpha})`;
  }

  function lerpHsl(a, b, t) {
    let dh = b[0] - a[0];
    if (dh > 180) dh -= 360;
    if (dh < -180) dh += 360;
    return [a[0] + dh * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  }

  function sampleCoverPixels(img, size) {
    const c = document.createElement("canvas");
    c.width = size; c.height = size;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, size, size);
    const d = ctx.getImageData(0, 0, size, size).data;
    const out = [];
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 128) continue;
      out.push([d[i], d[i + 1], d[i + 2]]);
    }
    return out;
  }

  function kmeansPalette(pixels, k) {
    if (!pixels.length) return null;
    k = Math.min(k, pixels.length);
    const centroids = [pixels[(Math.random() * pixels.length) | 0].slice()];
    while (centroids.length < k) {
      let sum = 0;
      const d2 = new Array(pixels.length);
      for (let i = 0; i < pixels.length; i++) {
        let best = Infinity;
        for (let j = 0; j < centroids.length; j++) {
          const dx = pixels[i][0] - centroids[j][0];
          const dy = pixels[i][1] - centroids[j][1];
          const dz = pixels[i][2] - centroids[j][2];
          const dd = dx * dx + dy * dy + dz * dz;
          if (dd < best) best = dd;
        }
        d2[i] = best;
        sum += best;
      }
      if (sum < 1e-6) {
        centroids.push(pixels[(Math.random() * pixels.length) | 0].slice());
        continue;
      }
      let pick = Math.random() * sum;
      let idx = 0;
      for (; idx < pixels.length - 1; idx++) {
        pick -= d2[idx];
        if (pick <= 0) break;
      }
      centroids.push(pixels[idx].slice());
    }
    const counts = new Array(k).fill(0);
    for (let iter = 0; iter < 12; iter++) {
      const sums = centroids.map(() => [0, 0, 0, 0]);
      for (let i = 0; i < pixels.length; i++) {
        let best = 0, bd = Infinity;
        for (let j = 0; j < k; j++) {
          const dx = pixels[i][0] - centroids[j][0];
          const dy = pixels[i][1] - centroids[j][1];
          const dz = pixels[i][2] - centroids[j][2];
          const dd = dx * dx + dy * dy + dz * dz;
          if (dd < bd) { bd = dd; best = j; }
        }
        sums[best][0] += pixels[i][0];
        sums[best][1] += pixels[i][1];
        sums[best][2] += pixels[i][2];
        sums[best][3]++;
      }
      for (let j = 0; j < k; j++) {
        if (sums[j][3] > 0) {
          centroids[j][0] = sums[j][0] / sums[j][3];
          centroids[j][1] = sums[j][1] / sums[j][3];
          centroids[j][2] = sums[j][2] / sums[j][3];
          counts[j] = sums[j][3];
        }
      }
    }
    const order = counts.map((n, i) => [n, i]).sort((a, b) => b[0] - a[0]);
    const total = order.reduce((s, [, i]) => s + counts[i], 0) || 1;
    return {
      colors: order.map(([, i]) => centroids[i]),
      weights: order.map(([n]) => n / total),
    };
  }

  // ==========================================================================
  // Ambient background. One canvas, palette interpolation, no DOM blob swaps.
  // ==========================================================================
  const AMBIENT = {
    canvas: null,
    ctx: null,
    W: 0,
    H: 0,
    dpr: 1,
    blobs: [],
    last: 0,
    raf: 0,
    running: false,
    reduced: false,
    tex: document.createElement("canvas"),
    texCtx: null,
    blurA: document.createElement("canvas"),
    blurACtx: null,
    blurB: document.createElement("canvas"),
    blurBCtx: null,
    lastUpload: -1e9,
    drawAt: 0,
    settleUntil: 0,
    glassAt: 0,
    frames: 0,
    fpsAt: 0,
    fps: 0,
    lowPower: false,
    lowFrames: 0,
    goodFrames: 0,
    // Paused music lets the field coast to a stop (calm 1 -> 0), then the frame loop
    // rests completely instead of redrawing a still picture ~30 times a second.
    // Anything that changes the picture (GLASS.dirty, a palette, a touch, play) wakes it.
    ready: false,
    playing: false,
    calm: 1,
    resting: false,
    restTimer: 0,
    quietSince: 0,
    restGuard: false,
    palette: {
      cur: DEFAULT_PALETTE.map(hexToHslTriplet),
      from: DEFAULT_PALETTE.map(hexToHslTriplet),
      to: DEFAULT_PALETTE.map(hexToHslTriplet),
      weights: DEFAULT_WEIGHTS.slice(),
      wFrom: DEFAULT_WEIGHTS.slice(),
      wTo: DEFAULT_WEIGHTS.slice(),
      started: 0,
      duration: 1700,
    },
  };

  function blobStrength(weight, maxWeight) {
    return clamp(weight / Math.max(maxWeight, 1e-6), 0, 1);
  }

  // Reduced motion paints a static field, so redraws only happen inside a short
  // window after this invalidation (resize, palette swap, artwork change).
  function invalidateAmbient() {
    AMBIENT.drawAt = 0;
    AMBIENT.settleUntil = nowMs() + 1800;
    wakeAmbient();
  }

  function resizeAmbient() {
    const c = AMBIENT.canvas;
    if (!c) return;
    // Measure the backdrop itself: in an iPad Home Screen window, innerHeight can be
    // shorter than the area the page really fills, which left a bare strip at the bottom.
    const box = c.parentElement.getBoundingClientRect();
    AMBIENT.W = Math.round(box.width) || window.innerWidth;
    AMBIENT.H = Math.round(box.height) || window.innerHeight;
    // The real height of the window. On iPadOS 27.3 beta 100dvh can leave out the 32 px
    // status bar in the Home Screen app, which put a bare strip at the bottom.
    if (PAD.on || IOS) document.documentElement.style.setProperty("--win-h", `${AMBIENT.H}px`);
    // The field is nothing but soft gradients, so it is painted at half the page's
    // size and stretched: a full-size canvas cost 4 to 9 times the pixels per frame
    // (and that much graphics memory) for no visible difference.
    AMBIENT.dpr = AMBIENT.lowPower ? 0.35 : 0.5;
    // Assigning a canvas size wipes it even when the size is unchanged, which flashed the
    // backdrop on every resize (the iPad keyboard sends several). Only touch it on a change.
    const cw = Math.round(AMBIENT.W * AMBIENT.dpr);
    const ch = Math.round(AMBIENT.H * AMBIENT.dpr);
    if (c.width === cw && c.height === ch && c.style.width === AMBIENT.W + "px" && c.style.height === AMBIENT.H + "px") return;
    c.width = cw;
    c.height = ch;
    c.style.width = AMBIENT.W + "px";
    c.style.height = AMBIENT.H + "px";
    for (const blob of AMBIENT.blobs) {
      blob.homeX = AMBIENT.W * blob.fx;
      blob.homeY = AMBIENT.H * blob.fy;
    }
    invalidateAmbient();
  }

  function makeBlob(index) {
    const W = AMBIENT.W || 390;
    const H = AMBIENT.H || 844;
    const HOME_X = [0.24, 0.76, 0.16, 0.84, 0.50];
    const HOME_Y = [0.10, 0.88, 0.34, 0.68, 0.50];
    const homeX = W * HOME_X[index % HOME_X.length];
    const homeY = H * HOME_Y[index % HOME_Y.length];
    return {
      homeX,
      homeY,
      fx: HOME_X[index % HOME_X.length],
      fy: HOME_Y[index % HOME_Y.length],
      x: homeX + (Math.random() - 0.5) * W * 0.06,
      y: homeY + (Math.random() - 0.5) * H * 0.05,
      vx: (Math.random() - 0.5) * 24,
      vy: (Math.random() - 0.5) * 24,
      curW: 300,
      curH: 300,
      curO: 0.5,
      sc: 1,
      scV: (Math.random() - 0.5) * 0.06,
      nextKick: nowMs() + Math.random() * 2600,
      index,
    };
  }

  function makeNoiseTile() {
    const size = 128;
    const tile = document.createElement("canvas");
    tile.width = size;
    tile.height = size;
    const tctx = tile.getContext("2d");
    const image = tctx.createImageData(size, size);
    for (let i = 0; i < image.data.length; i += 4) {
      const v = 96 + Math.floor(Math.random() * 64);
      image.data[i] = v;
      image.data[i + 1] = v;
      image.data[i + 2] = v;
      image.data[i + 3] = 255;
    }
    tctx.putImageData(image, 0, 0);
    return tile;
  }

  function initAmbient() {
    AMBIENT.canvas = $("bgCanvas");
    AMBIENT.ctx = AMBIENT.canvas.getContext("2d", { alpha: false });
    AMBIENT.texCtx = AMBIENT.tex.getContext("2d");
    AMBIENT.blurACtx = AMBIENT.blurA.getContext("2d");
    AMBIENT.blurBCtx = AMBIENT.blurB.getContext("2d");
    AMBIENT.reduced = reducedMotion;
    // The grain is static, so it lives on a CSS layer instead of being
    // composited over the canvas on every ambient frame.
    const bg = document.querySelector(".bg");
    if (bg && !document.getElementById("noiseLayer")) {
      const layer = document.createElement("div");
      layer.id = "noiseLayer";
      layer.style.cssText =
        "position:fixed;inset:0;z-index:1;pointer-events:none;" +
        "mix-blend-mode:overlay;opacity:0.028;background-repeat:repeat;" +
        "background-size:128px 128px;";
      layer.style.backgroundImage = `url(${makeNoiseTile().toDataURL()})`;
      bg.appendChild(layer);
    }
    resizeAmbient();
    AMBIENT.blobs = Array.from({ length: BLOB_COUNT }, (_, i) => makeBlob(i));
    AMBIENT.palette.cur = DEFAULT_PALETTE.map(hexToHslTriplet);
    AMBIENT.palette.from = AMBIENT.palette.cur.map((x) => x.slice());
    AMBIENT.palette.to = AMBIENT.palette.cur.map((x) => x.slice());
    AMBIENT.palette.weights = DEFAULT_WEIGHTS.slice();
    AMBIENT.palette.wFrom = DEFAULT_WEIGHTS.slice();
    AMBIENT.palette.wTo = DEFAULT_WEIGHTS.slice();
    AMBIENT.last = nowMs();
    AMBIENT.ready = true;
    startAmbient();
  }

  // Restart the frame loop if it is resting. Cheap when it is already running.
  function wakeAmbient() {
    if (!AMBIENT.ready || AMBIENT.restGuard || document.hidden) return;
    if (AMBIENT.resting) {
      AMBIENT.resting = false;
      clearTimeout(AMBIENT.restTimer);
      AMBIENT.restTimer = 0;
      AMBIENT.quietSince = 0;
    }
    startAmbient();
  }

  // True when nothing on screen depends on the frame loop: the field has stopped, no colour
  // change or settle is in progress, no finger, scroll, glass light, spring or lyric glide.
  function ambientQuiet(now, lyricsMoving) {
    return AMBIENT.calm === 0 && !lyricsMoving &&
      !GLASS.interacting && !GLASS.scrolling && !AMBIENT.peek &&
      GLASS.pointer.strength === 0 && Motion.live.size === 0 &&
      now >= AMBIENT.settleUntil &&
      now - AMBIENT.palette.started >= AMBIENT.palette.duration + 50;
  }

  // Paint one last full frame, then stop asking for frames. A slow refresh keeps the
  // glass copy of the page honest (a title marquee, a late cover) while resting.
  function restAmbient(now) {
    AMBIENT.drawAt = now;
    drawAmbient(now, 0);
    AMBIENT.restGuard = true;
    try {
      uploadBackdrop(now, true);
      if (GLASS.dirty) renderGlass();
    } finally { AMBIENT.restGuard = false; }
    AMBIENT.running = false;
    AMBIENT.raf = 0;
    AMBIENT.resting = true;
    AMBIENT.quietSince = 0;
    clearTimeout(AMBIENT.restTimer);
    AMBIENT.restTimer = setTimeout(restRefresh, 2000);
  }

  function restRefresh() {
    AMBIENT.restTimer = 0;
    if (!AMBIENT.resting || document.hidden) return;
    const now = nowMs();
    const lyricsMoving = state.panel === "lyrics" && LYR.moving.size > 0;
    if ((AMBIENT.playing && !AMBIENT.reduced) || !ambientQuiet(now, lyricsMoving)) { wakeAmbient(); return; }
    AMBIENT.restGuard = true;
    try {
      uploadBackdrop(now, true);
      if (GLASS.dirty) renderGlass();
    } finally { AMBIENT.restGuard = false; }
    AMBIENT.restTimer = setTimeout(restRefresh, 2000);
  }

  function startAmbient() {
    if (AMBIENT.running || EMBED) return;
    AMBIENT.running = true;
    AMBIENT.last = nowMs();
    AMBIENT.frames = 0;
    AMBIENT.fpsAt = 0;
    AMBIENT.raf = requestAnimationFrame(ambientTick);
  }

  function stopAmbient() {
    AMBIENT.running = false;
    if (AMBIENT.raf) cancelAnimationFrame(AMBIENT.raf);
    AMBIENT.raf = 0;
    AMBIENT.resting = false;
    clearTimeout(AMBIENT.restTimer);
    AMBIENT.restTimer = 0;
  }

  // A palette as the drawing code wants it: BLOB_COUNT hsl triplets and weights.
  function paletteTriplets(pal) {
    const colors = (pal && pal.colors && pal.colors.length ? pal.colors : DEFAULT_PALETTE)
      .map((c) => parseHslCss(c) || hexToHslTriplet(c));
    while (colors.length < BLOB_COUNT) colors.push(colors[colors.length % colors.length] || [350, 0.7, 0.5]);
    const weights = (pal && pal.weights && pal.weights.length ? pal.weights : DEFAULT_WEIGHTS).slice(0, BLOB_COUNT);
    while (weights.length < BLOB_COUNT) weights.push(0.05);
    return { colors: colors.slice(0, BLOB_COUNT), weights };
  }

  // `forUrl` records which cover the colours came from, so a cover coming back
  // (a failed skip, going back a song) gets its colours back too.
  function setPalette(pal, duration = 1700, forUrl = null) {
    const { colors, weights } = paletteTriplets(pal);
    AMBIENT.palette.from = AMBIENT.palette.cur.map((x) => x.slice());
    AMBIENT.palette.to = colors;
    AMBIENT.palette.wFrom = AMBIENT.palette.weights.slice();
    AMBIENT.palette.wTo = weights;
    AMBIENT.palette.started = nowMs();
    AMBIENT.palette.duration = duration;
    AMBIENT.palette.shownFor = pal ? forUrl : null;
    // Whatever a cover drag was blending in is now part of `from`.
    AMBIENT.peek = null;
    invalidateAmbient();
    document.documentElement.style.setProperty("--accent", (pal && pal.accent) || DEFAULT_ACCENT);
  }

  function stepAmbient(dt, now) {
    const W = AMBIENT.W;
    const H = AMBIENT.H;
    for (const b of AMBIENT.blobs) {
      if (!AMBIENT.reduced && AMBIENT.calm > 0.5 && now >= b.nextKick) {
        const a = Math.random() * Math.PI * 2;
        const k = 22 + Math.random() * 50;
        b.vx += Math.cos(a) * k;
        b.vy += Math.sin(a) * k;
        b.scV += (Math.random() - 0.5) * 0.08;
        b.nextKick = now + 700 + Math.random() * 2400;
      }
      if (!AMBIENT.reduced) {
        b.vx += (Math.random() - 0.5) * 24 * dt;
        b.vy += (Math.random() - 0.5) * 24 * dt;
        b.vx += (b.homeX - b.x) * 0.011 * dt;
        b.vy += (b.homeY - b.y) * 0.015 * dt;
        b.vy += Math.sin(now * 0.00013 + b.index * 1.7) * 6 * dt;
        b.vx += Math.cos(now * 0.00011 + b.index * 2.3) * 5 * dt;
        b.vx *= Math.max(0, 1 - 0.36 * dt);
        b.vy *= Math.max(0, 1 - 0.36 * dt);
        const speed = Math.hypot(b.vx, b.vy);
        const cap = 80;
        if (speed > cap) { b.vx *= cap / speed; b.vy *= cap / speed; }
        b.x += b.vx * dt;
        b.y += b.vy * dt;
        b.sc += b.scV * dt;
        if (b.sc > 1.18) { b.sc = 1.18; b.scV = -Math.abs(b.scV); }
        if (b.sc < 0.86) { b.sc = 0.86; b.scV = Math.abs(b.scV); }

        const marginX = b.curW * 0.34;
        const marginY = b.curH * 0.34;
        if (b.x < -marginX) { b.x = -marginX; b.vx = Math.abs(b.vx) * 0.8; }
        if (b.x > W + marginX) { b.x = W + marginX; b.vx = -Math.abs(b.vx) * 0.8; }
        if (b.y < -marginY) { b.y = -marginY; b.vy = Math.abs(b.vy) * 0.8; }
        if (b.y > H + marginY) { b.y = H + marginY; b.vy = -Math.abs(b.vy) * 0.8; }
      }
    }
  }

  function drawAmbient(now, dt) {
    const ctx = AMBIENT.ctx;
    const p = AMBIENT.palette;
    if (!ctx) return;

    const tRaw = p.duration > 0 ? clamp((now - p.started) / p.duration, 0, 1) : 1;
    const t = 1 - Math.pow(1 - tRaw, 3);
    // While a cover is being dragged, the next song's colours bleed in as far as it has travelled.
    const peek = AMBIENT.peek;
    const mix = peek ? peek.mix : 0;
    for (let i = 0; i < BLOB_COUNT; i++) {
      p.cur[i] = tRaw >= 1 ? p.to[i].slice() : lerpHsl(p.from[i], p.to[i], t);
      p.weights[i] = p.wFrom[i] + (p.wTo[i] - p.wFrom[i]) * t;
      if (mix > 0) {
        p.cur[i] = lerpHsl(p.cur[i], peek.colors[i], mix);
        p.weights[i] += (peek.weights[i] - p.weights[i]) * mix;
      }
    }

    const maxW = Math.max(...p.weights, 1e-6);
    const maxDim = Math.max(AMBIENT.W, AMBIENT.H);

    ctx.setTransform(AMBIENT.dpr, 0, 0, AMBIENT.dpr, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#0b0a0d";
    ctx.fillRect(0, 0, AMBIENT.W, AMBIENT.H);

    const base = ctx.createLinearGradient(0, 0, AMBIENT.W, AMBIENT.H);
    base.addColorStop(0, hslCss(p.cur[0], 0.48));
    base.addColorStop(0.52, hslCss(p.cur[2], 0.42));
    base.addColorStop(1, hslCss(p.cur[1], 0.50));
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, AMBIENT.W, AMBIENT.H);

    ctx.globalCompositeOperation = "screen";

    for (let i = 0; i < BLOB_COUNT; i++) {
      const b = AMBIENT.blobs[i];
      const strength = blobStrength(p.weights[i], maxW);
      const targetW = maxDim * (0.55 + 0.50 * Math.pow(strength, 1.2));
      const targetO = 0.65 + 0.32 * Math.pow(strength, 1.1);
      const k = 1 - Math.exp(-dt * 3.0);
      b.curW += (targetW - b.curW) * k;
      b.curH = b.curW;
      b.curO += (targetO - b.curO) * k;

      const radius = b.curW * 0.5;
      const grad = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, radius);
      const color = p.cur[i];
      grad.addColorStop(0, hslCss(color, clamp(0.92 * b.curO, 0, 1)));
      grad.addColorStop(0.42, hslCss(color, clamp(0.58 * b.curO, 0, 1)));
      grad.addColorStop(0.72, hslCss(color, clamp(0.22 * b.curO, 0, 1)));
      grad.addColorStop(1, hslCss(color, 0));
      ctx.fillStyle = grad;
      ctx.fillRect(b.x - radius, b.y - radius, radius * 2, radius * 2);
    }

    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "rgba(9, 8, 11, 0.3)";
    ctx.fillRect(0, 0, AMBIENT.W, AMBIENT.H);
  }

  function safeSceneImage(url, img) {
    if (!url) return false;
    if (/^(data|blob):/i.test(url)) return true;
    if (img && img.crossOrigin === "anonymous") return true;
    try {
      return new URL(url, location.href).origin === location.origin;
    } catch (e) {
      return false;
    }
  }

  function paintSceneCover(ctx, width, height) {
    paintSceneArt(ctx, width, height, $("art"), $("artWrap"), COVER.rot || 0, COVER.alpha ?? 1);
    // The cover a swipe brings in slides under the glass too (it was missing from the copy,
    // so the nav bar never bent it).
    const peek = COVER.peekEl;
    if (peek && !peek.hidden) paintSceneArt(ctx, width, height, peek.firstChild, peek, COVER.peekRot || 0, COVER.peekAlpha ?? 1);
  }

  function paintSceneArt(ctx, width, height, img, box, rot, alpha) {
    if (!img || !box || img.hidden || !img.complete || !img.naturalWidth) return;
    if (!safeSceneImage(img.currentSrc || img.src, img)) return;
    const rect = box.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;

    if (alpha <= 0.01) return;
    const sx = width / Math.max(1, AMBIENT.W);
    const sy = height / Math.max(1, AMBIENT.H);
    // The on-screen box of a tilted cover is bigger than the cover; undo the tilt to get
    // its real size, then draw it tilted and faded the way it looks on screen.
    const spread = Math.abs(Math.cos(rot)) + Math.abs(Math.sin(rot));
    const w = rect.width / spread;
    const h = rect.height / spread;
    const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    ctx.save();
    ctx.scale(sx, sy);
    ctx.translate(rect.left + rect.width / 2, rect.top + rect.height / 2);
    ctx.rotate(rot);
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    ctx.roundRect(-w / 2, -h / 2, w, h, 26);
    ctx.clip();
    ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
  }

  // Sheets and menus sit over the player, so its text and controls have to be in
  // the scene for the lens to have something real to refract.
  function paintScenePlayer(ctx, width, height) {
    const sx = width / Math.max(1, AMBIENT.W);
    const sy = height / Math.max(1, AMBIENT.H);
    ctx.save();
    ctx.scale(sx, sy);
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#f4f1ec";
    const text = (id, font, alpha) => {
      const node = $(id);
      const rect = node.getBoundingClientRect();
      ctx.globalAlpha = alpha;
      ctx.font = font;
      ctx.fillText(node._marqueeText || node.textContent || "", rect.left + (IOS && node.classList.contains("marquee-on") ? 10 : 0), rect.top + rect.height * 0.76, rect.width);
    };
    text("title", `780 ${parseFloat(getComputedStyle($("title")).fontSize)}px Bricolage, sans-serif`, 1);
    text("artist", "620 17px Hanken, sans-serif", 0.72);
    for (const slider of Object.values(SLIDERS)) {
      if (!slider.root.offsetParent || !slider.inPlayer) continue;
      // The lens tracks the finger faster than the scene updates, so a rail in the
      // texture would lag inside the glass and strobe. It frosts the backdrop instead.
      if (slider.lensShape) continue;
      const rect = slider.root.getBoundingClientRect();
      const y = rect.top + rect.height / 2 - 3;
      ctx.globalAlpha = 0.2;
      ctx.fillRect(rect.left, y, rect.width, 6);
      ctx.globalAlpha = 1;
      ctx.fillRect(rect.left, y, rect.width * slider.f, 6);
    }
    document.querySelectorAll(".transport .tbtn").forEach((node) => {
      const rect = node.getBoundingClientRect();
      const play = node.id === "play";
      ctx.globalAlpha = play ? 1 : 0.8;
      ctx.beginPath();
      ctx.arc(rect.left + rect.width / 2, rect.top + rect.height / 2, play ? rect.width / 2 : 10, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.restore();
  }

  function fitCanvas(canvas, width, height) {
    const w = Math.max(2, Math.round(width));
    const h = Math.max(2, Math.round(height));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    return { w, h };
  }

  // One scene texture = ambient field + the live cover + the player controls.
  // The blur pass feeds the frosted body; the sharp pass feeds the lens band.
  function uploadBackdrop(now, force, moving = false) {
    // A moving cover refreshes the copy every frame: at 33 ms the glass bent a picture
    // that stepped behind the cover at half the frame rate (user: choppy and laggy).
    if (!force && now - AMBIENT.lastUpload < (moving ? 6 : 100)) return;
    AMBIENT.lastUpload = now;
    if (!AMBIENT.W || !AMBIENT.H || !AMBIENT.texCtx) return;
    GLASS.dirty = true;

    const aspect = AMBIENT.H / Math.max(1, AMBIENT.W);
    let sharpW = Math.min(640, Math.max(300, AMBIENT.W * 1.5));
    if (AMBIENT.lowPower) sharpW = Math.min(sharpW, 400);
    const sharp = fitCanvas(AMBIENT.tex, sharpW, sharpW * aspect);
    const scene = AMBIENT.texCtx;
    scene.setTransform(1, 0, 0, 1, 0, 0);
    scene.globalCompositeOperation = "source-over";
    scene.clearRect(0, 0, sharp.w, sharp.h);
    scene.drawImage(AMBIENT.canvas, 0, 0, sharp.w, sharp.h);
    paintSceneCover(scene, sharp.w, sharp.h);
    paintScenePlayer(scene, sharp.w, sharp.h);

    const softW = Math.min(200, Math.max(110, Math.round(sharp.w * 0.34)));
    const softH = Math.max(2, Math.round(softW * aspect));
    const passA = fitCanvas(AMBIENT.blurA, softW, softH);
    const a = AMBIENT.blurACtx;
    a.setTransform(1, 0, 0, 1, 0, 0);
    a.clearRect(0, 0, passA.w, passA.h);
    a.filter = "blur(2.6px)";
    a.drawImage(AMBIENT.tex, 0, 0, passA.w, passA.h);
    a.filter = "none";

    const passB = fitCanvas(AMBIENT.blurB, softW, softH);
    const b = AMBIENT.blurBCtx;
    b.setTransform(1, 0, 0, 1, 0, 0);
    b.clearRect(0, 0, passB.w, passB.h);
    b.filter = "blur(5px)";
    b.drawImage(AMBIENT.blurA, 0, 0, passB.w, passB.h);
    b.filter = "none";

    for (const surface of visibleSurfaces()) {
      surface.upload(AMBIENT.blurB);
      surface.uploadSharp(AMBIENT.tex);
    }
  }

  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  let reducedMotion = motionQuery.matches;
  motionQuery.addEventListener("change", (event) => {
    reducedMotion = event.matches;
    AMBIENT.reduced = event.matches;
    if (reducedMotion) morphCancel();
    invalidateAmbient();
  });
  function motionBlur(velocity, maxSpeed, maxBlur) {
    if (reducedMotion) return 0;
    const v = Math.min(Math.abs(velocity), maxSpeed);
    const px = (v / maxSpeed) * maxBlur;
    return px < 0.25 ? 0 : Math.round(px * 100) / 100;
  }

  // ==========================================================================
  // Motion blur for everything that moves, like a camera shutter: the faster a
  // thing travels, the more it smears along its path. Movers are found three
  // ways: WAAPI animations (Element.animate is wrapped), CSS transitions and
  // animations (their events), and frame-loop movers that call MB.touch(el).
  // Each frame a mover's on-screen centre is measured and its speed smoothed. A
  // child moving with a moving parent is left to the parent (no double blur).
  // Elements that already blur themselves (slider thumb, swiped rows, sheet)
  // are left alone. Android gets a true directional blur (SVG filter); iOS gets
  // a plain soft blur at a lower strength, because WebKit draws SVG filters on
  // the CPU. Switch in the Output tab (localStorage amr.motionBlur).
  // ==========================================================================
  const MB = {
    on: (() => { try { return localStorage.getItem("amr.motionBlur") !== "0"; } catch (e) { return true; } })(),
    svg: !IOS,
    floor: 140, // px/s: anything slower stays sharp
    gain: IOS ? 0.0024 : 0.0034, // blur (px) per px/s above the floor
    max: IOS ? 5 : 9,
    hold: 140, // ms to keep watching after the last move
    items: new Map(),
    raf: 0,
    last: 0,
    defs: null,
    seq: 0,

    // `ms` keeps it watched that long; `open` counts a running animation.
    touch(el, ms = MB.hold, open = 0) {
      if (!MB.on || reducedMotion || !(el instanceof Element)) return;
      let r = MB.items.get(el);
      if (!r) {
        r = { x: null, y: null, vx: 0, vy: 0, s: 0, until: 0, open: 0, mine: "", skip: false, f: null, g: null };
        try {
          const cs = getComputedStyle(el);
          const bd = cs.backdropFilter || cs.webkitBackdropFilter || "none";
          // Its own CSS filter or a glass backdrop would be broken by ours.
          if ((cs.filter && cs.filter !== "none") || bd !== "none" || el.style.filter) r.skip = true;
        } catch (e) { r.skip = true; }
        // iPad: filters on lyric lines drew a purple sliver beside them (see .lyrics-body).
        if (IOS && el.closest(".lyrics-body")) r.skip = true;
        // iPad: a growing cover copy read as a low-res picture sharpening (user).
        // (The flying cover copy is blurred on the iPad too now: the user wants every moving
        // piece blurred.) Letter groups inside a flying word copy are left alone: the copy
        // they ride in is blurred as one.
        if (el.dataset?.mbOff) r.skip = true;
        MB.items.set(el, r);
      }
      r.open = Math.max(0, r.open + open);
      r.until = Math.max(r.until, nowMs() + ms);
      if (!MB.raf) { MB.last = nowMs(); MB.raf = requestAnimationFrame(MB.frame); }
    },

    clear(el, r) {
      if (r.mine && el.style.filter === r.mine) el.style.filter = "";
      r.mine = "";
      r.s = 0;
      if (r.f) { r.f.remove(); r.f = null; r.g = null; }
    },

    filterFor(r) {
      if (r.f) return r;
      if (!MB.defs) {
        const ns = "http://www.w3.org/2000/svg";
        const svg = document.createElementNS(ns, "svg");
        svg.setAttribute("aria-hidden", "true");
        svg.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
        MB.defs = document.createElementNS(ns, "defs");
        svg.appendChild(MB.defs);
        document.body.appendChild(svg);
      }
      const ns = "http://www.w3.org/2000/svg";
      r.f = document.createElementNS(ns, "filter");
      r.f.id = `amr-mb-${++MB.seq}`;
      r.f.setAttribute("color-interpolation-filters", "sRGB");
      r.g = document.createElementNS(ns, "feGaussianBlur");
      r.g.setAttribute("edgeMode", "none");
      r.f.appendChild(r.g);
      MB.defs.appendChild(r.f);
      return r;
    },

    frame(now) {
      MB.raf = 0;
      const dt = clamp((now - MB.last) / 1000, 0.004, 0.1);
      MB.last = now;
      const t = nowMs();
      const k = 1 - Math.exp(-dt / 0.035);
      for (const [el, r] of MB.items) {
        if (!el.isConnected || (!r.open && t > r.until)) { MB.clear(el, r); MB.items.delete(el); continue; }
        if (r.skip) continue;
        // Someone else wrote a filter since: it is theirs now.
        if (r.mine && el.style.filter !== r.mine) { r.mine = ""; r.skip = true; MB.clear(el, r); continue; }
        const b = el.getBoundingClientRect();
        // A scrolled list does not move itself: its contents move by its scroll offset.
        const cx = r.scroll ? -el.scrollLeft : b.left + b.width / 2;
        const cy = r.scroll ? -el.scrollTop : b.top + b.height / 2;
        if (r.x === null || !b.width) { r.x = cx; r.y = cy; continue; }
        const raw = Math.hypot(cx - r.x, cy - r.y) / dt;
        r.vx += ((cx - r.x) / dt - r.vx) * k;
        r.vy += ((cy - r.y) / dt - r.vy) * k;
        r.x = cx;
        r.y = cy;
        r.w = b.width;
        r.h = b.height;
        // Smoothing only on the way up: the lagging average kept a stopped piece blurred for
        // a few frames, so a glide landed soft and then snapped sharp when the real cover took
        // over (user: shadow "tweaks" on landing). A piece that has stopped is sharp at once.
        const speed = Math.min(Math.hypot(r.vx, r.vy), raw);
        r.s = speed > MB.floor ? Math.min(MB.max, (speed - MB.floor) * MB.gain) : 0;
        r.s = Math.round(r.s * 4) / 4;
        // Direction comes from the smoothed velocity, so normalise by its own length.
        r.speed = Math.hypot(r.vx, r.vy) || 1;
      }
      // A child riding a moving parent already gets the parent's blur.
      const moving = [];
      for (const [el, r] of MB.items) if (r.s > 0 && !r.skip) moving.push(el);
      let busy = false;
      for (const [el, r] of MB.items) {
        if (r.skip) { if (r.open || t <= r.until) busy = true; continue; }
        let s = r.s;
        if (s > 0) for (const other of moving) if (other !== el && other.contains(el)) { s = 0; break; }
        MB.apply(el, r, s);
        if (r.open || t <= r.until || s > 0) busy = true;
      }
      if (busy || MB.items.size) MB.raf = requestAnimationFrame(MB.frame);
    },

    apply(el, r, s) {
      let text = "";
      if (s > 0) {
        // Rows flowing into a tab use the plain blur: a directional one on a dozen rows at
        // once cost frames on the phone.
        if (MB.svg && !el.dataset.mbCss) {
          MB.filterFor(r);
          const sx = Math.round(s * Math.abs(r.vx) / r.speed * 4) / 4;
          const sy = Math.round(s * Math.abs(r.vy) / r.speed * 4) / 4;
          const dev = `${sx} ${sy}`;
          if (r.g.getAttribute("stdDeviation") !== dev) {
            r.g.setAttribute("stdDeviation", dev);
            // Grow the filter box just enough for the smear (3 sigma each side), plus room
            // for anything drawn outside the box (the flying cover's shadow, data-mb-pad px):
            // the filter cuts off whatever lies outside its box.
            const pad = parseFloat(el.dataset.mbPad || "0") || 0;
            const lw = pad ? el.offsetWidth || r.w : r.w, lh = pad ? el.offsetHeight || r.h : r.h;
            const mx = (sx * 3 + 2 + pad) / Math.max(1, lw);
            const my = (sy * 3 + 2 + pad) / Math.max(1, lh);
            r.f.setAttribute("x", (-mx).toFixed(4));
            r.f.setAttribute("width", (1 + 2 * mx).toFixed(4));
            r.f.setAttribute("y", (-my).toFixed(4));
            r.f.setAttribute("height", (1 + 2 * my).toFixed(4));
          }
          text = `url("#${r.f.id}")`;
        } else {
          text = `blur(${s}px)`;
        }
      }
      if (text === r.mine) return;
      if (!text) { if (el.style.filter === r.mine) el.style.filter = ""; r.mine = ""; return; }
      el.style.filter = text;
      // Read back what the browser stored so the ownership check compares like with like.
      r.mine = el.style.filter;
    },

    set(on) {
      MB.on = on;
      try { localStorage.setItem("amr.motionBlur", on ? "1" : "0"); } catch (e) { /* ignore */ }
      if (!on) { for (const [el, r] of MB.items) MB.clear(el, r); MB.items.clear(); }
    },
  };

  // ==========================================================================
  // iPad: on the iPadOS 27.3 beta any animation Safari runs itself (a CSS
  // animation, a CSS transition or Element.animate) drops the whole page to 30
  // fps while it runs (found with the speed test on 2026-11-22). So on iOS every
  // one of them plays in this small engine in the page's own frame loop instead:
  // Element.animate is replaced, and CSS animations and transitions are caught as
  // they start, cancelled, and replayed here from their own keyframes and timing.
  // ==========================================================================
  const JSA = { live: new Set(), raf: 0, easings: new Map() };
  const JSA_SKIP = new Set(["offset", "computedOffset", "easing", "composite"]);
  const JSA_NUM = /-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;

  function jsaBezier(x1, y1, x2, y2) {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    const X = (t) => ((ax * t + bx) * t + cx) * t;
    const Y = (t) => ((ay * t + by) * t + cy) * t;
    const dX = (t) => (3 * ax * t + 2 * bx) * t + cx;
    return (x) => {
      if (x <= 0) return 0;
      if (x >= 1) return 1;
      let t = x;
      for (let i = 0; i < 8; i++) {
        const e = X(t) - x;
        if (Math.abs(e) < 1e-5) return Y(t);
        const d = dX(t);
        if (Math.abs(d) < 1e-6) break;
        t -= e / d;
      }
      let lo = 0, hi = 1;
      t = x;
      for (let i = 0; i < 24; i++) { if (X(t) < x) lo = t; else hi = t; t = (lo + hi) / 2; }
      return Y(t);
    };
  }

  function jsaEasing(text) {
    const key = String(text || "linear").trim();
    let fn = JSA.easings.get(key);
    if (fn) return fn;
    const named = { ease: [0.25, 0.1, 0.25, 1], "ease-in": [0.42, 0, 1, 1], "ease-out": [0, 0, 0.58, 1], "ease-in-out": [0.42, 0, 0.58, 1] };
    if (named[key]) fn = jsaBezier(...named[key]);
    else if (key.startsWith("cubic-bezier(")) {
      const n = key.slice(13, -1).split(",").map(Number);
      fn = n.length === 4 && n.every(Number.isFinite) ? jsaBezier(...n) : (t) => t;
    } else if (key.startsWith("linear(")) {
      // linear(0, 0.2 10%, 1): values with optional stop positions; missing positions
      // are spread evenly between their known neighbours, as CSS does.
      const pts = [];
      for (const part of key.slice(7, -1).split(",")) {
        const bits = part.trim().split(/\s+/);
        const v = parseFloat(bits[0]);
        const at = bits.slice(1).map((b) => parseFloat(b) / 100);
        if (!at.length) pts.push({ v, x: null });
        for (const x of at) pts.push({ v, x });
      }
      if (pts.length < 2) fn = (t) => t;
      else {
        if (pts[0].x === null) pts[0].x = 0;
        if (pts[pts.length - 1].x === null) pts[pts.length - 1].x = 1;
        for (let i = 1; i < pts.length; i++) if (pts[i].x !== null && pts[i].x < pts[i - 1].x) pts[i].x = pts[i - 1].x;
        for (let i = 1; i < pts.length - 1; i++) {
          if (pts[i].x !== null) continue;
          let j = i;
          while (pts[j].x === null) j++;
          const a = pts[i - 1].x, steps = j - i + 1;
          for (let m = i; m < j; m++) pts[m].x = a + ((pts[j].x - a) * (m - i + 1)) / steps;
        }
        fn = (t) => {
          if (t <= pts[0].x) return pts[0].v;
          for (let i = 1; i < pts.length; i++) {
            const p = pts[i], q = pts[i - 1];
            if (t <= p.x) return p.x === q.x ? p.v : q.v + ((p.v - q.v) * (t - q.x)) / (p.x - q.x);
          }
          return pts[pts.length - 1].v;
        };
      }
    } else fn = (t) => t;
    JSA.easings.set(key, fn);
    return fn;
  }

  // A transform of "none" shaped like `like`, so translateX(28px) -> none can be mixed.
  function jsaIdentity(like) {
    return like.replace(/([a-z0-9]+)\(([^)]*)\)/gi, (m, fn, args) => {
      const f = fn.toLowerCase();
      if (f === "matrix") return "matrix(1, 0, 0, 1, 0, 0)";
      if (f === "matrix3d") return "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)";
      const parts = args.split(",").map((p) => (f.startsWith("scale") ? "1" : p.trim().replace(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/i, "0")));
      return `${fn}(${parts.join(", ")})`;
    });
  }

  function jsaMix(a, b, t, prop) {
    a = a == null ? "" : String(a);
    b = b == null ? "" : String(b);
    if (a === b) return a;
    if (prop === "transform") {
      if (a === "none" || a === "") a = jsaIdentity(b);
      if (b === "none" || b === "") b = jsaIdentity(a);
    }
    const nb = b.match(JSA_NUM);
    const na = a.match(JSA_NUM);
    if (!na || !nb || na.length !== nb.length || a.replace(JSA_NUM, "#") !== b.replace(JSA_NUM, "#")) return t < 0.5 ? a : b;
    let i = 0;
    return a.replace(JSA_NUM, (m) => {
      const x = parseFloat(m), y = parseFloat(nb[i++]);
      return String(Math.round((x + (y - x) * t) * 10000) / 10000);
    });
  }

  // Counted per element, so overlapping animations hand back the right inline value.
  const JSA_TRANS = new WeakMap();
  function jsaTransition(el, delta) {
    let rec = JSA_TRANS.get(el);
    if (delta > 0) {
      if (!rec) { rec = { n: 0, saved: el.style.transition }; JSA_TRANS.set(el, rec); el.style.transition = "none"; }
      rec.n++;
    } else if (rec && --rec.n <= 0) {
      JSA_TRANS.delete(el);
      el.style.transition = rec.saved;
    }
  }

  // el -> property -> { base: inline value underneath, written: last value we set, list:
  // the animations on it, bottom first }. Each frame the property is rebuilt from the base
  // up: a replacing animation hides what is below it, an added transform goes after it.
  const JSA_LAYERS = new WeakMap();
  function jsaCompose(el, p) {
    const layer = JSA_LAYERS.get(el)?.get(p);
    if (!layer) return;
    // Someone else wrote this property meanwhile: that is the value underneath now.
    if (layer.written !== undefined && el.style[p] !== layer.written) layer.base = el.style[p];
    let v = layer.base;
    for (const a of layer.list) {
      const mine = a.cur[p];
      if (mine === undefined) continue;
      v = a.add && p === "transform" && v && v !== "none" ? `${v} ${mine}` : mine;
    }
    el.style[p] = v;
    layer.written = el.style[p];
  }

  // Hitch probe: while anything animates on the iPad, frames later than 40 ms are counted
  // and logged every 10 s as "anim ..." lines with the tab and the slowest frame's step cost.
  const JSAF = { last: 0, since: 0, n: 0, late: 0, worst: 0, worstWork: 0, worstCount: 0, panels: new Set() };
  function jsaFrame(now) {
    JSA.raf = 0;
    const t = nowMs();
    const w0 = performance.now();
    for (const anim of [...JSA.live]) anim._step(t);
    const work = performance.now() - w0;
    if (JSAF.last && now - JSAF.last < 500) {
      const gap = now - JSAF.last;
      JSAF.n++;
      if (state?.panel) JSAF.panels.add(state.panel);
      if (gap > 40) {
        JSAF.late++;
        if (gap > JSAF.worst) { JSAF.worst = gap; JSAF.worstWork = work; JSAF.worstCount = JSA.live.size; }
      }
    }
    if (!JSAF.since) JSAF.since = now;
    if (now - JSAF.since > 10000) {
      if (JSAF.late) {
        try { RLOG.add("anim", `${JSAF.late}/${JSAF.n} animation frames over 40 ms, worst ${JSAF.worst.toFixed(0)} ms (steps took ${JSAF.worstWork.toFixed(1)} ms, ${JSAF.worstCount} running), tabs ${[...JSAF.panels].join(",")}`); } catch (e) { /* log only */ }
      }
      Object.assign(JSAF, { since: now, n: 0, late: 0, worst: 0, worstWork: 0, worstCount: 0 });
      JSAF.panels.clear();
    }
    JSAF.last = now;
    if (JSA.live.size) JSA.raf = requestAnimationFrame(jsaFrame);
    else JSAF.last = 0;
  }

  function jsaAnimate(el, keyframes, options) {
    const o = typeof options === "number" ? { duration: options } : { ...(options || {}) };
    let frames;
    if (Array.isArray(keyframes)) frames = keyframes.map((k) => ({ ...k }));
    else {
      // { opacity: [0, 1] } form.
      frames = [];
      const props = Object.keys(keyframes || {}).filter((k) => !JSA_SKIP.has(k));
      const count = Math.max(1, ...props.map((p) => [].concat(keyframes[p]).length));
      for (let i = 0; i < count; i++) {
        const f = {};
        for (const p of props) { const list = [].concat(keyframes[p]); if (list[i] !== undefined) f[p] = list[i]; }
        frames.push(f);
      }
    }
    if (!frames.length) frames.push({});
    frames.forEach((f, i) => {
      if (f.offset == null) f.offset = f.computedOffset != null ? f.computedOffset : frames.length === 1 ? 1 : i / (frames.length - 1);
    });
    const props = new Set();
    for (const f of frames) for (const k in f) if (!JSA_SKIP.has(k)) props.add(k);
    let cs = null;
    const base = (p) => {
      const under = JSA_LAYERS.get(el)?.get(p)?.base ?? el.style[p];
      if (under) return under;
      cs = cs || getComputedStyle(el);
      return cs[p];
    };
    if (frames[0].offset > 0) frames.unshift({ offset: 0 });
    if (frames[frames.length - 1].offset < 1) frames.push({ offset: 1 });
    for (const p of props) for (const f of frames) if (f[p] === undefined) f[p] = base(p);
    const segEase = frames.map((f) => (f.easing && f.easing !== "linear" ? jsaEasing(f.easing) : null));

    const duration = Math.max(0, Number(o.duration) || 0);
    const delay = Number(o.delay) || 0;
    const iterations = o.iterations === Infinity || o.iterations === "infinite" ? Infinity : Math.max(0, o.iterations ?? 1);
    const direction = o.direction || "normal";
    const fill = o.fill || "none";
    const ease = jsaEasing(o.easing);
    const add = o.composite === "add";
    const listeners = {};
    let startAt = nowMs();
    let pausedAt = null;
    let over = false;
    let filled = false;
    // Every animation on this element joins one layer stack per property (see jsaCompose),
    // so two at once (a tab's row entry and the row's own rise) add up instead of
    // overwriting each other and leaving the row stuck part-way.
    const me = { add, css: !!o._css, cur: {} };
    let layers = JSA_LAYERS.get(el);
    if (!layers) { layers = new Map(); JSA_LAYERS.set(el, layers); }
    for (const p of props) {
      let layer = layers.get(p);
      if (!layer) { layer = { base: el.style[p], written: undefined, list: [] }; layers.set(p, layer); }
      // Like browsers: CSS animations sit under script ones.
      if (me.css) {
        const at = layer.list.findIndex((x) => !x.css);
        layer.list.splice(at < 0 ? layer.list.length : at, 0, me);
      } else layer.list.push(me);
    }

    const paint = (progress) => {
      let i = 0;
      while (i < frames.length - 2 && progress > frames[i + 1].offset) i++;
      const a = frames[i], b = frames[i + 1];
      const span = b.offset - a.offset;
      // Springs overshoot past the end frame (and undershoot the first): keep going past
      // them instead of clamping, or the bounce flattens out.
      let local = span > 0 ? (progress - a.offset) / span : 1;
      if (i > 0) local = Math.max(local, 0);
      if (i < frames.length - 2) local = Math.min(local, 1);
      if (segEase[i]) local = segEase[i](local);
      for (const p of props) { me.cur[p] = jsaMix(a[p], b[p], local, p); jsaCompose(el, p); }
    };
    const restore = () => {
      for (const p of props) {
        const layer = layers.get(p);
        if (!layer) continue;
        const k = layer.list.indexOf(me);
        if (k >= 0) layer.list.splice(k, 1);
        if (layer.list.length) { jsaCompose(el, p); continue; }
        layers.delete(p);
        // Someone else wrote the property meanwhile: theirs now.
        if (layer.written !== undefined && el.style[p] !== layer.written) continue;
        el.style[p] = layer.base;
      }
      jsaTransition(el, -1);
    };
    const fire = (type) => {
      const ev = { type, target: anim, currentTime: anim.currentTime };
      try { anim[`on${type}`]?.(ev); } catch (e) { console.error(e); }
      for (const fn of listeners[type] || []) { try { fn(ev); } catch (e) { console.error(e); } }
    };
    const progressAt = (local) => {
      const iter = duration > 0 ? Math.floor(local / duration) : 0;
      let frac = duration > 0 ? (local - iter * duration) / duration : 1;
      const odd = iter % 2 === 1;
      if (direction === "reverse" || (direction === "alternate" && odd) || (direction === "alternate-reverse" && !odd)) frac = 1 - frac;
      return ease(frac);
    };
    const endProgress = () => {
      if (duration <= 0 || !Number.isFinite(iterations)) return progressAt(0);
      const total = duration * iterations;
      const whole = Number.isInteger(iterations) && iterations > 0;
      // At the very end of a whole iteration the last frame shows, not the first.
      if (whole) {
        const odd = (iterations - 1) % 2 === 1;
        const rev = direction === "reverse" || (direction === "alternate" && odd) || (direction === "alternate-reverse" && !odd);
        return ease(rev ? 0 : 1);
      }
      return progressAt(total);
    };

    const anim = {
      onfinish: null,
      oncancel: null,
      playState: "running",
      finished: null,
      effect: { getKeyframes: () => frames, getTiming: () => ({ ...o }), target: el },
      get currentTime() { return (pausedAt ?? nowMs()) - startAt; },
      set currentTime(v) { startAt = (pausedAt ?? nowMs()) - (Number(v) || 0); },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
      pause() { if (pausedAt === null && !over) { pausedAt = nowMs(); anim.playState = "paused"; } },
      play() { if (pausedAt !== null) { startAt += nowMs() - pausedAt; pausedAt = null; anim.playState = "running"; } },
      commitStyles() {
        for (const p of props) {
          const layer = layers.get(p);
          if (!layer) continue;
          jsaCompose(el, p);
          layer.base = el.style[p];
        }
      },
      persist() {},
      reverse() {},
      updatePlaybackRate() {},
      cancel() {
        // A finished animation that holds its end look lets go of it on cancel, as WAAPI does.
        if (filled) { filled = false; restore(); anim.playState = "idle"; return; }
        if (over) return;
        over = true;
        JSA.live.delete(anim);
        restore();
        anim.playState = "idle";
        fire("cancel");
      },
      finish() {
        if (over) return;
        over = true;
        JSA.live.delete(anim);
        if (fill === "forwards" || fill === "both") { paint(endProgress()); filled = true; }
        else restore();
        anim.playState = "finished";
        anim._resolve?.(anim);
        fire("finish");
      },
      _step(t) {
        if (over || pausedAt !== null) return;
        if (!el.isConnected) { anim.cancel(); return; }
        const local = t - startAt - delay;
        if (local < 0) {
          if (fill === "backwards" || fill === "both") paint(progressAt(0));
          return;
        }
        if (local >= duration * iterations) { anim.finish(); return; }
        paint(progressAt(local));
      },
    };
    anim.finished = new Promise((resolve) => { anim._resolve = resolve; });
    // Keep Safari from starting a transition of its own on every value we write.
    jsaTransition(el, 1);
    if (delay <= 0 || fill === "backwards" || fill === "both") paint(progressAt(0));
    JSA.live.add(anim);
    if (!JSA.raf) JSA.raf = requestAnimationFrame(jsaFrame);
    return anim;
  }

  {
    const nativeAnimate = Element.prototype.animate;
    if (nativeAnimate || IOS) {
      Element.prototype.animate = function (keyframes, options) {
        const anim = IOS ? jsaAnimate(this, keyframes, options) : nativeAnimate.call(this, keyframes, options);
        if (MB.on && !reducedMotion) {
          const el = this;
          MB.touch(el, MB.hold, 1);
          let done = false;
          const end = () => { if (done) return; done = true; MB.touch(el, MB.hold, -1); };
          anim.addEventListener("finish", end);
          anim.addEventListener("cancel", end);
          anim.addEventListener("remove", end);
        }
        return anim;
      };
    }
    const MOVES = /^(transform|translate|scale|rotate|left|top|right|bottom|margin|inset|all)/;
    document.addEventListener("transitionrun", (e) => { if (MOVES.test(e.propertyName)) MB.touch(e.target, MB.hold, 1); }, true);
    const tEnd = (e) => { if (MOVES.test(e.propertyName) && MB.items.has(e.target)) MB.touch(e.target, MB.hold, -1); };
    document.addEventListener("transitionend", tEnd, true);
    document.addEventListener("transitioncancel", tEnd, true);
    document.addEventListener("animationstart", (e) => {
      // Endless loops (title marquee, breathing) are slow and would keep the loop awake forever.
      try { if (/infinite/.test(getComputedStyle(e.target).animationIterationCount)) return; } catch (err) { return; }
      MB.touch(e.target, MB.hold, 1);
    }, true);
    const aEnd = (e) => { if (MB.items.has(e.target)) MB.touch(e.target, MB.hold, -1); };
    // iPad: replay Safari's own CSS animations and transitions in the frame loop (see JSA).
    if (IOS) {
      const handOver = (el, cssAnim) => {
        if (!cssAnim || !cssAnim.effect) return;
        let keyframes, timing, elapsed;
        try {
          keyframes = cssAnim.effect.getKeyframes();
          timing = cssAnim.effect.getTiming();
          elapsed = Number(cssAnim.currentTime) || 0;
        } catch (err) { return; }
        const name = cssAnim.animationName, prop = cssAnim.transitionProperty;
        cssAnim.cancel();
        const anim = el.animate(keyframes, {
          duration: Number(timing.duration) || 0,
          delay: Number(timing.delay) || 0,
          iterations: timing.iterations,
          direction: timing.direction,
          fill: timing.fill === "auto" ? "none" : timing.fill,
          easing: timing.easing,
          _css: true,
        });
        if (elapsed > 0) anim.currentTime = elapsed;
        // Safari's own end event never comes for a cancelled one, and code waits on it
        // (Up Next rows drop their entry class there; left on, a row re-rose whenever it moved).
        anim.addEventListener("finish", () => {
          try {
            if (name) el.dispatchEvent(new AnimationEvent("animationend", { animationName: name, bubbles: true }));
            else if (prop) el.dispatchEvent(new TransitionEvent("transitionend", { propertyName: prop, bubbles: true }));
          } catch (err) { /* old Safari without the event constructors */ }
        });
      };
      document.addEventListener("animationstart", (e) => {
        if (e.pseudoElement) return; // pseudo-elements take no inline style
        const el = e.target;
        const cssAnim = el.getAnimations?.().find((a) => a.animationName === e.animationName);
        handOver(el, cssAnim);
      }, true);
      document.addEventListener("transitionrun", (e) => {
        if (e.pseudoElement) return;
        const el = e.target;
        const cssAnim = el.getAnimations?.().find((a) => a.transitionProperty === e.propertyName);
        handOver(el, cssAnim);
      }, true);
      // The events above only fire once a delay is over, and Safari is already slowed
      // while it waits. So after any class change or new element, hand everything over at once.
      let sweepDue = false;
      const sweep = () => {
        sweepDue = false;
        let list;
        try { list = document.getAnimations(); } catch (err) { return; }
        for (const a of list) {
          const isCss = (typeof CSSAnimation !== "undefined" && a instanceof CSSAnimation) || (typeof CSSTransition !== "undefined" && a instanceof CSSTransition);
          if (!isCss || !a.effect || a.effect.pseudoElement || !(a.effect.target instanceof Element)) continue;
          handOver(a.effect.target, a);
        }
      };
      new MutationObserver(() => { if (!sweepDue) { sweepDue = true; queueMicrotask(sweep); } }).observe(document.documentElement, {
        subtree: true, childList: true, attributes: true, attributeFilter: ["class", "hidden", "data-panel", "data-mode", "aria-pressed", "aria-selected"],
      });
    }
    // Scrolled lists smear too (Android only: a filter on a scroller can stall iOS's own scrolling).
    if (MB.svg) {
      document.addEventListener("scroll", (e) => {
        const el = e.target;
        if (!(el instanceof Element) || el === document.documentElement || el === document.body) return;
        const known = MB.items.has(el);
        MB.touch(el);
        const r = MB.items.get(el);
        if (r && !known) r.scroll = true;
      }, { capture: true, passive: true });
    }
    document.addEventListener("animationend", aEnd, true);
    document.addEventListener("animationcancel", aEnd, true);
  }

  // ==========================================================================
  // WebGL Liquid Glass. A top-left key light drives the bevel, so the top rim
  // is bright, the sides are quiet, and the bottom gets only a soft bounce.
  // ==========================================================================
  const GLASS = {
    tab: null,
    sheet: null,
    menu: null,
    // Setting dirty also wakes a resting background loop, which draws the glass.
    _dirty: true,
    get dirty() { return this._dirty; },
    set dirty(v) { this._dirty = v; if (v) wakeAmbient(); },
    dock: null,
    swell: null,
    glow: 0,
    interactions: 0,
    interacting: false,
    scrolling: false,
    scrollTimer: 0,
    lastPointerAt: 0,
    lastDrawn: null,
    light: { x: -0.5, y: -0.866, tx: -0.5, ty: -0.866 },
    pointer: {
      x: innerWidth / 2,
      y: innerHeight * 0.55,
      tx: innerWidth / 2,
      ty: innerHeight * 0.55,
      strength: 0,
      target: 0,
      down: false,
    },
  };

  const GLASS_VERT = `
    attribute vec2 aPos;
    void main() {
      gl_Position = vec4(aPos, 0.0, 1.0);
    }
  `;

  // Glass pixels are opaque: this is the final picture, not a tint over the page.
  // A convex bevel runs Snell refraction in a band at the rim, the body is frosted
  // backdrop, and light lives on the bevel instead of a stroke around the shape.
  const GLASS_FRAG = `
    precision highp float;
    uniform sampler2D uTex;
    uniform sampler2D uSharp;
    uniform vec2 uViewport;
    uniform vec2 uOffset;
    uniform vec2 uScreen;
    uniform float uDpr;
    uniform vec4 uRect;
    uniform vec4 uRect2;
    uniform float uRadius;
    uniform float uRadius2;
    uniform float uBow;
    uniform float uMerge;
    uniform float uVariant;
    uniform float uLiquid;
    uniform float uClear;
    uniform sampler2D uDock;
    uniform vec4 uDockRect;
    uniform float uInk;
    uniform float uLens;
    uniform float uShadow;
    uniform float uGlow;
    uniform vec2 uLight;

    float sdRound(vec2 p, vec2 b, float r) {
      vec2 q = abs(p) - b + r;
      return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
    }

    float smin(float a, float b, float k) {
      float h = max(k - abs(a - b), 0.0) / k;
      return min(a, b) - h * h * k * 0.25;
    }

    float shape(vec2 p) {
      vec2 h = uRect.zw * 0.5;
      vec2 q = p;
      if (uBow != 0.0) {
        // Bend the top edge: strongest mid-span, fading to nothing by the middle of the shape.
        float across = clamp((p.x - uRect.x) / uRect.z * 2.0 - 1.0, -1.0, 1.0);
        float down = clamp(1.0 - (p.y - uRect.y) / max(uRect.w, 1.0) * 2.0, 0.0, 1.0);
        q.y += uBow * (1.0 - across * across) * down * down;
      }
      float d = sdRound(q - uRect.xy - h, h, min(uRadius, min(h.x, h.y)));
      if (uRect2.z > 0.0) {
        vec2 h2 = uRect2.zw * 0.5;
        float d2 = sdRound(p - uRect2.xy - h2, h2, min(uRadius2, min(h2.x, h2.y)));
        d = uMerge > 0.5 ? smin(d, d2, uMerge) : min(d, d2);
      }
      return d;
    }

    float hash(vec2 p) {
      return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
    }

    vec2 toUv(vec2 css) {
      return clamp(vec2(css.x / uScreen.x, 1.0 - css.y / uScreen.y), 0.002, 0.998);
    }

    vec3 frost(vec2 css, float radius, float seed) {
      vec3 sum = vec3(0.0);
      for (int i = 0; i < 8; i++) {
        float f = float(i);
        float a = seed + f * 2.39996;
        float r = radius * sqrt((f + 0.5) / 8.0);
        sum += texture2D(uTex, toUv(css + vec2(cos(a), sin(a)) * r)).rgb;
      }
      return sum / 8.0;
    }

    void main() {
      vec2 frag = vec2(gl_FragCoord.x, uViewport.y - gl_FragCoord.y);
      float d = shape(frag);
      float css = d / uDpr;

      float inside = smoothstep(0.6, -0.6, css);
      float dropped = shape(frag - vec2(0.0, 9.0 * uDpr)) / uDpr;
      float shadow = uShadow * exp(-pow(max(dropped, 0.0) / 17.0, 2.0)) * (1.0 - inside);
      if (inside <= 0.0) {
        gl_FragColor = vec4(0.0, 0.0, 0.0, shadow);
        return;
      }

      float e = 1.5 * uDpr;
      vec2 n = normalize(vec2(
        shape(frag + vec2(e, 0.0)) - shape(frag - vec2(e, 0.0)),
        shape(frag + vec2(0.0, e)) - shape(frag - vec2(0.0, e))
      ) + vec2(0.00001));

      float depth = max(0.0, -css);
      float band = mix(mix(26.0, 19.0, uVariant), 24.0, uLiquid);
      float t = clamp(depth / band, 0.0, 1.0);

      // Squircle-profile bevel: steep at the rim, flat by the end of the band.
      float falloff = 1.0 - pow(1.0 - t, 4.0);
      float slope = min(pow(max(falloff, 0.0005), -0.75) * pow(1.0 - t, 3.0), 3.4);
      float theta = atan(slope * 0.92);
      float bend = theta - asin(sin(theta) / 1.5);
      float displacement = mix(38.0, 24.0, uVariant) * bend / 0.62;
      // Liquid: the APK's lens (circle-map profile, 24 px deep, 24 px strong, no blur).
      float tin = 1.0 - t;
      displacement = mix(displacement, 24.0 * (1.0 - sqrt(max(1.0 - tin * tin, 0.0))), uLiquid);
      displacement *= uLens;

      vec2 global = frag / uDpr + uOffset;
      vec2 sampleAt = global - n * displacement;
      float spread = 0.05 * displacement * (1.0 - uLiquid);
      vec3 sharp = vec3(
        texture2D(uSharp, toUv(sampleAt - n * spread)).r,
        texture2D(uSharp, toUv(sampleAt)).g,
        texture2D(uSharp, toUv(sampleAt + n * spread)).b
      );
      float seed = hash(frag) * 6.2831;
      vec3 blurred = frost(sampleAt, mix(9.0, 24.0, uVariant), seed);

      // Liquid surfaces take the APK's lens; clear ones also drop the frost (APK blur 0).
      float frostAmount = mix(0.74, 1.0, uVariant) * mix(0.42, 1.0, smoothstep(0.0, 0.6, t)) * (1.0 - uClear);
      vec3 color = mix(sharp, blurred, frostAmount);
      float luma = dot(color, vec3(0.299, 0.587, 0.114));
      color = clamp(mix(vec3(luma), color, mix(1.38, 1.5, uLiquid)), 0.0, 1.0);

      // Clear stays bright unless the backdrop would swallow icons; regular carries text.
      vec3 clearTone = color * mix(1.1, 0.68, smoothstep(0.42, 0.88, luma)) + 0.018;
      vec3 regularTone = mix(color, vec3(0.05, 0.047, 0.06), 0.44 + 0.3 * smoothstep(0.22, 0.72, luma));
      color = mix(clearTone, regularTone, uVariant);
      // Light dark tint only, so the backdrop shows through clearly; a bit more over bright art keeps icons readable.
      vec3 liquidTone = mix(color, vec3(0.05, 0.047, 0.06), 0.18 + 0.2 * smoothstep(0.5, 0.92, luma));
      color = mix(color, liquidTone, uClear);

      // The selection capsule bends the bar's own icons and labels (a copy painted into
      // uDock) the way the APK's tab bubble does; the real ones are hidden inside it.
      if (uInk > 0.0) {
        vec2 du = (sampleAt - uDockRect.xy) / uDockRect.zw;
        if (du.x > 0.0 && du.x < 1.0 && du.y > 0.0 && du.y < 1.0) {
          vec4 ink = texture2D(uDock, vec2(du.x, 1.0 - du.y));
          color = mix(color, ink.rgb, ink.a * uInk);
        }
      }

      vec2 lightDir = normalize(uLight);
      float lit = dot(n, lightDir);
      float rim = exp(-depth / 1.15);
      float bevel = exp(-depth / 6.0);
      float specular = rim * (0.13 + 0.92 * pow(max(lit, 0.0), 2.2)) + rim * 0.44 * pow(max(-lit, 0.0), 2.6);
      float innerLight = bevel * 0.1 * max(lit, 0.0);
      float innerShade = exp(-depth / 10.0) * 0.26 * max(-lit, 0.0);
      float sheen = 0.03 * (1.0 - smoothstep(0.0, 1.0, (frag.y - uRect.y) / max(uRect.w, 1.0)));

      color *= 1.0 - innerShade;
      color += specular + innerLight + sheen + uGlow * 0.06;
      color += (hash(frag + 3.1) - 0.5) / 180.0;

      gl_FragColor = vec4(color * inside, inside + shadow * (1.0 - inside));
    }
  `;

  class GlassSurface {
    constructor(canvas, maxDpr) {
      this.canvas = canvas;
      this.maxDpr = maxDpr;
      this.gl = null;
      this.program = null;
      this.texture = null;
      this.textureSharp = null;
      this.buffer = null;
      this.loc = {};
      this.hasTexture = false;
      this.hasSharp = false;
      this.dpr = 1;
      this.ok = false;
      this.originX = 0;
      this.originY = 0;
      this.asleep = false;
      if (!canvas) return;
      const who = () => `${canvas.id || canvas.className || "canvas"} ${canvas.width}x${canvas.height}`;
      canvas.addEventListener("webglcontextlost", (event) => {
        event.preventDefault();
        this.ok = false;
        RLOG.add("webgl", `CONTEXT LOST ${who()} | ${RLOG.canvasReport()}`);
        glassHealthCheck();
      });
      canvas.addEventListener("webglcontextrestored", () => {
        RLOG.add("webgl", `context restored ${who()}`);
        this.asleep = false;
        this._init();
        AMBIENT.lastUpload = -1e9;
        glassHealthCheck();
      });
      this._init();
    }

    _init() {
      const canvas = this.canvas;
      let gl = null;
      try {
        gl = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
      } catch (e) { gl = null; }
      if (!gl) {
        RLOG.add("webgl", `getContext FAILED ${canvas.id || canvas.className || "canvas"} ${canvas.width}x${canvas.height} | ${RLOG.canvasReport()}`);
        return;
      }
      this.gl = gl;
      this.hasTexture = false;
      this.hasSharp = false;

      const compile = (type, source) => {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
        console.warn("glass shader:", gl.getShaderInfoLog(shader));
        return null;
      };
      const vs = compile(gl.VERTEX_SHADER, GLASS_VERT);
      const fs = compile(gl.FRAGMENT_SHADER, GLASS_FRAG);
      if (!vs || !fs) return;
      const program = gl.createProgram();
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
      this.program = program;
      gl.useProgram(program);

      this.buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const aPos = gl.getAttribLocation(program, "aPos");
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

      this.loc = {};
      for (const name of ["uTex", "uSharp", "uViewport", "uOffset", "uScreen", "uDpr", "uRect", "uRect2", "uRadius", "uRadius2", "uBow",
        "uMerge", "uVariant", "uLiquid", "uClear", "uDock", "uDockRect", "uInk", "uLens", "uShadow", "uGlow", "uLight"]) {
        this.loc[name] = gl.getUniformLocation(program, name);
      }

      this.texture = gl.createTexture();
      this.textureSharp = gl.createTexture();
      this.textureDock = gl.createTexture();
      this.hasDock = false;
      this.texSize = this.sharpSize = null;
      for (const texture of [this.texture, this.textureSharp, this.textureDock]) {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      }
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      this.ok = true;
    }

    // Layout-only sizing, so a transformed parent can never skew the backing store.
    resize() {
      if (!this.ok || this.asleep) return;
      this.dpr = Math.min(this.maxDpr, window.devicePixelRatio || 1);
      const w = Math.round(this.canvas.clientWidth * this.dpr);
      const h = Math.round(this.canvas.clientHeight * this.dpr);
      if (w > 0 && h > 0 && (this.canvas.width !== w || this.canvas.height !== h)) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
    }

    // Same size as last time: overwrite in place instead of making a new texture
    // (a fresh allocation every frame is what a moving cover costs otherwise).
    fill(texture, key, source) {
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, texture);
      const size = this[key];
      if (size && size[0] === source.width && size[1] === source.height) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        this[key] = [source.width, source.height];
      }
    }

    upload(source) {
      if (!this.ok) return;
      this.fill(this.texture, "texSize", source);
      this.hasTexture = true;
    }

    uploadSharp(source) {
      if (!this.ok) return;
      this.fill(this.textureSharp, "sharpSize", source);
      this.hasSharp = true;
    }

    uploadDock(source) {
      if (!this.ok) return;
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.textureDock);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      this.hasDock = true;
    }

    // A hidden surface (closed sheet or menu, idle slider lens) gives back its
    // backdrop copies and drawing buffer, about 3 to 8 MB of graphics memory each.
    // The context itself stays, so waking up needs no shader rebuild.
    sleep() {
      if (!this.ok || this.asleep) return;
      this.asleep = true;
      const gl = this.gl;
      const tiny = new Uint8Array(4);
      for (const texture of [this.texture, this.textureSharp]) {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, tiny);
      }
      this.hasTexture = false;
      this.hasSharp = false;
      this.texSize = this.sharpSize = null;
      this.canvas.width = 1;
      this.canvas.height = 1;
    }

    wake() {
      this.asleep = false;
      this.resize();
      uploadBackdrop(nowMs(), true);
    }

    // Shapes are in screen CSS pixels; originX/Y is the canvas corner on screen.
    draw(shapes) {
      if (!this.ok) return;
      if (this.asleep && shapes.length) this.wake();
      if (!this.hasTexture) return;
      const gl = this.gl;
      const canvas = this.canvas;
      const d = this.dpr;
      const ox = this.originX;
      const oy = this.originY;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (!shapes.length) return;
      gl.useProgram(this.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.uniform1i(this.loc.uTex, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.hasSharp ? this.textureSharp : this.texture);
      gl.uniform1i(this.loc.uSharp, 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.hasDock ? this.textureDock : this.texture);
      gl.uniform1i(this.loc.uDock, 2);
      gl.activeTexture(gl.TEXTURE0);
      const ink = DOCK_INK.rect;
      gl.uniform4f(this.loc.uDockRect, ink ? ink.x : 0, ink ? ink.y : 0, ink ? ink.w : 1, ink ? ink.h : 1);
      gl.uniform2f(this.loc.uViewport, canvas.width, canvas.height);
      gl.uniform2f(this.loc.uOffset, ox, oy);
      gl.uniform2f(this.loc.uScreen, AMBIENT.W || innerWidth, AMBIENT.H || innerHeight);
      gl.uniform1f(this.loc.uDpr, d);
      gl.uniform2f(this.loc.uLight, GLASS.light.x, GLASS.light.y);

      for (const s of shapes) {
        gl.uniform4f(this.loc.uRect, (s.x - ox) * d, (s.y - oy) * d, s.w * d, s.h * d);
        gl.uniform1f(this.loc.uRadius, s.r * d);
        gl.uniform1f(this.loc.uBow, (s.bow || 0) * d);
        const m = s.merge;
        gl.uniform4f(this.loc.uRect2, m ? (m.x - ox) * d : 0, m ? (m.y - oy) * d : 0, m ? m.w * d : 0, m ? m.h * d : 0);
        gl.uniform1f(this.loc.uRadius2, m ? m.r * d : 0);
        gl.uniform1f(this.loc.uMerge, (s.k || 0) * d);
        gl.uniform1f(this.loc.uVariant, s.variant || 0);
        gl.uniform1f(this.loc.uLiquid, s.liquid || 0);
        gl.uniform1f(this.loc.uClear, s.clear || 0);
        gl.uniform1f(this.loc.uInk, this.hasDock && DOCK_INK.rect ? (s.ink || 0) : 0);
        gl.uniform1f(this.loc.uLens, s.lens ?? 1);
        gl.uniform1f(this.loc.uShadow, s.shadow ?? 0.34);
        gl.uniform1f(this.loc.uGlow, s.glow || 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    }
  }

  function visibleSurfaces() {
    const list = [];
    if (GLASS.tab?.ok) list.push(GLASS.tab);
    if (SHEET.visible && GLASS.sheet?.ok) list.push(GLASS.sheet);
    if (MENU.visible && GLASS.menu?.ok) list.push(GLASS.menu);
    for (const slider of Object.values(SLIDERS)) {
      if (slider.lensShape && slider.surface?.ok) list.push(slider.surface);
    }
    return list;
  }

  function initGlass() {
    // Glass stops at 2x pixel density: on a 3x phone that is 2.25 times fewer pixels
    // through the shader, and the soft rim looks the same.
    GLASS.tab = new GlassSurface($("tabGlass"), 2);
    GLASS.sheet = new GlassSurface($("sheetGlass"), 1.5);
    GLASS.menu = new GlassSurface($("menuGlass"), 2);
    if (!GLASS.tab?.ok) RLOG.add("webgl", "glass failed at start, showing the plain fallback; will retry");
    glassHealthCheck();
    // Right after a crash the graphics chip can still be busy, so a first try may fail.
    // Keep retrying (quickly at first, then twice a minute) instead of staying in the
    // boxed fallback until a restart. The check also runs when a context comes back.
    const retry = () => {
      if (!GLASS.tab?.ok) {
        for (const surface of [GLASS.tab, GLASS.sheet, GLASS.menu, ...Object.values(SLIDERS).map((s) => s.surface)]) {
          if (surface && !surface.ok) { try { surface._init(); } catch (e) { /* try again later */ } }
        }
      }
      glassHealthCheck();
    };
    [2000, 6000, 15000, 40000].forEach((delay) => setTimeout(retry, delay));
    setInterval(retry, 30000);
    GLASS.swell = new Spring(0, SPRINGS.press, () => { GLASS.dirty = true; });
    measureSurfaces();
    if ("ResizeObserver" in window) {
      const ro = new ResizeObserver(() => measureSurfaces());
      ro.observe($("dock"));
      ro.observe($("panelSheet"));
    }
    window.addEventListener("deviceorientation", (event) => {
      if (event.gamma === null || event.beta === null) return;
      // Rotate the key light with the phone; highlights slide along the bevel as on iOS.
      const angle = -2.09 + clamp(event.gamma, -35, 35) * 0.016 + clamp(event.beta - 45, -35, 35) * 0.006;
      GLASS.light.tx = Math.cos(angle);
      GLASS.light.ty = Math.sin(angle);
    }, { passive: true });
  }

  // The boxed fallback shows exactly while the nav bar glass is not working, so glass that
  // comes back by itself (a graphics reset right at page load) turns the boxes off too.
  function glassHealthCheck() {
    const ok = !!GLASS.tab?.ok;
    if (ok !== document.body.classList.contains("no-webgl")) return;
    document.body.classList.toggle("no-webgl", !ok);
    if (!ok) { RLOG.add("webgl", "nav bar glass down, showing the plain fallback"); return; }
    RLOG.add("webgl", "glass working again, plain fallback off");
    measureSurfaces();
    GLASS.dirty = true;
    AMBIENT.lastUpload = -1e9;
    Motion.wake();
  }

  function measureSurfaces() {
    const dock = $("dock").getBoundingClientRect();
    GLASS.dock = dock.width > 0 ? { x: dock.x, y: dock.y, w: dock.width, h: dock.height, r: dock.height / 2 } : null;
    GLASS.tab?.resize();
    GLASS.sheet?.resize();
    GLASS.menu?.resize();
    if (GLASS.tab && GLASS.dock) {
      GLASS.tab.originX = dock.x + $("tabGlass").offsetLeft;
      GLASS.tab.originY = dock.y + $("tabGlass").offsetTop;
    }
    const sheet = $("panelSheet");
    if (!sheet.hidden && !PAD.on && SHEET.visible) {
      const rect = sheet.getBoundingClientRect();
      SHEET.dst = { x: rect.x, y: rect.y - SHEET.drag.value, w: rect.width, h: rect.height, r: 34 };
      applySheet();
    }
    placeDrop();
    GLASS.dirty = true;
    Motion.wake();
  }

  function dockShape() {
    const d = GLASS.dock;
    const grow = GLASS.swell.value * 3;
    return { x: d.x - grow, y: d.y - grow, w: d.w + grow * 2, h: d.h + grow * 2, r: d.r + grow };
  }

  // A picture of the bar's icons and labels, for the capsule to bend. Repainted only when
  // the bar's layout or text changes.
  const DOCK_INK = { canvas: null, ctx: null, key: "", rect: null, images: new Map(), busy: false, masks: new Map(), until: Infinity, watch: null };

  // Re-reading every icon's box and colour on each glass frame cost the phone ~8 ms a frame
  // while the capsule moved (forced layouts), though the bar rarely changes. Only look again
  // for a short while after something in the bar changes (tab colours ease, so not just once).
  function watchDockInk() {
    const dock = $("dock");
    if (DOCK_INK.watch || !dock) return;
    const poke = () => { DOCK_INK.until = performance.now() + 600; };
    DOCK_INK.watch = new MutationObserver(poke);
    DOCK_INK.watch.observe(dock, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "aria-pressed", "aria-selected", "hidden"] });
    window.addEventListener("resize", poke);
    document.addEventListener("visibilitychange", poke);
    document.fonts?.addEventListener?.("loadingdone", poke);
    poke();
  }

  function dockInkImage(svg, w, h, color) {
    const clone = svg.cloneNode(true);
    clone.setAttribute("width", String(w));
    clone.setAttribute("height", String(h));
    // A standalone picture does not see the stylesheet, so carry the icon's line style along.
    const cs = getComputedStyle(svg);
    clone.setAttribute("style", "color:" + color + ";fill:" + cs.fill + ";stroke:" + cs.stroke + ";stroke-width:" + cs.strokeWidth
      + ";stroke-linecap:" + cs.strokeLinecap + ";stroke-linejoin:" + cs.strokeLinejoin);
    const markup = new XMLSerializer().serializeToString(clone);
    let entry = DOCK_INK.images.get(markup);
    if (!entry) {
      const img = new Image();
      entry = { img, ready: new Promise((resolve) => { img.onload = resolve; img.onerror = resolve; }) };
      img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(markup);
      if (DOCK_INK.images.size > 40) DOCK_INK.images.clear();
      DOCK_INK.images.set(markup, entry);
    }
    return entry;
  }

  function fitText(ctx, text, width) {
    if (ctx.measureText(text).width <= width) return text;
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(text.slice(0, mid) + "…").width <= width) lo = mid; else hi = mid - 1;
    }
    return text.slice(0, lo) + "…";
  }

  function refreshDockInk() {
    const dock = $("dock");
    if (!GLASS.dock || DOCK_INK.busy) return;
    watchDockInk();
    // Screen position can change without the picture changing (rotation, pad layout).
    DOCK_INK.rect = { x: GLASS.dock.x, y: GLASS.dock.y, w: GLASS.dock.w, h: GLASS.dock.h };
    // Inside that window, look at most every 120 ms (colour eases are slow; a glide is not).
    const nowT = performance.now();
    if (DOCK_INK.key && (nowT > DOCK_INK.until + 130 || nowT < (DOCK_INK.next || 0))) return;
    DOCK_INK.next = nowT + 120;
    const w = dock.offsetWidth, h = dock.offsetHeight;
    if (!w || !h) return;
    const parts = [];
    for (const button of dock.querySelectorAll(".tab-btn")) {
      const bx = button.offsetLeft, by = button.offsetTop;
      const icon = button.querySelector(".tab-icon svg");
      if (icon) {
        const holder = icon.parentElement;
        const box = icon.getBoundingClientRect();
        const iw = box.width, ih = box.height;
        const ix = bx + holder.offsetLeft + (holder.offsetWidth - iw) / 2;
        const iy = by + holder.offsetTop + (holder.offsetHeight - ih) / 2;
        parts.push({ kind: "svg", node: icon, x: ix, y: iy, w: iw, h: ih, color: getComputedStyle(icon).color, sig: icon.innerHTML.length });
      }
      for (const label of button.querySelectorAll(".output-name, .tab-label")) {
        if (!label.offsetWidth) continue;
        const style = getComputedStyle(label);
        parts.push({ kind: "text", text: label.textContent || "", x: bx + label.offsetLeft, y: by + label.offsetTop,
          w: label.offsetWidth, h: label.offsetHeight, clipped: label.scrollWidth > label.clientWidth + 1, font: style.fontWeight + " " + style.fontSize + " " + style.fontFamily, color: style.color });
      }
    }
    const key = w + "x" + h + "|" + parts.map((p) => [p.kind, p.x, p.y, p.w, p.h, p.color, p.text ?? p.sig].join(",")).join("|");
    if (key === DOCK_INK.key) return;
    DOCK_INK.key = key;
    DOCK_INK.busy = true;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (!DOCK_INK.canvas) {
      DOCK_INK.canvas = document.createElement("canvas");
      DOCK_INK.ctx = DOCK_INK.canvas.getContext("2d");
    }
    const canvas = DOCK_INK.canvas, ctx = DOCK_INK.ctx;
    const images = parts.filter((p) => p.kind === "svg").map((p) => ({ p, entry: dockInkImage(p.node, p.w, p.h, p.color) }));
    Promise.all(images.map((i) => i.entry.ready)).then(() => {
      DOCK_INK.busy = false;
      if (DOCK_INK.key !== key) return;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      for (const { p, entry } of images) {
        try { ctx.drawImage(entry.img, p.x, p.y, p.w, p.h); } catch (e) { /* not decoded */ }
      }
      ctx.textBaseline = "middle";
      for (const p of parts) {
        if (p.kind !== "text") continue;
        ctx.font = p.font;
        ctx.fillStyle = p.color;
        // Only shorten the copy when the real label is itself cut short: canvas measures
        // text slightly wider, which turned "Up Next" into "Up Ne...".
        ctx.fillText(p.clipped ? fitText(ctx, p.text, p.w) : p.text, p.x, p.y + p.h / 2);
      }
      GLASS.tab?.uploadDock(canvas);
      GLASS.dirty = true;
      Motion.wake();
    });
  }

  // Inside the capsule the bent copy shows instead of the real icons and labels.
  function maskDockUnderDrop(drop) {
    // Button boxes only change when the bar does (same window as refreshDockInk); reading
    // them every frame forced a layout mid-glide (~3 ms a frame on the phone).
    const nowT = performance.now();
    if (!DOCK_INK.boxes || (nowT <= DOCK_INK.until + 130 && nowT >= (DOCK_INK.boxAt || 0) + 120)) {
      DOCK_INK.boxAt = nowT;
      DOCK_INK.boxes = [...$("dock").querySelectorAll(".tab-btn")].map((button) => ({ button, left: button.offsetLeft, width: button.offsetWidth }));
    }
    for (const { button, left: offset, width } of DOCK_INK.boxes) {
      let value = "";
      if (drop && GLASS.dock) {
        const left = GLASS.dock.x + offset;
        const a = Math.round((drop.x - left) * 2) / 2;
        const b = Math.round((drop.x + drop.w - left) * 2) / 2;
        if (b > 0 && a < width) value = "linear-gradient(to right, #000 " + a + "px, transparent " + a + "px, transparent " + b + "px, #000 " + b + "px)";
      }
      if (DOCK_INK.masks.get(button) === value) continue;
      DOCK_INK.masks.set(button, value);
      button.style.webkitMaskImage = value;
      button.style.maskImage = value;
    }
  }

  function renderGlass() {
    GLASS.dirty = false;
    if (GLASS.tab?.ok && GLASS.dock) {
      const dock = dockShape();
      const shapes = [{ ...dock, variant: 0, liquid: 1, clear: 1, shadow: 0.36, glow: GLASS.swell.value * 0.5 }];
      if (DROP.scale.value > 0.02) {
        const s = DROP.scale.value;
        const stretch = Math.min(26, Math.abs(DROP.x.velocity) * 0.018);
        const h = (GLASS.dock.h - 12) * clamp(s, 0, 1.1) - stretch * 0.22;
        const w = DROP.w.value * clamp(s, 0, 1.1) + stretch;
        // A resting capsule only bends its rim a little; held or moving, it gets the
        // APK's full bend. At full strength it smeared the label it was sitting on.
        const moving = clamp(Math.abs(DROP.x.velocity) / 450 + (s - 1) / 0.06, 0, 1);
        shapes.push({
          lens: 0.22 + 0.78 * moving,
          x: DROP.x.value + DROP.w.value / 2 - w / 2, y: GLASS.dock.y + GLASS.dock.h / 2 - h / 2,
          w, h, r: h / 2, variant: 0, liquid: 1, clear: 1, ink: 1, shadow: 0, glow: 0.8,
        });
      }
      const drop = shapes[1];
      if (drop) refreshDockInk();
      maskDockUnderDrop(drop && GLASS.tab.hasDock && DOCK_INK.rect ? drop : null);
      GLASS.tab.draw(shapes);
    }

    if (SHEET.visible && SHEET.shape && GLASS.sheet?.ok) {
      const s = SHEET.shape;
      const y = s.y + SHEET.drag.value;
      GLASS.sheet.originX = SHEET.dst.x + $("sheetGlass").offsetLeft;
      GLASS.sheet.originY = SHEET.dst.y + SHEET.drag.value + $("sheetGlass").offsetTop;
      // The neck only exists while the sheet is clear of the dock. Smooth-min bulges
      // overlapping shapes, so it has to reach zero by the time the sheet lands inside.
      const m = clamp(SHEET.morph.value, 0, 1);
      const neck = (1 - m) * clamp((m - 0.04) / 0.2, 0, 1);
      const merged = neck > 0.02 && GLASS.dock;
      GLASS.sheet.draw([{
        x: s.x, y, w: s.w, h: s.h, r: s.r, bow: s.bow, variant: 1, liquid: 1, shadow: 0.42 * clamp(m / 0.3, 0, 1),
        merge: merged ? dockShape() : null, k: merged ? 38 * neck : 0,
      }]);
    }

    if (MENU.visible && MENU.shape && GLASS.menu?.ok) {
      const s = MENU.shape;
      const a = $("menuGlass");
      GLASS.menu.originX = MENU.dst.x + a.offsetLeft;
      GLASS.menu.originY = MENU.dst.y + a.offsetTop;
      GLASS.menu.draw([{ ...s, variant: 1, liquid: 1, shadow: 0.42 * clamp(MENU.morph.value / 0.3, 0, 1), merge: MENU.pillShape, k: MENU.pillShape ? 30 * (1 - clamp(MENU.split.value, 0, 1)) : 0 }]);
    }

    for (const slider of Object.values(SLIDERS)) {
      if (slider.lensShape && slider.surface?.ok) slider.surface.draw([{ ...slider.lensShape, variant: 0, liquid: 1, clear: 1, shadow: 0.3, glow: 0.3 }]);
      else slider.surface?.sleep();
    }
    if (!SHEET.visible) GLASS.sheet?.sleep();
    if (!MENU.visible) GLASS.menu?.sleep();
  }

  function drawGlass(dt) {
    const p = GLASS.pointer;
    p.x += (p.tx - p.x) * (1 - Math.exp(-dt * 24));
    p.y += (p.ty - p.y) * (1 - Math.exp(-dt * 24));
    p.strength += (p.target - p.strength) * (1 - Math.exp(-dt * 12));
    if (p.strength < 0.001) p.strength = 0;
    const l = GLASS.light;
    const lk = 1 - Math.exp(-dt * 8);
    l.x += (l.tx - l.x) * lk;
    l.y += (l.ty - l.y) * lk;

    const last = GLASS.lastDrawn;
    const moved = !last || Math.hypot(p.x - last.x, p.y - last.y) > 1.2 ||
      Math.abs(p.strength - last.strength) > 0.002 || Math.hypot(l.x - last.lx, l.y - last.ly) > 0.004;
    if (!moved && !GLASS.dirty) return;
    GLASS.lastDrawn = { x: p.x, y: p.y, strength: p.strength, lx: l.x, ly: l.y };
    renderGlass();
  }

  function ambientTick(now) {
    if (document.hidden) { stopAmbient(); return; }
    const paused = GLASS.interacting || GLASS.scrolling;
    if (paused) {
      // Drag frames beat visuals. The canvases hold their last frame for free.
      // Paused time must not count as slow frames, or a long drag trips low power.
      AMBIENT.frames = 0;
      AMBIENT.fpsAt = 0;
      AMBIENT.last = now;
      // Except a cover drag, which changes the colours as it goes (otherwise the background
      // only changes after letting go, then snaps). Blobs stay still;
      // paintCover refreshes the glass copy while the cover moves; otherwise refresh it here.
      // A colour change that starts while a finger is down (a new cover landing) also keeps
      // going, or it finished unseen and showed all at once on release.
      const fading = now - AMBIENT.palette.started < AMBIENT.palette.duration + 50;
      if ((AMBIENT.peek || fading) && (AMBIENT.drawAt === 0 || now - AMBIENT.drawAt > (AMBIENT.lowPower ? 50 : 32))) {
        AMBIENT.drawAt = now;
        drawAmbient(now, 0);
        if (!COVER.x?.value) uploadBackdrop(now, false);
      }
      AMBIENT.raf = requestAnimationFrame(ambientTick);
      return;
    }
    const dt = clamp((now - AMBIENT.last) / 1000, 0, 0.12);
    AMBIENT.last = now;
    // While lyric lines are travelling the slow background gives way to them
    // (the iPad dropped to 50 fps exactly when lines moved).
    const lyricsMoving = state.panel === "lyrics" && LYR.moving.size > 0;
    const drawEvery = lyricsMoving ? 66 : AMBIENT.lowPower ? 50 : 32;
    const glassEvery = AMBIENT.lowPower ? 30 : 15;
    // Paused: the blobs ease to a stop over about a second (and ease back in on play)
    // instead of freezing mid-move.
    const calmTarget = AMBIENT.playing && !AMBIENT.reduced ? 1 : 0;
    AMBIENT.calm += (calmTarget - AMBIENT.calm) * (1 - Math.exp(-dt / 0.35));
    if (calmTarget === 0 && AMBIENT.calm < 0.003) AMBIENT.calm = 0;
    if (calmTarget === 1 && AMBIENT.calm > 0.997) AMBIENT.calm = 1;
    if (AMBIENT.calm > 0) stepAmbient(dt * AMBIENT.calm, now);
    // Reduced motion keeps a static field: only redraw inside a settle window.
    const dirty = AMBIENT.drawAt === 0;
    const animating = (!AMBIENT.reduced && AMBIENT.calm > 0) || dirty || now < AMBIENT.settleUntil || !!AMBIENT.peek;
    if (animating && (dirty || now - AMBIENT.drawAt > drawEvery)) {
      AMBIENT.drawAt = now;
      drawAmbient(now, dt);
    }
    if (!lyricsMoving || now - AMBIENT.lastUpload > 500) uploadBackdrop(now, false);
    if (now - AMBIENT.glassAt > glassEvery) {
      AMBIENT.glassAt = now;
      drawGlass(dt);
    }
    AMBIENT.frames++;
    if (!AMBIENT.fpsAt) AMBIENT.fpsAt = now;
    if (now - AMBIENT.fpsAt >= 1000) {
      AMBIENT.fps = Math.round(AMBIENT.frames * 1000 / (now - AMBIENT.fpsAt));
      if (state.debug) {
        window.__amrFps = AMBIENT.fps;
        window.__amrQuality = AMBIENT.lowPower ? "low" : "high";
      }
      if (AMBIENT.fps < 45) {
        AMBIENT.lowFrames++;
        AMBIENT.goodFrames = 0;
      } else if (AMBIENT.fps > 55) {
        AMBIENT.goodFrames++;
        AMBIENT.lowFrames = 0;
      }
      if (!AMBIENT.lowPower && AMBIENT.lowFrames >= 3) {
        AMBIENT.lowPower = true;
        resizeAmbient();
      } else if (AMBIENT.lowPower && AMBIENT.goodFrames >= 5) {
        AMBIENT.lowPower = false;
        resizeAmbient();
      }
      AMBIENT.frames = 0;
      AMBIENT.fpsAt = now;
    }
    if (ambientQuiet(now, lyricsMoving)) {
      if (!AMBIENT.quietSince) AMBIENT.quietSince = now;
      else if (now - AMBIENT.quietSince > 500) { restAmbient(now); return; }
    } else AMBIENT.quietSince = 0;
    AMBIENT.raf = requestAnimationFrame(ambientTick);
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopAmbient();
    else { AMBIENT.last = nowMs(); wakeAmbient(); }
  });

  function pointerPos(event) {
    GLASS.pointer.tx = event.clientX;
    GLASS.pointer.ty = event.clientY;
    wakeAmbient();
  }

  function beginInteraction() {
    wakeAmbient();
    GLASS.lastPointerAt = nowMs();
    GLASS.interactions++;
    GLASS.interacting = true;
  }

  function endInteraction() {
    GLASS.lastPointerAt = nowMs();
    GLASS.interactions = Math.max(0, GLASS.interactions - 1);
    if (GLASS.interactions === 0) {
      GLASS.interacting = false;
      if (state.data) scheduleRender();
    }
  }

  function bumpScroll() {
    GLASS.scrolling = true;
    wakeAmbient();
    clearTimeout(GLASS.scrollTimer);
    GLASS.scrollTimer = setTimeout(() => {
      GLASS.scrolling = false;
      if (state.data) scheduleRender();
    }, 200);
  }

  window.addEventListener("pointerdown", beginInteraction, { passive: true });
  window.addEventListener("pointerup", endInteraction, { passive: true });
  window.addEventListener("pointercancel", endInteraction, { passive: true });
  window.addEventListener("blur", () => {
    GLASS.interactions = 0;
    GLASS.interacting = false;
    document.querySelectorAll(".swipe-content").forEach((el) => { el.style.filter = ""; });
    Object.values(SLIDERS).forEach((slider) => slider.release());
    if (state.seeking) {
      state.seeking = false;
      state.pendingSeek = null;
      if (state.lastSeekF !== undefined) paintSeek(state.lastSeekF);
    }
    if (state.data) scheduleRender();
  });
  document.addEventListener("scroll", bumpScroll, { passive: true, capture: true });

  // Watchdog: a lost pointerup or pointercancel can strand the pause forever.
  setInterval(() => {
    if (state.seeking && state.lastSeekInputAt && nowMs() - state.lastSeekInputAt > 6000) {
      // Commit rather than discard: a lost pointerup must not eat the gesture.
      state.seekFinish?.();
    }
    if (!GLASS.interacting) return;
    if (nowMs() - GLASS.lastPointerAt < 4000) return;
    GLASS.interactions = 0;
    GLASS.interacting = false;
    if (state.data) scheduleRender();
  }, 1000);

  window.addEventListener("pointerdown", (event) => {
    GLASS.pointer.down = true;
    pointerPos(event);
    GLASS.pointer.target = 1.0;
  }, { passive: true });

  window.addEventListener("pointermove", (event) => {
    if (GLASS.interacting) GLASS.lastPointerAt = nowMs();
    if (event.pointerType === "touch" && !GLASS.pointer.down) return;
    pointerPos(event);
    if (GLASS.pointer.down) GLASS.pointer.target = 1.0;
    else if (event.pointerType === "mouse") GLASS.pointer.target = 0.38;
  }, { passive: true });

  function releasePointer(event) {
    GLASS.pointer.down = false;
    GLASS.pointer.target = event && event.pointerType === "mouse" ? 0.25 : 0.0;
  }

  window.addEventListener("pointerup", releasePointer, { passive: true });
  window.addEventListener("pointercancel", () => releasePointer(null), { passive: true });
  document.addEventListener("pointerleave", () => { if (!GLASS.pointer.down) GLASS.pointer.target = 0; }, { passive: true });

  function relayout() {
    resizeAmbient();
    measureSurfaces();
    refreshMarquees();
    syncViewport();
    Object.values(SLIDERS).forEach((slider) => slider.measure());
    COVER.width = 0;
    AMBIENT.lastUpload = -1e9;
    measureControls();
  }
  window.addEventListener("resize", relayout);

  // ==========================================================================
  // Remote state
  // ==========================================================================
  // Websocket message types from the host (Core.cs WsMessage). Wire strings must match.
  /**
   * @typedef {{ type: "state", state: object }} StateMessage
   * @typedef {{ type: "notice", message: string, kind: "info" | "error" }} NoticeMessage
   * @typedef {{ type: "lyricsChanged" }} LyricsChangedMessage
   * @typedef {{ type: "queueChanged" }} QueueChangedMessage
   * @typedef {StateMessage | NoticeMessage | LyricsChangedMessage | QueueChangedMessage} ServerMessage
   */
  const MSG = Object.freeze({ STATE: "state", NOTICE: "notice", LYRICS_CHANGED: "lyricsChanged", QUEUE_CHANGED: "queueChanged" });
  // Command names the host understands (Core.cs Commands).
  const CMD = Object.freeze({
    PLAY: "play",
    PAUSE: "pause",
    TOGGLE: "toggle",
    NEXT: "next",
    PREV: "prev",
    SEEK: "seek",
    SEEK_ANCHOR: "seekAnchor",
    VOLUME: "volume",
    SYSVOLUME: "sysvolume",
    MUTE: "mute",
    OUTPUT: "output",
    SHUFFLE: "shuffle",
    REPEAT: "repeat",
    OPEN_APP: "openApp",
    PLAY_PLAYLIST: "playPlaylist",
    QUEUE_ADD: "queue.add",
    QUEUE_PLAY_APPLE: "queue.playApple",
    QUEUE_PLAY_NOW: "queue.playNow",
    QUEUE_REMOVE: "queue.remove",
    QUEUE_REMOVE_APPLE: "queue.removeApple",
    QUEUE_MOVE: "queue.move",
    QUEUE_CLEAR: "queue.clear"
  });
  // Repeat modes as the host sends them (Core.cs RepeatMode).
  const REPEAT = Object.freeze({ OFF: "Off", ALL: "All", ONE: "One" });
  // Lyrics timing values (Lyrics.cs LyricsTiming).
  const TIMING = Object.freeze({ WORD: "word", LINE: "line", PLAIN: "plain", NONE: "none" });

  const STORE_KEY = "amr.target";
  const QUEUE_REMOVAL_TTL = 30000;

  const state = {
    host: null,
    token: null,
    ws: null,
    data: null,
    panel: null,
    seeking: false,
    artUrl: null,
    paletteFor: null,
    searchSeq: 0,
    queueLoading: false,
    queueFetchedAt: 0,
    queueError: "",
    queueDirty: false,
    queueTimer: 0,
    queueDeferred: false,
    skipTarget: null,
    appleQueue: [],
    queuePending: [],
    queueRemovals: [],
    receivedAt: 0,
    renderScheduled: false,
    reconnect: 0,
    connectTimer: 0,
    wsOpen: false,
    lastWsAt: 0,
    needsPair: false,
    debug: false,
    artGoneAt: 0,
    refreshing: false,
    lastStateAt: 0,
    clock: { base: 0, at: 0, duration: 0, playing: false, rate: 1, trackId: "" },
    pendingSeek: null,
    pendingPlay: null,
    pendingVolApp: null,
    pendingVolSys: null,
    volumeTimerApp: 0,
    volumeTimerSys: 0,
  };

  const view = {
    nowSig: "",
    appleSig: "",
    localSig: "",
    deviceSig: "",
    queueArtSig: "",
    artRetryScheduled: false,
  };

  const paletteCache = new Map();
  const artCache = new Map();
  const artInflight = new Map();
  const artRetry = new Map();

  function scheduleRender() {
    if (state.renderScheduled) return;
    state.renderScheduled = true;
    requestAnimationFrame(() => {
      state.renderScheduled = false;
      if (state.data) render();
    });
  }

  function loadTarget() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      const value = JSON.parse(raw);
      if (value && value.host && value.token) return value;
    } catch (e) { /* ignore */ }
    return null;
  }

  // What the Android app saved from a QR scan: { host, token, code }, or null.
  function androidTarget() {
    try {
      if (window.Android && typeof window.Android.getTarget === "function") {
        return JSON.parse(window.Android.getTarget() || "{}") || null;
      }
    } catch (e) { /* bridge unavailable */ }
    return null;
  }

  function bridgeTarget() {
    const value = androidTarget();
    return value && value.host && value.token ? value : null;
  }

  // A pairing code handed over by a QR scan (Android) instead of the permanent key.
  function bridgePairCode() {
    const value = androidTarget();
    return value && value.host && /^\d{6}$/.test(value.code || "") ? { host: value.host, code: value.code } : null;
  }

  function saveTarget(host, token) {
    // Another PC's clock says nothing about this one's (see isStaleState).
    if (host !== state.host) state.data = null;
    state.host = host;
    state.token = token;
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ host, token })); } catch (e) { /* ignore */ }
  }

  // Shown in the PC's "Remove a paired device" list.
  function deviceName() {
    const ua = navigator.userAgent || "";
    if (window.Android) return "Android phone (app)";
    if (/iPad|Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return "iPad";
    if (/iPhone/.test(ua)) return "iPhone";
    if (/Android/.test(ua)) return "Android browser";
    if (/Windows/.test(ua)) return "Windows browser";
    return "Browser";
  }

  // The key the PC signs its network beacon with. Only a beacon signed with it is followed
  // to a new address, so another device on the network cannot pose as the PC.
  function rememberBeaconKey(key) {
    if (typeof key !== "string" || !/^[0-9A-Fa-f]{64}$/.test(key)) return;
    try { localStorage.setItem("amr.beaconKey", key); } catch (e) { /* ignore */ }
  }

  async function refreshBeaconKey() {
    try {
      const info = await api("/api/beaconkey");
      rememberBeaconKey(info && info.beaconKey);
      if (info && info.name) localStorage.setItem("amr.hostName", info.name);
    } catch (e) { /* older PC app, or offline: keep the last key */ }
  }

  async function beaconSigned(host) {
    const key = localStorage.getItem("amr.beaconKey") || "";
    if (!key || !host || typeof host.msg !== "string" || typeof host.sig !== "string") return false;
    // The signed text must name the same address we are about to use.
    const parts = host.msg.split("|");
    if (parts.length !== 4 || parts[0] !== "AMR1" || parts[2] !== String(host.ip) || parts[3] !== String(host.port)) return false;
    try {
      const enc = new TextEncoder();
      const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(host.msg)));
      const hex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
      if (hex.length !== host.sig.length) return false;
      let diff = 0;
      for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ host.sig.toLowerCase().charCodeAt(i);
      return diff === 0;
    } catch (e) {
      return false; // no WebCrypto here: never follow unchecked
    }
  }

  function normalizeHost(raw) {
    let value = String(raw || "").trim();
    value = value.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    if (!value) return "";
    if (!/:\d+$/.test(value)) value += ":8787";
    return value;
  }

  RLOG.setContext(() => ({
    panel: state.panel || "main",
    ws: state.ws ? state.ws.readyState : -1,
    track: state.data?.track?.id ? String(state.data.track.id).slice(0, 24) : "",
    playing: !!state.data?.playing,
    lyLines: document.getElementsByClassName("ly-line").length,
    lyLetters: document.getElementsByClassName("ly-ch").length,
    canvases: document.getElementsByTagName("canvas").length,
  }));

  function baseUrl() {
    return `http://${state.host}`;
  }

  function absoluteArt(url) {
    if (!url) return null;
    if (/^https?:\/\//i.test(url)) return url;
    if (url.startsWith("/")) {
      // An <img> cannot send the X-Token header, so host art carries it in the URL.
      return `${baseUrl()}${url}${url.includes("?") ? "&" : "?"}t=${encodeURIComponent(state.token || "")}`;
    }
    return url;
  }

  // The big cover asks for a full-size picture. Rows use small ones, and showing a small
  // one first made the cover look blurry and then sharpen.
  function bigArt(url) {
    if (!url) return url;
    if (url.includes("/art/played/")) return url.includes("big=1") ? url : url.replace("?", "?big=1&");
    // Apple's store pictures come in any size; Deezer's go up to 1000.
    return url.replace(/\/\d+x\d+bb\./, "/1200x1200bb.").replace(/\/(?:250x250|500x500)-/, "/1000x1000-");
  }

  async function api(path, method = "GET", body, timeoutMs = 12000) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { "X-Token": state.token };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(baseUrl() + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      if (res.status === 401) throw new Error("Not paired");
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      return await res.json();
    } catch (e) {
      if (e.name === "AbortError") throw new Error("The PC did not answer");
      throw e;
    } finally {
      clearTimeout(timeout);
    }
  }

  function send(command) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      showToast("Not connected", "error");
      return false;
    }
    state.ws.send(JSON.stringify(command));
    return true;
  }

  const toastState = { text: "", kind: "", at: 0 };

  function normalizeToast(text) {
    return String(text || "").trim().toLowerCase().replace(/[.…!]+$/g, "");
  }

  function showToast(text, kind) {
    const node = $("toast");
    const normalized = normalizeToast(text);
    const now = nowMs();
    if (normalized && normalized === toastState.text && kind === toastState.kind && now - toastState.at < 4000) {
      toastState.at = now;
      clearTimeout(node._t);
      node._t = setTimeout(() => { node.className = "toast"; }, 2800);
      return;
    }
    toastState.text = normalized;
    toastState.kind = kind;
    toastState.at = now;
    node.setAttribute("aria-live", kind === "error" ? "assertive" : "polite");
    node.textContent = text;
    node.className = `toast show ${kind === "error" ? "error" : ""}`;
    clearTimeout(node._t);
    node._t = setTimeout(() => { node.className = "toast"; }, 2800);
  }

  let connectCloseTimer = 0;
  let connectReturnFocus = null;

  function setShellInert(value) {
    // The menu stays live: discovery uses it to pick a PC from inside this sheet.
    [$("app"), $("dock"), $("panelSheet")]
      .forEach((el) => { if (el) el.inert = value; });
  }

  function showConnect(message) {
    clearTimeout(connectCloseTimer);
    connectCloseTimer = 0;
    const active = document.activeElement;
    connectReturnFocus = active && active !== document.body && !active.closest("#menu") ? active : $("play");
    const sheet = $("connectSheet");
    sheet.hidden = false;
    sheet.classList.remove("closing");
    setShellInert(true);
    $("connectError").hidden = !message;
    if (message) $("connectError").textContent = message;
    if (location.protocol.startsWith("http")) $("hostInput").value = location.host;
    else if (state.host) $("hostInput").value = state.host;
    $("discoverBtn").hidden = !(window.Android && window.Android.discover);
    requestAnimationFrame(() => {
      const target = $("hostInput").value ? $("codeInput") : $("hostInput");
      target.focus();
    });
  }

  function hideConnect() {
    const sheet = $("connectSheet");
    if (sheet.hidden) return;
    sheet.classList.add("closing");
    connectCloseTimer = setTimeout(() => {
      sheet.hidden = true;
      sheet.classList.remove("closing");
      connectCloseTimer = 0;
      setShellInert(false);
      if (connectReturnFocus && connectReturnFocus.isConnected) connectReturnFocus.focus();
    }, 230);
  }

  function shakeConnect() {
    const panel = document.querySelector("#connectSheet .sheet-panel");
    if (!panel) return;
    panel.classList.remove("shake");
    void panel.offsetWidth;
    panel.classList.add("shake");
    setTimeout(() => panel.classList.remove("shake"), 300);
  }

  function forgetTarget() {
    clearTimeout(state.connectTimer);
    state.connectTimer = 0;
    try { localStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
    try {
      if (window.Android && typeof window.Android.clearTarget === "function") window.Android.clearTarget();
    } catch (e) { /* bridge unavailable */ }
    try {
      if (state.ws) { state.ws.onclose = null; state.ws.close(); }
    } catch (e) { /* ignore */ }
    state.ws = null;
    state.wsOpen = false;
    state.data = null;
    state.host = null;
    state.token = null;
    state.pendingSeek = null;
    state.pendingPlay = null;
    state.pendingVolApp = null;
    state.pendingVolSys = null;
    state.seeking = false;
    clearTimeout(connTimer);
    connFailures = 0;
    $("connBanner").classList.remove("show");
    setTimeout(() => { $("connBanner").hidden = true; }, 220);
    state.artUrl = null;
    updateArt(null);
    applyCoverPalette(null, null);
    setMarqueeText($("title"), "Nothing playing");
    setMarqueeText($("artist"), "Enter the address shown in the tray");
    $("openMusic").hidden = true;
    $("pos").textContent = "0:00";
    $("dur").textContent = "0:00";
    SLIDERS.seek.release();
    paintSeek(0);
    renderTransport(false);
    $("nowPlayingRow").hidden = true;
    $("nowPlayingRow").innerHTML = "";
    syncLyricsNow();
    $("localQueueWrap").hidden = true;
    $("localQueue").innerHTML = "";
    showConnect("Enter the address shown in the tray");
  }

  async function pairAndConnect() {
    const host = normalizeHost($("hostInput").value);
    const code = $("codeInput").value.trim();
    if (!host) { showConnect("Enter the address shown in the tray"); shakeConnect(); return; }
    if (!/^\d{6}$/.test(code)) { showConnect("Enter the 6-digit pairing code"); shakeConnect(); return; }
    const button = $("connectBtn");
    button.disabled = true;
    button.classList.add("busy");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`http://${host}/api/pair?code=${encodeURIComponent(code)}&name=${encodeURIComponent(deviceName())}`, {
        signal: controller.signal,
        headers: { "X-Pair": "1" },
      });
      if (!res.ok) {
        throw new Error(res.status === 403 ? "Wrong pairing code"
          : res.status === 429 ? "Too many tries. Wait a minute, then get the new code from the PC."
          : res.status === 423 ? "Pairing is switched off. On the PC, right-click the remote's tray icon, then try again within 5 minutes."
          : `Pairing failed (${res.status})`);
      }
      const payload = await res.json();
      saveTarget(host, payload.token);
      rememberBeaconKey(payload.beaconKey);
      // Remembered so an automatic search can tell this PC from others on the network.
      try { if (payload.name) localStorage.setItem("amr.hostName", payload.name); } catch (e) { /* ignore */ }
      state.needsPair = false;
      $("codeInput").value = "";
      hideConnect();
      connect();
    } catch (e) {
      showConnect(e.name === "AbortError" ? "That address did not answer" : (e.message || "Could not reach that address"));
      shakeConnect();
    } finally {
      clearTimeout(timeout);
      button.disabled = false;
      button.classList.remove("busy");
    }
  }

  function isStaleState(next) {
    if (!next.sentAt || !state.data?.sentAt) return false;
    const nextAt = Date.parse(next.sentAt);
    const prevAt = Date.parse(state.data.sentAt);
    return Number.isFinite(nextAt) && Number.isFinite(prevAt) && nextAt < prevAt
      // Replies only overtake each other by moments. Further back than that, the PC's clock was
      // set back, and waiting for it to catch up would freeze the remote.
      && prevAt - nextAt < 15000;
  }

  let connTimer = 0;
  let connFailures = 0;

  function setConnection(open) {
    state.wsOpen = open;
    clearTimeout(connTimer);
    connTimer = 0;
    const banner = $("connBanner");
    if (open) {
      connFailures = 0;
      banner.classList.remove("show");
      setTimeout(() => { if (state.wsOpen) banner.hidden = true; }, 220);
      return;
    }
    connFailures++;
    if (connFailures < 3) return;
    connTimer = setTimeout(() => {
      banner.hidden = false;
      void banner.offsetWidth;
      banner.classList.add("show");
    }, 500);
  }

  function dropSocket() {
    if (state.ws) {
      try { state.ws.onclose = null; state.ws.close(); } catch (e) { /* ignore */ }
      state.ws = null;
    }
    setConnection(false);
  }

  function connect() {
    if (state.needsPair) return;
    if (!state.host || !state.token) { showConnect(); return; }
    clearTimeout(state.connectTimer);
    state.connectTimer = 0;
    if (window.Android && typeof window.Android.isWifi === "function" && !window.Android.isWifi()) {
      if (state.ws) dropSocket();
      showToast("Connect to your home Wi-Fi or VPN", "error");
      // Moving from mobile data to Wi-Fi fires no "online" event, so keep checking.
      state.connectTimer = setTimeout(connect, 4000);
      return;
    }
    if (window.Android && typeof window.Android.setTarget === "function") {
      try { window.Android.setTarget(state.host, state.token); } catch (e) { /* bridge unavailable */ }
    }
    if (state.ws) {
      try { state.ws.onclose = null; state.ws.close(); } catch (e) { /* ignore */ }
    }
    const url = `ws://${state.host}/ws?t=${encodeURIComponent(state.token)}`;
    let ws;
    try { ws = new WebSocket(url); } catch (e) { showConnect("Bad address"); return; }
    state.ws = ws;

    ws.onopen = () => {
      if (state.ws !== ws) return;
      RLOG.add("ws", `open (after ${state.reconnect} retries)`);
      state.reconnect = 0;
      state.lastWsAt = nowMs();
      state.lastWsWall = Date.now();
      setConnection(true);
      if (state.data) scheduleRender();
      void refreshBeaconKey();
    };

    ws.onmessage = (event) => {
      if (state.ws !== ws) return;
      state.lastWsAt = nowMs();
      state.lastWsWall = Date.now();
      let payload;
      try { payload = JSON.parse(event.data); } catch (e) { return; }
      if (payload.type === MSG.STATE) {
        const next = payload.state;
        if (!next) return;
        if (isStaleState(next)) return;
        const previousTrack = state.data?.track?.id;
        state.data = next;
        state.receivedAt = nowMs();
        state.lastStateAt = state.receivedAt;
        syncLockScreen(next);
        if (!GLASS.interacting && !GLASS.scrolling) scheduleRender();

        const trackChanged = !!previousTrack && previousTrack !== next.track?.id;
        if (trackChanged) {
          // A jump from the list passes everything above it; a skip only passes the top rows.
          state.appleQueue = withoutPlayed(state.appleQueue, state.skipTarget ? Infinity : 3);
          if (state.panel === "queue") renderAppleQueue(state.appleQueue, next);
        }
        if (state.skipTarget) {
          if (sameSong(next.track, state.skipTarget)) {
            state.skipTarget = null;
            scheduleQueueSync(350);
          } else if (nowMs() - state.skipTarget.at > 4500) {
            state.skipTarget = null;
            scheduleQueueSync(250);
          }
        } else if (trackChanged) {
          // Songs finishing and skips both land here, even with the panel shut.
          scheduleQueueSync(900);
        }
      } else if (payload.type === MSG.NOTICE) {
        showToast(payload.message, payload.kind === "error" ? "error" : undefined);
        if (state.queueRemovals.length && /remove/i.test(payload.message || "")) {
          // Failed deletes come back; finished ones just get a fresh read.
          if (payload.kind === "error") state.queueRemovals.shift();
          scheduleQueueSync(300);
        }
        if (/^(Added to queue|Playing next):/.test(payload.message || "")) scheduleQueueSync(400);
      } else if (payload.type === MSG.LYRICS_CHANGED) {
        // Apple Music just saved a lyric file on the PC; it may be this song's.
        if (state.panel === "lyrics") LYR.poke?.();
      } else if (payload.type === MSG.QUEUE_CHANGED) {
        // Something was queued (or reshuffled) on the PC; read it now, even mid-typing.
        state.queueDirty = true;
        if (state.queueLoading) scheduleQueueSync(500);
        else if (state.panel === "queue") void fetchAppleQueue(true, true);
      }
    };

    ws.onclose = (ev) => {
      if (state.ws !== ws) return;
      RLOG.add("ws", `closed code=${ev && ev.code} clean=${ev && ev.wasClean} retry#${state.reconnect + 1}`);
      setConnection(false);
      if (state.data) scheduleRender();
      state.reconnect = Math.min(10, state.reconnect + 1);
      state.connectTimer = setTimeout(() => {
        state.connectTimer = 0;
        connect();
      }, 800 * state.reconnect);
      // The router can hand the PC a new address. After a few failed tries, the
      // Android app listens for the PC's beacon and follows it to the new address.
      if (state.reconnect === 3 || state.reconnect === 10) autoRediscover();
      // A browser hides the 401 behind a generic close, so ask over HTTP why it keeps failing.
      if (state.reconnect === 2) {
        api("/api/state").catch((e) => {
          if (e.message !== "Not paired") return;
          state.needsPair = true;
          clearTimeout(state.connectTimer);
          state.connectTimer = 0;
          showConnect("This PC no longer knows your phone. Enter the code from the tray.");
        });
      }
    };

    ws.onerror = () => { /* onclose handles it */ };
  }

  // ==========================================================================
  // Lock screen player (iPad / iPhone / desktop browsers)
  // Safari only shows Now Playing for a page that is playing audio, so this plays a
  // silent loop while the PC plays and mirrors its song, art and buttons. Opt-in,
  // because it takes the device's audio session (other audio apps pause).
  // Not offered inside the Android app (window.Android).
  // ==========================================================================
  const LOCK = { audio: null, key: "", armed: false };
  const lockSupported = () => !window.Android && "mediaSession" in navigator;
  const lockEnabled = () => {
    try { return localStorage.getItem("amr.lockscreen") === "1"; } catch (e) { return false; }
  };

  function silentWavUrl() {
    // One second of 8 kHz, 8-bit mono silence (value 128 is the midpoint).
    const rate = 8000;
    const bytes = new Uint8Array(44 + rate);
    const view = new DataView(bytes.buffer);
    const text = (at, s) => { for (let i = 0; i < s.length; i++) bytes[at + i] = s.charCodeAt(i); };
    text(0, "RIFF"); view.setUint32(4, 36 + rate, true); text(8, "WAVE");
    text(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true);
    text(36, "data"); view.setUint32(40, rate, true);
    bytes.fill(128, 44);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return `data:audio/wav;base64,${btoa(binary)}`;
  }

  function lockCommand(cmd) {
    // Over HTTP: while locked, the page's socket is often asleep.
    api("/api/command", "POST", { cmd }).catch(() => send({ cmd }));
  }

  function setupLockScreen() {
    if (!lockSupported() || LOCK.audio) return;
    const audio = new Audio(silentWavUrl());
    audio.loop = true;
    audio.setAttribute("playsinline", "");
    LOCK.audio = audio;
    const ms = navigator.mediaSession;
    const handle = (action, fn) => { try { ms.setActionHandler(action, fn); } catch (e) { /* unsupported */ } };
    handle("play", () => {
      audio.play().then(() => { ms.playbackState = "playing"; }).catch((e) => console.warn("lock screen audio play failed", e));
      lockCommand(CMD.PLAY);
    });
    handle("pause", () => { audio.pause(); ms.playbackState = "paused"; lockCommand(CMD.PAUSE); });
    handle("nexttrack", () => lockCommand(CMD.NEXT));
    handle("previoustrack", () => lockCommand(CMD.PREV));
    // Without these, iOS shows 10-second skip buttons instead of next/previous.
    handle("seekbackward", null);
    handle("seekforward", null);
  }

  function startLockScreen() {
    if (!lockSupported() || !lockEnabled()) return;
    setupLockScreen();
    LOCK.armed = true;
    syncLockScreen(state.data);
  }

  function stopLockScreen() {
    LOCK.armed = false;
    if (LOCK.audio) LOCK.audio.pause();
    try { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = "none"; } catch (e) { /* ignore */ }
    LOCK.key = "";
  }

  function syncLockScreen(data) {
    if (!LOCK.armed || !LOCK.audio || !data) return;
    const ms = navigator.mediaSession;
    const track = data.track || {};
    const key = `${track.title}|${track.artist}|${track.art}`;
    if (key !== LOCK.key && track.title) {
      LOCK.key = key;
      let art = track.art || "";
      // The system fetches artwork without our headers, so a PC-served cover carries the token.
      art = absoluteArt(art) || "";
      try {
        ms.metadata = new MediaMetadata({
          title: track.title,
          artist: track.artist || "",
          album: track.album || "",
          artwork: art ? [{ src: art, sizes: "600x600", type: "image/jpeg" }] : [],
        });
      } catch (e) { /* ignore */ }
    }
    const playing = !!data.playing;
    if (playing && LOCK.audio.paused) LOCK.audio.play().catch((e) => console.warn("lock screen audio play failed", e));
    if (!playing && !LOCK.audio.paused) LOCK.audio.pause();
    ms.playbackState = playing ? "playing" : "paused";
    const duration = Number(data.duration) || Number(track.duration) || 0;
    if (duration > 0 && typeof ms.setPositionState === "function") {
      try { ms.setPositionState({ duration, position: Math.min(duration, Math.max(0, Number(data.position) || 0)), playbackRate: playbackRate(data) }); } catch (e) { /* ignore */ }
    }
  }

  // Audio may only start from a tap, so after a reload the first touch re-arms it.
  document.addEventListener("pointerdown", () => {
    if (lockEnabled() && !LOCK.armed) startLockScreen();
  }, { passive: true });

  function autoRediscover() {
    if (!window.Android || typeof window.Android.discover !== "function") return;
    if (state.autoDiscovering || state.needsPair) return;
    state.autoDiscovering = true;
    try { window.Android.discover(); } catch (e) { state.autoDiscovering = false; }
  }

  // Called with the beacons heard during an automatic search. Same port and token,
  // so only the address changes; the pairing carries over. Only a beacon signed with this
  // PC's beacon key counts: the key is sent to the new address, so it must really be the PC.
  async function followMovedHost(hosts) {
    state.autoDiscovering = false;
    if (state.wsOpen || !hosts.length) return;
    const signed = [];
    for (const h of hosts) if (await beaconSigned(h)) signed.push(h);
    if (!signed.length) {
      RLOG.add("ws", `rediscover: ${hosts.length} beacon(s), none signed by this PC`);
      return;
    }
    const known = (localStorage.getItem("amr.hostName") || "").toLowerCase();
    const match = signed.find((h) => known && String(h.name).toLowerCase() === known) || signed[0];
    if (state.wsOpen) return;
    const next = `${match.ip}:${match.port}`;
    if (next === state.host) return;
    saveTarget(next, state.token);
    showToast(`Found your PC at its new address (${match.ip})`);
    clearTimeout(state.connectTimer);
    state.connectTimer = 0;
    state.reconnect = 0;
    connect();
  }

  window.addEventListener("online", () => {
    if (state.host && state.token && !state.wsOpen) connect();
  });
  // The page clock (performance.now) can stop while the iPad sleeps, so anything that
  // asks "how long was I away" uses the wall clock instead. Without this, reopening the
  // app mid-song left the lyrics where they were when the screen went off, and an old
  // dead connection could pass for a live one.
  const AWAY = { wall: 0, perf: 0 };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      AWAY.wall = Date.now();
      AWAY.perf = nowMs();
      return;
    }
    if (AWAY.wall) {
      const missed = (Date.now() - AWAY.wall - (nowMs() - AWAY.perf)) / 1000;
      AWAY.wall = 0;
      if (missed > 0.05) catchUpClocks(missed);
    }
    if (!state.host || !state.token) return;
    if (!state.wsOpen) {
      connect();
      return;
    }
    if (Date.now() - (state.lastWsWall || 0) > 8000) {
      dropSocket();
      connect();
      return;
    }
    void refreshState();
  });

  // Moves the playing clocks on by time the page clock did not count.
  function catchUpClocks(seconds) {
    if (state.clock?.playing) state.clock.base += seconds;
    const c = LYR.clock;
    if (c.valid && c.playing) {
      c.offset += seconds;
      c.target += seconds;
      c.samples = c.samples.map(sample => sample + seconds);
    }
  }

  function fmt(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
    const total = Math.round(seconds);
    const m = Math.floor(total / 60);
    const s = String(total % 60).padStart(2, "0");
    return `${m}:${s}`;
  }

  // One slider for seek and volume. The head tracks the finger and the tail chases
  // it on a tight spring, so the thumb itself smears into a comet.
  const SLIDERS = {};
  const COMET_MAX = 46;

  class CometSlider {
    constructor(root, { lens = false, inPlayer = false } = {}) {
      this.root = root;
      this.inPlayer = inPlayer;
      this.canvas = root.querySelector(".thumb-glass");
      this.surface = lens && this.canvas ? new GlassSurface(this.canvas, 2) : null;
      this.lensShape = null;
      this.input = root.querySelector("input");
      this.rail = root.querySelector(".rail");
      this.fill = root.querySelector(".fill");
      this.thumb = root.querySelector(".thumb");
      this.w = 0;
      this.base = 20;
      this.f = 0;
      this.pressed = false;
      const paint = () => this.paint();
      this.tail = new Spring(0, SPRINGS.tail, paint, null, 0.04);
      this.swell = new Spring(0, SPRINGS.press, paint);
      this.jelly = new Spring(1, SPRINGS.jelly, paint);
      this.input.addEventListener("pointerdown", (event) => { this.press(); this.lastX = event.clientX; });
      // Finger speed along the bar (px/s, smoothed over ~28 ms), read from the finger itself:
      // the slider's value stops moving at the end, which hid the speed of a slam.
      this.input.addEventListener("pointermove", (event) => {
        if (!this.pressed) return;
        const t = performance.now();
        const dt = Math.max(1, t - this.movedAt);
        const v = Math.abs(event.clientX - this.lastX) * 1000 / dt;
        this.speed += (v - this.speed) * (1 - Math.exp(-dt / 28));
        this.lastX = event.clientX;
        this.movedAt = t;
      }, { passive: true });
      for (const type of ["pointerup", "pointercancel"]) this.input.addEventListener(type, () => this.release());
      this.input.addEventListener("input", () => this.follow(this.input.value / this.input.max));
    }

    measure() {
      this.w = this.root.clientWidth;
      this.base = this.thumb.offsetHeight || 20;
      this.surface?.resize();
      this.settle();
    }

    get head() {
      return this.f * Math.max(0, this.w - this.base) + this.base / 2;
    }

    settle() {
      this.tail.jump(this.head);
      this.paint();
    }

    press() {
      if (this.input.disabled) return;
      this.pressed = true;
      this.speed = 0;
      this.movedAt = performance.now();
      this.swell.to(1, undefined, SPRINGS.press);
      haptic("tap");
    }

    release() {
      if (!this.pressed) return;
      this.pressed = false;
      // No bounce on the way out: oscillating around zero would strobe the lens.
      this.swell.to(0, undefined, SPRINGS.dismiss);
      this.tail.to(this.head);
      // Letting go hands the shape back to a small thumb that lands with a wobble.
      this.jelly.value = 1.42;
      this.jelly.to(1, -3, SPRINGS.jelly);
    }

    follow(fraction) {
      const f = clamp(fraction, 0, 1);
      // One thud when the finger drags the value onto either end, not while it sits there.
      // An ordinary drag gets the normal thud; only a faster-than-usual slam adds weight.
      if (this.pressed && (f === 0 || f === 1) && f !== this.f) {
        const extra = clamp((this.speed - 500) / 1300, 0, 1);
        haptic("edge", extra);
        RLOG.add("haptic", `edge hit at ${Math.round(this.speed)} px/s, extra ${extra.toFixed(2)}`);
      }
      this.f = f;
      if (!this.w) this.measure();
      this.tail.to(this.head);
      this.paint();
    }

    // Values from the host. A finger on the slider always wins.
    set(fraction) {
      if (this.pressed) return;
      const f = clamp(fraction, 0, 1);
      if (f === this.f && this.w) return;
      // A playing song moves the bar about 0.03 px a frame. Drawing that 60 times a second
      // is wasted work; steps under 0.2 px cannot be seen.
      if (this.w && f > 0 && f < 1 &&
          Math.abs(f - this.f) * Math.max(0, this.w - this.base) < 0.2) return;
      this.f = f;
      if (!this.w) this.measure();
      else if (Math.abs(this.tail.target - this.head) < 40 || reducedMotion) this.settle();
      else this.follow(f);
    }

    paint() {
      if (!this.w) return;
      const head = this.head;
      const lag = head - this.tail.value;
      const comet = clamp(lag, -COMET_MAX, COMET_MAX);
      const swell = this.swell.value;
      const width = this.base + Math.abs(comet);
      const left = head - this.base / 2 - Math.max(0, comet);
      const squash = 1 + swell * 0.16 - Math.min(0.2, Math.abs(comet) / 200);
      this.fill.style.transform = `scaleX(${(head / this.w).toFixed(5)})`;
      const swellText = (1 + swell * 0.85).toFixed(3);
      if (swellText !== this.swellText) { this.swellText = swellText; this.rail.style.setProperty("--swell", swellText); }
      const widthText = `${width.toFixed(1)}px`;
      if (widthText !== this.widthText) { this.widthText = widthText; this.thumb.style.width = widthText; }
      const jelly = this.jelly.value;
      const stretchX = (1 + swell * 0.06) * (2 - 1 / jelly);
      this.thumb.style.transform = `translate3d(${left.toFixed(2)}px, 0, 0) scale(${stretchX.toFixed(3)}, ${(squash / (2 - 1 / jelly) * jelly).toFixed(3)})`;
      const blur = motionBlur(this.tail.velocity, 2400, 1.8);
      this.thumb.style.filter = blur > 0 ? `blur(${blur}px)` : "";

      if (this.surface) this.paintLens(left, width, swell);
    }

    // While dragged, the seek thumb turns into a small clear lens over the rail.
    paintLens(left, width, swell) {
      const amount = clamp(swell, 0, 1);
      const canvas = this.canvas;
      const active = amount > 0.01 && this.surface.ok;
      canvas.style.opacity = active ? amount.toFixed(3) : "0";
      this.thumb.style.opacity = active ? (1 - amount).toFixed(3) : "1";
      if (!active) {
        if (this.lensShape) { this.lensShape = null; GLASS.dirty = true; AMBIENT.lastUpload = -1e9; }
        return;
      }
      const opening = !this.lensShape;
      const rect = this.root.getBoundingClientRect();
      const h = this.base + amount * 8;
      const w = width + amount * 18;
      this.surface.originX = rect.left + canvas.offsetLeft;
      this.surface.originY = rect.top + canvas.offsetTop;
      this.lensShape = { x: rect.left + left + width / 2 - w / 2, y: rect.top + rect.height / 2 - h / 2, w, h, r: h / 2 };
      GLASS.dirty = true;
      if (opening) uploadBackdrop(nowMs(), true);
      Motion.wake();
    }
  }

  function paintSeek(fraction) {
    const f = clamp(fraction, 0, 1);
    state.lastSeekF = f;
    SLIDERS.seek?.set(f);
  }

  function effectivePlaying(s) {
    const pending = state.pendingPlay;
    if (pending) {
      // Apple Music can report the old state again right after confirming the new one,
      // so even a match has to hold for a moment before the host is trusted again.
      const age = nowMs() - pending.at;
      if (age < 1200 || (s.playing !== pending.playing && age < 5000)) return pending.playing;
      state.pendingPlay = null;
    }
    return !!s.playing;
  }

  function playbackRate(s) {
    const rate = Number(s?.playbackRate);
    return Number.isFinite(rate) && rate > 0 && rate <= 4 ? rate : 1;
  }

  function pendingSeekPosition(p, now, playing, rate) {
    const at = p.predictAt ?? p.at;
    const previousRate = p.predictRate ?? rate;
    const wasPlaying = p.predictPlaying ?? playing;
    p.predictPos = (p.predictPos ?? p.target) + (wasPlaying ? Math.max(0, now - at) / 1000 * previousRate : 0);
    p.predictAt = now;
    p.predictRate = rate;
    p.predictPlaying = playing;
    return p.predictPos;
  }

  // ==========================================================================
  // Cover art + palette
  // ==========================================================================
  function paletteFromImage(img) {
    try {
      const pal = kmeansPalette(sampleCoverPixels(img, 48), 5);
      if (!pal) return null;
      return {
        colors: pal.colors.map(([r, g, b]) => fieldCss(r, g, b)),
        weights: pal.weights,
        accent: accentCss(pal.colors, pal.weights),
      };
    } catch (e) {
      return null;
    }
  }

  function paletteFromArt(url) {
    return new Promise((resolve) => {
      const img = new Image();
      // Reading pixels needs CORS even for covers that come from Apple's CDN.
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(paletteFromImage(img));
      img.onerror = () => resolve(null);
      img.src = url;
    });
  }

  // Palettes worked out successfully, by cover address.
  const paletteKnown = new Map();
  function rememberPalette(url, pal) {
    paletteKnown.set(url, pal);
    if (paletteKnown.size > 64) paletteKnown.delete(paletteKnown.keys().next().value);
  }

  // The cover on screen has loaded: take its colours from that very picture. The separate
  // download in applyCoverPalette can miss (the PC's live cover address stops answering once
  // Windows updates the cover a moment into a song), and a miss would put the default
  // dark red and brown behind a green cover.
  // Work out (once) and remember the palette of an image that has already loaded.
  function knownPaletteOf(url, img) {
    let pal = paletteKnown.get(url);
    if (pal) return pal;
    pal = paletteFromImage(img);
    if (!pal) return null;
    rememberPalette(url, pal);
    paletteCache.set(url, Promise.resolve(pal));
    return pal;
  }

  function showPaletteOf(url, pal, duration) {
    if (state.paletteFor === url && AMBIENT.palette.shownFor !== url) setPalette(pal, duration, url);
  }

  function paletteFromShownCover(url, img) {
    const pal = knownPaletteOf(url, img);
    if (pal) showPaletteOf(url, pal);
  }

  function applyCoverPalette(url, track) {
    if (!url) {
      // A track whose art is still on its way must not claim the palette, or the
      // real cover is ignored when it lands and the default red sticks.
      if (!track) { state.paletteFor = null; setPalette(null); }
      return;
    }
    if (state.paletteFor === url) return;
    state.paletteFor = url;
    // Seen before (going back a song, a failed skip putting the old cover back): show it now,
    // without waiting on the cached download (which would skip it as already known).
    const known = paletteKnown.get(url);
    if (known) { showPaletteOf(url, known); return; }
    let promise = paletteCache.get(url);
    if (!promise) {
      promise = paletteFromArt(url);
      paletteCache.set(url, promise);
      if (paletteCache.size > 48) paletteCache.delete(paletteCache.keys().next().value);
    }
    promise.then((pal) => {
      if (!pal) {
        // Keep the colours already showing; the cover on screen supplies them once it loads.
        if (paletteCache.get(url) === promise) paletteCache.delete(url);
        return;
      }
      if (!paletteKnown.has(url)) rememberPalette(url, pal);
      showPaletteOf(url, paletteKnown.get(url));
    });
  }

  // The cover grows while playing, shrinks on pause, and can be thrown sideways to skip.
  const COVER = {
    history: [],
    shown: null,
    scale: null,
    x: null,
    width: 0,
    skip: null,
    token: 0,
    dir: 0,
    dirAt: 0,
  };

  function coverWidth() {
    if (!COVER.width) COVER.width = $("stage").clientWidth || innerWidth;
    return COVER.width;
  }

  function paintCover() {
    const x = COVER.x.value;
    const travel = x && !reducedMotion ? clamp(x / coverWidth(), -1, 1) : 0;
    const scale = COVER.scale.value * (1 - 0.045 * Math.abs(travel));
    $("artWrap").style.transform = `translate3d(${x.toFixed(1)}px, 0, 0) rotate(${(travel * 6).toFixed(2)}deg) scale(${scale.toFixed(4)})`;
    MB.touch($("artWrap"));
    // iPad: a dragged cover would sit on top of the lyrics beside it. Fade it as it
    // travels instead (a blur on a moving cover is the kind of GPU load that crashed the iPad page).
    const fade = PAD.on && travel ? 1 - clamp((Math.abs(travel) - 0.12) / 0.5, 0, 1) : 1;
    $("artWrap").style.opacity = fade < 1 ? fade.toFixed(3) : "";
    COVER.rot = travel * 6 * Math.PI / 180;
    COVER.alpha = fade;
    paintPeek(x, travel);
    paintCoverPeek(x);
    // The glass nav bar bends a copy of the scene. A cover following a finger is not a
    // running spring and the ambient loop pauses during drags, so nothing refreshed that
    // copy and the glass ignored the cover sliding under it.
    if (x || COVER.wasOff) {
      uploadBackdrop(nowMs(), !x, true);
      if (GLASS.dirty) Motion.wake();
    }
    COVER.wasOff = !!x;
  }

  // One cover width plus a gap: how far apart the covers sit in the swipe row.
  // The gap grows with the cover (28 px looked cramped on the iPad: the tilt closes the top corners).
  function coverStep() {
    const w = $("artWrap").offsetWidth || coverWidth();
    return w + Math.max(40, w * 0.16);
  }

  // The cover a drag would bring in sits beside the current one and follows the finger,
  // so it slides into view while dragging (it used to appear only after letting go).
  function paintCoverPeek(x) {
    let peek = COVER.peekEl;
    const dir = x < 0 ? 1 : x > 0 ? -1 : 0;
    const skip = COVER.skip;
    let url = null;
    const hold = COVER.peekHold;
    if (hold) {
      // Right after a slide: sits exactly over the main cover until its picture is drawn,
      // so the hand-over never shows a blank frame.
      url = hold.url;
    } else if (dir && !reducedMotion) {
      // While a skip flies, the peek is the cover it is heading for.
      if (skip) url = skip.carousel && skip.dir === dir ? skip.guess : null;
      else if (COVER.dragging || COVER.peeking) url = readyNeighbourArt(dir);
    }
    if (!url) { if (peek && !peek.hidden) peek.hidden = true; return; }
    if (!peek) {
      peek = COVER.peekEl = document.createElement("div");
      peek.className = "art art-peek";
      peek.setAttribute("aria-hidden", "true");
      const img = document.createElement("img");
      img.alt = "";
      img.decoding = "async";
      img.crossOrigin = "anonymous";
      peek.appendChild(img);
      $("artWrap").after(peek);
    }
    const img = peek.firstChild;
    if (img.getAttribute("src") !== url) img.src = url;
    peek.hidden = false;
    const px = hold ? x : x + dir * coverStep();
    const t = clamp(px / coverWidth(), -1, 1);
    const scale = COVER.scale.value * (1 - 0.045 * Math.abs(t));
    peek.style.transform = `translate3d(${px.toFixed(1)}px, 0, 0) rotate(${(t * 6).toFixed(2)}deg) scale(${scale.toFixed(4)})`;
    // iPad side by side: fades in as the current cover fades out, so it never sits on the lyrics.
    const peekFade = PAD.on ? 1 - clamp((Math.abs(t) - 0.12) / 0.5, 0, 1) : 1;
    peek.style.opacity = PAD.on ? peekFade.toFixed(3) : "";
    COVER.peekRot = t * 6 * Math.PI / 180;
    COVER.peekAlpha = peekFade;
    MB.touch(peek);
  }

  // Covers of the songs either side in Up Next, loaded ahead so a swipe can bring in the
  // right picture at once (the PC's own cover for the new song can take a second or more).
  function neighbourTrack(dir) {
    // Right after a swipe the PC can still report the old song while the guessed cover
    // shows; neighbours are counted from the song on screen, or a quick second swipe
    // brought back the same cover (and colours).
    // A skip still on its way counts from the song it is heading for (null: unknown, no guess).
    const current = COVER.skip ? COVER.skip.track : COVER.guess?.track || state.data?.track;
    if (!current) return null;
    const queue = state.appleQueue || [];
    // The song we just went back from is next, whatever else the list holds (the playing
    // song can also appear further down, which counted from the wrong place).
    if (dir > 0 && queue[0]?.returned && !sameSong(current, queue[0].track)) return queue[0].track;
    const at = queue.findIndex((item) => sameSong(current, item.track));
    const item = at >= 0 ? queue[at + dir] : dir > 0 ? queue[0] : null;
    if (item?.track || dir > 0) return item?.track || null;
    // Where Previous really went from this song before (learned from the PC).
    const learned = COVER.prevOf?.get(current.id || "");
    if (learned) {
      const url = COVER.coverMem?.get(learned.id || "");
      return url ? { ...learned, art: url, _shown: url } : learned;
    }
    // Up Next only lists songs still to come, so Previous used to have no cover ready and
    // waited for the PC's (slow). Songs this remote showed are remembered with their cover.
    const h = COVER.history;
    const i = h.findLastIndex((e) => sameSong(current, e.track));
    const back = i >= 0 ? h[i - 1] : h[h.length - 1];
    return back && !sameSong(current, back.track) ? back.track : null;
  }

  // Where Previous lands: Apple Music restarts the song once it has played a few seconds
  // (assumed 3 s, as on its other apps; not measured on Windows).
  function songPosition() {
    const c = state.clock;
    if (!c) return 0;
    return c.base + (c.playing ? ((nowMs() - c.at) / 1000) * (c.rate || 1) : 0);
  }

  // Called when the PC's song changes: remember the song we left and the cover it had,
  // or drop it from the list when we went back to it.
  function noteCoverHistory(fromTrack, toTrack) {
    const h = COVER.history;
    if (toTrack && h.length && sameSong(toTrack, h[h.length - 1].track)) { h.pop(); return; }
    const shown = COVER.shown;
    if (!fromTrack || !shown || shown.id !== (fromTrack.id || "")) return;
    // Only a move forward makes the old song "the one before". After Previous the song
    // we left is still to come, and remembering it would show its cover on the next Previous.
    if (COVER.dir < 0 && nowMs() - COVER.dirAt < 6000) return;
    // The PC's live cover address stops working once the song changes, so for those the
    // remote's own copy (kept while it was on screen) is used.
    const url = shown.url.includes("/art/live") ? shown.blob : shown.url;
    if (!url) return;
    h.push({ track: { ...fromTrack, art: url, _shown: url }, blob: shown.blob });
    if (h.length > 30) { const old = h.shift(); if (old.blob) URL.revokeObjectURL(old.blob); }
  }

  // Covers this remote showed, by song, so a song we come back to (either way) has its
  // picture at once. The PC's live cover address dies with the song, so those use the
  // remote's own copy.
  function rememberCover(track) {
    const shown = COVER.shown;
    if (!track || !shown || shown.id !== (track.id || "")) return COVER.coverMem?.get(track?.id || "") || null;
    const url = shown.url.includes("/art/live") ? shown.blob : shown.url;
    if (!url) return null;
    const mem = (COVER.coverMem ||= new Map());
    mem.delete(track.id);
    mem.set(track.id, url);
    if (mem.size > 60) {
      const [oldId, oldUrl] = mem.entries().next().value;
      mem.delete(oldId);
      if (oldUrl.startsWith("blob:") && !COVER.history.some((e) => e.blob === oldUrl) && COVER.shown?.blob !== oldUrl) URL.revokeObjectURL(oldUrl);
    }
    return url;
  }

  function coverRemembered(blob) {
    return !!blob && !!COVER.coverMem && [...COVER.coverMem.values()].includes(blob);
  }

  // Learns from where the PC really went. Apple Music's Previous follows its own play order,
  // not the songs heard, so the song it went back to is remembered as that song's
  // "previous"; a move forward makes the old song the new one's "previous".
  // Going back also puts the song we left back at the top of Up Next (Apple Music does the
  // same in its own list), so Next brings its cover in at once.
  function learnSkip(from, to) {
    if (!from || !to || sameSong(from, to)) return;
    const pressed = nowMs() - (COVER.dirAt || 0) < 4000;
    // The k-th song change of a run of presses belongs to the k-th press; a press taken for
    // a restart (Previous late in a song, an unmeasured guess) that changed the song anyway
    // falls back to the last press's way. With no press the song simply ended: forward.
    const dir = pressed ? COVER.pressDirs?.[COVER.changes - 1] || COVER.dir || 0 : 1;
    if (!dir) return;
    const fromUrl = rememberCover(from);
    const links = (COVER.prevOf ||= new Map());
    if (dir < 0) links.set(from.id || "", { ...to });
    else links.set(to.id || "", { ...from });
    if (links.size > 200) links.delete(links.keys().next().value);
    RLOG.add("cover", `learned: previous of "${dir < 0 ? from.title : to.title}" is "${dir < 0 ? to.title : from.title}"`);
    if (dir < 0) returnToQueue(from, fromUrl);
  }

  function returnToQueue(track, url) {
    const queue = state.appleQueue || [];
    if (sameSong(queue[0]?.track, track)) return;
    const art = url || track.art || null;
    queue.unshift({ track: { ...track, art, _shown: url || undefined }, returned: true });
    state.appleQueue = queue;
    if (state.panel === "queue" && state.data) renderAppleQueue(state.appleQueue, state.data);
    else state.queueDirty = true;
  }

  function neighbourArt(dir) {
    const track = neighbourTrack(dir);
    if (!track) return null;
    if (track._shown) return track._shown;
    return bigArt(absoluteArt(track.art) || absoluteArt(artCache.get(`${track.title || ""}|${track.artist || ""}`.toLowerCase()))) || null;
  }

  function preloadNeighbourArt() {
    COVER.ahead ||= {};
    for (const dir of [1, -1]) {
      // Look up Up Next covers here too, not only when the Up Next tab opens, so a swipe on
      // the Playing tab has a next cover and colours.
      const track = neighbourTrack(dir);
      if (track?.title && !track.art && !artCache.get(`${track.title}|${track.artist || ""}`.toLowerCase())) {
        void lookupQueueArt(track).then((art) => { if (art) preloadNeighbourArt(); });
        continue;
      }
      const url = neighbourArt(dir);
      if (!url || COVER.ahead[dir]?.url === url) continue;
      const img = new Image();
      img.crossOrigin = "anonymous";
      // Work its colours out now, so a drag never stalls on it.
      // Unpacked now too, so showing it mid-swipe costs nothing.
      img.onload = () => {
        const read = () => knownPaletteOf(url, img);
        if (img.decode) img.decode().then(read, read);
        else read();
      };
      img.src = url;
      COVER.ahead[dir] = { url, img };
    }
  }

  function readyNeighbourArt(dir) {
    const ahead = COVER.ahead?.[dir];
    return ahead && ahead.url === neighbourArt(dir) && ahead.img.complete && ahead.img.naturalWidth > 0 ? ahead.url : null;
  }

  // Colours of the song a drag in this direction would bring in (null if its cover is not loaded).
  function neighbourPalette(dir) {
    const url = readyNeighbourArt(dir);
    const pal = url && knownPaletteOf(url, COVER.ahead[dir].img);
    return pal ? { url, pal } : null;
  }

  // While the cover is held or springing back, blend the background toward the colours of
  // the song it is heading for, as far as it has travelled.
  function paintPeek(x, travel) {
    if (!COVER.peeking) return;
    if (!x && !COVER.dragging) {
      COVER.peeking = false;
      if (AMBIENT.peek) { AMBIENT.peek = null; invalidateAmbient(); }
      return;
    }
    const dir = x < 0 ? 1 : -1;
    // Let go: the colours only ever head back. The spring's overshoot past the centre
    // must not tint toward the song on the other side.
    if (!COVER.dragging && AMBIENT.peek?.dir !== dir) {
      if (AMBIENT.peek) { AMBIENT.peek = null; invalidateAmbient(); }
      return;
    }
    if (!AMBIENT.peek || AMBIENT.peek.dir !== dir) {
      const next = neighbourPalette(dir);
      AMBIENT.peek = next ? { dir, url: next.url, pal: next.pal, ...paletteTriplets(next.pal), mix: 0 } : null;
    }
    if (!AMBIENT.peek) return;
    // Full colours a little past the point where letting go skips (24% of the width).
    const curve = (v) => { const t = clamp(Math.abs(v) / 0.5, 0, 1); return t * (2 - t); };
    // A cover caught while still flying in starts off centre, and that offset is not a drag
    // toward the next song (catching it made the colours jump).
    // Colours only move once it goes further out than where it was caught.
    const base = COVER.peekFrom || 0;
    let mix = curve(travel);
    if (base && Math.sign(base) === Math.sign(travel)) {
      const b = curve(base);
      mix = Math.abs(travel) <= Math.abs(base) ? 0 : (mix - b) / Math.max(1e-6, 1 - b);
    }
    AMBIENT.peek.mix = COVER.dragging ? mix : Math.min(mix, AMBIENT.peek.mix);
  }

  function initCover() {
    COVER.scale = new Spring(1, SPRINGS.pop, paintCover);
    COVER.x = new Spring(0, SPRINGS.pop, paintCover, null, 0.05);
    paintCover();

    const stage = $("stage");
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let origin = 0;
    let lastX = 0;
    let lastT = 0;
    let velocity = 0;
    let dragging = false;
    let pastBite = false;

    // A second finger means a system gesture (iPadOS four-finger swipes) or a pinch, not a skip.
    const touches = new Set();
    const abort = () => {
      pointerId = null;
      pastBite = false;
      if (!dragging) return;
      dragging = false;
      COVER.dragging = false;
      COVER.x.to(0, 0, SPRINGS.pop);
    };
    window.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "touch") return;
      touches.add(event.pointerId);
      if (touches.size > 1) abort();
    }, { capture: true, passive: true });
    for (const type of ["pointerup", "pointercancel"]) {
      window.addEventListener(type, (event) => { touches.delete(event.pointerId); }, { passive: true });
    }

    stage.addEventListener("pointerdown", (event) => {
      if (pointerId !== null || COVER.skip || !state.data?.track || touches.size > 1) return;
      pointerId = event.pointerId;
      startX = lastX = event.clientX;
      startY = event.clientY;
      lastT = performance.now();
      velocity = 0;
      dragging = false;
    });

    stage.addEventListener("pointermove", (event) => {
      if (event.pointerId !== pointerId) return;
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      if (!dragging) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (Math.abs(dy) > Math.abs(dx)) { pointerId = null; return; }
        dragging = true;
        COVER.dragging = true;
        origin = COVER.x.value;
        // Caught while springing back from an earlier drag: keep that drag's reference point
        // so the colours carry on from where they are. Otherwise measure from where it was caught.
        if (!COVER.peeking) {
          COVER.peekFrom = !reducedMotion ? clamp(origin / coverWidth(), -1, 1) : 0;
          AMBIENT.peek = null;
        }
        COVER.peeking = true;
        try { stage.setPointerCapture(pointerId); } catch (e) { /* ignore */ }
      }
      const t = performance.now();
      const dt = Math.max(1, t - lastT);
      velocity += ((event.clientX - lastX) * 1000 / dt - velocity) * (1 - Math.exp(-dt / 28));
      lastX = event.clientX;
      lastT = t;
      COVER.x.jump(origin + dx);
      // Bite point: a click the moment the drag goes far enough to skip, a softer tick if it
      // is pulled back under. Same distance `end` uses to decide.
      const over = Math.abs(dx) > coverWidth() * 0.24;
      if (over !== pastBite) { pastBite = over; haptic(over ? "snap" : "unsnap"); }
    });

    const end = (event) => {
      if (event.pointerId !== pointerId) return;
      // The system took the touch over (a Home or app-switch gesture): never skip on that.
      if (event.type === "pointercancel") { abort(); return; }
      pointerId = null;
      if (!dragging) return;
      dragging = false;
      COVER.dragging = false;
      velocity *= Math.exp(-(performance.now() - lastT) / 55);
      const travel = event.clientX - startX;
      const commit = Math.abs(travel) > coverWidth() * 0.24 || (Math.abs(velocity) > 700 && velocity * travel > 0);
      // Already clicked at the bite point: no second buzz on release. A short flick that never
      // reached it still gets its click here.
      const clicked = pastBite;
      pastBite = false;
      if (commit) skipTrack(travel < 0 ? 1 : -1, velocity, clicked);
      else COVER.x.to(0, velocity, SPRINGS.pop);
    };
    stage.addEventListener("pointerup", end);
    stage.addEventListener("pointercancel", end);
  }

  // Swipes and the Next/Previous buttons both land here, so both throw the cover.
  // Quick presses chain: each one counts from the song the
  // last one was heading for, and if that song is unknown no cover is guessed at all.
  function skipTrack(dir, velocity = 0, quiet = false) {
    if (!send({ cmd: dir > 0 ? CMD.NEXT : CMD.PREV })) { if (!COVER.skip) COVER.x.to(0, velocity, SPRINGS.pop); return; }
    if (!quiet) haptic("snap");
    const logFrom = COVER.skip ? `pending "${COVER.skip.track?.title || "?"}"` : `"${state.data?.track?.title || "?"}"`;
    // Presses in a quick run, against song changes the PC reports: once every press has
    // its song change, the PC's song is where the run ended (see pcLanded).
    if (!COVER.skip && nowMs() - (COVER.dirAt || 0) > 1500) { COVER.presses = 0; COVER.changes = 0; COVER.pressDirs = []; }
    COVER.dir = dir;
    COVER.dirAt = nowMs();
    clearTimeout(COVER.skip?.timer);
    // Worked out before COVER.skip is replaced: neighbours count from the pending skip's song.
    let guess = readyNeighbourArt(dir);
    let track = guess ? neighbourTrack(dir) : null;
    // Previous partway into a song restarts it: the same cover comes straight back.
    const real = state.artUrl && !state.artUrl.startsWith("guess:") ? state.artUrl : null;
    const restart = dir < 0 && !COVER.skip && !!real && !!state.data?.track && songPosition() > 3.5;
    if (restart) {
      guess = real;
      track = state.data.track;
    }
    // A restart brings no song change, so it is not counted (it would throw the count off).
    if (!restart) {
      COVER.presses = (COVER.presses || 0) + 1;
      (COVER.pressDirs ||= []).push(dir);
    }
    if (!guess && COVER.guess) {
      // The guessed song is no longer where we are heading; let the PC's cover decide.
      COVER.guess = null;
      state.artUrl = "guess:";
    }
    // Carry on from the half-blended colours to the next song's in one smooth move.
    // Claiming its cover address means the old colours come back if the skip fails.
    COVER.peeking = false;
    const next = guess && neighbourPalette(dir);
    if (next) {
      state.paletteFor = next.url;
      setPalette(next.pal, 700, next.url);
    } else if (AMBIENT.peek) {
      AMBIENT.peek = null;
      invalidateAmbient();
    }
    const sameSongGuess = !!guess && guess === real;
    RLOG.add("cover", `skip ${dir > 0 ? "next" : "prev"} from ${logFrom} at ${songPosition().toFixed(1)}s: guess "${track?.title || "none"}"` +
      (guess ? ` (${sameSongGuess ? "same song restarts" : dir < 0 && !COVER.skip && !(state.appleQueue || []).some((i) => sameSong(track, i.track)) ? "history" : "up next"}, ${artKind(guess)})` : ""));
    COVER.skip = {
      dir,
      guess,
      track,
      // Next cover ready: the row of covers slides one place and it lands in the middle.
      carousel: !!guess && !reducedMotion,
      fromId: state.data?.track?.id || "",
      at: nowMs(),
      // With the next cover already loaded, bring it in once the old one is off screen.
      // Otherwise wait for the real one; same cover (or none) still has to come back.
      timer: setTimeout(() => settleSkip(true), guess ? 320 : 1500),
    };
    // A cover still downloading from before this press must not land and end the skip
    // with an old song's picture; render() fetches what is right once the skip is over.
    COVER.token++;
    if (state.artUrl) state.artUrl = "guess:";
    // Far enough to leave the screen: on an upright iPad the stage is narrower than the window.
    const art = $("artWrap");
    const box = art.getBoundingClientRect();
    const at = COVER.x.value || 0;
    const clear = dir > 0 ? box.right - at + 40 : innerWidth - (box.left - at) + 40;
    const target = COVER.skip.carousel ? -dir * coverStep() : -dir * Math.max(coverWidth() * 1.16, clear);
    COVER.x.to(target, velocity || -dir * 1200, SPRINGS.snappy);
    // Start loading the covers either side of the song we are now heading for.
    preloadNeighbourArt();
  }

  // While a skip is on its way, render() leaves the cover alone unless the PC's song
  // is the one this skip is heading for. Fast presses make the PC pass through songs in
  // between, and showing their covers is what mixed them up.
  function skipHoldsCover(track, now) {
    const skip = COVER.skip;
    if (!skip) return false;
    if (skip.track) {
      if (track && sameSong(track, skip.track)) return false;
      // Landed somewhere else after the presses stopped: stop waiting for the guessed song.
      if (track && (track.id || "") !== skip.fromId && (now - skip.at > 700 || pcLanded())) return false;
      return true;
    }
    // Target unknown: wait for the PC to leave the song it was on, and for presses to stop.
    return (track?.id || "") === skip.fromId || now - skip.at < 450;
  }

  // Shows a preloaded Up Next cover until the PC's own one arrives. render() swaps in
  // the PC's cover when it lands, or puts the old one back if the skip failed.
  // Where a cover picture came from, for the "cover" lines in remote.log.
  function artKind(u) {
    if (!u) return "none";
    if (u.includes("/art/live")) return "pc";
    if (u.includes("/art/played")) return "saved";
    if (u.includes("mzstatic")) return "store";
    if (u.includes("dzcdn") || u.includes("deezer")) return "deezer";
    if (u.startsWith("blob:")) return "remembered";
    return "other";
  }

  // The PC has reported a song change for every press: its song is final, so a guess that
  // does not match it is wrong (Apple Music's Previous follows its own play order, not the
  // songs this remote showed, and Up Next can be out of date). The PC reports a skip within
  // ~60 ms, so waiting 700 ms (or 3 s) for more presses left wrong covers up.
  function pcLanded() {
    return (COVER.presses || 0) > 0 && (COVER.changes || 0) >= COVER.presses;
  }

  function showGuessCover(url, track, from) {
    RLOG.add("cover", `guess shown: "${track?.title || "?"}" (${artKind(url)}), PC on "${state.data?.track?.title || "?"}"`);
    const img = $("art");
    // A cover still downloading for another song must not land over the guess.
    COVER.token++;
    $("artWrap").querySelectorAll(".art-old").forEach((node) => node.remove());
    img.crossOrigin = "anonymous";
    img.src = url;
    img.hidden = false;
    $("artEmpty").hidden = true;
    // `from` is the song the press was made on. Reading the PC's song here (320 ms later)
    // took the song it had already moved to, so a wrong guess was never noticed and stayed 3 s.
    COVER.guess = { from: from ?? (state.data.track.id || ""), at: nowMs(), track };
    AMBIENT.lastUpload = -1e9;
    preloadNeighbourArt();
  }

  // A carousel skip still sliding: swapping the picture now would show on the moving cover.
  function carouselMoving() {
    return !!COVER.skip?.carousel && COVER.x.target !== 0 && Math.abs(COVER.x.value - COVER.x.target) > 2;
  }

  function settleSkip(fromTimer = false) {
    const skip = COVER.skip;
    if (!skip) return;
    if (fromTimer && carouselMoving()) {
      skip.timer = setTimeout(() => settleSkip(true), 30);
      return;
    }
    // The PC already landed on a different song than guessed: never put the wrong guess up.
    // render() is already loading the PC's own cover, whose arrival settles this skip;
    // showing the guess would also cancel that load.
    const pcTrack = state.data?.track;
    if (fromTimer && skip.guess && pcTrack && pcLanded() && !sameSong(pcTrack, skip.track)) {
      if (nowMs() - skip.at < 2000) { skip.timer = setTimeout(() => settleSkip(true), 60); return; }
      skip.guess = null;
    }
    clearTimeout(skip.timer);
    COVER.skip = null;
    // The real cover has not landed yet: show the preloaded one from Up Next.
    // (The PC's own cover for the target settles the skip as it loads, so reaching the timer
    // means it has not; a song passed through on the way does not count.)
    if (fromTimer && skip.guess && state.data?.track) {
      showGuessCover(skip.guess, skip.track, skip.fromId);
    } else if (fromTimer && state.data) {
      // No guess: let the PC's current cover in now that the hold is over.
      render();
    }
    if (skip.carousel) {
      // The main cover now shows the incoming song: put it where its peek was and let it
      // carry on with the same speed, so the swap cannot be seen.
      const v = COVER.x.velocity;
      const shownUrl = $("art").getAttribute("src");
      // Only when the slid-in picture is the one the main cover now shows: if the PC's own
      // (different) cover arrived, holding the slid-in guess over it would show the wrong one.
      const peekUrl = COVER.peekEl?.firstChild?.getAttribute("src");
      const hold = COVER.peekHold = peekUrl && peekUrl === shownUrl ? { url: peekUrl } : null;
      COVER.x.jump(COVER.x.value + skip.dir * coverStep());
      COVER.x.to(0, v, SPRINGS.snappy);
      // Lift the overlay once Safari has the main picture ready (two frames after decode).
      const lift = () => requestAnimationFrame(() => requestAnimationFrame(() => {
        if (COVER.peekHold !== hold) return;
        COVER.peekHold = null;
        paintCover();
      }));
      const main = $("art");
      if (main.decode) main.decode().then(lift, lift);
      else lift();
      // Never leave it up if a frame never comes (hidden page).
      setTimeout(() => { if (COVER.peekHold === hold) { COVER.peekHold = null; paintCover(); } }, 800);
      return;
    }
    COVER.x.jump(skip.dir * coverWidth() * 1.16);
    COVER.x.to(0, -skip.dir * 300, SPRINGS.pop);
  }

  function updateArt(url, tries = 0) {
    state.artUrl = url;
    const token = ++COVER.token;
    const img = $("art");
    const empty = $("artEmpty");
    const artWrap = $("artWrap");
    if (!url) {
      artWrap.querySelectorAll(".art-old").forEach((node) => node.remove());
      img.hidden = true;
      img.removeAttribute("src");
      img.removeAttribute("crossorigin");
      empty.hidden = false;
      if (COVER.skip) settleSkip();
      return;
    }

    const loader = new Image();
    loader.crossOrigin = "anonymous";
    const forId = state.data?.track?.id || "";
    // Unpack the picture off the main thread before it goes on screen: swapping in a 1200 px
    // cover that is only downloaded made Safari unpack it mid-frame (~0.4 s freeze on the iPad).
    loader.onload = () => {
      if (token !== COVER.token) return;
      if (loader.decode) loader.decode().then(swapIn, swapIn);
      else swapIn();
    };
    const swapIn = () => {
      // A slower image from an earlier skip must not replace a newer cover.
      if (token !== COVER.token) return;
      if (carouselMoving()) { setTimeout(swapIn, 30); return; }
      RLOG.add("cover", `PC cover shown for "${state.data?.track?.title || "?"}" (${artKind(url)}, ${loader.naturalWidth}px)`);
      const shown = { id: forId, url };
      if (COVER.shown?.blob && COVER.shown.blob !== shown.blob && !COVER.history.some((e) => e.blob === COVER.shown.blob) && !coverRemembered(COVER.shown.blob)) URL.revokeObjectURL(COVER.shown.blob);
      COVER.shown = shown;
      if (url.includes("/art/live")) {
        // Comes from the browser's cache in practice; the address goes dead with the song.
        fetch(url).then((r) => (r.ok ? r.blob() : null)).then((blob) => { if (blob && COVER.shown === shown) shown.blob = URL.createObjectURL(blob); }).catch(() => {});
      }
      let old = null;
      if (!COVER.skip && img.getAttribute("src") && !img.hidden) {
        artWrap.querySelectorAll(".art-old").forEach((node) => node.remove());
        old = img.cloneNode();
        old.removeAttribute("id");
        old.classList.add("art-old");
        artWrap.appendChild(old);
      }
      img.crossOrigin = "anonymous";
      img.src = url;
      img.hidden = false;
      empty.hidden = true;
      paletteFromShownCover(url, loader);
      AMBIENT.lastUpload = -1e9;
      if (COVER.skip) settleSkip();
      if (old) {
        requestAnimationFrame(() => old.classList.add("out"));
        setTimeout(() => old.remove(), 360);
      }
    };
    loader.onerror = () => {
      if (token !== COVER.token) return;
      if (COVER.skip) settleSkip();
      // A /art/live address goes dead when the PC's cover changes again (the next render
      // brings the new one): keep the picture already showing instead of flashing empty.
      // A download that merely failed is tried again, and after that the last song's cover goes.
      if (tries < 3) {
        setTimeout(() => { if (token === COVER.token) updateArt(url, tries + 1); }, 1500 * (tries + 1));
        if (img.getAttribute("src") && !img.hidden) return;
      }
      img.hidden = true;
      empty.hidden = false;
    };
    loader.src = url;
  }

  const PLAY_SHAPE = [[7, 4.2], [13, 7.6], [13, 16.4], [7, 19.8], [13, 7.6], [19.6, 12], [19.6, 12], [13, 16.4]];
  const PAUSE_SHAPE = [[6.4, 4.6], [10.4, 4.6], [10.4, 19.4], [6.4, 19.4], [13.6, 4.6], [17.6, 4.6], [17.6, 19.4], [13.6, 19.4]];
  let playMorph = null;

  function paintPlayIcon(p) {
    const points = PLAY_SHAPE.map(([x, y], i) => [
      x + (PAUSE_SHAPE[i][0] - x) * p,
      y + (PAUSE_SHAPE[i][1] - y) * p,
    ]);
    const path = (from) => `M${points.slice(from, from + 4).map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join("L")}Z`;
    $("playL").setAttribute("d", path(0));
    $("playR").setAttribute("d", path(4));
  }

  // ==========================================================================
  // Render
  // ==========================================================================
  // Windows reports the artist as "Artist — Album"; the album name is hidden everywhere,
  // so every artist line shows the artist alone.
  function artistOnly(artist) {
    return String(artist || "").split(" — ")[0].trim();
  }

  function render() {
    const s = state.data;
    if (!s) return;
    wakeClock();
    const now = nowMs();
    const playing = effectivePlaying(s);
    const track = s.track;

    const title = track?.title || "Nothing playing";
    const artist = artistOnly(track?.artist) || (s.connected ? "Apple Music is idle" : "Open Apple Music to begin");
    setMarqueeText($("title"), title);
    setMarqueeText($("artist"), artist);

    const trackKey = track?.id || "";
    if (trackKey !== state.titleFor) {
      if (state.titleFor !== undefined) swapTitle();
      // Only real songs count (a skip can blip to "nothing playing" on the way).
      if (state.titleFor !== undefined && track) {
        COVER.changes = (COVER.changes || 0) + 1;
        learnSkip(state.titleTrack, track);
      }
      RLOG.add("cover", `PC song now "${track?.title || "none"}", PC cover ${artKind(track?.art)}`);
      noteCoverHistory(state.titleTrack, track);
      state.titleFor = trackKey;
      state.titleTrack = track || null;
    }

    const artUrl = bigArt(absoluteArt(track?.art));
    preloadNeighbourArt();
    const guess = COVER.guess;
    if (guess) {
      // A preloaded cover from Up Next is showing. Keep it while the PC still reports the
      // old song (or the new song has no cover yet); then let the real cover replace it,
      // crossfading, or bring the old one back if the skip never happened.
      // With two quick swipes the PC passes through the first song on the way; wait for the
      // song this cover belongs to, not just any change.
      const moved = guess.track ? !!track && sameSong(track, guess.track) : (track?.id || "") !== guess.from;
      const age = now - guess.at;
      // The PC went to a different song than guessed (Up Next was out of date, or shuffle):
      // drop the wrong picture at once instead of holding it for 3 s. Not while presses
      // are still coming, when the PC passes through songs on the way.
      const elsewhere = !moved && !!track && (track.id || "") !== guess.from && (now - COVER.dirAt > 700 || pcLanded());
      if (!elsewhere && ((!moved && age < 3000) || (moved && !artUrl && age < 5000))) {
        // hold the guess
      } else {
        RLOG.add("cover", `guess "${guess.track?.title || "?"}" ended: ${moved ? "PC reached it" : elsewhere ? `WRONG, PC went to "${track?.title || "?"}"` : "PC never moved (3 s)"}; PC cover ${artKind(artUrl)}`);
        COVER.guess = null;
        state.artUrl = "guess:";
      }
    }
    if (COVER.guess || skipHoldsCover(track, now)) {
      // nothing: the guess (or the thrown cover) stays as it is
    } else if (artUrl === state.artUrl) {
      state.artGoneAt = 0;
    } else {
      // A new track's art often lands a beat later; hold the old cover rather than flash empty.
      if (!artUrl && !state.artGoneAt) state.artGoneAt = now;
      if (artUrl || !track || !state.artUrl || now - state.artGoneAt > 1500) {
        state.artGoneAt = 0;
        updateArt(artUrl);
        applyCoverPalette(artUrl, track);
      }
    }
    const coverScale = track && playing ? (PAD.on ? 1.03 : 1.09) : 1;
    if (COVER.scale.target !== coverScale) COVER.scale.to(coverScale, undefined, SPRINGS.pop);
    if (AMBIENT.playing !== playing) {
      AMBIENT.playing = playing;
      wakeAmbient();
    }
    if (AWAKE.playing !== playing) {
      AWAKE.playing = playing;
      if (!playing) AWAKE.stoppedAt = Date.now();
      void syncAwake();
    }

    renderTransport(playing);
    // Skipping or going back makes Windows drop Apple Music's player for a moment, so the
    // host briefly reports it as closed. Only offer "Open Apple Music" once it has stayed
    // gone for 3 seconds; hide the button the moment it is back.
    if (s.connected) {
      clearTimeout(state.openMusicTimer);
      state.openMusicTimer = 0;
      $("openMusic").hidden = true;
    } else if ($("openMusic").hidden && !state.openMusicTimer) {
      state.openMusicTimer = setTimeout(() => {
        state.openMusicTimer = 0;
        if (state.data && !state.data.connected) {
          $("openMusic").hidden = false;
          RLOG.add("music", "Apple Music still not found after 3 s, showing Open Apple Music");
        }
      }, 3000);
    }

    const duration = Number(s.duration) || 0;
    const trackId = s.track?.id || "";
    const rate = playbackRate(s);
    const receivedAt = state.receivedAt || now;
    // While the PC says Apple Music is still buffering, the button shows playing but the
    // position holds still until the music is really heard again.
    const moving = playing && !s.buffering;
    const age = moving ? Math.max(0, (now - receivedAt) / 1000) * rate : 0;
    let position = (Number(s.position) || 0) + age;
    let clockDuration = duration;
    const previous = state.clock;
    const sameTrack = !!previous && previous.trackId === trackId;
    const predicted = sameTrack
      ? (previous.playing ? previous.base + (now - previous.at) / 1000 * (previous.rate || 1) : previous.base)
      : position;

    if (state.pendingSeek) {
      const p = state.pendingSeek;
      const serverPos = Number(s.position) || 0;
      const expected = Math.min(p.duration || duration, pendingSeekPosition(p, now, false, rate));
      const acknowledged = s.seekAcks === true ? s.seekId === p.id
        : receivedAt > p.at && Math.abs(serverPos + age - expected) <= 1.25;
      if ((p.trackId && p.trackId !== trackId) || now - p.at > 5000) {
        state.pendingSeek = null;
        LYR.clock.valid = false;
        LYR.clock.wasSeeking = false;
      } else if (acknowledged) {
        // The PC confirms this particular scrub and timestamps the actual slider
        // operation. Adopt that clock instead of adding time spent in the queue.
        state.pendingSeek = null;
        LYR.clock.valid = false;
        LYR.clock.wasSeeking = false;
      } else {
        position = expected;
        clockDuration = p.duration || duration;
      }
    } else if (sameTrack && (previous.rate || 1) === rate) {
      // Keep the local clock smooth; only correct meaningful drift. On a pause or resume
      // the PC's position is a moment old, so snapping to it would step the bar backwards
      // every time; hold the local clock unless the PC really moved (a seek).
      const drift = position - predicted;
      if (Math.abs(drift) > 2.5) {
        position = (Number(s.position) || 0) + age;
      } else if (moving && previous.playing && Math.abs(drift) > 0.35) {
        position = predicted + drift * 0.10;
      } else {
        position = predicted;
      }
    }
    state.clock = { base: position, at: now, duration: clockDuration, playing: moving, rate, trackId };
    noteLyricClock(s, receivedAt);

    if (!state.seeking) updateSeekUi(position, clockDuration);

    $("seek").disabled = !(clockDuration > 0);
    renderVolumes(s, now);
    renderModes(s);
    $("muteLabel").textContent = s.muted ? "Unmute PC" : "Mute PC";
    $("sysMute").setAttribute("aria-pressed", String(!!s.muted));
    // The PC can fail to read its output for a moment (seen around skips): keep the last
    // name instead of blanking to "Output".
    if (s.outputName) state.lastOutputName = s.outputName;
    const outputName = s.outputName || state.lastOutputName || "Output";
    if ($("outputName").textContent !== outputName) $("outputName").textContent = outputName;
    $("outputBtn").setAttribute("aria-label", `Output: ${s.outputName || "default"}`);

    renderDevices(s.outputs || []);
    renderNowPlaying(track, playing);
    renderLocalQueue(s.queue || []);
    if (state.panel === "queue") {
      renderAppleQueue(state.appleQueue, s);
      if (s.connected) ensureQueueLoaded();
    }
    syncLyrics();
  }

  function renderTransport(playing) {
    const target = playing ? 1 : 0;
    if (playMorph.target !== target) playMorph.to(target);
    $("play").setAttribute("aria-label", playing ? "Pause" : "Play");
  }

  function renderModes(s) {
    const shuffle = $("shuffleBtn");
    shuffle.classList.toggle("on", !!s.shuffle);
    shuffle.setAttribute("aria-pressed", String(!!s.shuffle));
    const repeat = $("repeatBtn");
    const mode = s.repeat || REPEAT.OFF;
    if (repeat.dataset.mode !== mode) {
      repeat.dataset.mode = mode;
      repeat.classList.toggle("on", mode !== REPEAT.OFF);
      repeat.setAttribute("aria-label", `Repeat ${mode.toLowerCase()}`);
    }
    const outputs = s.outputs || [];
    let device = outputs.find((d) => d.isDefault);
    if (device) state.lastOutputKind = device.kind;
    // Same blink as the name: no default for a moment keeps the last icon.
    const name = deviceIcon(device ? device.kind : state.lastOutputKind);
    const iconNode = $("outputIcon");
    if (iconNode.dataset.icon !== name) {
      iconNode.dataset.icon = name;
      iconNode.innerHTML = icon(name);
    }
  }

  function deviceIcon(kind) {
    return kind === "headphones" ? "headphones" : kind === "display" ? "tv" : kind === "bluetooth" ? "bluetooth" : "speakerBox";
  }

  function swapTitle() {
    const copy = document.querySelector(".meta-copy");
    const dir = COVER.skip?.dir || (nowMs() - COVER.dirAt < 2500 ? COVER.dir : 0);
    copy.style.setProperty("--swap-dir", String(dir));
    copy.style.setProperty("--swap-abs", String(Math.abs(dir)));
    copy.classList.remove("swapping");
    void copy.offsetWidth;
    copy.classList.add("swapping");
    clearTimeout(copy._t);
    copy._t = setTimeout(() => copy.classList.remove("swapping"), 900);
  }

  function updateSeekUi(position, duration) {
    const fraction = duration > 0 ? clamp(position / duration, 0, 1) : (state.lastSeekF || 0);
    const posText = fmt(position);
    const durText = duration > 0 ? `-${fmt(Math.max(0, duration - position))}` : "0:00";
    // clockTick lands here every frame; only touch the DOM when a value moved.
    if (!state.seeking) {
      const seekValue = String(Math.round(fraction * 1000));
      if (state.lastSeekValue !== seekValue) {
        state.lastSeekValue = seekValue;
        $("seek").value = seekValue;
      }
      paintSeek(fraction);
    }
    if (state.lastPosText !== posText) {
      state.lastPosText = posText;
      $("pos").textContent = posText;
    }
    const ariaText = duration > 0 ? `${posText} of ${fmt(duration)}` : posText;
    if (state.lastSeekAria !== ariaText) {
      state.lastSeekAria = ariaText;
      $("seek").setAttribute("aria-valuetext", ariaText);
    }
    if (state.lastDurText !== durText) {
      state.lastDurText = durText;
      $("dur").textContent = durText;
    }
  }

  // The seek bar clock runs every frame only while something moves: playing music, a
  // drag, a pending seek or volume, a scrolling title. Paused and still, it stops asking
  // for frames; render(), a new marquee and the 1 s watchdog wake it again.
  const CLOCK_LOOP = { raf: 0 };

  function wakeClock() {
    if (CLOCK_LOOP.raf || document.hidden) return;
    CLOCK_LOOP.raf = requestAnimationFrame(clockTick);
  }

  function clockTick() {
    CLOCK_LOOP.raf = 0;
    if (document.hidden) return;
    let moving = state.seeking || MARQUEES.size > 0;
    if (state.data && !state.seeking) {
      tickPending(nowMs());
      const c = state.clock;
      if (c.duration > 0) {
        const alive = state.wsOpen || (state.lastStateAt > 0 && nowMs() - state.lastStateAt < 4000);
        const position = c.playing && alive ? Math.min(c.duration, c.base + (nowMs() - c.at) / 1000 * (c.rate || 1)) : c.base;
        updateSeekUi(position, c.duration);
        if (c.playing && alive) moving = true;
      }

    }
    if (state.pendingSeek || state.pendingVolApp || state.pendingVolSys || state.pendingPlay) moving = true;
    if (MARQUEES.size) stepMarquees(nowMs());
    // One extra frame after the last movement paints the final position.
    if (moving || CLOCK_LOOP.lastMoving) CLOCK_LOOP.raf = requestAnimationFrame(clockTick);
    CLOCK_LOOP.lastMoving = moving;
  }

  function tickPending(now) {
    let seekExpired = false;
    let volumeExpired = false;
    if (state.pendingSeek && now - state.pendingSeek.at > 5000) {
      state.pendingSeek = null;
      LYR.clock.valid = false;
      LYR.clock.wasSeeking = false;
      seekExpired = true;
    }
    if (state.pendingVolApp && now - state.pendingVolApp.at > 1800) {
      state.pendingVolApp = null;
      volumeExpired = true;
    }
    if (state.pendingVolSys && now - state.pendingVolSys.at > 1800) {
      state.pendingVolSys = null;
      volumeExpired = true;
    }
    if (volumeExpired && state.data) renderVolumes(state.data, now);
    if (!seekExpired) return;
    void refreshState();
    if (state.data) {
      const s = state.data;
      state.clock = {
        base: Number(s.position) || 0,
        at: now,
        duration: Number(s.duration) || 0,
        playing: effectivePlaying(s),
        rate: playbackRate(s),
        trackId: s.track?.id || "",
      };
      if (!state.seeking) updateSeekUi(state.clock.base, state.clock.duration);
    }
  }

  async function refreshState() {
    if (state.refreshing || !state.host || !state.token) return;
    state.refreshing = true;
    try {
      const next = await api("/api/state");
      if (isStaleState(next)) return;
      state.data = next;
      state.receivedAt = nowMs();
      state.lastStateAt = state.receivedAt;
      render();
    } catch (e) {
      if (e.message === "Not paired") showConnect("Pairing expired. Enter the code from the tray.");
    } finally {
      state.refreshing = false;
    }
  }

  function renderVolumes(s, now) {
    const appRaw = Math.round((Number(s.appVolume) || 0) * 100);
    const sysRaw = Math.round((Number(s.systemVolume) || 0) * 100);
    let appPct = appRaw;
    let sysPct = sysRaw;

    if (state.pendingVolApp) {
      const p = state.pendingVolApp;
      if (now - p.at < 1500 && Math.abs(appRaw - p.value) > 3) appPct = p.value;
      else if (Math.abs(appRaw - p.value) <= 3 || now - p.at >= 1500) state.pendingVolApp = null;
    }
    if (state.pendingVolSys) {
      const p = state.pendingVolSys;
      if (now - p.at < 1500 && Math.abs(sysRaw - p.value) > 3) sysPct = p.value;
      else if (Math.abs(sysRaw - p.value) <= 3 || now - p.at >= 1500) state.pendingVolSys = null;
    }

    // Focus stays on a slider after touch, so only an active press may block host updates.
    const place = (slider, pct) => {
      if (slider.pressed) return;
      if (Number(slider.input.value) !== pct) slider.input.value = String(pct);
      slider.set(pct / 100);
    };
    place(SLIDERS.volMain, sysPct);
    place(SLIDERS.volApp, appPct);
    place(SLIDERS.volSys, sysPct);
    $("volAppValue").textContent = String(appPct);
    $("volSysValue").textContent = String(sysPct);
  }

  // Rows show covers at about 48 px; Apple's CDN can serve any size, so ask for 180 px
  // instead of 600 px (a decoded 600 px cover is ~1.4 MB of memory per row).
  function thumbArt(url) {
    if (!url || !/mzstatic\.com/i.test(url)) return url;
    return url.replace(/\/\d{2,4}x\d{2,4}(?=(bb|cc|-\d+)?\.\w+$)/i, () => "/180x180");
  }

  function rowArt(track) {
    const art = thumbArt(absoluteArt(track?.art));
    const wrap = document.createElement("div");
    wrap.className = "row-art";
    if (art) {
      const img = document.createElement("img");
      img.src = art;
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      wrap.appendChild(img);
    } else {
      wrap.innerHTML = icon("note");
    }
    return wrap;
  }

  function sameSong(a, b) {
    if (!a || !b) return false;
    const at = (a.title || "").trim().toLowerCase();
    const bt = (b.title || "").trim().toLowerCase();
    if (!at || at !== bt) return false;
    const aa = (a.artist || "").trim().toLowerCase();
    const ba = (b.artist || "").trim().toLowerCase();
    return !aa || !ba || aa.includes(ba) || ba.includes(aa);
  }

  function closeSwipes(except) {
    document.querySelectorAll(".swipe-row.swiped-left, .swipe-row.swiped-right").forEach((node) => {
      if (node !== except) node._closeSwipe?.();
    });
  }

  function bindSwipe(wrap, content, dir, onAction) {
    const REST = 56;
    const ARM_AT = 40;
    const RESIST = 0.42;
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastTime = 0;
    let dx = 0;
    let base = 0;
    let velocity = 0;
    let active = false;
    let decided = false;
    let wasOpen = false;
    let dragRaf = 0;
    let hapticMax = false;
    let armed = false;
    let suppressClick = false;
    const openClass = dir === "left" ? "swiped-left" : "swiped-right";
    const sign = dir === "left" ? -1 : 1;
    const action = wrap.querySelector(".swipe-action");
    const setActionAccess = (open) => {
      action.tabIndex = open ? 0 : -1;
      action.setAttribute("aria-hidden", open ? "false" : "true");
    };
    const slide = new Spring(0, SPRINGS.snappy, (value) => {
      content.style.transform = value ? `translate3d(${value.toFixed(2)}px, 0, 0)` : "";
      wrap.style.setProperty("--drag", `${Math.abs(value).toFixed(1)}px`);
      wrap.style.setProperty("--reveal", Math.min(1, Math.abs(value) / (REST * 0.7)).toFixed(3));
    }, null, 0.05);
    const morph = new Spring(0, SPRINGS.press, (value) => {
      wrap.style.setProperty("--arm", value.toFixed(3));
    });
    const setArmed = (value, silent = false) => {
      if (armed === value) return;
      armed = value;
      morph.to(value ? 1 : 0);
      if (!silent) haptic(value ? "snap" : "unsnap");
    };

    const settle = (open, speed = 0) => {
      wrap.classList.remove("swiping");
      setArmed(false, true);
      wrap.classList.toggle(openClass, open);
      setActionAccess(open);
      slide.to(open ? sign * REST : 0, speed);
    };
    wrap._closeSwipe = () => settle(false);

    // The open position is a limit: past it the row only gives way reluctantly.
    const dragWidth = (raw) => {
      const distance = Math.abs(raw);
      return distance <= REST ? distance : REST + (distance - REST) * RESIST;
    };

    const applyDrag = () => {
      dragRaf = 0;
      const raw = base + dx;
      const width = sign * raw > 0 ? dragWidth(raw) : Math.abs(raw) * 0.15;
      slide.jump(sign * width);
      setArmed(sign * raw > 0 && Math.abs(raw) - REST >= ARM_AT);
      if (width > 4) setActionAccess(true);
      const blur = motionBlur(velocity, 1200, 3);
      content.style.filter = blur > 0 ? `blur(${blur}px)` : "";
      // One soft bump when the action button is fully out; the firm snap belongs to arming.
      if (!wasOpen && width >= REST - 2 && !hapticMax) { hapticMax = true; haptic("reveal"); }
    };

    const collapseRow = (done) => {
      const height = wrap.offsetHeight;
      wrap.style.overflow = "hidden";
      wrap.animate(
        [{ height: `${height}px`, opacity: 1 }, { height: "0px", opacity: 0 }],
        { duration: 300, easing: "cubic-bezier(0.3, 0, 0.1, 1)", fill: "forwards" }
      );
      setTimeout(done, 240);
    };

    content.addEventListener("pointerdown", (event) => {
      if (event.target.closest("button, input, a") || pointerId !== null) return;
      pointerId = event.pointerId;
      startX = lastX = event.clientX;
      startY = event.clientY;
      lastTime = performance.now();
      dx = 0;
      velocity = 0;
      active = false;
      decided = false;
      suppressClick = false;
      hapticMax = false;
      wasOpen = wrap.classList.contains(openClass);
      base = wasOpen ? sign * REST : 0;
      closeSwipes(wrap);
      try { content.setPointerCapture(event.pointerId); } catch (e) { /* ignore */ }
    }, { passive: true });

    content.addEventListener("pointermove", (event) => {
      if (event.pointerId !== pointerId) return;
      const now = performance.now();
      velocity = (event.clientX - lastX) / Math.max(1, now - lastTime) * 1000;
      lastX = event.clientX;
      lastTime = now;
      dx = event.clientX - startX;
      const dy = event.clientY - startY;

      if (!decided) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (Math.abs(dy) > Math.abs(dx)) {
          pointerId = null;
          return;
        }
        decided = true;
        active = true;
        wrap.classList.remove(openClass);
        wrap.classList.add("swiping");
      }
      if (!dragRaf) dragRaf = requestAnimationFrame(applyDrag);
    });

    const finish = (event) => {
      if (event.pointerId !== pointerId) return;
      pointerId = null;
      if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
      content.style.filter = "";

      if (!active) {
        // A tap on an open row closes it instead of doing nothing.
        if (wasOpen) { suppressClick = true; settle(false); }
        return;
      }

      active = false;
      suppressClick = true;
      const raw = base + dx;

      if (armed && dir === "left") {
        wrap.classList.remove("swiping");
        setActionAccess(false);
        collapseRow(onAction);
        return;
      }

      if (armed) {
        // Queueing leaves the search result in place; the row just springs home.
        settle(false, velocity);
        onAction();
        return;
      }

      const shouldOpen = sign * raw > REST * 0.5 || (sign < 0 ? velocity < -650 : velocity > 650);
      settle(shouldOpen, velocity);
    };

    content.addEventListener("pointerup", finish);
    content.addEventListener("click", (event) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.stopPropagation();
      event.preventDefault();
    }, true);
    content.addEventListener("pointercancel", (event) => {
      if (event.pointerId !== pointerId) return;
      pointerId = null;
      if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
      content.style.filter = "";
      settle(wasOpen);
    });

    action.addEventListener("click", (event) => {
      event.stopPropagation();
      if (dir === "left") {
        setActionAccess(false);
        collapseRow(onAction);
      } else {
        settle(false);
        onAction();
      }
    });
  }

  function makeSwipeRow(row, dir, label, iconName, onAction) {
    const wrap = document.createElement("div");
    wrap.className = "swipe-row";
    const action = document.createElement("button");
    action.type = "button";
    action.className = `swipe-action${dir === "right" ? " left" : ""}`;
    action.setAttribute("aria-label", label);
    action.tabIndex = -1;
    action.setAttribute("aria-hidden", "true");
    action.innerHTML = `<span class="swipe-action-inner">${icon(iconName)}</span>`;
    wrap.append(action, row);
    row.classList.add("swipe-content");
    bindSwipe(wrap, row, dir, onAction);
    return wrap;
  }

  // iPad: a CSS animation that never ends held the whole page at 30 fps on iPadOS 27.3 beta
  // (speed test: 30 fps with the title scrolling, 50 to 54 with it still). So the
  // iPad's long titles are moved from this page's own frame loop: rest, glide, rest, back.
  const MARQUEES = new Set();
  function stepMarquees(now) {
    for (const node of MARQUEES) {
      const m = node._mq;
      if (!m || !node.isConnected || node.firstElementChild !== m.span) { MARQUEES.delete(node); continue; }
      const p = reducedMotion ? 0 : Math.max(0, now - m.t0) / 1000 / m.duration;
      const leg = Math.floor(p);
      const u = leg % 2 ? 1 - (p - leg) : p - leg;
      const v = clamp((u - 0.12) / 0.76, 0, 1);
      const x = m.distance * v * v * (3 - 2 * v);
      if (Math.abs(x - m.x) < 0.05 && x !== 0) continue;
      if (x === m.x) continue;
      m.x = x;
      m.span.style.transform = `translate3d(${x.toFixed(2)}px, 0, 0)`;
    }
  }

  function restartMarquee(el) {
    const node = el?.classList.contains("marquee") ? el : el?.querySelector(".marquee");
    if (!node || !node.classList.contains("marquee-on")) return;
    if (node._mq) {
      node._mq.t0 = nowMs();
      node._mq.x = 0;
      node._mq.span.style.transform = "";
      return;
    }
    for (const anim of node.getAnimations({ subtree: true })) anim.currentTime = 0;
  }

  function measureMarquee(node) {
    const span = node.querySelector(".marquee-inner");
    if (!span) return;
    // A hidden panel reports zero width. Capture the running phase so reopening
    // the sheet resumes instead of snapping back to the start.
    if (node.clientWidth === 0) {
      const running = span.getAnimations()[0];
      if (running && running.currentTime != null) node._marqueePhase = running.currentTime;
      return;
    }
    // On the iPad a scrolling title is padded 10 px each side (see .marquee-on in styles.css).
    const pad = IOS && node.classList.contains("marquee-on") ? 20 : 0;
    const overflow = span.scrollWidth - (node.clientWidth - pad);
    if (overflow <= 4) {
      if (node._mq) { node._mq = null; span.style.transform = ""; }
      node.classList.remove("marquee-on");
      return;
    }
    const distance = -(overflow + 8);
    const duration = Math.max(4, (overflow + 8) / 22 + 1.2);
    if (IOS) {
      const same = node._mq && node._mq.span === span;
      node._mq = { span, distance, duration, t0: same ? node._mq.t0 : nowMs(), x: same ? node._mq.x : 0 };
      node.classList.add("marquee-on");
      MARQUEES.add(node);
      wakeClock();
      return;
    }
    const running = node.classList.contains("marquee-on");
    const prevDistance = parseFloat(node.style.getPropertyValue("--marquee-distance")) || 0;
    const prevDuration = parseFloat(node.style.getPropertyValue("--marquee-duration")) || 0;
    const fresh = !running || Math.abs(prevDistance - distance) >= 1 || Math.abs(prevDuration - duration) >= 0.2;

    if (!fresh) {
      if (node._marqueePhase != null) {
        // The text slide and the edge fade are two animations that must stay in step.
        for (const anim of node.getAnimations({ subtree: true })) anim.currentTime = node._marqueePhase;
        node._marqueePhase = null;
      }
      return;
    }

    const before = span.getAnimations()[0];
    const phase = node._marqueePhase ?? (before ? before.currentTime : null);
    node.style.setProperty("--marquee-distance", `${distance}px`);
    node.style.setProperty("--marquee-duration", `${duration}s`);
    node.classList.add("marquee-on");
    if (phase != null) for (const anim of node.getAnimations({ subtree: true })) anim.currentTime = phase;
    node._marqueePhase = null;
  }

  function setMarqueeText(node, text) {
    const value = text == null ? "" : String(text);
    if (node._marqueeText === value && node.querySelector(".marquee-inner")) return;
    node._marqueeText = value;
    node.classList.add("marquee");
    node.textContent = "";
    const span = document.createElement("span");
    span.className = "marquee-inner";
    span.textContent = value;
    node.appendChild(span);
    requestAnimationFrame(() => measureMarquee(node));
  }

  function setPlainText(node, text) {
    node.textContent = text == null ? "" : String(text);
  }

  function refreshMarquees(root = document) {
    root.querySelectorAll(".marquee").forEach(measureMarquee);
  }

  function renderNowPlaying(track, playing) {
    const node = $("nowPlayingRow");
    if (!track || (!track.title && !track.artist)) {
      node.hidden = true;
      node.innerHTML = "";
      view.nowSig = "";
      syncLyricsNow();
      return;
    }
    const sig = [track.id, track.title, track.artist, track.art, playing ? 1 : 0, PAD.on ? 1 : 0].join("|");
    if (sig === view.nowSig) return;
    view.nowSig = sig;
    node.hidden = false;
    node.innerHTML = "";

    node.appendChild(rowArt(track));

    const body = document.createElement("div");
    body.className = "now-body";
    const title = document.createElement("div");
    title.className = "now-title";
    setPlainText(title, track.title || "Unknown track");
    const artist = document.createElement("div");
    artist.className = "now-artist";
    // Windows reports "Artist — Album"; the phone's bars show the artist alone, as Apple
    // Music's own lyrics view does.
    setPlainText(artist, artistOnly(track.artist));
    body.append(title, artist);

    node.append(body);

    // A new song: if it came from tapping a row in Up Next, that row's cover flies up
    // into the bar; otherwise the bar's cover and words ease in from just below.
    const id = track.id || `${track.title}|${track.artist}`;
    const changed = view.nowTrackId !== undefined && view.nowTrackId !== id;
    view.nowTrackId = id;
    const ff = state.flyFrom;
    let flew = false;
    if (changed && ff && nowMs() - ff.at < 12000 && sameSong(ff.track, track) && state.panel === "queue") {
      state.flyFrom = null;
      const target = node.querySelector(".row-art");
      if (target) { flyLoose(ff.el, ff.rect, target); flew = true; }
    }
    syncLyricsNow(changed);
    if (changed && !flew) easeNowRow(node);
  }

  function easeNowRow(row) {
    if (reducedMotion || !row || row.hidden || !shownRect(row)) return;
    const { easing, duration } = springFor("pop");
    row.querySelectorAll(".row-art, .now-body").forEach((part, i) => {
      part.animate([{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }], { duration, easing, delay: i * 40, fill: "backwards" });
    });
  }

  // The phone's Lyrics tab shows the same now-playing row as Up Next, above the lines.
  // Phone: tapping the small cover in either bar goes back to Now Playing (the cover then
  // flies back up into the big one).
  for (const id of ["nowPlayingRow", "lyricsNowRow"]) {
    document.getElementById(id)?.addEventListener("click", (event) => {
      if (PAD.on || !event.target.closest(".row-art")) return;
      haptic("tap");
      openPanel("now");
    });
  }

  function syncLyricsNow(changed = false) {
    const src = $("nowPlayingRow");
    const dst = $("lyricsNowRow");
    if (!dst) return;
    dst.hidden = src.hidden;
    dst.replaceChildren(...[...src.childNodes].map((child) => child.cloneNode(true)));
    // A glide hides the Up Next bar's pieces while their copies fly. Copied mid-glide, that
    // "hidden" stuck on the Lyrics bar's new pieces, which no glide knew about (title/artist gone).
    for (const node of [dst, ...dst.querySelectorAll("*")]) if (node.style.visibility === "hidden") node.style.visibility = "";
    if (changed) easeNowRow(dst);
  }

  function queueItemKey(item) {
    const t = item?.track || {};
    return [
      t.title || "",
      t.artist || "",
      t.album || "",
      Math.round(Number(t.duration) || 0),
    ].join("\u001d").toLowerCase();
  }

  function playAppleQueueItem(item, index) {
    if (!item?.track) return;
    // Hold the queue refresh until the new track is actually playing, so the
    // skipped rows animate out of a settled list instead of a half-read one.
    state.skipTarget = {
      title: item.track.title || "",
      artist: item.track.artist || "",
      at: nowMs(),
    };
    send({ cmd: CMD.QUEUE_PLAY_APPLE, track: item.track, index });
    showToast(`Skipping to ${item.track.title}…`);
  }

  function removeAppleQueueItem(item) {
    const s = state.data;
    if (!s) return;
    const key = queueItemKey(item);
    const index = state.appleQueue.findIndex((candidate) => queueItemKey(candidate) === key);
    if (index >= 0) state.appleQueue.splice(index, 1);
    // The same song can be queued twice, so "gone" means down to this many copies.
    const expect = state.appleQueue.filter((candidate) => queueItemKey(candidate) === key).length;
    state.queueRemovals.push({ key, expect, at: nowMs() });
    renderAppleQueue(state.appleQueue, s);
    send({ cmd: CMD.QUEUE_REMOVE_APPLE, track: item.track });
  }

  // Deleting takes the host seconds of UI automation, and any read during that time
  // still has the song. Hide those rows until a read shows the song is really gone.
  function withoutRemovals(items) {
    const now = nowMs();
    const copies = new Map();
    for (const item of items) copies.set(queueItemKey(item), (copies.get(queueItemKey(item)) || 0) + 1);
    state.queueRemovals = state.queueRemovals.filter((r) => (copies.get(r.key) || 0) > r.expect && now - r.at < QUEUE_REMOVAL_TTL);
    const pending = state.queueRemovals.map((r) => r.key);
    return items.filter((item) => {
      const hit = pending.indexOf(queueItemKey(item));
      if (hit < 0) return true;
      pending.splice(hit, 1);
      return false;
    });
  }

  // Up Next must never list what is playing. The window stops a later copy of the
  // current song, queued again further down, from wiping everything in front of it.
  function withoutPlayed(items, reach = 3) {
    const current = state.data?.track;
    const index = current ? items.findIndex((item) => sameSong(item.track, current)) : -1;
    return index >= 0 && index <= reach ? items.slice(index + 1) : items;
  }

  function removeLocalQueueItem(item) {
    const s = state.data;
    if (!s) return;
    s.queue = (s.queue || []).filter((candidate) => candidate.key !== item.key);
    view.localSig = "";
    renderLocalQueue(s.queue);
    send({ cmd: CMD.QUEUE_REMOVE, id: item.key });
  }

  function buildQueueRow(item, index, key) {
    const track = item.track || {};
    const row = document.createElement("div");
    row.className = "row";
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.setAttribute("aria-label", `Play ${track.title || "track"}`);
    // Rows survive refreshes, so the index has to be read when tapped. The tapped row's
    // cover is remembered so it can fly up into the now-playing bar once the song starts.
    const activate = () => {
      // A song put back after Previous is not in the PC's list as read yet: it is simply next.
      if (item.returned) { skipTrack(1); return; }
      const artNode = row.querySelector(".row-art");
      if (artNode) state.flyFrom = { el: artNode.cloneNode(true), rect: artNode.getBoundingClientRect(), track, at: nowMs() };
      playAppleQueueItem(item, swipe._index);
    };
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activate();
      }
    });
    const art = rowArt(track);
    art.dataset.artKey = `${track.title || ""}|${track.artist || ""}`.toLowerCase();
    row.appendChild(art);

    const body = document.createElement("div");
    body.className = "row-body";
    const title = document.createElement("div");
    title.className = "row-title";
    setPlainText(title, track.title || "Unknown track");
    const sub = document.createElement("div");
    sub.className = "row-sub";
    setPlainText(sub, artistOnly(track.artist));
    body.append(title, sub);
    row.appendChild(body);

    const time = document.createElement("span");
    time.className = "row-time";
    time.textContent = track.duration ? fmt(track.duration) : "";
    row.appendChild(time);

    const swipe = makeSwipeRow(row, "left", "Remove", "trash", () => removeAppleQueueItem(item));
    swipe._index = item.hostIndex ?? index;
    swipe.dataset.qkey = key;
    swipe.addEventListener("click", (event) => {
      if (event.target.closest(".swipe-action")) return;
      if (swipe.classList.contains("swiped-left") || swipe.classList.contains("swiped-right")) return;
      activate();
    });
    return swipe;
  }

  function updateQueueRow(node, item, current) {
    const track = item.track || {};
    node.classList.toggle("current", sameSong(current, track));

    const title = node.querySelector(".row-title");
    if (title) setPlainText(title, track.title || "Unknown track");
    const sub = node.querySelector(".row-sub");
    if (sub) setPlainText(sub, artistOnly(track.artist));
    const time = node.querySelector(".row-time");
    if (time) time.textContent = track.duration ? fmt(track.duration) : "";

    applyRowArt(node, track);
  }

  function applyRowArt(node, track) {
    const art = node.querySelector(".row-art");
    if (!art) return;
    if (art.querySelector("img")) return;
    const cacheKey = `${track?.title || ""}|${track?.artist || ""}`.toLowerCase();
    const cached = artCache.get(cacheKey);
    const src = thumbArt(absoluteArt(track?.art) || absoluteArt(cached));
    if (!src) return;
    const img = document.createElement("img");
    img.src = src;
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    art.innerHTML = "";
    art.appendChild(img);
  }

  function renderAppleQueue(items, s) {
    if (state.panel !== "queue") {
      state.queueDirty = true;
      return;
    }
    const list = $("appleQueue");
    const loading = state.queueLoading;
    const hint = loading
      ? "Reading the queue"
      : state.queueError
        ? state.queueError
        : items.length
          ? `${items.length} song${items.length === 1 ? "" : "s"}`
          : s?.connected
            ? "Nothing queued yet"
            : "Apple Music isn't running";
    if ($("queueHint").textContent !== hint) $("queueHint").textContent = hint;

    if (loading && !items.length) {
      view.appleSig = "";
      list.innerHTML = '<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>';
      return;
    }

    const current = s?.track;
    const sig = [
      loading ? "L" : "",
      state.queueError || "",
      current?.id || "",
      items.map((item) => queueItemKey(item)).join("\u001f"),
    ].join("\u001e");
    if (sig === view.appleSig) return;
    view.appleSig = sig;
    list.querySelectorAll(".skeleton, .empty").forEach((node) => node.remove());

    if (!items.length) {
      list.innerHTML = '<div class="empty">No up-next items yet.</div>';
      view.queueArtSig = "";
      return;
    }

    // Rows on screen by song, in screen order. A song queued twice has two rows; each new
    // item takes the first row of its song that sits below the last row reused, so taking a
    // song off the top doesn't hand its twin's row up the list (which moved every row between).
    const existing = new Map();
    const bySong = new Map();
    let pos = 0;
    list.querySelectorAll(".swipe-row").forEach((node) => {
      if (node.classList.contains("queue-leaving")) return;
      const key = node.dataset.qkey;
      if (!key) return;
      existing.set(key, node);
      node._pos = pos++;
      const base = key.replace(/#\d+$/, "");
      if (!bySong.has(base)) bySong.set(base, []);
      bySong.get(base).push(node);
    });
    let lastPos = -1;
    const claim = (base) => {
      const nodes = bySong.get(base);
      if (!nodes?.length) return null;
      let i = nodes.findIndex((n) => n._pos > lastPos);
      if (i < 0) i = 0;
      const [node] = nodes.splice(i, 1);
      lastPos = Math.max(lastPos, node._pos);
      return node;
    };
    // Rows that stay glide to their new places instead of jumping when others arrive.
    const before = flipCapture(list, ".swipe-row");

    const seen = new Map();
    const wanted = new Set();
    const ordered = [];
    const created = [];
    const live = enterLive(list);

    items.forEach((item, index) => {
      const base = queueItemKey(item);
      const count = (seen.get(base) || 0) + 1;
      seen.set(base, count);
      const key = count === 1 ? base : `${base}#${count}`;
      let node = claim(base);
      if (node) node.dataset.qkey = key;
      wanted.add(node || key);
      if (!node) {
        node = buildQueueRow(item, index, key);
        if (!live) {
          node.classList.add("queue-enter");
          node.style.setProperty("--i", String(created.length));
          node.addEventListener("animationend", () => node.classList.remove("queue-enter"), { once: true });
        }
        created.push(node);
      }
      node._index = item.hostIndex ?? index;
      updateQueueRow(node, item, current);
      ordered.push(node);
    });

    // Rows that are gone collapse instead of vanishing. The stagger makes a
    // skip read as a cascade from the top of the list.
    let delay = 0;
    existing.forEach((node) => {
      if (wanted.has(node)) return;
      node.classList.add("queue-leaving");
      node.animate(
        [{ height: `${node.offsetHeight}px`, opacity: 1, transform: "none" }, { height: "0px", opacity: 0, transform: "translate3d(-24px, 0, 0)" }],
        { duration: 300, delay, easing: "cubic-bezier(0.3, 0, 0.1, 1)", fill: "forwards" }
      ).onfinish = () => node.remove();
      delay += 18;
    });

    // Reorder without re-appending nodes that are already in place, so CSS
    // marquee animations are not restarted on every refresh.
    // Rows on their way out are stepped over: counting them as "out of place" moved every
    // row on a skip (the leaving top row sat in front of all of them), which redrew the
    // whole list on the iPad like a reload.
    const settled = (n) => { while (n && n.classList?.contains("queue-leaving")) n = n.nextSibling; return n; };
    let ref = settled(list.firstChild);
    ordered.forEach((node) => {
      if (node === ref) {
        ref = settled(ref.nextSibling);
        return;
      }
      list.insertBefore(node, ref);
    });
    flipPlay(before);
    // Built while the tab flows in: these rows flow in with it, in order, from the same side.
    if (live) {
      for (const node of created) {
        const r = node.getBoundingClientRect();
        if (r.bottom < 0 || r.top > innerHeight || live.next >= ENTER.maxRows) continue;
        enterRow(node, live.dir, live.next++);
      }
    }

    if (view.queueArtSig !== sig) {
      view.queueArtSig = sig;
      void enrichQueueArt(items);
    }
  }

  // Ask the PC for a queue song's cover (shared by the Up Next rows and the swipe preload).
  // Resolves to the address, null when there is none, or undefined while a miss is cooling down.
  function lookupQueueArt(track) {
    const key = `${track.title}|${track.artist || ""}`.toLowerCase();
    const known = artCache.get(key);
    if (known) return Promise.resolve(known);
    if ((artRetry.get(key) || 0) > Date.now()) return Promise.resolve(undefined);
    let pending = artInflight.get(key);
    if (!pending) {
      pending = api(`/api/art?title=${encodeURIComponent(track.title)}&artist=${encodeURIComponent(track.artist || "")}&album=${encodeURIComponent(track.album || "")}`)
        .then((payload) => {
          const value = payload.art || null;
          if (value) artCache.set(key, value);
          else artRetry.set(key, Date.now() + 60000);
          return value;
        })
        .catch(() => {
          artRetry.set(key, Date.now() + 60000);
          return null;
        })
        .finally(() => artInflight.delete(key));
      artInflight.set(key, pending);
    }
    return pending;
  }

  async function enrichQueueArt(items) {
    const limit = Math.min(40, items.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < limit) {
        const index = cursor++;
        const track = items[index]?.track;
        if (!track || track.art || !track.title) continue;
        const key = `${track.title}|${track.artist || ""}`.toLowerCase();
        let art = artCache.get(key);
        if (!art) {
          const asked = artInflight.has(key);
          art = await lookupQueueArt(track);
          if (art === undefined) continue;
          if (!asked) await new Promise((resolve) => setTimeout(resolve, 120));
        }
        if (!art) continue;
        const artKey = `${track.title || ""}|${track.artist || ""}`.toLowerCase();
        const target = [...document.querySelectorAll("#appleQueue .row-art")]
          .find((node) => node.dataset.artKey === artKey);
        if (target && !target.querySelector("img")) {
          const img = document.createElement("img");
          img.src = thumbArt(absoluteArt(art));
          img.alt = "";
          img.loading = "lazy";
          img.decoding = "async";
          target.innerHTML = "";
          target.appendChild(img);
        }
      }
    };
    await Promise.all([worker(), worker()]);
    const missing = items.some((item) => {
      const track = item?.track;
      if (!track?.title || track.art) return false;
      const key = `${track.title}|${track.artist || ""}`.toLowerCase();
      return !artCache.get(key);
    });
    if (missing && !view.artRetryScheduled) {
      view.artRetryScheduled = true;
      setTimeout(() => {
        view.artRetryScheduled = false;
        if (state.panel === "queue") void enrichQueueArt(state.appleQueue);
      }, 60000);
    }
  }

  function renderLocalQueue(items) {
    const wrap = $("localQueueWrap");
    wrap.hidden = items.length === 0;
    if (!items.length) {
      view.localSig = "";
      $("localQueue").innerHTML = "";
      return;
    }
    const sig = items.map((item) => `${item.key}\u001d${item.track?.title || ""}\u001d${item.track?.artist || ""}`).join("\u001f");
    if (sig === view.localSig) return;
    view.localSig = sig;

    const list = $("localQueue");
    list.innerHTML = "";
    items.forEach((item, index) => {
      const row = document.createElement("div");
      row.className = "row";
      const activate = () => send({ cmd: CMD.QUEUE_PLAY_NOW, id: item.key, track: item.track });
      row.appendChild(rowArt(item.track));
      const body = document.createElement("div");
      body.className = "row-body";
      const title = document.createElement("div");
      title.className = "row-title";
      setPlainText(title, item.track.title);
      const sub = document.createElement("div");
      sub.className = "row-sub";
      setPlainText(sub, item.track.artist || "");
      body.append(title, sub);
      row.appendChild(body);
      const actions = document.createElement("div");
      actions.className = "row-actions";
      const play = document.createElement("button");
      play.className = "icon-btn";
      play.type = "button";
      play.setAttribute("aria-label", "Play now");
      play.innerHTML = icon("play");
      play.onclick = (event) => {
        event.stopPropagation();
        activate();
      };
      const more = document.createElement("button");
      more.className = "icon-btn";
      more.type = "button";
      more.setAttribute("aria-label", "More actions");
      more.innerHTML = icon("more");
      more.onclick = (event) => {
        event.stopPropagation();
        openMenu(more, [
          { label: "Play now", action: () => send({ cmd: CMD.QUEUE_PLAY_NOW, id: item.key, track: item.track }) },
          { label: "Move up", action: () => index > 0 && send({ cmd: CMD.QUEUE_MOVE, id: item.key, to: index - 1 }) },
          { label: "Move down", action: () => index < items.length - 1 && send({ cmd: CMD.QUEUE_MOVE, id: item.key, to: index + 1 }) },
          { label: "Remove", danger: true, action: () => removeLocalQueueItem(item) },
        ]);
      };
      actions.append(play, more);
      row.appendChild(actions);
      const swipe = makeSwipeRow(row, "left", "Remove", "trash", () => removeLocalQueueItem(item));
      row.onclick = () => { if (!swipe.classList.contains("swiped-left")) activate(); };
      list.appendChild(swipe);
    });
  }

  function renderDevices(devices) {
    const sig = devices.map((d) => `${d.id}|${d.isDefault ? 1 : 0}|${d.name}`).join("\u001f");
    if (sig === view.deviceSig) return;
    view.deviceSig = sig;

    const list = $("deviceList");
    // The check mark slides from the old output to the new one.
    const oldCheck = list.querySelector(".check")?.getBoundingClientRect();
    list.innerHTML = "";
    list.setAttribute("role", "radiogroup");
    list.setAttribute("aria-label", "Audio outputs");
    if (!devices.length) {
      list.innerHTML = '<div class="empty">No audio outputs found.</div>';
      return;
    }
    devices.forEach((device) => {
      const row = document.createElement("div");
      row.className = `device-row${device.isDefault ? " active" : ""}`;
      const iconName = deviceIcon(device.kind);
      row.innerHTML = `<span class="device-icon">${icon(iconName)}</span>`;
      const name = document.createElement("div");
      name.className = "device-name";
      const strong = document.createElement("strong");
      setPlainText(strong, device.name);
      const kind = document.createElement("span");
      kind.textContent = device.isDefault ? "Default" : device.kind;
      name.append(strong, kind);
      row.appendChild(name);
      if (device.isDefault) {
        const check = document.createElement("span");
        check.className = "check";
        check.innerHTML = icon("check");
        row.appendChild(check);
      }
      row.tabIndex = 0;
      row.setAttribute("role", "radio");
      row.setAttribute("aria-checked", device.isDefault ? "true" : "false");
      row.setAttribute("aria-label", `${device.name}${device.isDefault ? ", default output" : ""}`);
      const choose = () => send({ cmd: CMD.OUTPUT, id: device.id });
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          choose();
        }
      });
      row.onclick = choose;
      list.appendChild(row);
    });
    const check = list.querySelector(".check");
    if (check && oldCheck && oldCheck.height > 0 && !reducedMotion) {
      const now = check.getBoundingClientRect();
      const dy = oldCheck.top - now.top;
      if (Math.abs(dy) > 1) {
        check.style.animation = "none";
        const { easing, duration } = springFor("pop");
        check.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration, easing });
      }
    }
  }

  // FLIP for lists: remember where rows were, then after the DOM changes slide each row
  // from its old place to its new one.
  function flipCapture(list, selector) {
    const tops = new Map();
    list.querySelectorAll(selector).forEach((node) => tops.set(node, node.getBoundingClientRect().top));
    return tops;
  }

  function flipPlay(tops) {
    if (reducedMotion || !tops.size) return;
    const { easing, duration } = springFor("snappy");
    tops.forEach((top, node) => {
      if (!node.isConnected || node.classList.contains("queue-leaving")) return;
      const dy = top - node.getBoundingClientRect().top;
      if (Math.abs(dy) < 1) return;
      node.animate([{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }], { duration, easing, composite: "add" });
    });
  }

  // A loose copy (made before its source left the page) flies to `toEl`'s spot.
  function flyLoose(copy, a, toEl) {
    const b = shownRect(toEl);
    if (!b || reducedMotion) return;
    Object.assign(copy.style, {
      position: "fixed", left: `${a.left}px`, top: `${a.top}px`, width: `${a.width}px`, height: `${a.height}px`,
      margin: "0", right: "auto", bottom: "auto", transformOrigin: "0 0",
      zIndex: "45", pointerEvents: "none",
    });
    document.body.appendChild(copy);
    const was = toEl.style.visibility;
    toEl.style.visibility = "hidden";
    const { easing, duration } = springFor("pop");
    const anim = copy.animate([
      { transform: "none" },
      { transform: `translate(${b.left - a.left}px, ${b.top - a.top}px) scale(${b.width / a.width}, ${b.height / a.height})` },
    ], { duration, easing, fill: "both" });
    let over = false;
    const done = () => { if (over) return; over = true; toEl.style.visibility = was; copy.remove(); };
    anim.onfinish = done;
    anim.oncancel = done;
    setTimeout(done, duration + 400);
  }

  // ==========================================================================
  // Panels / bottom sheet
  // ==========================================================================
  const lerp = (a, b, t) => a + (b - a) * t;

  // The selected dock item is a small glass drop that slides between buttons.
  const DROP = { x: null, w: null, scale: null };

  // A tab's resting box on screen. getBoundingClientRect() includes the press effect, which
  // scales a held button to 84%, so the capsule measured mid-press settled too small.
  function tabBox(button) {
    const dock = button.offsetParent;
    if (!dock) return button.getBoundingClientRect();
    const d = dock.getBoundingClientRect();
    return { x: d.left + dock.clientLeft + button.offsetLeft, width: button.offsetWidth };
  }

  function placeDrop() {
    if (!state.panel || !DROP.x) return;
    const button = document.querySelector(`.tab-btn[data-tab="${state.panel}"]`);
    if (!button) return;
    const rect = tabBox(button);
    if (DROP.scale.value < 0.02) {
      DROP.x.jump(rect.x);
      DROP.w.jump(rect.width);
    } else {
      DROP.x.to(rect.x);
      DROP.w.to(rect.width);
    }
  }

  function aimDrop(x, w) {
    if (DROP.scale.value < 0.02) {
      DROP.x.jump(x);
      DROP.w.jump(w);
    } else {
      DROP.x.to(x);
      DROP.w.to(w);
    }
    Motion.wake();
  }

  function settleDrop() {
    if (state.panel) {
      placeDrop();
      DROP.scale.to(1);
    } else {
      DROP.scale.to(0, undefined, SPRINGS.dismiss);
    }
  }

  // Like the iOS tab bar: pressing a tab inflates the glass over that whole tab, and it can be
  // dragged along the bar; letting go selects whichever tab it is over.
  function initDockDrag() {
    const dock = $("dock");
    let drag = null;
    let suppressClick = false;

    dock.addEventListener("pointerdown", (event) => {
      const tab = event.target.closest(".tab-btn");
      if (!tab || (event.pointerType === "mouse" && event.button !== 0)) return;
      // A second finger while one is already dragging is ignored, so the first one still
      // gets to finish and snap the capsule.
      if (drag && drag.id !== event.pointerId) return;
      // Tab positions stay fixed during a gesture. Read them before moving the glass.
      const boxes = [...dock.querySelectorAll(".tab-btn")].map(button => ({ button, ...tabBox(button) }))
        .filter(box => box.width > 0).sort((a, b) => a.x - b.x);
      const r = boxes.find(box => box.button === tab);
      if (!r) return;
      drag = { id: event.pointerId, startX: event.clientX, moved: false, tab, boxes, bar: dock.getBoundingClientRect() };
      aimDrop(r.x, r.width);
      DROP.scale.to(1.08);
      // The tab opens the moment the finger lands, not when it lifts (user: switches took a
      // long time to start). Sliding on still picks whichever tab the finger is let go over.
      if (tab.dataset.tab !== state.panel) {
        drag.opened = true;
        suppressClick = true;
        openPanel(tab.dataset.tab);
      }
    });

    dock.addEventListener("pointermove", (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      if (!drag.moved) {
        if (Math.abs(event.clientX - drag.startX) < 8) return;
        drag.moved = true;
        try { dock.setPointerCapture(event.pointerId); } catch (e) { /* ignore */ }
      }
      const { boxes, bar } = drag;
      const r = boxes.find((box, i) => i === boxes.length - 1 ||
        event.clientX < (box.x + box.width + boxes[i + 1].x) / 2);
      drag.tab = r.button;
      // The glass follows the finger, with a pull toward the tab it is over.
      const follow = event.clientX - r.width / 2;
      const x = clamp(lerp(follow, r.x, 0.3), bar.left + 4, bar.right - 4 - r.width);
      aimDrop(x, r.width);
    });

    const finish = (event, cancelled) => {
      if (!drag || event.pointerId !== drag.id) return;
      const { moved, tab, opened } = drag;
      drag = null;
      try { dock.releasePointerCapture(event.pointerId); } catch (e) { /* ignore */ }
      // Already opened on touch-down: the click that follows must not open it again.
      if (opened && !moved) setTimeout(() => { suppressClick = false; }, 80);
      if (moved) {
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 80);
        if (!cancelled && tab.dataset.tab !== state.panel) openPanel(tab.dataset.tab);
        else settleDrop();
      } else if (cancelled || state.panel) {
        settleDrop();
      }
    };
    // Listen on the whole window: a finger that slides off the bar before the drag is
    // recognised lifts somewhere else, and the dock never heard about it, leaving the
    // capsule inflated and stretched wherever it was. finish() ignores repeat calls.
    for (const target of [dock, window]) {
      target.addEventListener("pointerup", (event) => finish(event, false));
      target.addEventListener("pointercancel", (event) => finish(event, true));
    }
    const abandon = () => {
      if (!drag) return;
      drag = null;
      suppressClick = false;
      settleDrop();
    };
    window.addEventListener("blur", abandon);
    window.addEventListener("resize", abandon);
    document.addEventListener("visibilitychange", abandon);
    dock.addEventListener("click", (event) => {
      if (!suppressClick) return;
      event.stopPropagation();
      event.preventDefault();
    }, true);
  }

  // ==== BEGIN shared lyrics component ====
  // am-lyrics (the lyrics inside Apple Music) runs its own copy of everything from here to
  // END. Change it here, then run projects/am-lyrics/sync-page.py; see projects/am-lyrics/NOTE-lyrics-sync.md.
  // ==========================================================================
  // Lyrics. The PC fetches the words (from Apple Music's own saved files when it
  // can, the web otherwise) and this page lines them up with the song position
  // it already has, so nothing here touches Apple Music.
  // ==========================================================================
  const LYR = {
    key: "",
    seenKey: "",
    askedDuration: 0,
    seq: 0,
    status: "",
    data: null,
    timed: false,
    rows: [],
    foot: null,
    cache: new Map(),
    recheck: 0,
    anchor: -2,
    lit: "",
    raf: 0,
    lastFrame: 0,
    lastPos: -1,
    // The lyrics keep their own clock. Each update from the PC says "the song is at X";
    // an update that was held up on the way makes the song look further back than it is,
    // never further on, so the furthest-on of the last few updates is the truest one.
    // Following that instead of every update keeps the highlight from stuttering.
    clock: { valid: false, playing: false, rate: 1, id: "", pos: 0, samples: [], target: 0, offset: 0, settleUntil: 0, wasSeeking: false },
    offset: 0,
    offsetKey: "amr.lyricsOffset",
    browsing: false,
    browsingUntil: 0,
    layoutDirty: true,
    viewH: 0,
    focus: 0,
    moving: new Set(),
    romanRequest: 0,
    romanWorkerReady: null,
    romanJob: null,
    romanWorker: null,
    romanWorkerEpoch: 0,
    romanGeneratingFor: null,
    romanLabel: null,
    suspended: true,
    blurQueue: new Map(),
    settling: new Map(),  // just-sung line -> { at, w0 }: when it left, each letter's swell then
    looks: new Map(),
    lookBrowsing: false,
    slide: { x: 0, v: 0, raw: 0, at: -1e9, playing: false, id: "" },
    frameDt: 0,
    windowDue: false,
  };

  // Brightness of a letter: not sung yet, sung earlier in the line, being sung now.
  const LY_UNSUNG = 0.34;
  // Sung letters sit well above the other lines (0.3), so the sung part of the line reads
  // clearly; 0.7 was too close to them on the phone and the iPad.
  const LY_SUNG = 0.84;
  const LY_NOW = 1;
  // How many letters either side of the sung point swell with it.
  const LY_RADIUS = 3.6;
  const LY_SWELL_SPRING = { response: 0.32, ratio: 0.64 };

  // Japanese, Chinese and Korean have no spaces, so their syllables must be free to wrap.
  const CJK = /[぀-ヿ㐀-鿿豈-﫿가-힯]/;
  // Scripts whose letters join up or stack; splitting them into single letters breaks them.
  const JOINED_SCRIPT = /[֐-ࣿऀ-෿ក-៿]/;
  const graphemes = (() => {
    try {
      const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
      return (text) => Array.from(segmenter.segment(text), (part) => part.segment);
    } catch (e) {
      return (text) => Array.from(text);
    }
  })();

  function readLyricOffset(key) {
    try { return clamp(Number(localStorage.getItem(key)) || 0, -3, 3); } catch (e) { return 0; }
  }

  function noteLyricClock(s, receivedAt) {
    const c = LYR.clock;
    const rate = playbackRate(s);
    const id = s.track?.id || "";
    const pos = Number(s.position) || 0;
    const now = nowMs();
    // A tap on play or pause changes the button at once, but the music only follows once
    // the PC has acted on it. The lyrics wait for the PC: frozen from the tap, and moving
    // again only when the PC says it is playing, from the point it says it resumed at.
    const shown = effectivePlaying(s);
    const pending = state.pendingPlay;
    // Confirmed once a report sent after the tap agrees; it then stays confirmed, since
    // Apple Music can briefly report the old state again.
    if (pending && receivedAt > pending.at && !!s.playing === pending.playing) pending.confirmed = true;
    const fromHost = !pending || !!pending.confirmed;
    const playing = (pending ? pending.playing && fromHost : shown) && !s.buffering;
    if (state.pendingSeek) { c.valid = false; c.wasSeeking = true; return; }
    const sameTrack = c.valid && c.id === id;
    const current = c.playing ? now / 1000 * (c.rate || 1) + c.offset : c.pos;
    const fresh = c.lastAt !== receivedAt;
    const age = playing ? Math.max(0, (now - receivedAt) / 1000) * rate : 0;
    const reported = pos + age;
    const handover = (sameTrack && c.playing !== playing) || c.wasSeeking;
    const rateChanged = (c.rate || 1) !== rate;
    if (!sameTrack || handover || rateChanged) {
      // Pause/resume keeps the point already on screen. After our own seek, use the
      // seek bar's confirmed position so an old report cannot undo the scrub.
      // On resume the PC's own position is the better one: it knows where the music
      // stopped and when it started again, while this device only saw the taps.
      const carried = c.wasSeeking ? state.clock.base : current;
      const resuming = handover && !c.wasSeeking && playing;
      const anchor = handover && !resuming && !rateChanged && Math.abs(reported - carried) < 2.5 ? carried : reported;
      c.pos = anchor;
      c.offset = c.target = anchor - now / 1000 * rate;
      c.samples = [];
      c.settleUntil = handover ? now + 1500 : 0;
      c.wasSeeking = false;
    } else if (!playing) {
      // Once the PC says it is paused, take the point it stopped at: the music ran on for
      // a moment after a tap, and this device froze a moment late after a pause on the PC.
      // The PC repeats the same held point, so this does not wander.
      if (fresh && fromHost && !s.playing && Math.abs(pos - c.pos) < 2.5) c.pos = pos;
      else if (fresh && Math.abs(pos - c.pos) > 1.5) c.pos = pos;
      c.samples.length = 0;
    } else if (fresh) {
      // Song position minus this device's clock: one fixed number while a song plays.
      const sample = pos - receivedAt / 1000 * rate;
      const rev = s.clockRev ?? c.rev;
      if (rev !== c.rev) {
        // The PC worked the position out afresh (usually the song's start being pinned
        // down or a seek). Older samples describe another clock. Follow the corrected
        // point immediately rather than spending seconds sliding toward it.
        c.samples = [sample];
        c.target = sample;
        c.offset = sample;
        c.settleUntil = 0;
      } else if (Math.abs(sample - c.target) > 2.5) {
        c.samples = [sample];
        c.offset = c.target = sample;
        c.settleUntil = 0;
      } else if (now >= c.settleUntil) {
        c.samples.push(sample);
        if (c.samples.length > 12) c.samples.shift();
        c.target = Math.max(...c.samples);
        // Just after a fresh start (opening the app, a new song) the first reading is
        // often one that waited behind the page loading, so it reads behind. Readings
        // only ever arrive late, never early, so jump forward instead of gliding.
        if (c.samples.length <= 8 && c.target - c.offset > 0.12) c.offset = c.target;
      }
    }
    c.lastAt = receivedAt;
    c.rev = s.clockRev;
    c.valid = true;
    c.playing = playing;
    c.rate = rate;
    c.id = id;
  }

  // Apple's own clock (embed only). The am-lyrics DLL inside Apple Music posts the moment
  // Apple starts each of its lyric lines. Apple's own file says when that line starts, so that
  // is where the song is: the gap to this page's clock is kept as a shift, and lyricSlide
  // springs the change in. The line's start in lyrics from elsewhere (Apple's word by word file
  // for another release included) is no measure of that: each line differs a little, and
  // following them made the timing jump back and forth at every line.
  const APPLE_SYNC = { shift: 0, key: "", lines: 0, last: null, lastAt: 0, data: null, seekTo: null };

  // Apple's own lines for this song, or none when they are not known.
  const appleLines = (data) => data?.appleLines || (data?.source === "Apple Music" && data.lines) || [];
  // Apple's line with these words that starts nearest to `near`. Further out than 4 s, the text
  // matched some other repeat of the line.
  function appleLineNear(data, text, near) {
    const want = normLine(text);
    let best = null;
    let bestGap = 4;
    if (want) for (const line of appleLines(data)) {
      const gap = Math.abs(line.t - near);
      if (gap <= bestGap && normLine(lineText(line)) === want) { bestGap = gap; best = line; }
    }
    return best;
  }
  // The line as the lyrics file wrote it, adlibs in brackets included.
  const lineText = (line) => line.full || line.text || line.words?.map((word) => word.x || "").join("") || "";
  const normLine = (text) => String(text || "").normalize("NFKC").replace(/[\s\u200b-\u200d\u2060\p{P}\p{S}]/gu, "").toLowerCase();

  function appleLineStarted(text) {
    const data = LYR.data;
    if (!LYR.timed || !data?.lines?.length) return;
    const at = nowMs();
    const raw = rawLyricPosition(at);
    // Just after a tapped line, Apple is wherever it was sent, not where this page's clock
    // still thinks the song is, so match near the tapped line instead.
    const seeking = APPLE_SYNC.seekTo !== null && at - APPLE_SYNC.seekAt < 5000;
    const best = appleLineNear(data, text, seeking ? APPLE_SYNC.seekTo : raw - LYR.offset);
    if (!best) return;
    // When Apple moves on, the line that just finished can send one late notice of its own.
    // Taken as a start, it would pull the clock back and replay that line, so a line at or
    // before the last one, this soon after it, is ignored. A tapped line is never stray.
    const tapped = seeking && Math.abs(best.t - APPLE_SYNC.seekTo) < 0.01;
    if (tapped) APPLE_SYNC.seekTo = null;
    if (!tapped && APPLE_SYNC.key === LYR.key && APPLE_SYNC.last && best.t <= APPLE_SYNC.last.t && at - APPLE_SYNC.lastAt < 1500) return;
    // Seek check: after a jump, the next line should come exactly the lyrics' gap later. Any
    // shortfall is how far into the line the jump really landed.
    const lines = appleLines(data);
    const index = lines.indexOf(best);
    const jump = APPLE_SYNC.jump;
    if (jump && jump.key === LYR.key && index === jump.index + 1 && at - jump.at < 20000) {
      const into = (best.t - jump.t) - (at - jump.at) / 1000;
      RLOG.add("lyrics", `seek check: landed ${into.toFixed(2)}s into the line (${jump.how})`);
      APPLE_SYNC.jump = null;
    }
    const lastIndex = APPLE_SYNC.last && APPLE_SYNC.key === LYR.key ? lines.indexOf(APPLE_SYNC.last) : -1;
    if (index !== lastIndex + 1) APPLE_SYNC.jump = { index, t: best.t, at, key: LYR.key, how: tapped ? "tapped here" : "jump from elsewhere" };
    APPLE_SYNC.last = best;
    APPLE_SYNC.lastAt = at;
    // Without the Earlier/Later adjustment, which is already in raw: measured against it, the
    // shift took the adjustment straight back out at the next line.
    APPLE_SYNC.shift = best.t - (raw - LYR.offset);
    APPLE_SYNC.data = data;
    APPLE_SYNC.key = LYR.key;
    APPLE_SYNC.rev = LYR.clock.rev;
    if (APPLE_SYNC.lines++ % 10 === 0) RLOG.add("lyrics", `apple clock shift ${APPLE_SYNC.shift.toFixed(3)}s`);
  }
  if (EMBED && window.chrome?.webview) {
    window.chrome.webview.addEventListener("message", (event) => {
      if (event.data?.type === "appleLine") appleLineStarted(event.data.text);
      // Apple has no such line (lyrics from elsewhere): seek the usual way instead.
      if (event.data?.type === "seekMiss" && APPLE_SYNC.pendingSeek !== undefined) state.seekToSeconds?.(APPLE_SYNC.pendingSeek);
    });
  }

  function lyricPosition(now) {
    const raw = rawLyricPosition(now);
    // The shift was measured against the PC's clock as it was. When the PC corrects its
    // clock (a new revision), that correction already covers the same gap: keeping the old
    // shift as well counted it twice (lyrics fell behind, then sprang back at the next line).
    const current = EMBED && APPLE_SYNC.key === LYR.key && LYR.key && APPLE_SYNC.data === LYR.data && APPLE_SYNC.rev === LYR.clock.rev;
    return raw + (current ? APPLE_SYNC.shift : 0);
  }

  function rawLyricPosition(now) {
    const c = state.clock;
    if (state.seeking && c.duration > 0) return Number($("seek").value) / 1000 * c.duration + LYR.offset;
    const own = LYR.clock;
    if (own.valid && !state.pendingSeek) {
      const at = own.playing ? now / 1000 * (own.rate || 1) + own.offset : own.pos;
      return (c.duration > 0 ? Math.min(c.duration, at) : at) + LYR.offset;
    }
    // Mid-seek, or before the first update: fall back to the seek bar's clock.
    const alive = state.wsOpen || (state.lastStateAt > 0 && now - state.lastStateAt < 4000);
    const base = c.playing && alive ? c.base + (now - c.at) / 1000 * (c.rate || 1) : c.base;
    return (c.duration > 0 ? Math.min(c.duration, base) : base) + LYR.offset;
  }

  function showLyricsStatus(kind) {
    cancelRomanization();
    if (LYR.raf) cancelAnimationFrame(LYR.raf);
    LYR.raf = 0;
    LYR.moving.clear();
    LYR.romanLabel = null;
    LYR.status = kind;
    LYR.data = null;
    LYR.timed = false;
    LYR.rows = [];
    LYR.foot = null;
    $("lyricsBody").textContent = "";
    const box = $("lyricsState");
    box.textContent = "";
    const add = (tag, text) => {
      const node = document.createElement(tag);
      node.textContent = text;
      box.appendChild(node);
      return node;
    };
    if (kind === "loading") {
      const skeleton = document.createElement("div");
      skeleton.className = "ly-skel";
      [86, 64, 78, 52].forEach((width, i) => {
        const bar = document.createElement("i");
        bar.style.width = `${width}%`;
        bar.style.setProperty("--i", String(i));
        skeleton.appendChild(bar);
      });
      box.appendChild(skeleton);
      box.setAttribute("aria-label", "Loading lyrics");
      return;
    }
    box.removeAttribute("aria-label");
    if (kind === "idle") {
      add("h3", "No song playing");
      add("p", "Lyrics show up here once something plays.");
    } else if (kind === "none") {
      add("h3", "No lyrics for this one");
      add("p", "It may be an instrumental, or too new to have any yet.");
    } else {
      add("h3", "Couldn't get the lyrics");
      add("p", "Nothing answered. Check the internet connection, then try again.");
      const retry = add("button", "Try again");
      retry.type = "button";
      retry.className = "text-btn";
      retry.onclick = () => { LYR.key = ""; syncLyrics(); };
    }
  }

  function syncLyrics() {
    if (state.panel !== "lyrics") { suspendLyrics(); return; }
    const track = state.data?.track;
    const key = track?.title ? (track.id || `${track.title}|${track.artist}`) : "";
    if (key !== LYR.seenKey) LYR.seenKey = key;
    const duration = key ? Number(state.data.duration) || Number(track.duration) || 0 : 0;
    // Right after a song change the PC can still report the last song's length for a
    // moment. Lyrics fetched with that could be for the wrong version, so when the length
    // settles on something else, they are fetched again.
    const lengthMoved = duration > 0 && Math.abs(duration - LYR.askedDuration) > 2;
    if (key && key === LYR.key && !lengthMoved) { startLyricLoop(); return; }
    if (!key) {
      LYR.key = "";
      LYR.seq++;
      clearTimeout(LYR.recheck);
      if (LYR.status !== "idle") showLyricsStatus("idle");
      return;
    }
    // Start immediately. A corrected duration triggers another lookup above.
    void loadLyrics(track, key, duration);
  }

  function lyricsQuery(track, duration) {
    return `/api/lyrics?${new URLSearchParams({
      title: track.title, artist: track.artist || "", album: track.album || "", duration: String(Math.round(duration)),
    })}`;
  }

  async function loadLyrics(track, key, duration) {
    LYR.key = key;
    LYR.askedDuration = duration;
    const seq = ++LYR.seq;
    clearTimeout(LYR.recheck);
    const cacheKey = `${key}|${Math.round(duration)}`;
    const remember = (data) => {
      if (LYR.cache.size >= 12 && !LYR.cache.has(cacheKey)) LYR.cache.delete(LYR.cache.keys().next().value);
      LYR.cache.set(cacheKey, data);
    };
    // Retry missing/fallback lyrics and accept more detailed timing. At equal
    // timing detail, keep successful remote lyrics over the Windows app's copy.
    let shown = null;
    let asking = true, poked = false;
    const lookAgain = (attempt, delay) => {
      clearTimeout(LYR.recheck);
      if (attempt >= 5) return;
      // Nothing beats Apple's own word-by-word lyrics for this very song: no more looking.
      if (shown?.timing === TIMING.WORD && shown.source === "Apple Music" && !shown.local) return;
      LYR.recheck = setTimeout(async () => {
        if (seq !== LYR.seq || state.panel !== "lyrics") return;
        let next = null;
        asking = true;
        try { next = await api(lyricsQuery(track, duration), "GET", undefined, 25000); } catch (e) { /* the next try may work */ }
        if (seq !== LYR.seq) return;
        // Apple's line starts often arrive after the lyrics. They set the clock, nothing is redrawn.
        if (shown && next?.appleLines) shown.appleLines = next.appleLines;
        if (preferLyricResult(shown, next)) {
          shown = next;
          remember(next);
          setLyrics(next);
        } else if (next && !shown && LYR.status === "error") {
          showLyricsStatus("none");  // answered now, and there are none
        }
        answered(attempt + 1);
      }, delay ?? [2000, 5000, 12000, 30000, 60000][attempt]);
    };
    // Something new to look at (Apple Music just saved a lyric file). While an answer is still
    // on its way this is only noted, so that answer's own slower retry cannot replace it.
    LYR.poke = () => {
      if (seq !== LYR.seq) return;
      if (asking) poked = true;
      else lookAgain(0, 100);
    };
    const answered = (attempt) => {
      asking = false;
      const again = poked;
      poked = false;
      if (again) lookAgain(0, 100);
      else lookAgain(attempt);
    };

    const cached = LYR.cache.get(cacheKey);
    if (cached) { shown = cached; setLyrics(cached); answered(0); return; }
    showLyricsStatus("loading");
    try {
      const data = await api(lyricsQuery(track, duration), "GET", undefined, 25000);
      if (seq !== LYR.seq) return;
      if (data && Array.isArray(data.lines) && data.lines.length) {
        shown = data;
        remember(data);
        setLyrics(data);
      } else {
        // Apple's own lyrics can arrive a moment after the websites' "nothing": keep looking
        // busy that long before saying there are none.
        setTimeout(() => {
          if (seq === LYR.seq && !shown && LYR.status === "loading") showLyricsStatus("none");
        }, 2500);
      }
      answered(0);
    } catch (e) {
      if (seq !== LYR.seq) return;
      showLyricsStatus("error");
      answered(0);
    }
  }

  function preferLyricResult(current, candidate) {
    if (!candidate?.lines?.length || candidate.timing === TIMING.NONE) return false;
    if (!current?.lines?.length) return true;
    const order = { [TIMING.WORD]: 3, [TIMING.LINE]: 2, [TIMING.PLAIN]: 1 };
    const rank = (data) => (order[data.timing] || 0) * 10
      + (data.source === "Apple Music" ? 3 : /lrc\.red/i.test(data.source || "") ? 2 : /LyricsPlus/i.test(data.source || "") ? 1 : 0);
    const timing = (data) => order[data.timing] || 0;
    if (timing(candidate) !== timing(current)) return timing(candidate) > timing(current);
    if (!!candidate.local !== !!current.local) return !candidate.local;
    // The same lyrics, since lined up with Apple's own line starts.
    if (candidate.source === current.source && candidate.aligned && !current.aligned) return true;
    return rank(candidate) > rank(current);
  }

  const romanPref = () => { try { return localStorage.getItem("amr.lyricsRoman") !== "0"; } catch (e) { return true; } };
  const cleanPref = () => { try { return localStorage.getItem("amr.lyricsClean") === "1"; } catch (e) { return false; } };

  // Explicit words, matched at the start of a word ("fucking" and "motherfucker" are caught
  // by their stems). Short words that start ordinary ones (ass, cock, dick, hoe) only match whole.
  const EXPLICIT = new RegExp(
    "\\b(?:(?:mother)?f+u+c+k\\w*|f\\*+k\\w*|sh[i1]t(?:s|ty|tier|tiest|ting|ted|head\\w*|face\\w*|load\\w*|show\\w*|storm\\w*|hole\\w*|bag\\w*|hot|list|less|ter|z)?|bullshit\\w*|bitch\\w*|cunt\\w*|pussy|pussies|" +
    "asshole\\w*|dumbass|jackass|ass|asses|dick|dicks|dickhead\\w*|cock|cocks|cocksucker\\w*|nigg(?:a|er|as|ers|az)\\b|" +
    "whore\\w*|slut\\w*|fag|fags|faggot\\w*|twat\\w*|wank\\w*|hoe(?!-down)|hoes|bastard\\w*|tits|titt(?:y|ie|ies))(?!\\w)", "gi");

  // Keeps the first letter and stars the rest: "fucking" becomes "f******". The letter count
  // stays the same, so word timing and the letter-by-letter highlight still line up.
  function starWord(match) {
    return match[0] + "*".repeat(match.length - 1);
  }

  function cleanLyricText(text) {
    return typeof text === "string" ? text.replace(EXPLICIT, starWord) : text;
  }

  // Word-timed lines are split into syllables ("fuck" + "ing"), so the syllables of each word
  // are joined, matched as one, then the stars are handed back syllable by syllable.
  function cleanLyricSource(source) {
    const out = { ...source, text: cleanLyricText(source.text) };
    if (!source.words?.length) return out;
    const words = source.words.map((w) => ({ ...w }));
    let start = 0;
    for (let i = 0; i < words.length; i++) {
      const joined = words[i].j === true && i < words.length - 1;
      if (joined) continue;
      const group = words.slice(start, i + 1);
      const whole = group.map((w) => String(w.x ?? "")).join("");
      const masked = cleanLyricText(whole);
      if (masked !== whole) {
        let at = 0;
        for (const w of group) {
          const len = String(w.x ?? "").length;
          w.x = masked.slice(at, at + len);
          at += len;
        }
      }
      start = i + 1;
    }
    out.words = words;
    return out;
  }

  // The words of a line as ordinary text, joined the way buildLyricWords joins them.
  function lyricWordsText(words) {
    let out = "";
    words.forEach((word, i) => {
      out += word.x;
      if (!(word.j === true && i < words.length - 1)) out += " ";
    });
    return out.trim();
  }

  // Builds the letters of a plain-text line (see setLyrics) or puts it back to plain text.
  function upgradeLyricRow(row) {
    if (row.built || !row.pending.length) return;
    row.built = true;
    row.pending.forEach((p, i) => { p.node.textContent = ""; buildLyricWords(p.node, p.words, row, i); });
  }

  function downgradeLyricRow(row) {
    if (!row.built) return;
    row.built = false;
    row.pending.forEach((p) => { p.node.textContent = p.text; });
    row.letters = [];
    row.syls = [];
    row.waves = [];
    row.bump = null;
    row.prepared = 0;
    row.painted = false;
    row.paintPos = undefined;
  }

  // Keeps letters built only around the line being sung. A change in the lines above the
  // reading spot would nudge everything below, so the scroll is corrected by the same amount.
  // While the song plays on normally, letters are built one line per frame between glides
  // (`few`), so a line change does not also pay for building and measuring.
  function windowLyricRows(a, few = false) {
    const rows = LYR.rows;
    if (!LYR.windowed || !rows.length) { LYR.windowDue = false; return; }
    const centre = clamp(a, 0, rows.length - 1);
    const up = [], down = [];
    rows.forEach((row, i) => {
      if (!row.pending.length) return;
      if (i >= centre - 6 && i <= centre + 10) { if (!row.built) up.push(row); }
      else if ((i < centre - 14 || i > centre + 22) && row.built && row.state !== "on") down.push(row);
    });
    LYR.windowDue = false;
    if (!up.length && !down.length) return;
    if (few) {
      const total = up.length + down.length;
      if (up.length) up.length = 1;
      down.length = Math.min(down.length, up.length ? 0 : 1);
      LYR.windowDue = total > up.length + down.length;
    }
    const ref = rows[centre].el;
    const before = ref.offsetTop;
    const list = few ? [...up, ...down] : [];
    const heights = list.map((row) => row.el.offsetHeight);
    up.forEach(upgradeLyricRow);
    down.forEach(downgradeLyricRow);
    const shift = ref.offsetTop - before;
    if (shift) $("tab-lyrics").scrollTop += shift;
    // Same heights as before: nothing else moved, so there is nothing to measure again.
    if (!few || shift || list.some((row, i) => row.el.offsetHeight !== heights[i])) LYR.layoutDirty = true;
  }

  // One span per letter, so each can brighten and swell by itself. `part` keeps the swell
  // from spilling between the main line, its romanised copy and its background vocals.
  // A syllable is one unbreakable box, so "(Bou-bou-bou-bou-bound" ran off the right
  // edge. Cut such syllables after each hyphen, sharing the
  // time by letter count; the grouping below then allows a line break after a hyphen.
  function splitHyphenated(words) {
    const out = [];
    for (const word of words) {
      const x = String(word.x || "");
      const parts = x.match(/[^-‐–]*[-‐–]+|[^-‐–]+$/g);
      if (!parts || parts.length < 2 || parts.join("") !== x) { out.push(word); continue; }
      const t = Number(word.t) || 0;
      const e = Math.max(Number(word.e) || 0, t);
      const total = parts.reduce((n, p) => n + p.length, 0);
      let at = 0;
      parts.forEach((p, k) => {
        const last = k === parts.length - 1;
        const start = t + (e - t) * at / total;
        at += p.length;
        out.push({ ...word, x: p, t: start, e: last ? e : t + (e - t) * at / total, j: last ? word.j : true });
      });
    }
    return out;
  }

  // How wide the fade at the sung edge is, in letters, like Apple Music's own lyrics: about
  // one full-width (Korean, Japanese, Chinese) letter, or two narrow ones. A joined script
  // is one box per word, so its fade is a share of that box.
  function lyricSoftness(text) {
    const n = graphemes(text).length;
    if (n > 2) return Math.min(1, 2 / n);
    return /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/.test(text) ? 1.1 : 2;
  }

  function buildLyricWords(parent, words, row, part) {
    let group = null;
    words = splitHyphenated(words);
    words.forEach((word, i) => {
      const span = document.createElement("span");
      span.className = "ly-syl";
      const t = Number(word.t) || 0;
      const e = Math.max(Number(word.e) || 0, t + 0.05);
      const syl = { el: span, t, e, hold: Math.max(e, t + 0.2), held: e - t >= 1.05, glow: false, i0: row.letters.length, n: 0, part };
      const pieces = JOINED_SCRIPT.test(word.x) ? [word.x] : graphemes(word.x);
      for (const piece of pieces) {
        if (!piece.trim()) { span.appendChild(document.createTextNode(piece)); continue; }
        const letter = document.createElement("span");
        letter.className = "ly-ch";
        letter.textContent = piece;
        span.appendChild(letter);
        row.letters.push({ el: letter, text: piece, ready: false, partial: false, a: -1, f: -9, soft: lyricSoftness(piece), w: 0, part });
        syl.n++;
      }
      const joined = word.j === true && i < words.length - 1;
      if ((joined || group) && !CJK.test(word.x) && !/[฀-๿]/.test(word.x)) {
        if (!group) {
          group = document.createElement("span");
          group.className = "ly-word";
          parent.appendChild(group);
        }
        group.appendChild(span);
        if (!joined) group = null;
        else if (/[-‐–]$/.test(word.x)) {
          // Joined but ending in a hyphen: a new group, with a break allowed between.
          group = null;
          parent.appendChild(document.createElement("wbr"));
        }
      } else {
        group = null;
        parent.appendChild(span);
      }
      if (!joined) parent.appendChild(document.createTextNode(" "));
      row.syls.push(syl);
    });
    // One continuous path through a vocal phrase. The size wave follows this path,
    // rather than starting a separate pulse at every syllable.
    let wave = null;
    const syllables = row.syls.filter((s) => s.part === part && s.n);
    for (const s of syllables) {
      if (!wave || s.t - wave.end > 0.45) {
        wave = { start: s.t, end: s.e, part, points: [] };
        row.waves.push(wave);
      }
      const points = wave.points;
      s.wave = wave;
      const last = points[points.length - 1];
      const t = Math.max(s.t, last?.t ?? s.t);
      if (!last || t > last.t) points.push({ t, x: s.i0 });
      points.push({ t: Math.max(t + 0.001, s.e), x: s.i0 + s.n });
      wave.end = points[points.length - 1].t;
    }
    for (const w of row.waves.filter((w) => w.part === part)) {
      const p = w.points;
      // Speed of each stretch, and how much the speed changes at each point (the
      // wave rests before its first point and after its last).
      const speeds = p.slice(1).map((b, i) => (b.x - p[i].x) / (b.t - p[i].t));
      p.forEach((point, i) => {
        point.s = i < speeds.length ? speeds[i] : 0;
        point.dv = point.s - (i > 0 ? speeds[i - 1] : 0);
      });
    }
  }

  // How long a change of singing speed takes to blend, either side of the word change.
  // User: a quick word into a slow one felt like hitting a brick wall.
  const LY_GLIDE = 0.2;

  // Ramp max(u, 0) smoothed by a triangle of half-width w: its speed eases in and out and
  // its acceleration has no jumps, so speed changes ramp instead of snapping.
  function lyricGlideRamp(u, w) {
    if (u <= -w) return 0;
    if (u >= w) return u;
    if (u <= 0) { const a = u + w; return a * a * a / (6 * w * w); }
    const b = w - u;
    return u + b * b * b / (6 * w * w);
  }

  function lyricWavePosition(wave, pos) {
    const p = wave.points;
    const w = LY_GLIDE;
    const last = p[p.length - 1];
    if (pos <= p[0].t - w) return p[0].x;
    if (pos >= last.t + w) return last.x;
    // The straight-line path through the timings, then each corner rounded off. The old
    // curve had to hit every timing exactly, so a fast word braked hard inside itself
    // before a slow one; here the braking is shared by the end of one word and the start
    // of the next. A corner can land a fraction of a letter early or late.
    let i = 0;
    while (i < p.length - 1 && p[i + 1].t <= pos) i++;
    let x = pos <= p[0].t ? p[0].x : i >= p.length - 1 ? last.x : p[i].x + (pos - p[i].t) * p[i].s;
    for (const point of p) {
      const u = pos - point.t;
      if (u <= -w) break;
      if (u >= w || !point.dv) continue;
      x += point.dv * (lyricGlideRamp(u, w) - Math.max(u, 0));
    }
    return clamp(x, p[0].x, last.x);
  }

  function lyricSwell(letter, target, dt) {
    // Scrubbing or entering a line should land immediately. During normal play,
    // one shared spring response gives the moving wave a soft bounce and settle.
    if (!(dt > 0 && dt <= 0.2) || reducedMotion) { letter.v = 0; return target; }
    const [x, v] = stepSpring(letter.w - target, letter.v || 0, LY_SWELL_SPRING, dt);
    letter.v = v;
    const value = target + x;
    if (target === 0 && Math.abs(value) < 0.00003 && Math.abs(v) < 0.0005) {
      letter.v = 0;
      return 0;
    }
    return value;
  }

  // ---- adlibs written in brackets
  //
  // Many files write adlibs into the line itself: "Pop a bean (Pop it, pop it)". They are drawn
  // the way Apple's marked background vocals are: small, under the line, without the brackets.

  // Where the adlibs are in a line, as [open, close] pairs, or null to leave the line alone.
  function adlibRanges(text) {
    const ranges = [];
    let open = -1;
    for (let i = 0; i < text.length; i++) {
      if (/[(（]/.test(text[i])) { if (open >= 0) return null; open = i; }
      else if (/[)）]/.test(text[i])) {
        if (open < 0) return null;
        const inside = text.slice(open + 1, i).trim();
        const before = text[open - 1] || " ", after = text[i + 1] || " ";
        // Part of a word: "(be)cause", "word(s)". Scripts without spaces may touch the bracket.
        const inWord = [before, after].some((c) => /[\p{L}\p{N}]/u.test(c) && !CJK.test(c));
        // How a word is read, not something sung on top: 運命(さだめ).
        const reading = /\p{Script=Han}/u.test(before) && /^[\p{Script=Hiragana}\p{Script=Katakana}ー]+$/u.test(inside);
        const repeat = /^(?:[x×]\s*\d+|\d+\s*[x×]?)$/i.test(inside);
        if (!inWord && !reading && !repeat && /[\p{L}\p{N}*]/u.test(inside)) ranges.push([open, i]);
        open = -1;
      }
    }
    if (open >= 0 || !ranges.length) return null;
    // Nothing sung outside the brackets: the whole line is the adlib, so it stays a line.
    const rest = text.split("").filter((_, i) => !ranges.some(([a, b]) => i >= a && i <= b)).join("");
    return /[\p{L}\p{N}*]/u.test(rest) ? ranges : null;
  }

  // Splits one line (or its romanised copy) into what is sung and its adlibs, or null.
  function splitAdlibs(source) {
    const timed = source.words?.length > 0;
    // Without word times, each written word stands in for a timed one.
    const words = timed ? source.words : String(source.text || "").split(/\s+/).filter(Boolean).map((x) => ({ x }));
    let text = "";
    const from = words.map((word, i) => {
      const at = text.length;
      text += String(word.x ?? "") + (word.j === true || i === words.length - 1 ? "" : " ");
      return at;
    });
    const ranges = adlibRanges(text);
    if (!ranges) return null;
    // A censored word ends in stars, which count as punctuation but are not.
    const endsInMark = (x) => /[\p{Po}\p{Pd}]$/u.test(x) && !x.endsWith("*");
    const main = { words: [], end: -1 }, adlib = { words: [], end: -1 };
    const add = (part, word, x, start, range) => {
      if (!x.trim()) return;
      const last = part.words[part.words.length - 1];
      // The comma left behind by "(yeah), I'm" goes with the word before the bracket.
      if (last && part === main && /^[\p{P}]+$/u.test(x.trim()) && !/^[\p{Ps}\p{Pi}"'*]/u.test(x.trim())) {
        if (!endsInMark(last.x)) last.x = last.x.trimEnd() + x.trim();
        part.end = start + x.length;
        return;
      }
      if (last) {
        const between = text.slice(part.end, start);
        const joined = part === main ? !/\s/.test(between) : range === part.range && !/\s/.test(between);
        if (joined) last.j = true; else delete last.j;
        if (part === adlib && range !== part.range && !endsInMark(last.x)) last.x += ",";
      }
      const piece = { ...word, x };
      delete piece.j;
      part.words.push(piece);
      part.range = range;
      part.end = start + x.length;
    };
    words.forEach((word, w) => {
      const x = String(word.x ?? "");
      let run = "", start = 0, inside = null;
      const flush = () => { if (run) add(inside ? adlib : main, word, run, start, inside); run = ""; };
      for (let i = 0; i < x.length; i++) {
        const at = from[w] + i;
        const range = ranges.find(([a, b]) => at >= a && at <= b) || null;
        if (range !== inside) { flush(); inside = range; }
        if (range && (at === range[0] || at === range[1])) { flush(); continue; }
        if (!run) start = at;
        run += x[i];
      }
      flush();
    });
    const made = (part) => ({ text: lyricWordsText(part.words), words: timed ? part.words : undefined });
    return main.words.length && adlib.words.length ? { main: made(main), adlib: made(adlib) } : null;
  }

  function pullOutAdlibs(data) {
    for (const line of data.lines || []) {
      if (line.full !== undefined || line.bg?.rom) continue;
      const parts = splitAdlibs(line);
      if (!parts) continue;
      // The romanised copy has to split the same way, or the two would not match any more.
      const rom = line.rom ? splitAdlibs(line.rom) : null;
      if (line.rom && !rom) continue;
      const bg = parts.adlib;
      if (line.bg?.words?.length && bg.words) bg.words = [...line.bg.words.map((word) => ({ ...word })), ...bg.words].sort((a, b) => a.t - b.t);
      if (line.bg) bg.text = bg.words ? lyricWordsText(bg.words) : `${line.bg.text}, ${bg.text}`;
      const span = (words, whole) => (words ? { t: words[0].t, e: Math.max(...words.map((word) => word.e || 0)) } : { t: whole.t, e: whole.e });
      // Apple Music knows the line by its full text (its clock and tap to seek).
      line.full = lineText(line);
      line.bg = { ...bg, ...span(bg.words, line) };
      line.text = parts.main.text;
      if (parts.main.words) line.words = parts.main.words;
      if (rom) {
        line.bg.rom = { ...rom.adlib, ...span(rom.adlib.words, line.rom) };
        line.rom = { ...line.rom, ...rom.main, words: rom.main.words };
      }
    }
  }

  function setLyrics(data) {
    cancelRomanization();
    pullOutAdlibs(data);
    try { RLOG.add("lyrics", `loaded source=${data.source} timing=${data.timing} lines=${(data.lines || []).length}`); } catch (e) { /* log only */ }
    LYR.data = data;
    LYR.status = "ready";
    LYR.timed = data.timing === TIMING.WORD || data.timing === TIMING.LINE;
    // Lyrics timed by volunteers run early or late in their own way, so a nudge made for
    // them is kept apart from the one for Apple's timing.
    LYR.offsetKey = /LRCLIB/i.test(data.source || "") ? "amr.lyricsOffsetCommunity" : "amr.lyricsOffset";
    LYR.offset = readLyricOffset(LYR.offsetKey);
    LYR.anchor = -2;
    LYR.view = -2;
    LYR.lit = "";
    LYR.lastPos = -1;
    LYR.layoutDirty = true;
    LYR.browsing = false;
    // Word-timed lines get their per-letter boxes only while near the line being sung.
    // Set localStorage amr.lyricsWindow to 0 to build every line at once, as before.
    LYR.windowed = data.timing === TIMING.WORD;
    try { if (localStorage.getItem("amr.lyricsWindow") === "0") LYR.windowed = false; } catch (e) { /* ignore */ }
    $("lyricsState").textContent = "";
    const body = $("lyricsBody");
    body.textContent = "";
    const showRoman = romanPref();
    const clean = cleanPref();
    body.className = `lyrics-body ${data.timing}${data.duet ? " duet" : ""}${showRoman ? "" : " no-rom"}`;
    const rows = [];

    const addRow = (row, build) => {
      const el = document.createElement("div");
      el.className = "ly-line";
      el.style.setProperty("--i", String(rows.length));
      const inner = document.createElement("div");
      inner.className = "ly-in";
      el.appendChild(inner);
      // Once the fade is over the line is an ordinary past line again.
      if (rows.length > 12) el.style.animation = "none";
      el.addEventListener("animationend", (event) => {
        if (event.animationName === "lyDim") el.classList.remove("was-on");
        if (event.target === el && event.animationName === "lyIn") el.style.animation = "none";
      });
      const made = { el, top: 0, h: 0, y: 0, v: 0, hold: 0, moving: false, state: "", d: -1, syls: [], waves: [], letters: [], bump: null, painted: false, dots: null, pending: [], built: false, ...row };
      build(made, inner);
      body.appendChild(el);
      rows.push(made);
    };
    const addDots = (t, e) => addRow({ t, e, end: e }, (row, inner) => {
      row.el.classList.add("dots");
      row.el.setAttribute("aria-hidden", "true");
      inner.innerHTML = '<span class="ly-dots"><span class="ly-dots-in"><i></i><i></i><i></i></span></span>';
      row.dots = [...inner.querySelectorAll("i")];
    });

    let lastEnd = 0;
    let anyRoman = wantsRomanization(data);
    let romanLabel = null;
    data.lines.forEach((line, index) => {
      const t = Number(line.t) || 0;
      const e = Math.max(Number(line.e) || 0, t);
      const end = Math.max(e, Number(line.bg?.e) || 0);
      if (LYR.timed) {
        // A long stretch with no singing gets the breathing dots.
        if (index === 0 ? t >= 3 : t - lastEnd >= 4) addDots(index === 0 ? 0 : lastEnd + 0.3, t);
        lastEnd = Math.max(lastEnd, end);
      }
      addRow({ t, e, end, lineIndex: index }, (row, inner) => {
        if (line.side === 1) row.el.classList.add("right");
        let part = 0;
        const fill = (original, className, parent = inner) => {
          if (!original || !(original.text || original.words?.length)) return;
          // Romanised copies are left alone; the word list is English.
          const source = clean && !/rom/.test(className) ? cleanLyricSource(original) : original;
          const node = document.createElement("div");
          node.className = className;
          if (data.timing === TIMING.WORD && source.words?.length) {
            if (LYR.windowed) {
              // Plain text for now; the letters are built when the line is near the one being sung.
              const text = lyricWordsText(source.words);
              node.textContent = text;
              row.pending.push({ node, words: source.words, text });
            } else buildLyricWords(node, source.words, row, part++);
          } else node.textContent = source.text;
          parent.appendChild(node);
        };
        fill(line, "ly-main");
        if (line.rom && !latinOnly(line)) { anyRoman = true; fill(line.rom, "ly-rom"); }
        // Background vocals and their romanised copy fold away as one box, so the text
        // stays where it is while it fades instead of jumping up onto the line above.
        const bgs = document.createElement("div");
        bgs.className = "ly-bgs";
        fill(line.bg, "ly-bg", bgs);
        if (bgs.firstChild && line.bg?.rom && !latinOnly(line.bg)) { anyRoman = true; fill(line.bg.rom, "ly-bg ly-bg-rom", bgs); }
        if (bgs.firstChild) { inner.appendChild(bgs); row.bgs = bgs; }
        row.hasBg = !!inner.querySelector(".ly-bg");
      });
    });

    const foot = document.createElement("div");
    foot.className = "ly-foot";
    const credit = (text) => {
      const p = document.createElement("p");
      p.textContent = text;
      foot.appendChild(p);
    };
    if (data.writers?.length) credit(`Written by ${data.writers.join(", ")}`);
    if (data.source) credit(`Lyrics from ${data.source}`);
    if (data.timing === TIMING.PLAIN) credit("These lyrics have no timing, so they do not follow the song.");
    const control = (labelText) => {
      const wrap = document.createElement("div");
      wrap.className = "ly-sync";
      const label = document.createElement("span");
      label.textContent = labelText;
      wrap.appendChild(label);
      foot.appendChild(wrap);
      const button = (text, onClick) => {
        const node = document.createElement("button");
        node.type = "button";
        node.textContent = text;
        node.onclick = () => onClick(node);
        wrap.appendChild(node);
        return node;
      };
      return { label, button };
    };
    // The romanised-line and explicit-word switches live in the Output tab.
    if (LYR.timed) {
      const sync = control("");
      const community = LYR.offsetKey !== "amr.lyricsOffset";
      const paint = () => {
        const v = Math.round(LYR.offset * 10) / 10;
        const what = community ? "Timing (community lyrics)" : "Timing";
        sync.label.textContent = v === 0 ? `${what}: as received` : `${what}: ${Math.abs(v).toFixed(1)}s ${v > 0 ? "earlier" : "later"}`;
      };
      const nudge = (step) => () => {
        LYR.offset = clamp(Math.round((LYR.offset + step) * 10) / 10, -3, 3);
        try { localStorage.setItem(LYR.offsetKey, String(LYR.offset)); } catch (e) { /* ignore */ }
        paint();
      };
      sync.button("Earlier", nudge(0.1));
      sync.button("Later", nudge(-0.1));
      paint();
    }
    body.appendChild(foot);

    LYR.rows = rows;
    LYR.romanLabel = romanLabel;
    // The credits and timing row moves with the lines, as if it were one more line.
    LYR.foot = { el: foot, top: 0, h: 0, y: 0, v: 0, moving: false };
    LYR.moving.clear();
    LYR.blurQueue.clear();
    LYR.looks.clear();
    LYR.lookBrowsing = false;
    LYR.windowDue = false;
    $("tab-lyrics").scrollTop = 0;
    startLyricLoop();
    if (showRoman) void generateRomanization(data, rows, romanLabel);
  }

  // Background vocals are romanised too, so a song may need it for those alone.
  function wantsRomanization(data) {
    return data.lines.some((line) => needsRomanization(line) || (line.bg && needsRomanization(line.bg)));
  }

  // An English line (any Latin letters and no others) needs no romanised copy. Apple sends one
  // anyway, often with only a dot or a quote mark written differently.
  function latinOnly(line) {
    const text = line.text || line.words?.map((word) => word.x || "").join("") || "";
    return /\p{Script=Latin}/u.test(text) && !/[^\P{L}\p{Script=Latin}\p{Script=Common}]/u.test(text);
  }

  function needsRomanization(line) {
    const supplied = line.rom?.text?.trim() || line.rom?.words?.some(word => word.x?.trim());
    const text = line.text || line.words?.map(word => word.x || "").join("") || "";
    return !supplied && /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3\uf900-\ufaff\uff66-\uff9f]/u.test(text);
  }

  // The mod's page stamps itself on <html>; the Remote's own number is raised by hand.
  const ROMAN_WORKER_V = document.documentElement.dataset.v || "20261222d";
  // Loading the Japanese dictionary takes a moment, so inside Apple Music the worker stays for
  // the next songs. Phones and browsers get the memory back at once.
  const ROMAN_KEEP_MS = EMBED ? 45000 : 0;

  function restRomanizationWorker() {
    clearTimeout(LYR.romanIdle);
    if (!ROMAN_KEEP_MS) { retireRomanizationWorker(); return; }
    LYR.romanIdle = setTimeout(() => { if (!LYR.romanJob) retireRomanizationWorker(); }, ROMAN_KEEP_MS);
  }

  async function romanizationWorker() {
    if (!LYR.romanWorkerReady) {
      const epoch = LYR.romanWorkerEpoch;
      LYR.romanWorkerReady = (async () => {
        let worker;
        if (location.protocol === "file:") {
          // Android's bundled page has a file origin. A blob worker can load the
          // same local-PC assets without granting it access to phone files.
          const assetBase = baseUrl().replace(/\/$/, "") + "/";
          const response = await fetch(assetBase + `romanize-worker.js?v=${ROMAN_WORKER_V}`);
          if (!response.ok) throw new Error("Pronunciation worker could not load");
          const blob = new Blob([`self.AMR_ASSET_BASE=${JSON.stringify(assetBase)};\n`, await response.text()], { type: "application/javascript" });
          if (epoch !== LYR.romanWorkerEpoch) throw new Error("Pronunciation cancelled");
          const url = URL.createObjectURL(blob);
          try { worker = new Worker(url); } finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
        } else {
          worker = new Worker(new URL(`romanize-worker.js?v=${ROMAN_WORKER_V}`, document.baseURI));
        }
        LYR.romanWorker = worker;
        worker.onmessage = ({ data: answer }) => {
          if (LYR.romanWorker !== worker) return;
          const job = LYR.romanJob;
          if (!job || job.id !== answer.id) return;
          LYR.romanJob = null;
          if (answer.error) retireRomanizationWorker(); else restRomanizationWorker();
          job.resolve(answer);
        };
        worker.onerror = () => {
          if (LYR.romanWorker !== worker) return;
          const job = LYR.romanJob;
          LYR.romanJob = null;
          retireRomanizationWorker();
          job?.reject(new Error("Pronunciation could not be generated"));
        };
        return worker;
      })();
      LYR.romanWorkerReady.catch(() => { if (epoch === LYR.romanWorkerEpoch) LYR.romanWorkerReady = null; });
    }
    return LYR.romanWorkerReady;
  }

  function retireRomanizationWorker() {
    LYR.romanWorkerEpoch++;
    LYR.romanWorker?.terminate();
    LYR.romanWorker = null;
    LYR.romanWorkerReady = null;
  }

  function cancelRomanization() {
    LYR.romanRequest++;
    const busy = !!LYR.romanJob;
    LYR.romanJob?.resolve({ cancelled: true });
    LYR.romanJob = null;
    LYR.romanGeneratingFor = null;
    if (busy || !ROMAN_KEEP_MS) retireRomanizationWorker();
    else if (LYR.romanWorkerReady) restRomanizationWorker();
  }

  function suspendLyrics() {
    // While the Lyrics tab is still sliding out, clearing the rows turned the sung line's
    // word highlight back into plain white text mid-fade (a bright flash). Stop the loop
    // only; slideOut() calls this again once the tab is gone.
    if ($("tab-lyrics").classList.contains("leaving")) {
      if (LYR.raf) cancelAnimationFrame(LYR.raf);
      LYR.raf = 0;
      return;
    }
    if (LYR.suspended && !(ROMAN_KEEP_MS ? LYR.romanJob : LYR.romanWorkerReady)) return;
    LYR.suspended = true;
    if (LYR.raf) cancelAnimationFrame(LYR.raf);
    LYR.raf = 0;
    cancelRomanization();
    LYR.settling.clear();
    for (const row of LYR.rows) clearRow(row);
  }

  async function generateRomanization(data, rows, label) {
    if (LYR.data !== data || document.hidden || state.panel !== "lyrics"
        || LYR.romanGeneratingFor === data || !wantsRomanization(data)) return;
    LYR.romanGeneratingFor = data;
    const id = ++LYR.romanRequest;
    if (label) label.textContent = "Romanised line: generating…";
    try {
      const worker = await romanizationWorker();
      if (id !== LYR.romanRequest || LYR.data !== data) return;
      // Background vocals go to the worker as extra lines after the song's own.
      const bgs = data.lines.filter((line) => line.bg && needsRomanization(line.bg));
      const answer = await new Promise((resolve, reject) => {
        LYR.romanJob?.resolve({ cancelled: true });
        LYR.romanJob = { id, resolve, reject };
        const trackHint = `${state.data?.track?.title || ""} ${state.data?.track?.artist || ""}`;
        const language = /^(ja|ko|zh|yue)\b/i.test(data.language || "") ? data.language : (/[\u3040-\u30ff]/u.test(trackHint) ? "ja" : "");
        worker.postMessage({ id, lines: [...data.lines, ...bgs.map((line) => line.bg)], language });
      });
      if (answer.cancelled || id !== LYR.romanRequest || LYR.data !== data || LYR.status !== "ready") return;
      if (answer.error) throw new Error(answer.error);
      const anchor = rows[Math.max(0, LYR.anchor)];
      const before = anchor?.el.getBoundingClientRect().top;
      // Where every line sits now, so each can glide to its new place (see below).
      const known = state.panel === "lyrics" && (!LYR.layoutDirty || measureLyrics());
      const olds = known ? lyricMovers().map((r) => r.top) : null;
      const oldScroll = $("tab-lyrics").scrollTop;
      const added = new Map();
      for (const { index, rom } of answer.results || []) {
        const isBg = index >= data.lines.length;
        const owner = isBg ? bgs[index - data.lines.length] : data.lines[index];
        const line = isBg ? owner?.bg : owner;
        const row = owner && rows.find(candidate => data.lines[candidate.lineIndex] === owner);
        if (!line || !row || !needsRomanization(line)) continue;
        line.rom = rom;
        const node = document.createElement("div");
        node.className = isBg ? "ly-bg ly-bg-rom" : "ly-rom";
        if (data.timing === TIMING.WORD && rom.words?.length && LYR.windowed) {
          const text = lyricWordsText(rom.words);
          node.textContent = text;
          row.pending.push({ node, words: rom.words, text });
          if (row.built) {
            node.textContent = "";
            buildLyricWords(node, rom.words, row, row.pending.length - 1);
            row.bump = null;
          }
        } else if (data.timing === TIMING.WORD && rom.words?.length) {
          const part = row.syls.reduce((max, syllable) => Math.max(max, syllable.part), -1) + 1;
          buildLyricWords(node, rom.words, row, part);
          row.bump = null;
        } else node.textContent = rom.text;
        const inner = row.el.querySelector(".ly-in");
        if (isBg) inner.querySelector(".ly-bgs").appendChild(node);
        else inner.insertBefore(node, inner.querySelector(".ly-bgs"));
        // A background vocal takes no room until its line is sung, so it only slides in then.
        if (!isBg || row.bgOpen) added.set(row, [...(added.get(row) || []), node]);
      }
      // Adding pronunciation changes row heights. Preserve the visible reading
      // point instead of rebuilding the lyrics and jumping back through the song.
      LYR.layoutDirty = true;
      if (state.panel === "lyrics" && measureLyrics() && before !== undefined) {
        $("tab-lyrics").scrollTop += anchor.el.getBoundingClientRect().top - before;
        if (olds && LYR.anchor >= -1 && !reducedMotion) glideRomanIn(olds, oldScroll, added);
      }
      LYR.lastPos = -1;
      if (label) label.textContent = data.lines.some(line => line.rom?.generated || line.bg?.rom?.generated) ? "Romanised line (automatic)" : "Romanised line";
      startLyricLoop();
    } catch (error) {
      if (id !== LYR.romanRequest || LYR.data !== data) return;
      if (label) label.textContent = "Romanised line: unavailable";
      console.warn("Lyrics pronunciation:", error.message);
    } finally {
      if (id === LYR.romanRequest) LYR.romanGeneratingFor = null;
    }
  }

  function measureLyrics() {
    const panel = $("tab-lyrics");
    // A hidden lyrics panel keeps its size now (see styles.css), so check it is showing:
    // measuring it while hidden would force the layout that hiding is meant to skip.
    if (!panel.classList.contains("active")) return false;
    const height = panel.clientHeight;
    if (!height) return false;
    const body = $("lyricsBody");
    LYR.viewH = height;
    // Where the sung line sits. Inside Apple Music: 22% down in the side panel, 40% in the
    // wide full-screen player (like Apple's own). Otherwise 30% down on the iPad; 48 px down on the phone, which
    // leaves about one passed line visible above it, fading out.
    LYR.focus = EMBED ? Math.round(height * (innerWidth >= 700 ? 0.4 : 0.22)) : PAD.on ? Math.round(height * 0.3) : 48;
    // Room above and below, so the first and last lines can reach the reading spot.
    body.style.paddingTop = LYR.timed ? `${LYR.focus}px` : `${Math.round(height * 0.14)}px`;
    body.style.paddingBottom = LYR.timed ? `${Math.round(height * 0.55)}px` : `${Math.round(height * 0.3)}px`;
    for (const row of lyricMovers()) {
      row.top = row.el.offsetTop;
      row.h = row.el.offsetHeight;
    }
    LYR.layoutDirty = false;
    return true;
  }

  // Moves the list so a line sits at the reading spot. The scroll itself is instant; each
  // line is pushed back by the same distance in the same frame, so nothing appears to
  // move, and then glides home, later lines a beat behind the ones above. The glides
  // run in this page's own frame loop: handing them to the browser's animation system
  // let them start a frame out of step with the scroll, which showed as a hitch.
  //
  // The glide copies AMuseic's "Relaxed scroll" lyrics (its YouLyPlus engine, scroll.rs
  // and easing.rs): a slow start, a quick middle and a long soft landing
  // (cubic-bezier 0.41, 0, 0.12, 0.99) over P ms, then a tiny spring overshoot that
  // eases back over 1.5 P. P follows the breath before the line: 525 ms when lines run
  // together, up to 675 ms after a pause. Lines further down start 0, 32, 56, 72, 80 ms
  // late (the steps shrink, so the bottom of the list never trails far behind).
  // A new move while lines are still gliding is added on top of the old one, so a line
  // never jumps or stops dead.
  const LY_STAGGER = 32;
  const LY_RELAX_STEPS = [0, 32, 56, 72, 80];
  const LY_EASE = [0.41, 0, 0.12, 0.99];

  function lyStagger(step) {
    return LY_RELAX_STEPS[clamp(step, 0, LY_RELAX_STEPS.length - 1)];
  }

  function lyBezier(x) {
    const [x1, y1, x2, y2] = LY_EASE;
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    let u = x;
    for (let k = 0; k < 8; k++) {
      const err = ((ax * u + bx) * u + cx) * u - x;
      const slope = (3 * ax * u + 2 * bx) * u + cx;
      if (Math.abs(slope) < 1e-6) break;
      u -= err / slope;
    }
    return ((ay * u + by) * u + cy) * u;
  }

  // How far along a glide is, 0 to 1 (a hair over 1 at the overshoot), ms after it began.
  function lyGlide(m, ms) {
    if (ms <= 0) return 0;
    if (ms <= m.P) return m.peak * lyBezier(ms / m.P);
    if (ms >= m.P + m.S) return 1;
    return 1 + (m.peak - 1) * 0.5 * (1 + Math.cos(Math.PI * (ms - m.P) / m.S));
  }

  // The glide for a move onto line `index`, from the gap after the line before it.
  function lyricMotion(index) {
    const rows = LYR.rows;
    const cur = rows[index];
    const prev = rows[index - 1];
    let base = 750;
    let gapT = 1;
    if (cur && prev && cur.t != null && prev.end != null) {
      const gap = (cur.t - prev.end) * 1000;
      gapT = clamp(gap / 2500, 0, 1);
      if (LYR.data?.timing === TIMING.WORD && !cur.dots && !prev.dots) {
        base = Math.round(480 + (clamp(gap, 200, 750) - 200) / 550 * 270);
      } else if (LYR.data?.timing === TIMING.WORD) {
        base = 480;
      }
    }
    const raw = Math.min(450, clamp(Math.round(base * 0.65), 350, 500));
    const round20 = (v) => Math.max(10, Math.round(v / 20) * 20);
    const P = round20(raw * 1.5);
    const S = round20(raw * 1.5 * 1.5);
    let zeta = Math.min(0.95, 0.85 + (0.73 - 0.85) * gapT + 0.05);
    zeta = Math.round(clamp(zeta, 0.3, 0.97) * 50) / 50;
    const peak = 1 + Math.exp(-zeta * Math.PI / Math.sqrt(1 - zeta * zeta));
    return { P, S, peak };
  }

  // Pushes a line back by `d` px; it glides home `delay` ms from now.
  function addRowMove(r, d, delay, m, now) {
    if (Math.abs(d) < 0.5) return;
    (r.segs || (r.segs = [])).push({ d, t0: now + delay, m });
    r.y = rowOffset(r, now);
    r.moving = true;
    LYR.moving.add(r);
  }

  function rowOffset(r, now) {
    let y = 0;
    for (const s of r.segs || []) y += s.d * (1 - lyGlide(s.m, now - s.t0));
    return y;
  }

  function stopRow(r) {
    r.segs = [];
    r.y = 0;
    r.v = 0;
    r.moving = false;
    LYR.moving.delete(r);
  }

  function lyricMovers() {
    return LYR.foot ? [...LYR.rows, LYR.foot] : LYR.rows;
  }

  function placeRow(row) {
    // iPad: a line near the view keeps its layer once at rest. Dropping it repainted the
    // line, and the next line change painted it again; the same layers already existed
    // during every glide, so the peak memory is unchanged.
    row.el.style.transform = row.y || row.layer ? `translate3d(0, ${row.y.toFixed(2)}px, 0)` : "";
    if (row.y) MB.touch(row.el);
  }

  // `cascade` is set for the ordinary move to the next sung line. Then, like AMuseic, the
  // ripple starts at the top of the view: the lines above the new one move first, and
  // each one below follows a little later.
  function scrollLyricsTo(index, animate, cascade = false) {
    if (LYR.layoutDirty && !measureLyrics()) return;
    const panel = $("tab-lyrics");
    const row = LYR.rows[Math.max(0, index)];
    if (!row) return;
    const max = Math.max(0, panel.scrollHeight - panel.clientHeight);
    const target = index < 0 ? 0 : clamp(Math.round(row.top - LYR.focus), 0, max);
    const from = panel.scrollTop;
    const delta = target - from;
    if (Math.abs(delta) < 1) return;
    panel.scrollTop = target;
    // What the browser actually applied (it rounds, and clamps at the ends).
    const moved = panel.scrollTop - from;
    if (!animate || reducedMotion) {
      for (const r of [...LYR.moving]) { stopRow(r); placeRow(r); }
      for (const r of lyricMovers()) if (r.layer) { r.layer = false; placeRow(r); }
      return;
    }
    const far = Math.abs(moved) > LYR.viewH * 1.2;
    const lo = (far ? target : Math.min(from, target)) - 160;
    const hi = (far ? target : Math.max(from, target)) + LYR.viewH + 160;
    const now = nowMs();
    const movers = lyricMovers();
    const m = lyricMotion(Math.max(0, index));
    const delays = lyricDelays(movers, Math.max(0, index), moved > 0, cascade && !far, from);
    for (let i = 0; i < movers.length; i++) {
      const r = movers[i];
      const near = r.top + r.h >= lo && r.top <= hi;
      if (!near && !r.moving) {
        if (r.layer) { r.layer = false; placeRow(r); }
        continue;
      }
      r.layer = near && IOS;
      if (far) {
        // A long jump (a seek): slide in from a short way off instead of the full distance.
        r.segs = [];
        r.y = 0;
        if (near) addRowMove(r, Math.sign(moved) * LYR.viewH * 0.4, delays[i], m, now);
        else stopRow(r);
      } else {
        addRowMove(r, moved, delays[i], m, now);
      }
      placeRow(r);
    }
  }

  // How late each line starts, in ms. Going down, lines below the new one trail it; with
  // `cascade` the visible lines above it lead off (up to 4 steps), the new line follows
  // them and the lines below follow it. Going back up the ripple runs the other way at
  // half the delay. Waiting dots don't count as a step.
  function lyricDelays(movers, index, down, cascade, oldTop) {
    const delays = new Array(movers.length).fill(0);
    const gap = (r) => !!r.dots;
    if (down) {
      let lead = 0;
      let start = index;
      if (cascade) {
        let vis = 0;
        while (vis < index && movers[vis].top + movers[vis].h <= oldTop + 1) vis++;
        let steps = 0;
        for (let i = index; i > vis && steps < 4; ) {
          i--;
          start = i;
          if (!gap(movers[i])) steps++;
        }
        lead = lyStagger(steps);
        let n = 0;
        for (let i = start; i < index; i++) {
          delays[i] = lyStagger(n);
          if (!gap(movers[i])) n++;
        }
      }
      delays[index] = lead;
      let n = 0;
      for (let i = index + 1; i < movers.length; i++) {
        if (!gap(movers[i])) n++;
        delays[i] = lead + lyStagger(n);
      }
    } else {
      let n = 0;
      for (let i = index; i >= 0; i--) {
        delays[i] = Math.round(lyStagger(n) * 0.5);
        if (!gap(movers[i])) n++;
      }
    }
    return delays;
  }

  // The waiting dots and background vocals take up no room until their moment. When one
  // opens or closes, the lines below are held where they were and then glide to their
  // new places with the same spring as the scroll, so it reads as one movement.
  function reflowLyrics(index, animate) {
    const rows = lyricMovers();
    const stale = LYR.layoutDirty;
    const olds = rows.map(r => r.top);
    if (!measureLyrics() || stale || !animate || reducedMotion) return;
    const panel = $("tab-lyrics");
    const lo = panel.scrollTop - 160;
    const hi = panel.scrollTop + LYR.viewH + 160;
    const now = nowMs();
    const m = lyricMotion(Math.max(0, index));
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const shift = olds[i] - r.top;
      if (!shift) continue;
      const near = Math.max(olds[i], r.top) + r.h >= lo && Math.min(olds[i], r.top) <= hi;
      if (!near && !r.moving) continue;
      addRowMove(r, shift, lyStagger(i - index), m, now);
      placeRow(r);
    }
  }

  // Pronunciation arrives after the lyrics. Like background vocals: the lines glide apart
  // with the scroll's spring and the new text fades in under its line.
  function glideRomanIn(olds, oldScroll, added) {
    const panel = $("tab-lyrics");
    const scroll = panel.scrollTop;
    const index = Math.max(0, LYR.view);
    const now = nowMs();
    const m = lyricMotion(index);
    lyricMovers().forEach((r, i) => {
      const oldY = olds[i] - oldScroll;
      const newY = r.top - scroll;
      const near = Math.max(oldY, newY) + r.h >= -160 && Math.min(oldY, newY) <= LYR.viewH + 160;
      if (near && Math.abs(oldY - newY) >= 0.5) {
        addRowMove(r, oldY - newY, lyStagger(i - index), m, now);
        placeRow(r);
      }
      // Only lines in view animate: every animated line is its own graphics layer.
      if (newY + r.h < 0 || newY > LYR.viewH) return;
      for (const node of added.get(r) || []) {
        node.style.animationDelay = `${90 + clamp(i - index, 0, 9) * LY_STAGGER}ms`;
        node.classList.add("rom-in");
        node.addEventListener("animationend", (event) => {
          if (event.target !== node) return;
          node.classList.remove("rom-in");
          node.style.animationDelay = "";
        });
      }
    });
  }

  function stepLyricRows(dt, now) {
    for (const r of [...LYR.moving]) {
      const segs = r.segs || [];
      r.segs = segs.filter((s) => now - s.t0 < s.m.P + s.m.S);
      if (r.segs.length) r.y = rowOffset(r, now);
      else stopRow(r);
      placeRow(r);
    }
  }

  // Paints one sung line, letter by letter. Brightness has three levels (not sung, sung,
  // being sung) and the letters around the point being sung swell a little, most at the
  // point itself and fading out over a few letters either side.
  function prepareLyricRow(row) {
    if (row.prepared === row.letters.length) return;
    for (const letter of row.letters) {
      if (letter.ready) continue;
      const glyph = document.createElement("span");
      glyph.className = "ly-glyph";
      glyph.textContent = letter.text;
      const fill = document.createElement("span");
      fill.className = "ly-fill";
      fill.setAttribute("aria-hidden", "true");
      fill.textContent = letter.text;
      letter.el.replaceChildren(glyph, fill);
      letter.el.style.setProperty("--soft", `${(letter.soft * 100).toFixed(0)}%`);
      letter.ready = true;
    }
    row.prepared = row.letters.length;
  }

  // True once, right as a line stops being the sung one in the normal run of the song.
  function wasStateOn(row, next, jumped) {
    const left = row.leftOn && next === "past" && !jumped && !reducedMotion;
    row.leftOn = false;
    return left;
  }

  function paintRow(row, pos) {
    if (!row.built && row.pending.length) upgradeLyricRow(row);
    const letters = row.letters;
    if (!letters.length) return;
    prepareLyricRow(row);
    // Frame time, not song time: while a correction slides back, song time runs backwards,
    // and the letters' swell should still ease along with it.
    const dt = Math.abs(pos - row.paintPos) <= 0.2 ? LYR.frameDt : 0;
    row.paintPos = pos;
    const bump = row.bump || (row.bump = new Float32Array(letters.length));
    bump.fill(0);
    for (const wave of row.waves) wave.cursor = lyricWavePosition(wave, pos);
    for (const s of row.syls) {
      if (!s.n) continue;
      const p = pos <= s.t ? 0 : pos >= s.e ? 1 : (pos - s.t) / (s.e - s.t);
      const slice = (s.e - s.t) / s.n;
      for (let j = 0; j < s.n; j++) {
        const letter = letters[s.i0 + j];
        // Brightest is the one letter being sung. Once its own moment has passed (with a
        // short minimum so quick letters still register) it settles back to "sung".
        const done = Math.max(s.t + (j + 1) * slice, s.t + j * slice + 0.14);
        const cooled = pos > done ? clamp((pos - done) / 0.26, 0, 1) : 0;
        const top = LY_NOW - (LY_NOW - LY_SUNG) * cooled;
        // Sweep across the glyph itself with a soft edge that spans several letters. The
        // edge is stretched over the phrase so it starts fully dark and ends fully lit.
        const at = s.wave?.cursor ?? s.i0 + p * s.n;
        const x0 = s.wave ? s.wave.points[0].x : s.i0;
        const x1 = s.wave ? s.wave.points[s.wave.points.length - 1].x : s.i0 + s.n;
        const soft = letter.soft;
        // `f` is where, in this letter's widths, the fully lit part ends; the fade follows it.
        const f = clamp(at - (s.i0 + j) + soft * ((at - x0) / Math.max(1, x1 - x0) - 1), -soft, 1);
        const a = f > -soft ? (top - LY_UNSUNG) / (1 - LY_UNSUNG) : 0;
        if (Math.abs(a - letter.a) > 0.001) {
          letter.a = a;
          letter.el.style.setProperty("--ink", a.toFixed(3));
        }
        const partial = f > -soft && f < 1;
        if (Math.abs(f - letter.f) > 0.0001 || partial !== letter.partial) {
          letter.f = f;
          letter.el.style.setProperty("--fill", `${(f * 100).toFixed(2)}%`);
          if (partial !== letter.partial) {
            letter.partial = partial;
            letter.el.classList.toggle("filling", partial);
          }
        }
      }
    }
    for (const wave of row.waves) {
      const ease = (x) => { const u = clamp(x, 0, 1); return u * u * (3 - 2 * u); };
      const strength = ease((pos - wave.start + 0.12) / 0.24) * ease((wave.end + 0.32 - pos) / 0.32);
      if (strength <= 0) continue;
      const centre = wave.cursor;
      const first = Math.max(0, Math.floor(centre - LY_RADIUS));
      const last = Math.min(letters.length - 1, Math.ceil(centre + LY_RADIUS));
      for (let k = first; k <= last; k++) {
        if (letters[k].part !== wave.part) continue;
        const distance = Math.abs(k + 0.5 - centre) / LY_RADIUS;
        if (distance >= 1) continue;
        const falloff = (1 - distance * distance) * (1 - distance * distance);
        const w = strength * falloff;
        if (w > bump[k]) bump[k] = w;
      }
    }
    for (let k = 0; k < letters.length; k++) {
      const letter = letters[k];
      let w = lyricSwell(letter, bump[k], dt);
      // The swell's tail is far too small to see (0.004 is a 0.03% size change); ending it
      // there frees the letter's layer much sooner.
      if (w !== 0 && Math.abs(w) < 0.004 && bump[k] === 0) { w = 0; letter.v = 0; }
      if (w === letter.w) continue;
      letter.w = w;
      // Preserve even the tiny changes on a slow note. Only a swelling letter gets its own
      // layer (kept for the whole swell, so its outline does not snap while scaling): a
      // separate layer for every letter can exhaust graphics memory on iPad Safari.
      // iPad: a 2D transform and no will-change, so swelling letters are painted with their
      // line instead of each holding a GPU layer. The iPad page crashed 18 times on word-timed
      // lyrics with the graphics chip reset each time; this keeps the same look.
      if (IOS) {
        letter.el.style.transform = w !== 0 ? `translate(0, ${-0.03 * w}em) scale(${1 + 0.07 * w})` : "";
      } else {
        letter.el.style.transform = w !== 0 ? `translate3d(0, ${-0.03 * w}em, 0) scale(${1 + 0.07 * w})` : "";
        letter.el.style.willChange = w !== 0 ? "transform" : "";
      }
    }
    row.painted = true;
  }

  // A line out of the spotlight is one even shade again.
  function clearRow(row) {
    if (!row.painted) return;
    row.painted = false;
    row.prepared = 0;
    row.paintPos = undefined;
    for (const letter of row.letters) {
      letter.a = -1;
      letter.f = -9;
      letter.w = 0;
      letter.v = 0;
      letter.el.style.removeProperty("--ink");
      letter.el.style.removeProperty("--fill");
      letter.el.style.transform = "";
      letter.el.style.willChange = "";
      letter.el.classList.remove("filling");
      letter.partial = false;
      if (letter.ready) letter.el.textContent = letter.text;
      letter.ready = false;
    }
  }

  // iPad only: a line's fade and growth, the waiting dots and the background vocals are
  // animated from this page's frame loop. On iPadOS 27.3 beta any animation handed to the
  // browser (a CSS transition too) drops the page to 30 fps while it runs, which is every
  // line change (remote.log: 199 of 199 late frames came while lines moved).
  const LY_LOOK_MS = 620;
  // The same curve as --ly-move: cubic-bezier(0.33, 0, 0.15, 1).
  function lyricLookEase(x) {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let lo = 0, hi = 1;
    for (let i = 0; i < 14; i++) {
      const t = (lo + hi) / 2, m = 1 - t;
      if (3 * m * m * t * 0.33 + 3 * m * t * t * 0.15 + t * t * t < x) lo = t; else hi = t;
    }
    const t = (lo + hi) / 2;
    return 3 * (1 - t) * t * t + t * t * t;
  }

  function applyLook(tw) {
    const st = tw.el.style;
    if (tw.o !== undefined) st.opacity = tw.o.toFixed(3);
    if (tw.s !== undefined) st.transform = `scale(${tw.s.toFixed(4)})`;
  }

  // Runs el from where it is now to the given opacity and scale, then lets the stylesheet
  // take over (its resting values are the same).
  function tweenLook(el, from, to, ms, snap) {
    const old = LYR.looks.get(el);
    const o0 = old?.o ?? from.o, s0 = old?.s ?? from.s;
    if (snap || reducedMotion || (o0 === to.o && s0 === to.s)) { clearLook(el); return; }
    const tw = { el, t0: nowMs(), ms, o0, o1: to.o, s0, s1: to.s, o: o0, s: s0 };
    LYR.looks.set(el, tw);
    el.style.willChange = to.s === undefined ? "opacity" : "transform, opacity";
    applyLook(tw);
  }

  function clearLook(el) {
    if (!LYR.looks.delete(el) && !el.style.willChange) return;
    el.style.opacity = "";
    el.style.transform = "";
    el.style.willChange = "";
  }

  function stepLooks(now) {
    for (const tw of LYR.looks.values()) {
      const p = clamp((now - tw.t0) / tw.ms, 0, 1);
      if (p >= 1) { clearLook(tw.el); continue; }
      const e = lyricLookEase(p);
      if (tw.o !== undefined) tw.o = tw.o0 + (tw.o1 - tw.o0) * e;
      if (tw.s !== undefined) tw.s = tw.s0 + (tw.s1 - tw.s0) * e;
      applyLook(tw);
    }
  }

  function lyricLook(row) {
    const on = row.state === "on";
    return { o: on ? 1 : LYR.browsing ? 0.6 : row.state === "past" ? 0.24 : 0.3, s: on ? 1 : 0.94 };
  }

  // A line changed state (or the reader started or stopped scrolling by hand).
  function animateRow(row, wasState, snap) {
    if (!IOS || !LYR.timed) return;
    const on = row.state === "on";
    if (row.dots) {
      const el = row.el.querySelector(".ly-dots");
      if (on !== (wasState === "on")) tweenLook(el, on ? { o: 0, s: 0.3 } : { o: 1, s: 1 }, on ? { o: 1, s: 1 } : { o: 0, s: 0.3 }, 420, snap);
      return;
    }
    const inner = row.inner || (row.inner = row.el.querySelector(".ly-in"));
    const to = lyricLook(row);
    const from = row.look ? { ...row.look } : { ...to };
    row.look = to;
    const word = LYR.data?.timing === TIMING.WORD;
    // In word timing the letters carry their own shade: a line that starts is at full
    // strength at once, and one that ends dims from the shade it was sung at.
    const old = LYR.looks.get(inner);
    if (word && on) { from.o = 1; if (old) old.o = 1; }
    else if (wasState === "on" && row.state === "past") { const o = word ? LY_SUNG : 1; from.o = o; if (old) old.o = o; }
    tweenLook(inner, from, to, LY_LOOK_MS, snap);
  }

  // Background vocals: `show` is the text, `open` is the room it takes. They part ways when
  // a vocal outlasts its line: the text fades where it is, and the room closes with the next
  // line change, so the list never moves twice. Returns whether the layout changed.
  function setLyricBgs(row, show, open, snap) {
    if (show !== row.bgShow) {
      row.bgShow = show;
      row.el.classList.toggle("bg-show", show);
      if (IOS && LYR.timed) tweenLook(row.bgs, { o: show ? 0 : 1 }, { o: show ? 1 : 0 }, show ? 420 : 260, snap);
    }
    if (open === row.bgOpen) return false;
    row.bgOpen = open;
    row.el.classList.toggle("bg-open", open);
    return true;
  }

  function animateBrowsing() {
    const top = $("tab-lyrics").scrollTop - 100, bottom = top + LYR.viewH + 200;
    for (const row of LYR.rows) {
      if (!row.state || row.dots) continue;
      animateRow(row, row.state, row.top + row.h < top || row.top > bottom);
    }
  }

  function setLyricBlur(row, d) {
    row.d = d;
    row.el.style.setProperty("--d", String(d));
  }

  function stepLyricBlur() {
    let n = 2;
    for (const [row, d] of LYR.blurQueue) {
      LYR.blurQueue.delete(row);
      setLyricBlur(row, d);
      if (--n <= 0) break;
    }
  }

  // A vocal with no more than this left (s) when the list would move on is waited for.
  const LY_BG_HOLD = 0.35;

  function updateLyrics(pos) {
    const rows = LYR.rows;
    if (!rows.length) return;
    // A line takes over a touch before its first word, so the move lands with the voice.
    const lead = pos + 0.16;
    let a = clamp(LYR.anchor, -1, rows.length - 1);
    while (a + 1 < rows.length && rows[a + 1].t <= lead) a++;
    while (a >= 0 && rows[a].t > lead) a--;
    if (a !== LYR.anchor) {
      // Playing on by one line: build later, unless the coming lines are nearly unbuilt.
      const soon = Math.abs(a - LYR.anchor) === 1 && LYR.anchor >= -1 &&
        rows.slice(Math.max(0, a), a + 4).every((row) => row.built || !row.pending.length);
      if (soon) LYR.windowDue = true; else windowLyricRows(a);
    }

    // Lines being sung right now. Two singers can overlap, so there may be more than one.
    let lit = "";
    const from = Math.max(0, a - 5);
    for (let i = from; i <= a; i++) {
      // The dots duck out just before the singing starts.
      const end = rows[i].dots ? rows[i].end - 0.35 : rows[i].end + 0.05;
      if (pos < end) lit += `${i},`;
    }

    // Where the list rests. Once a line has finished and the next one is only a short
    // breath away (a long gap gets the dots instead), the list moves on right away, so
    // the finished line slides up while it dims rather than dimming in place first.
    let view = !lit && a >= 0 && rows[a + 1] && !rows[a + 1].dots ? a + 1 : a;
    // A background vocal in its last moment (an adlib that ends its line) is sung out first:
    // the list waits, then moves on and folds it away in one movement.
    if (LYR.view >= 0 && LYR.view < view && a - LYR.anchor <= 1) {
      const row = rows[LYR.view], left = row.end + 0.05 - pos;
      if (row.bgShow && left > 0 && left <= LY_BG_HOLD) view = LYR.view;
    }
    const moved = a !== LYR.anchor;
    if (moved || lit !== LYR.lit || view !== LYR.view) {
      const first = LYR.anchor < -1;
      const jumped = first || Math.abs(a - LYR.anchor) > 1;
      const litSet = new Set(lit.split(",").filter(Boolean).map(Number));
      let reflow = false;
      const shift = view !== LYR.view;
      const lo = jumped ? 0 : Math.max(0, Math.min(a, LYR.anchor) - 7);
      const hi = jumped ? rows.length - 1 : Math.min(rows.length - 1, Math.max(a, LYR.anchor) + 7);
      for (let i = lo; i <= hi; i++) {
        const row = rows[i];
        const next = litSet.has(i) ? "on" : i <= a ? "past" : "next";
        const d = next === "on" ? 0 : Math.min(4, Math.abs(i - view));
        if (next !== row.state) {
          const wasState = row.state;
          row.leftOn = wasState === "on";
          if (row.dots && (next === "on") !== (row.state === "on")) reflow = true;
          // A line that was just sung dims from its sung shade, in step with the scroll.
          row.el.classList.toggle("was-on", row.state === "on" && next === "past");
          if (row.state) row.el.classList.remove(row.state);
          row.el.classList.add(next);
          row.state = next;
          animateRow(row, wasState, jumped || !wasState);
        }
        if (row.bgs) {
          const show = next === "on";
          const open = show || (!!row.bgOpen && !shift && !jumped && i < rows.length - 1);
          if (setLyricBgs(row, show, open, jumped)) reflow = true;
        }
        if (next === "on") LYR.settling.delete(row);
        // A line just sung in the normal run keeps being painted a moment, so its last
        // letters ease out of their swell instead of snapping flat as the next line starts.
        else if (wasStateOn(row, next, jumped)) LYR.settling.set(row, { at: nowMs(), w0: row.letters.map((letter) => letter.w || 0) });
        else if (!LYR.settling.has(row)) clearRow(row);
        // Each blur change repaints that line, and doing a screenful in one frame was a
        // hitch: one or two lines per frame, unless this is a jump.
        if (d === row.d) LYR.blurQueue.delete(row);
        else if (jumped || next === "on") { LYR.blurQueue.delete(row); setLyricBlur(row, d); }
        else LYR.blurQueue.set(row, d);
      }
      LYR.anchor = a;
      LYR.view = view;
      LYR.lit = lit;
      if (reflow) reflowLyrics(view, !first);
      if (shift && !LYR.browsing) scrollLyricsTo(view, !first, !jumped);
    }

    // A line just sung lets its swollen letters down on the same clock and curve as the
    // line's own retraction (--ly-move, 620 ms), so the two read as one movement.
    for (const [row, settle] of LYR.settling) {
      if (row.state === "on") { LYR.settling.delete(row); continue; }
      const p = (nowMs() - settle.at) / LY_LOOK_MS;
      // Done, or the song went back before this line: plain again.
      if (p >= 1 || pos < row.t - 0.5) { LYR.settling.delete(row); clearRow(row); continue; }
      const keep = 1 - lyricLookEase(p);
      row.letters.forEach((letter, k) => {
        const w0 = settle.w0[k];
        if (!w0) return;
        const w = w0 * keep;
        letter.w = w;
        letter.el.style.transform = IOS ? `translate(0, ${-0.03 * w}em) scale(${1 + 0.07 * w})` : `translate3d(0, ${-0.03 * w}em, 0) scale(${1 + 0.07 * w})`;
      });
    }
    for (let i = from; i <= a; i++) {
      const row = rows[i];
      if (row.state !== "on") continue;
      if (row.dots) {
        const p = clamp((pos - row.t) / Math.max(0.5, row.e - row.t - 0.35), 0, 1);
        if (IOS) {
          const breath = 0.99 - 0.09 * Math.cos(pos * 2 * Math.PI / 2.6);
          row.el.querySelector(".ly-dots-in").style.transform = `scale(${breath.toFixed(4)})`;
        }
        row.dots.forEach((dot, n) => dot.style.setProperty("--o", clamp(p * 3 - n, 0, 1).toFixed(2)));
      } else {
        paintRow(row, pos);
      }
    }
  }

  // A timing correction moves the lyric clock in one step. The step is cancelled on screen
  // and then sprung away, so the sung point slides back or forth to the right place instead
  // of teleporting. Real seeks and song changes still land at once.
  const LY_SLIDE_SPRING = { response: 0.8, ratio: 1 };
  const LY_SLIDE_MAX = 2.5;
  function lyricSlide(raw, now) {
    const own = LYR.clock;
    const s = LYR.slide;
    const gap = (now - s.at) / 1000;
    const playing = own.valid ? own.playing : state.clock.playing;
    const user = state.seeking || !!state.pendingSeek;
    const id = `${LYR.key}|${own.id || ""}`;
    if (user || reducedMotion || !(gap >= 0 && gap < 0.25) || id !== s.id) {
      s.x = s.v = 0;
    } else {
      // Starting or stopping happens somewhere inside this frame, so allow that much.
      const step = playing && s.playing ? gap * (own.rate || 1) : 0;
      const jump = raw - s.raw - step;
      const slack = 0.03 + (playing !== s.playing ? gap : 0);
      if (Math.abs(jump) > LY_SLIDE_MAX) { s.x = s.v = 0; }
      else if (Math.abs(jump) > slack) {
        s.x = clamp(s.x - jump, -LY_SLIDE_MAX, LY_SLIDE_MAX);
        RLOG.add("lyrics", `timing slide ${jump.toFixed(2)}s`);
      }
      if (s.x || s.v) {
        [s.x, s.v] = stepSpring(s.x, s.v, LY_SLIDE_SPRING, gap);
        if (Math.abs(s.x) < 0.001 && Math.abs(s.v) < 0.01) s.x = s.v = 0;
      }
    }
    s.raw = raw;
    s.at = now;
    s.playing = playing;
    s.id = id;
    return raw + s.x;
  }

  function lyricFrame(now) {
    LYR.raf = 0;
    if (state.panel !== "lyrics" || document.hidden) { suspendLyrics(); return; }
    if (!LYR.data) return;
    if (LYR.layoutDirty) measureLyrics();
    const dt = clamp((now - LYR.lastFrame) / 1000, 0, 0.1);
    LYR.lastFrame = now;
    const own = LYR.clock;
    const gap = own.target - own.offset;
    own.offset += clamp(gap * (1 - Math.exp(-dt / 0.6)), -dt * 0.35, dt * 0.7);
    if (LYR.timed) {
      if (LYR.browsing && nowMs() > LYR.browsingUntil) {
        LYR.browsing = false;
        $("lyricsBody").classList.remove("browsing");
        scrollLyricsTo(LYR.view, true);
      }
      // The frame's own timestamp, not the time this code happens to run: the run time
      // wobbles a few ms from frame to frame, which made slow words fill unevenly.
      const work0 = performance.now();
      LYF.delay = work0 - now;
      const pos = lyricSlide(lyricPosition(now), now);
      LYR.frameDt = dt;
      if (pos !== LYR.lastPos) {
        LYR.lastPos = pos;
        updateLyrics(pos);
      }
      if (LYR.moving.size) stepLyricRows(dt, nowMs());
      if (LYR.lookBrowsing !== LYR.browsing) { LYR.lookBrowsing = LYR.browsing; if (IOS) animateBrowsing(); }
      if (LYR.looks.size) stepLooks(nowMs());
      if (LYR.blurQueue.size) stepLyricBlur();
      else if (LYR.windowDue && !LYR.moving.size && !LYR.browsing) windowLyricRows(LYR.anchor, true);
      noteLyricFrame(now, performance.now() - work0);
    }
    if (restLyrics()) return;
    LYR.raf = requestAnimationFrame(lyricFrame);
  }

  // Inside Apple Music nothing is drawn while nothing can change: the song is paused and every
  // glide is over, or the lyrics have no timing. The page's four beats a second start the loop
  // again (syncLyrics), so a resume, a seek or a scroll is picked up at once.
  function restLyrics() {
    const own = LYR.clock;
    const rest = EMBED && (!LYR.timed || (!(own.valid ? own.playing : state.clock.playing)
      && !state.seeking && !state.pendingSeek && !LYR.moving.size && !LYR.looks.size && !LYR.blurQueue.size
      && !LYR.windowDue && !LYR.slide.x && !LYR.slide.v && !LYR.browsing));
    const body = $("lyricsBody");
    if (body.classList.contains("resting") !== rest) body.classList.toggle("resting", rest);
    if (rest) LYF.since = 0;  // the gaps between beats are no late frames
    return rest;
  }

  // Frame probe (finds choppy slow-word fills on the iPad): every 10 s with
  // lyrics open, logs frame count, gaps between frames, and the lyric paint's own JS time.
  const LYF = { since: 0, last: 0, n: 0, late: 0, gaps: [], work: [], delays: [], delay: 0, glide: 0, glideLate: 0 };
  function noteLyricFrame(now, work) {
    if (!LYF.since || now - LYF.last > 500) { LYF.since = now; LYF.last = now; LYF.n = 0; LYF.late = 0; LYF.glide = 0; LYF.glideLate = 0; LYF.gaps = []; LYF.work = []; LYF.delays = []; return; }
    const gap = now - LYF.last;
    LYF.last = now;
    LYF.n++;
    LYF.gaps.push(gap);
    LYF.work.push(work);
    LYF.delays.push(LYF.delay);
    if (gap > 24) LYF.late++;
    if (LYR.moving.size) { LYF.glide++; if (gap > 24) LYF.glideLate++; }
    if (now - LYF.since < 10000) return;
    if (EMBED && !LYF.late) { LYF.since = 0; return; }  // smooth: nothing to report
    const sorted = (a) => a.slice().sort((x, y) => x - y);
    const g = sorted(LYF.gaps), w = sorted(LYF.work), d = sorted(LYF.delays);
    const q = (a, f) => a[Math.min(a.length - 1, Math.floor(a.length * f))].toFixed(1);
    try {
      RLOG.add("frames", `lyrics ${LYF.n} frames in ${((now - LYF.since) / 1000).toFixed(1)}s, late(>24ms) ${LYF.late}, of them while lines move ${LYF.glideLate}/${LYF.glide}, gap med ${q(g, 0.5)} p95 ${q(g, 0.95)} max ${q(g, 1)} ms, paint JS med ${q(w, 0.5)} p95 ${q(w, 0.95)} max ${q(w, 1)} ms, run-time wobble p5 ${q(d, 0.05)} med ${q(d, 0.5)} p95 ${q(d, 0.95)} ms, letters ${LYR.rows.reduce((n, r) => n + (r.state === "on" ? r.letters.length : 0), 0)} lit`);
    } catch (e) { /* log only */ }
    LYF.since = now; LYF.n = 0; LYF.late = 0; LYF.glide = 0; LYF.glideLate = 0; LYF.gaps = []; LYF.work = []; LYF.delays = [];
  }

  function startLyricLoop() {
    if (LYR.raf || document.hidden || state.panel !== "lyrics" || !LYR.data) return;
    LYR.suspended = false;
    LYR.lastFrame = nowMs();
    LYR.raf = requestAnimationFrame(lyricFrame);
  }

  // Forget where the list was, so the next frame lands on the current line with no travel.
  function resetLyricView() {
    LYR.layoutDirty = true;
    LYR.anchor = -2;
    LYR.view = -2;
    LYR.lit = "";
    LYR.lastPos = -1;
  }

  function openLyrics() {
    resetLyricView();
    LYR.browsing = false;
    $("lyricsBody").classList.remove("browsing");
    syncLyrics();
    startLyricLoop();
    if (LYR.data && !$("lyricsBody").classList.contains("no-rom")) {
      void generateRomanization(LYR.data, LYR.rows, LYR.romanLabel);
    }
  }

  // Throw away this device's lyric clock and smoothing; the next state report (every
  // 250 ms while playing) anchors it afresh from the PC's position. Then go to the sung line.
  function resyncLyrics(quiet = false) {
    if (!quiet) haptic("confirm");
    LYR.clock.valid = false;
    LYR.clock.wasSeeking = false;
    LYR.browsing = false;
    LYR.browsingUntil = 0;
    $("lyricsBody").classList.remove("browsing");
    LYR.lastPos = -1;
    scrollLyricsTo(LYR.view, true);
    RLOG.add("lyrics", "pull to resync");
  }

  function initLyrics() {
    const panel = $("tab-lyrics");
    // A touch, wheel or key on the list hands control to the reader for a few seconds.
    const browse = (hold) => {
      if (!LYR.timed) return;
      LYR.browsingUntil = nowMs() + hold;
      if (LYR.browsing) return;
      LYR.browsing = true;
      $("lyricsBody").classList.add("browsing");
    };
    panel.addEventListener("pointerdown", (event) => { if (!event.target.closest(".ly-sync")) browse(3500); }, { passive: true });
    // Tap a line to jump the song to it. Only a still, short touch counts, so scrolling
    // through the lyrics never seeks.
    let tap = null;
    panel.addEventListener("pointerdown", (event) => {
      tap = event.isPrimary ? { x: event.clientX, y: event.clientY, at: nowMs(), scroll: panel.scrollTop } : null;
    }, { passive: true });
    panel.addEventListener("pointermove", (event) => {
      if (tap && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > 8) tap = null;
    }, { passive: true });
    panel.addEventListener("pointercancel", () => { tap = null; }, { passive: true });
    panel.addEventListener("pointerup", (event) => {
      const t = tap;
      tap = null;
      if (!t || !LYR.timed || nowMs() - t.at > 450 || Math.abs(panel.scrollTop - t.scroll) > 4) return;
      const el = event.target.closest(".ly-line");
      if (!el || el.classList.contains("dots") || event.target.closest(".ly-sync, button")) return;
      const row = LYR.rows.find((candidate) => candidate.el === el);
      if (!row || row.lineIndex === undefined) return;
      // A hair early so the first letter is not clipped.
      const target = Math.max(0, row.t - LYR.offset - 0.15);
      if (EMBED && window.chrome?.webview) {
        // Inside Apple Music: press Apple's own line (the DLL does it), so Apple seeks itself
        // and no window comes to the front. Repeats of a line are told apart by their order.
        const line = LYR.data.lines[row.lineIndex];
        const text = lineText(line);
        const nth = LYR.data.lines.slice(0, row.lineIndex).filter((other) => normLine(lineText(other)) === normLine(text)).length;
        APPLE_SYNC.pendingSeek = target;
        // Apple jumps to the start its own file gives the line, which can differ from ours.
        const landing = appleLineNear(LYR.data, text, row.t)?.t ?? row.t;
        if (landing - row.t >= 0.25) {
          // Apple's line starts late: pressing it would skip the first words.
          APPLE_SYNC.seekTo = null;
          state.seekToSeconds?.(target);
        } else {
          APPLE_SYNC.seekTo = landing;
          APPLE_SYNC.seekAt = nowMs();
          state.anchorSeekToSeconds?.(Math.max(0, landing));
          window.chrome.webview.postMessage({ type: "seekLine", text, nth });
        }
      } else if (!state.seekToSeconds?.(target)) return;
      haptic("tap");
      LYR.browsing = false;
      LYR.browsingUntil = 0;
      $("lyricsBody").classList.remove("browsing");
    }, { passive: true });
    panel.addEventListener("wheel", () => browse(1500), { passive: true });
    // Pull down hard at the top to resync the lyric timing; on letting go (and once a
    // flick has stopped gliding) the list returns to the sung line.
    const PULL_AT = 90;
    const pullTip = document.createElement("div");
    pullTip.className = "ly-pull";
    pullTip.textContent = "Release to resync";
    panel.prepend(pullTip);
    let touching = false;
    let pull = null;
    panel.addEventListener("touchstart", (event) => {
      touching = true;
      pull = event.touches.length === 1 && panel.scrollTop <= 0 ? { y: event.touches[0].clientY, d: 0 } : null;
    }, { passive: true });
    panel.addEventListener("touchmove", (event) => {
      browse(3500);
      if (!pull) return;
      if (panel.scrollTop > 0 && event.touches[0].clientY - pull.y < 20) { pull = null; pullTip.style.opacity = ""; return; }
      const d = event.touches[0].clientY - pull.y;
      if ((d >= PULL_AT) !== (pull.d >= PULL_AT) && d >= PULL_AT) haptic("snap");
      pull.d = d;
      pullTip.style.opacity = clamp((d - 20) / (PULL_AT - 20), 0, 1).toFixed(2);
      pullTip.classList.toggle("armed", d >= PULL_AT);
    }, { passive: true });
    const letGo = () => {
      touching = false;
      const p = pull;
      pull = null;
      pullTip.style.opacity = "";
      pullTip.classList.remove("armed");
      if (p && p.d >= PULL_AT) resyncLyrics(true);
      else if (LYR.browsing) LYR.browsingUntil = Math.min(LYR.browsingUntil, nowMs() + 500);
    };
    panel.addEventListener("touchend", letGo, { passive: true });
    panel.addEventListener("touchcancel", letGo, { passive: true });
    // A flick keeps gliding after the finger lifts: wait for it to stop.
    panel.addEventListener("scroll", () => {
      if (LYR.browsing) LYR.browsingUntil = Math.max(LYR.browsingUntil, nowMs() + (touching ? 2200 : 400));
    }, { passive: true });
    if ("ResizeObserver" in window) new ResizeObserver(resetLyricView).observe(panel);
    document.fonts?.ready.then(resetLyricView);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) suspendLyrics();
      else if (state.panel === "lyrics") openLyrics();
    });
    window.addEventListener("pagehide", suspendLyrics);
  }
  // ==== END shared lyrics component ====

  const PANEL_NAMES = { devices: "Output", search: "Search", queue: "Up next", lyrics: "Lyrics" };

  const SHEET = {
    morph: null,
    width: null,
    drag: null,
    visible: false,
    dragging: false,
    src: null,
    dst: null,
    shape: null,
    closingVelocity: 0,
  };

  // Sheet glass grows out of the tapped dock button with the measured spring, and
  // everything else (clip, content, scrim, player) reads off that one value.
  function applySheet() {
    const p = SHEET.morph.value;
    const { src, dst } = SHEET;
    if (!src || !dst) return;
    // Width runs on its own slower spring and the top edge bows with speed, so the
    // surface moves like something with mass rather than a rectangle being resized.
    const pw = SHEET.width.value;
    const x = lerp(src.x, dst.x, pw);
    const y = lerp(src.y, dst.y, p);
    const w = lerp(src.w, dst.w, pw);
    const h = lerp(src.h, dst.h, p);
    const ease = clamp(p, 0, 1);
    const speed = SHEET.morph.velocity;
    const bow = clamp(speed * dst.h * 0.012, -30, 40) * clamp(w / dst.w, 0, 1);
    // Radius follows the source button, not the current size, or corners balloon mid-flight.
    const r = Math.min(lerp(src.h / 2, dst.r, ease) + Math.min(44, Math.abs(speed) * 9), Math.min(w, h) / 2);
    SHEET.shape = { x, y, w, h, r, bow };
    const top = y - dst.y + Math.max(0, -bow);
    const left = x - dst.x;
    const right = dst.x + dst.w - (x + w);
    const bottom = dst.y + dst.h - (y + h);
    $("sheetClip").style.clipPath = `inset(${top.toFixed(1)}px ${right.toFixed(1)}px ${bottom.toFixed(1)}px ${left.toFixed(1)}px round ${r.toFixed(1)}px)`;
    const content = $("sheetContent");
    content.style.opacity = clamp((p - 0.16) / 0.42, 0, 1).toFixed(3);
    content.style.transform = `translate3d(0, ${(lerp(26, 0, ease)).toFixed(1)}px, 0) scale(${(0.9 + 0.1 * pw).toFixed(4)})`;
    $("panelScrim").style.opacity = ease.toFixed(3);
    $("app").style.transform = ease > 0 ? `scale(${(1 - 0.04 * ease).toFixed(4)})` : "";
    $("app").style.willChange = ease > 0 ? "transform" : "";
    GLASS.dirty = true;
  }

  function applySheetDrag(y) {
    const sheet = $("panelSheet");
    sheet.style.transform = y ? `translate3d(0, ${y.toFixed(1)}px, 0)` : "";
    MB.touch(sheet);
    GLASS.dirty = true;
    Motion.wake();
  }

  function initPanels() {
    const closed = () => {
      if (!state.panel && SHEET.morph.value === 0 && SHEET.width.value === 0) hideSheet();
    };
    SHEET.morph = new Spring(0, SPRINGS.pop, applySheet, closed, 0.006);
    SHEET.width = new Spring(0, SPRINGS.spread, applySheet, closed, 0.006);
    SHEET.drag = new Spring(0, SPRINGS.pop, applySheetDrag, null, 0.05);
    DROP.x = new Spring(0, SPRINGS.snappy, () => { GLASS.dirty = true; }, null, 0.05);
    DROP.w = new Spring(0, SPRINGS.snappy, () => { GLASS.dirty = true; }, null, 0.05);
    DROP.scale = new Spring(0, SPRINGS.pop, () => { GLASS.dirty = true; });
  }

  function hideSheet() {
    document.querySelectorAll(".tab-panel").forEach((panel) => panel.classList.remove("active"));
    $("panelSheet").hidden = true;
    $("panelScrim").hidden = true;
    $("sheetContent").style.filter = "";
    SHEET.visible = false;
    SHEET.shape = null;
    GLASS.sheet?.draw([]);
  }

  // Wide screens (iPad) dock the panel beside the player and always keep one tab
  // open, so none of the sheet springs, scrim or glass run in that layout.
  const PAD = { on: false, ready: false, query: window.matchMedia("(min-aspect-ratio: 1/1) and (min-width: 640px)") };

  // Keeps the screen awake only while this page is open and a song is playing, so the
  // device's own Auto-Lock setting can stay as it is. Defaults on for iPad-sized screens.
  // A pause does not let the screen sleep straight away: it stays on for PAUSE_GRACE_MS
  // after the music stops, so a short break keeps the remote in view but a forgotten
  // iPad still goes dark eventually.
  const AWAKE = { lock: null, playing: false, key: "amr.awake", stoppedAt: Date.now(), timer: 0, PAUSE_GRACE_MS: 30 * 60 * 1000 };

  function awakePref() {
    let value = null;
    try { value = localStorage.getItem(AWAKE.key); } catch (e) { /* ignore */ }
    return value === null ? Math.min(screen.width, screen.height) >= 600 : value === "1";
  }

  // The Wake Lock API only exists on https pages, and the host serves plain http. A tiny
  // silent video playing with its sound track on keeps an iPad or iPhone awake instead.
  function awakeVideo() {
    if (AWAKE.video) return AWAKE.video;
    const video = document.createElement("video");
    video.setAttribute("playsinline", "");
    video.setAttribute("title", "Remote");
    video.loop = true;
    video.disableRemotePlayback = true;
    video.src = "awake.mp4?v=1";
    video.style.cssText = "position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0.01;pointer-events:none;z-index:-1";
    document.body.appendChild(video);
    AWAKE.video = video;
    return video;
  }

  async function syncAwake() {
    const pref = awakePref();
    $("awakeBtn").setAttribute("aria-pressed", String(pref));
    const graceLeft = AWAKE.playing ? 0 : AWAKE.stoppedAt + AWAKE.PAUSE_GRACE_MS - Date.now();
    const want = pref && !document.hidden && (AWAKE.playing || graceLeft > 0);
    clearTimeout(AWAKE.timer);
    // Come back when the grace period ends, to let the screen sleep.
    if (want && !AWAKE.playing) AWAKE.timer = setTimeout(() => void syncAwake(), graceLeft + 500);
    if (!("wakeLock" in navigator)) {
      try {
        if (want) {
          const video = awakeVideo();
          if (video.paused) await video.play();
        } else if (AWAKE.video && !AWAKE.video.paused) {
          AWAKE.video.pause();
        }
      } catch (e) { /* needs a touch first; the next tap retries */ }
      return;
    }
    try {
      if (want && !AWAKE.lock) {
        AWAKE.lock = await navigator.wakeLock.request("screen");
        AWAKE.lock.addEventListener("release", () => { AWAKE.lock = null; });
      } else if (!want && AWAKE.lock) {
        const lock = AWAKE.lock;
        AWAKE.lock = null;
        await lock.release();
      }
    } catch (e) { /* denied or unsupported; the next tap retries */ }
  }

  function initAwake() {
    $("awakeBtn").hidden = false;
    $("awakeBtn").onclick = () => {
      try { localStorage.setItem(AWAKE.key, awakePref() ? "0" : "1"); } catch (e) { /* ignore */ }
      void syncAwake();
    };
    document.addEventListener("visibilitychange", () => void syncAwake());
    // Some browsers only grant the lock after a touch.
    document.addEventListener("pointerdown", () => { if (!AWAKE.lock) void syncAwake(); }, { passive: true });
    // Safari only lets the fallback video start from a finished tap.
    document.addEventListener("click", () => { if (!("wakeLock" in navigator)) void syncAwake(); });
    void syncAwake();
  }

  function activatePanel(name, focus) {
    Object.values(SLIDERS).forEach((slider) => { if (!slider.w) slider.measure(); });
    if (name === "queue") {
      renderNowPlaying(state.data?.track, state.data ? effectivePlaying(state.data) : false);
      renderAppleQueue(state.appleQueue, state.data);
      const age = nowMs() - state.queueFetchedAt;
      if (!state.appleQueue.length || state.queueDirty || age > 15000) {
        state.queueDeferred = false;
        void fetchAppleQueue(true, false);
      }
    } else if (name === "search") {
      // No auto-focus: opening the tab must not pop the keyboard up (user request, 2026-12-04).
      // Tapping the search box opens it.
      if (!$("searchInput").value.trim()) {
        // Another device may have searched since; refresh, then show.
        searchHistory.loaded = false;
        showSearchHome();
      }
    } else if (name === "lyrics") {
      openLyrics();
    } else if (name === "devices") {
      renderDevices(state.data?.outputs || []);
      if (state.data) renderVolumes(state.data, nowMs());
      SLIDERS.volApp.measure();
      SLIDERS.volSys.measure();
    }
  }

  // Logs the element under each tap to remote.log (finds stuck invisible layers).
  {
    const describe = (el) => {
      if (!el || !(el instanceof Element)) return String(el);
      const cs = getComputedStyle(el);
      return `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${el.classList.length ? "." + [...el.classList].join(".") : ""}` +
        `[z${cs.zIndex} pe:${cs.pointerEvents} op:${cs.opacity} vis:${cs.visibility}]`;
    };
    let lastTapLog = 0;
    document.addEventListener("pointerdown", (event) => {
      const now = nowMs();
      if (now - lastTapLog < 400) return;
      lastTapLog = now;
      const top = document.elementFromPoint(event.clientX, event.clientY);
      const chain = [];
      for (let el = top; el && chain.length < 4; el = el.parentElement) chain.push(describe(el));
      const clicked = { done: false };
      const onClick = () => { clicked.done = true; };
      document.addEventListener("click", onClick, { capture: true, once: true });
      setTimeout(() => {
        document.removeEventListener("click", onClick, { capture: true });
        RLOG.add("tap", `${Math.round(event.clientX)},${Math.round(event.clientY)} panel=${state.panel} click=${clicked.done} | ${chain.join(" < ")}`);
      }, 700);
    }, { capture: true, passive: true });
  }

  // Phone tabs sit between the top of the screen and the seek bar, which stays put on
  // every tab. Its top edge is published as --ctl-top for the panel to stop at.
  function measureControls() {
    if (PAD.on) return;
    const wrap = $("seekSlider").closest(".seek-wrap");
    if (!wrap) return;
    // Upright iPad: on tabs other than Playing the controls slide down into the volume
    // slider's space (--vol-shift); panels end at that lower spot, whatever the slide's state.
    const moved = new DOMMatrixReadOnly(getComputedStyle(wrap).transform === "none" ? undefined : getComputedStyle(wrap).transform).m42;
    const shift = parseFloat(getComputedStyle(document.body).getPropertyValue("--vol-shift")) || 0;
    const top = wrap.getBoundingClientRect().top - moved + shift;
    if (top > 0) document.documentElement.style.setProperty("--ctl-top", `${Math.round(top)}px`);
  }

  // ==========================================================================
  // Tab switch glide. Anything shown on both the old and the new tab (the big cover and
  // the bar's small cover, the title, the now-playing bar on Up Next and Lyrics) flies
  // from its old spot to its new one instead of popping, and the new tab's content slides
  // in from the side of the tab you came from. A copy does the flying; the real pieces
  // stay hidden until it lands, so nothing in the layout moves.
  // ==========================================================================
  const MORPH = { flights: [], leaving: [], entering: [] };

  function morphParts(view) {
    if (view === "now") {
      if (PAD.on) return null;
      return { art: $("artWrap"), title: $("title"), artist: $("artist") };
    }
    const row = view === "queue" ? $("nowPlayingRow") : view === "lyrics" && !PAD.on ? $("lyricsNowRow") : null;
    if (!row || row.hidden) return null;
    return {
      row, art: row.querySelector(".row-art"), title: row.querySelector(".now-title"), artist: row.querySelector(".now-artist"),
    };
  }

  function shownRect(el) {
    if (!el || !el.isConnected) return null;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < innerHeight ? r : null;
  }

  function tabX(name) {
    const button = document.querySelector(`.tab-btn[data-tab="${name}"]`);
    return button ? button.getBoundingClientRect().left : 0;
  }

  // Scrolling a tab mid-glide: the flying copies sit fixed on screen while the list moves,
  // so they overlaid it. A scroll ends the glides at once.
  // Only the user's own scrolling counts (the app sets scroll positions itself during a switch).
  const endGlidesOnScroll = (event) => {
    if (!MORPH.flights.length || !(event.target instanceof Element) || !event.target.closest(".tab-panel, .sheet-content")) return;
    const flights = MORPH.flights;
    MORPH.flights = [];
    for (const f of flights) f.finish();
  };
  document.addEventListener("touchmove", endGlidesOnScroll, { capture: true, passive: true });
  document.addEventListener("wheel", endGlidesOnScroll, { capture: true, passive: true });

  function morphCancel() {
    for (const anim of MORPH.entering) anim.cancel();
    MORPH.entering = [];
    for (const f of MORPH.flights) f.finish();
    MORPH.flights = [];
    for (const f of MORPH.leaving || []) f.finish();
    MORPH.leaving = [];
  }

  // The tab being left stays on screen in its old spot and slides out the other way,
  // taking exactly as long as the new tab takes to slide in.
  function slideOut(panel, box, dir, start, after) {
    const duration = 170;
    panel.classList.add("leaving");
    Object.assign(panel.style, { top: `${box.top}px`, left: `${box.left}px`, width: `${box.width}px`, height: `${box.height}px` });
    panel.scrollTop = box.scroll;
    // If the user changes tabs mid-glide, leave from the currently displayed pose.
    const anim = panel.animate(
      [start, { opacity: 0, transform: `translateX(${-dir * 20}px)` }],
      { duration, easing: "ease-out", fill: "both" }
    );
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      // Put the tab away while the animation still holds it invisible, then let go. The other
      // order showed the list again for a moment on the iPad (its opacity came back first).
      panel.classList.remove("leaving");
      for (const prop of ["top", "left", "width", "height"]) panel.style[prop] = "";
      void panel.offsetWidth;
      anim.cancel();
      if (panel.id === "tab-lyrics" && state.panel !== "lyrics") suspendLyrics();
      after?.();
    };
    anim.onfinish = finish;
    setTimeout(finish, duration + 400);
    MORPH.leaving.push({ finish });
  }

  function morphCapture(from) {
    if (reducedMotion) { morphCancel(); return null; }
    const parts = morphParts(from) || {};
    const rects = {};
    const panel = from !== "now" && $(`tab-${from}`);
    const style = panel && getComputedStyle(panel);
    const start = style && { opacity: style.opacity, transform: style.transform };
    const live = {};
    for (const [key, el] of Object.entries(parts)) {
      const flight = MORPH.flights.find(f => f.toEl === el && f.copy.isConnected);
      // A piece still gliding: the next glide starts from exactly how it looks now.
      const snap = flight?.snapshot?.() || null;
      live[key] = snap;
      rects[key] = snap?.rect || shownRect(flight?.copy || el);
    }
    morphCancel();
    return { parts, rects, live, start, x: tabX(from) };
  }

  function springFor(name) {
    const style = getComputedStyle(document.documentElement);
    const easing = style.getPropertyValue(`--sp-${name}`).trim() || "cubic-bezier(0.3, 1.1, 0.6, 1)";
    const duration = parseFloat(style.getPropertyValue(`--sp-${name}-d`)) || 420;
    return { easing, duration };
  }

  // kind: "move" (same size), "box" (a cover: may change size and corner radius) or
  // "text" (scales evenly by font size and lines up by left edge and middle).
  // Two copies make each flight: one dressed exactly like the starting piece and one like
  // the landing piece. Both travel the same path while the first fades out and the second
  // fades in, so fonts, weights, corner radius and shadow change smoothly instead of the
  // copy keeping the start's look and snapping to the end's when it lands.
  const LOOK = {
    text: ["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "color", "textShadow", "whiteSpace", "textOverflow", "overflow"],
    box: ["borderRadius", "boxShadow", "backgroundColor", "overflow"],
  };

  function lookCopy(el, rect, kind) {
    // A cover flies as one plain box painted with the picture. Copying the real cover's
    // insides (its <img>, placeholder and class rules) left a pale strip along the bottom on
    // the phone mid-flight; a painted box has nothing inside to fall short.
    const pic = kind !== "text" ? [...el.querySelectorAll("img")].find((img) => !img.hidden && img.currentSrc && !img.classList.contains("art-old")) : null;
    const copy = pic ? document.createElement("div") : el.cloneNode(true);
    if (pic) {
      // Same request mode as the real cover so the already-decoded picture is reused, and
      // every size rule inline so it always fills the box (no class rules apply to it).
      const sharp = pic;
      const img = document.createElement("img");
      if (pic.crossOrigin) img.crossOrigin = pic.crossOrigin;
      img.decoding = "sync";
      img.alt = "";
      img.src = pic.currentSrc;
      const fill = { position: "absolute", left: "0", top: "0", width: "100%", height: "100%", objectFit: "cover", display: "block", margin: "0" };
      Object.assign(img.style, fill);
      if (img.complete && img.naturalWidth > 0) copy.appendChild(img);
      else {
        // Not ready on the first frame (seen about one switch in four): a blank, pale cover
        // flew until it loaded. Draw the real cover's already-decoded picture instead.
        const canvas = document.createElement("canvas");
        const size = Math.min(1200, Math.round(Math.max(rect.width, rect.height) * (devicePixelRatio || 1)), sharp.naturalWidth || 1200);
        canvas.width = size;
        canvas.height = size;
        try { canvas.getContext("2d").drawImage(sharp, 0, 0, size, size); } catch (e) { console.warn("drawImage failed", e); }
        Object.assign(canvas.style, fill);
        copy.appendChild(canvas);
      }
    }
    if (kind === "text") {
      // A long title scrolls sideways (marquee). Note where it is in that scroll, so the
      // moving copy can start there and scroll back to the beginning on the way.
      const node = el.classList.contains("marquee") ? el : el.querySelector(".marquee");
      const inner = node?.querySelector(".marquee-inner");
      if (inner && node.classList.contains("marquee-on")) {
        const t = getComputedStyle(inner).transform;
        copy._marquee = { x: t && t !== "none" ? new DOMMatrixReadOnly(t).m41 : 0, pad: IOS ? 10 : 0 };
      }
    }
    copy.setAttribute("aria-hidden", "true");
    copy.removeAttribute("id");
    copy.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
    // Rules that depend on where the piece sits (the larger Lyrics bar, the player) do not
    // reach a loose copy, so its look is copied over as it is right now.
    const cs = getComputedStyle(el);
    for (const prop of LOOK[kind === "text" ? "text" : "box"]) copy.style[prop] = cs[prop];
    // The covers' pale placeholder tint is never wanted behind a flying picture.
    if (pic) copy.style.backgroundColor = "transparent";
    if (kind !== "text" && el.offsetWidth > 0) {
      // The copy is sized to what is on screen; if the real cover is scaled (it shrinks while
      // paused), its corners and shadow are scaled on screen too, so match that.
      const k = rect.width / el.offsetWidth;
      if (Math.abs(k - 1) > 0.005) {
        const px = (value) => value.replace(/(-?\d*\.?\d+)px/g, (_, n) => `${(parseFloat(n) * k).toFixed(2)}px`);
        copy.style.borderRadius = px(cs.borderRadius);
        if (cs.boxShadow !== "none") copy.style.boxShadow = px(cs.boxShadow);
      }
    }
    if (pic) {
      // The picture rounds its own corners and the box does not clip: Safari dropped the
      // shadow of a clipping box once the cover flight tilts it in 3D.
      copy.style.overflow = "visible";
      for (const child of copy.children) child.style.borderRadius = copy.style.borderRadius || cs.borderRadius;
    }
    // The player's cover image keeps its own GPU layer (will-change: filter). Inside a scaling,
    // rounded copy Android clipped that layer to the wrong box mid-flight, so the cover looked
    // cropped. The copy flies as one flat piece.
    copy.querySelectorAll("*").forEach((node) => {
      node.style.willChange = "auto"; node.style.filter = "none"; node.style.transition = "none";
      // The picture is already decoded for the real cover; draw it on the first frame
      // instead of letting a fresh copy show blank for a frame (a flicker).
      if (node.tagName === "IMG") { node.decoding = "sync"; node.loading = "eager"; }
    });
    Object.assign(copy.style, {
      position: "fixed", left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`,
      margin: "0", right: "auto", bottom: "auto", transformOrigin: "0 0",
      // Words pass behind the flying cover, not over it.
      zIndex: kind === "text" ? "44" : "45", pointerEvents: "none",
      visibility: "visible", opacity: "1", transition: "none", animation: "none", // Safari draws a will-change: transform layer once, at its first size, and only
      // stretches it after: a cover growing from a thumbnail flew pixelated (iPad).
      willChange: IOS && kind !== "text" ? "opacity" : "transform, opacity", display: kind === "text" ? "block" : cs.display === "none" ? "grid" : cs.display,
    });
    document.body.appendChild(copy);
    return copy;
  }

  // kind: "box" (a cover: size and corners change) or "text" (scales evenly by font size,
  // lined up by its left edge and middle).
  // Natural width of an element's text (ignores clipping and the marquee's copy).
  function textWidth(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.nodeValue.trim() ? 1 : 3 });
    const node = walker.nextNode();
    if (!node) return 0;
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getBoundingClientRect().width;
  }

  // Flying words flow like liquid along their path (user, 2026-12-01): the letters at the
  // front of the move (the right end when it goes right) set off first and are the loosest;
  // the back letter rides with the word itself and stays tight. Each letter makes the same
  // S-shaped trip, the front ones faster, so the line stretches forward along the real
  // direction of travel, the front letters arrive first and wait, and the rest closes up
  // behind them. Nothing ever moves backwards. The front of every line takes flightMs; each
  // letter adds perLetter at the back, so a long artist line takes longer than a short title.
  const TRAIL = {
    ease: "cubic-bezier(0.65, 0, 0.35, 1)", flightMs: 560,
    // Was 9 / 420: a long title then landed up to 0.42 s after the cover and artist and
    // crossed the artist line on its way (user recording 2026-12-03: "song info jumps after
    // the animation finishes"). Now every line lands with the cover.
    perLetter: 0, maxExtra: 0,    // extra time for the back of the line, per letter and at most
    frontPow: 1.4,                // >1: the very front letters run ahead most (loosest)
    groups: 10, frames: 24,       // letters move in this many groups, sampled this many times
    maxLead: 16,                  // px: the most the front letters ever run ahead of the back
  };
  const lettersIn = (el) => (el.textContent || "").replace(/\s/g, "").length;

  // Interrupting a glide hands its speed and direction to the new one: the piece carries on
  // that way for a moment and curves round, like something with weight (user: interrupted
  // glides "suddenly change direction with no buffer"). The carried drift is
  // velocity x t x e^(-t/tau): it starts at the old speed, peaks at t = tau and dies away.
  const CARRY = { tau: 80, sample: 16 };
  const carryAt = (tms) => tms * Math.exp(-tms / CARRY.tau);

  // Where a word copy is drawn at time tms of its trip (left edge and middle on screen, scale).
  function wordPose(path, tms, last = false) {
    const k = path.e(Math.min(1, Math.max(0, tms / path.dur)));
    const c = path.vel && !last ? carryAt(tms) : 0;
    const v = path.vel || { x: 0, y: 0 };
    return {
      left: path.p0.left + (path.p1.left - path.p0.left) * k + v.x * c,
      cy: path.p0.cy + (path.p1.cy - path.p0.cy) * k + v.y * c,
      s: path.p0.s + (path.p1.s - path.p0.s) * k + path.vS * c,
    };
  }

  // A sampled keyframe list's value at progress p (0..1), mixing the two frames around it
  // number by number (the frames share one shape: same functions, same point count).
  function sampleFrames(list, prop, p) {
    let i = 0;
    while (i < list.length - 2 && list[i + 1].offset < p) i++;
    const a = list[i], b = list[i + 1] || a;
    const span = b.offset - a.offset;
    const f = span > 0 ? Math.min(1, Math.max(0, (p - a.offset) / span)) : 0;
    const nb = String(b[prop]).match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi) || [];
    let j = 0;
    return String(a[prop]).replace(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi, (m) => {
      const x = parseFloat(m), y = parseFloat(nb[j++] ?? m);
      return String(x + (y - x) * f);
    });
  }


  // Safety net: a piece of the song info left hidden by a glide that is no longer running.
  function unhideStuck() {
    const pieces = document.querySelectorAll("#nowPlayingRow *, #lyricsNowRow *, #artWrap, #title, #artist");
    for (const el of pieces) {
      if (el.style.visibility !== "hidden" || FLY_HIDDEN.has(el)) continue;
      el.style.visibility = "";
      if (IOS) iosRedraw(el);
      RLOG.add("glide", `un-hid stuck ${el.id || el.className}`);
    }
  }

  // s0, s1: the copy's scale at the start and end of the trip (letter offsets are in its own px).
  // from: where each letter group of an interrupted glide was (screen px), or null.
  function trailLetters(copy, a, b, total, easing, s0 = 1, s1 = 1, from = null) {
    if (reducedMotion) return 0;
    const dx = b.left - a.left, dy = b.top + b.height / 2 - (a.top + a.height / 2);
    if (Math.hypot(dx, dy) < 6) return 0;
    // Each letter is pinned where the browser drew it (kerning included): splitting the words
    // into inline boxes made the moving copy a little wider than the real text, which showed
    // as a size change when the real words took over.
    // Measure the letters at the start of the scroll; the edge fade (a mask) would hide any
    // letter that trails outside the box, so it goes, and a scrolling title is trimmed at its
    // left and right edges only.
    for (const inner of copy.querySelectorAll(".marquee-inner")) { inner.style.transform = "none"; inner.style.animation = "none"; }
    copy.style.webkitMaskImage = "none";
    copy.style.maskImage = "none";
    const box = copy.getBoundingClientRect();
    const kx = box.width / (copy.offsetWidth || 1), ky = box.height / (copy.offsetHeight || 1);
    const spots = [];
    const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    while (walker.nextNode()) {
      const node = walker.currentNode, text = node.textContent;
      for (let at = 0; at < text.length;) {
        const ch = String.fromCodePoint(text.codePointAt(at));
        if (!/\s/.test(ch)) {
          range.setStart(node, at);
          range.setEnd(node, at + ch.length);
          const r = range.getBoundingClientRect();
          if (r.width > 0) spots.push({ ch, left: (r.left - box.left) / kx - copy.clientLeft, top: (r.top - box.top) / ky - copy.clientTop, h: r.height / ky, w: r.width / kx });
        }
        at += ch.length;
      }
    }
    if (spots.length < 2) return 0;
    // The whole line's width in its own px (the same measure as textWidth()), before any "…" cut.
    copy._textW = Math.max(...spots.map((s) => s.left + s.w)) - Math.min(...spots.map((s) => s.left));
    const scroll = copy._marquee;
    // Too long for its box: the real line ends in "…". The copy carries only the letters the
    // real line shows, plus the "…", so nothing has to be trimmed off. Trimming the copy to
    // its box cut off the letters leading the way (user screenshot: "ıkino Yukinoshita").
    if (!scroll && copy.scrollWidth > copy.clientWidth + 1) {
      const probe = document.createElement("span");
      probe.textContent = "…";
      probe.style.whiteSpace = "pre";
      copy.appendChild(probe);
      const ell = probe.getBoundingClientRect().width / kx;
      probe.remove();
      const room = copy.clientWidth - ell;
      const keep = spots.filter((s) => s.left + s.w <= room + 0.5);
      if (keep.length) {
        const last = keep[keep.length - 1];
        keep.push({ ch: "…", left: last.left + last.w, top: last.top, h: last.h, w: ell });
        spots.splice(0, spots.length, ...keep);
      }
    }
    copy.textContent = "";
    copy.style.overflow = "visible";
    const track = document.createElement("div");
    Object.assign(track.style, { position: "absolute", left: "0", top: "0", width: "100%", height: "100%" });
    copy.appendChild(track);
    if (scroll) {
      // A scrolling title stays trimmed at its edges, except on the side it moves toward,
      // where the leading letters run out ahead.
      const lead = `${-(Math.abs(dx) / Math.min(s0, s1 || 1) + 40)}px`;
      copy.style.clipPath = dx > 0 ? `inset(-40px ${lead} -40px ${scroll.pad}px)` : `inset(-40px ${scroll.pad}px -40px ${lead})`;
      if (Math.abs(scroll.x) > 0.5) track.animate([{ transform: `translateX(${scroll.x}px)` }, { transform: "translateX(0px)" }], { duration: total, easing, fill: "both" });
      // The real title fades out at its cut-off edge. Once the leading letters have arrived the
      // copy takes the same fade, rather than it popping in after the glide (user).
      const fade = IOS
        ? "linear-gradient(90deg, transparent 0, #000 10px, #000 calc(100% - 10px), transparent 100%)"
        : "linear-gradient(90deg, #000 calc(100% - 10px), transparent 100%)";
      setTimeout(() => {
        if (!copy.isConnected) return;
        copy.style.webkitMaskImage = fade;
        copy.style.maskImage = fade;
      }, Math.max(TRAIL.flightMs, total * 0.8));
    }
    // Which end is the front: the right end when it moves right, otherwise the left end.
    const frontRight = dx > 0;
    const lefts = spots.map((s) => s.left);
    const minX = Math.min(...lefts), spanX = Math.max(...lefts) - minX || 1;
    const rankOf = (s) => (frontRight ? (s.left - minX) / spanX : 1 - (s.left - minX) / spanX);
    // Letters move in a few groups, not one by one: one animation (and on Android one drawing
    // layer) per letter made switches slow to start and drop frames (user, 2026-12-01).
    const count = Math.min(TRAIL.groups, spots.length);
    const groups = Array.from({ length: count }, () => ({ spots: [], node: null }));
    for (const s of spots) groups[Math.min(count - 1, Math.floor(rankOf(s) * count))].spots.push(s);
    const front = jsaEasing(easing);
    const extra = Math.max(0, total - TRAIL.flightMs);
    const frames = TRAIL.frames;
    const midY = (copy.offsetHeight || 0) / 2;
    // Picking up an interrupted glide: each group starts where the old letters at the same
    // place along the line were (screen px) and blends onto its new path over the first part
    // of the trip. Matched by place, not by number: reversing direction swaps which end is
    // the front, so group numbers no longer line up.
    const startFor = (pos) => {
      if (!from?.length) return null;
      let best = null;
      for (const g of from) if (g && (!best || Math.abs(g.pos - pos) < Math.abs(best.pos - pos))) best = g;
      return best?.off || null;
    };
    const settle = (t) => front(Math.min(1, t / (total * 0.4)));
    // How far ahead the front letters run is capped in px. As a share of the trip it smeared
    // the title into a long slanted staircase on the big Playing <-> bar moves, crossing the
    // artist line, and the back then slid up into line after the front had landed (user video).
    let lead = 0;
    for (let f = 0; f <= frames; f++) {
      const t = (f / frames) * total;
      lead = Math.max(lead, front(Math.min(1, t / Math.max(1, total - extra))) - front(t / total));
    }
    // The longest trip any letter makes (the words may also change size on the way).
    const reachPx = Math.max(...spots.map((s) => Math.hypot(dx + (s1 - s0) * (s.left + s.w / 2), dy + (s1 - s0) * (s.top + s.h / 2 - midY))));
    const leadScale = Math.min(1, TRAIL.maxLead / ((lead * reachPx) || 1));
    copy._groups = new Array(count).fill(null);
    groups.forEach((group, gi) => {
      if (!group.spots.length) return;
      const node = document.createElement("div");
      Object.assign(node.style, { position: "absolute", left: "0", top: "0", width: "100%", height: "100%" });
      // No motion blur on these: on the iPad a blur on each moving piece made Safari drop it
      // (user: "letters fly, then vanish"), and on the phone a dozen blurs cost frames.
      node.dataset.noMb = "1";
      node.dataset.mbOff = "1";
      for (const spot of group.spots) {
        const span = document.createElement("span");
        span.textContent = spot.ch;
        Object.assign(span.style, { position: "absolute", left: `${spot.left}px`, top: `${spot.top}px`, lineHeight: `${spot.h}px`, whiteSpace: "pre", margin: "0", padding: "0" });
        node.appendChild(span);
      }
      track.appendChild(node);
      copy._groups[gi] = node;
      const n = group.spots.length;
      const gx = group.spots.reduce((sum, s) => sum + s.left + s.w / 2, 0) / n;
      const gy = group.spots.reduce((sum, s) => sum + s.top + s.h / 2, 0) / n;
      const rank = group.spots.reduce((sum, s) => sum + rankOf(s), 0) / n;
      // This group's own trip on screen: the words change size on the way, so letters far
      // from the left edge travel a little further or less than the edge does.
      const ldx = dx + (s1 - s0) * gx, ldy = dy + (s1 - s0) * (gy - midY);
      const own = total - extra * Math.pow(rank, TRAIL.frontPow); // this group's trip time
      node._pos = (gx - minX) / spanX; // where along the line (0 = left end, 1 = right end)
      const start = startFor(node._pos);
      if (total - own < 1 && !start) return; // rides with the word
      const list = [];
      for (let f = 0; f <= frames; f++) {
        const t = (f / frames) * total;
        const word = front(t / total), mine = front(Math.min(1, t / own));
        const ahead = (mine - word) * leadScale; // >= 0: never behind the word, so never backwards
        const s = s0 + (s1 - s0) * word;
        const keep = start ? 1 - settle(t) : 0;
        const x = ahead * ldx + (start ? keep * start[0] : 0), y = ahead * ldy + (start ? keep * start[1] : 0);
        list.push({ transform: `translate(${(x / s).toFixed(2)}px, ${(y / s).toFixed(2)}px)`, offset: f / frames });
      }
      node.animate(list, { duration: total, easing: "linear", fill: "both" });
    });
    return total;
  }

  // Where each letter group of a flying word copy is right now, in screen px (for picking up
  // an interrupted glide).
  function groupOffsets(copy) {
    if (!copy?._groups) return null;
    const scale = new DOMMatrixReadOnly(getComputedStyle(copy).transform === "none" ? undefined : getComputedStyle(copy).transform).a || 1;
    return copy._groups.filter(Boolean).map((node) => {
      const t = getComputedStyle(node).transform;
      const m = t && t !== "none" ? new DOMMatrixReadOnly(t) : null;
      return { pos: node._pos ?? 0, off: m ? [m.e * scale, m.f * scale] : [0, 0] };
    });
  }

  // A cover changing tabs flows like a drop of liquid from one size and place to the other:
  // each edge has its own timing. Edges on the side it travels toward set off first, the
  // ones at the back follow later and settle last with a slight springy catch-up, so mid-way
  // it is stretched out along its path, then gathers into the new shape. Same S-shaped
  // timing and length as the words, so they move together. Played as sampled keyframes.
  // stretch: how much longer than wide it gets at full speed; pinch: how far the waist sides
  // come in at full speed (share of the half-width), for the hourglass look (user request).
  // 2026-12-03: stretch 0.5 -> 0.2, pinch 0.42 -> 0.2 (user recording: the cover grew past
  // both its start and end sizes and bent like a flag on the upright iPad).
  // plain: true (user, 2026-12-03: "just make it a moving and scaling squircle like it was
  // before"): every edge on the same timing, no stretch, no pinch. The liquid shape code is
  // kept behind it in case it is wanted again.
  const LIQUID = { plain: true, lead: 0.72, trailStart: 0.22, axisLag: 0.04, stretch: 0.2, pinch: 0.2, frames: 40 };
  // A rounded W x H rectangle as a clip-path polygon whose edges bow inward at their middles,
  // each by its own amount (`bend`: L, R, T, B as shares of the half-size). Each edge bends as
  // much as it is moving, so an edge that hardly travels stays straight (user: Now Playing ->
  // Up Next bent the top, which barely moves, as much as the bottom, which moves the most).
  // Always the same number of points, so frames blend into each other.
  function hourglassPath(W, H, r, bend) {
    const S = 8, C = 6; // points per side, per corner
    const pts = [];
    const side = (x0, y0, x1, y1) => { for (let j = 0; j < S; j++) pts.push([x0 + ((x1 - x0) * j) / S, y0 + ((y1 - y0) * j) / S]); };
    const arc = (cx, cy, from) => { for (let j = 0; j < C; j++) { const q = ((from + (90 * j) / C) * Math.PI) / 180; pts.push([cx + r * Math.cos(q), cy + r * Math.sin(q)]); } };
    side(r, 0, W - r, 0); arc(W - r, r, -90);
    side(W, r, W, H - r); arc(W - r, H - r, 0);
    side(W - r, H, r, H); arc(r, H - r, 90);
    side(0, H - r, 0, r); arc(r, r, 180);
    // Bell along each edge (0 at the corners, 1 mid-edge), fading out away from that edge.
    const along = (p, size) => Math.sin((Math.PI * Math.max(0, Math.min(size, p))) / size) ** 2;
    const near = (d, size) => Math.max(0, 1 - d / size) ** 3;
    const out = pts.map(([x, y]) => {
      const bx = along(x, W), by = along(y, H);
      const nx = x + (W / 2) * by * (bend.L * near(x, W) - bend.R * near(W - x, W));
      const ny = y + (H / 2) * bx * (bend.T * near(y, H) - bend.B * near(H - y, H));
      return `${nx.toFixed(2)}px ${ny.toFixed(2)}px`;
    });
    return `polygon(${out.join(", ")})`;
  }

  // `shape` (optional) receives each frame's waist pinch (0..1 of LIQUID.pinch) and the angle.
  function liquidFrames(own, a, b, shape) {
    const front = jsaEasing(TRAIL.ease);
    const lead = (t) => front(Math.min(1, t / LIQUID.lead));
    // Smooth, no overshoot: a springy back edge crept back after landing (read as a shift).
    const trail = (t) => front(Math.max(0, (t - LIQUID.trailStart) / (1 - LIQUID.trailStart)));
    const mid = (t) => front(t);
    const dx = b.left + b.width / 2 - (a.left + a.width / 2), dy = b.top + b.height / 2 - (a.top + a.height / 2);
    const dist = Math.hypot(dx, dy) || 1;
    // Which curve each edge follows: leading side, trailing side, or (little movement that way) in between.
    const pick = (d, leading) => (LIQUID.plain || Math.abs(d) < dist * 0.25 ? mid : leading ? lead : trail);
    const curve = {
      left: pick(dx, dx < 0), right: pick(dx, dx > 0),
      top: pick(dy, dy < 0), bottom: pick(dy, dy > 0),
    };
    // The direction it travels most leads; the other follows a beat later, so on the way it
    // stretches into a soft oblong and gathers back to square (a plain grow stayed square).
    const xFirst = Math.abs(dx) >= Math.abs(dy);
    const lag = LIQUID.plain ? 0 : LIQUID.axisLag;
    const later = (t) => Math.max(0, (t - lag) / (1 - lag));
    const axisTime = { left: xFirst ? (t) => t : later, right: xFirst ? (t) => t : later, top: xFirst ? later : (t) => t, bottom: xFirst ? later : (t) => t };
    const at = (edge, t) => a[edge] + (b[edge] - a[edge]) * curve[edge](axisTime[edge](t));
    // Stretched along the way it travels (any angle, not only sideways or up/down) in step
    // with its speed: a squarish oblong pointing where it is going, square again as it lands.
    // Never bigger than the larger end: with the front edge setting off first and the back
    // one waiting, the box grew past its start before shrinking (user recording: the big
    // cover swelled on its way to the Lyrics bar). The back edge is pulled in to fit.
    const maxW = Math.max(a.width, b.width), maxH = Math.max(a.height, b.height);
    const rects = [];
    for (let i = 0; i <= LIQUID.frames; i++) {
      const t = i / LIQUID.frames;
      const r = { t, L: at("left", t), R: at("right", t), T: at("top", t), B: at("bottom", t) };
      if (r.R - r.L > maxW) { if (dx < 0) r.R = r.L + maxW; else r.L = r.R - maxW; }
      if (r.B - r.T > maxH) { if (dy < 0) r.B = r.T + maxH; else r.T = r.B - maxH; }
      rects.push(r);
    }
    const SIZE_SLACK = 1.03;
    const centre = (r) => [(r.L + r.R) / 2, (r.T + r.B) / 2];
    const speeds = rects.map((r, i) => {
      const p = rects[Math.max(0, i - 1)], q = rects[Math.min(rects.length - 1, i + 1)];
      const [px, py] = centre(p), [qx, qy] = centre(q);
      return Math.hypot(qx - px, qy - py);
    });
    const peak = Math.max(...speeds) || 1;
    // Short hops (Up Next <-> Lyrics bars) stretch less, or the small cover sweeps over the text.
    // Measured against the smaller cover: against the big one a long flight only got about
    // half the stretch, and the user wanted it more obvious.
    const reach = Math.min(1, dist / Math.max(80, Math.min(a.width, b.width)));
    if (shape) {
      // How fast each edge itself moves, frame by frame, against the fastest any edge moves.
      const keys = ["L", "R", "T", "B"];
      const edgeSpeed = rects.map((r, i) => {
        const p = rects[Math.max(0, i - 1)], q = rects[Math.min(rects.length - 1, i + 1)];
        return Object.fromEntries(keys.map((k) => [k, Math.abs(q[k] - p[k])]));
      });
      const edgePeak = Math.max(...edgeSpeed.flatMap((s) => keys.map((k) => s[k]))) || 1;
      shape.edges = edgeSpeed.map((s, i) => Object.fromEntries(keys.map((k) =>
        [k, LIQUID.plain || i === 0 || i === rects.length - 1 ? 0 : LIQUID.pinch * reach * (s[k] / edgePeak)])));
      shape.rects = rects;
    }
    // The phone's big cover is nearly as wide as the screen, so a full stretch poked out past
    // the edges (user). Each frame's stretch is cut back until the cover stays on screen.
    const edge = 6, vw = innerWidth, vh = innerHeight;
    // The stretch is anchored at the back of the cover (as seen along its path), so it only
    // ever reaches forward. Anchored at the middle, half of it pushed the back corner
    // backwards past where the glide started (user: Lyrics -> Now Playing stretched the
    // opposite way to the movement).
    const ux = dx / dist, uy = dy / dist;
    // Stretched along the screen's own axes only, split by how much it travels each way. A
    // stretch along a diagonal path sheared the square into a slanted card (user recording,
    // Lyrics <-> Playing on the upright iPad).
    const build = (r, k) => {
      const [mx, my] = centre(r);
      const back = (Math.abs(ux) * (r.R - r.L) + Math.abs(uy) * (r.B - r.T)) / 2;
      const cx = mx - ux * back, cy = my - uy * back;
      let sx = 1 + (k - 1) * ux * ux, sy = 1 + (k - 1) * uy * uy;
      const n = Math.pow(sx * sy, 0.25);
      sx /= n; sy /= n;
      return new DOMMatrix()
        .translate(cx - own.left, cy - own.top)
        .scale(sx, sy)
        .translate(-(cx - own.left), -(cy - own.top))
        .translate(r.L - own.left, r.T - own.top)
        .scale((r.R - r.L) / own.width, (r.B - r.T) / own.height);
    };
    const fits = (m) => {
      // The stretch also keeps it within the larger end's size (a hair over is fine).
      if (Math.abs(m.a) * own.width > maxW * SIZE_SLACK || Math.abs(m.d) * own.height > maxH * SIZE_SLACK) return false;
      return [[0, 0], [own.width, 0], [0, own.height], [own.width, own.height]].every(([x, y]) => {
        const p = m.transformPoint(new DOMPoint(x, y));
        const sx = own.left + p.x, sy = own.top + p.y;
        return sx >= edge && sx <= vw - edge && sy >= edge && sy <= vh - edge;
      });
    };
    const out = rects.map((r, i) => {
      let k = LIQUID.plain || i === 0 || i === rects.length - 1 ? 1 : 1 + LIQUID.stretch * reach * (speeds[i] / peak);
      let m = build(r, k);
      if (k > 1 && !fits(m)) {
        let lo = 1, hi = k;
        for (let j = 0; j < 8; j++) { const mid = (lo + hi) / 2; if (fits(build(r, mid))) lo = mid; else hi = mid; }
        k = lo;
        m = build(r, k);
      }
      const f = (n) => n.toFixed(5);
      return { transform: `matrix(${f(m.a)}, ${f(m.b)}, ${f(m.c)}, ${f(m.d)}, ${m.e.toFixed(2)}, ${m.f.toFixed(2)})`, offset: r.t };
    });
    return out;
  }

  const FLY_HIDDEN = new WeakMap();
  // iPad (27.3 beta): a bar's title and artist made visible again after a glide stayed
  // blank on screen until the next tap, though the page said they were visible (log
  // 2026-11-30), and a bar cover came back without its shadow. Taking the piece out and putting it straight back makes Safari build and
  // draw it afresh; done again on the next frame in case that one was skipped too.
  function iosRedraw(el) {
    const again = () => {
      const parent = el.parentNode;
      if (!parent || el.style.visibility === "hidden") return;
      parent.insertBefore(el, el.nextSibling);
    };
    again();
    requestAnimationFrame(again);
  }

  // from: what an interrupted glide of this piece looked like at the moment of the new tap
  // (see the flight's snapshot()), so the new glide starts exactly there.
  function fly(fromEl, a, toEl, b, kind, from = null) {
    const font = (el) => parseFloat(getComputedStyle(el).fontSize) || 16;
    const ends = [{ el: fromEl, r: a, f: font(fromEl) }, { el: toEl, r: b, f: font(toEl) }];
    if (kind === "text") for (const end of ends) end.w = textWidth(end.el);
    // Interrupted mid-way: the words start at the size they are drawn at right now.
    if (kind === "text" && from?.w > 0) ends[0].w = from.w;
    // Where a copy based at `own` sits when it covers the end `at`.
    // Scale so a copy's words span exactly the other end's words. The big title is a
    // different font, so matching font sizes left the two copies' letters drifting apart
    // and the hand-over showed as a double image.
    const textScale = (own, at) => (own.w > 0 && at.w > 0 ? at.w / own.w : at.f / own.f);
    const place = (own, at) => {
      if (kind === "text") {
        const s = textScale(own, at);
        const y = at.r.top + at.r.height / 2 - (own.r.height * s) / 2 - own.r.top;
        return { transform: `translate(${at.r.left - own.r.left}px, ${y}px) scale(${s})` };
      }
      const sx = at.r.width / own.r.width;
      const sy = at.r.height / own.r.height;
      return { transform: `translate(${at.r.left - own.r.left}px, ${at.r.top - own.r.top}px) scale(${sx}, ${sy})` };
    };
    // A word copy's pose as numbers: its left edge and middle on screen, and its scale.
    const poseOf = (own, at) => ({ left: at.r.left, cy: at.r.top + at.r.height / 2, s: textScale(own, at) });
    const spring = springFor("snappy");
    // Words travel on an S-shaped speed ramp (gentle start, gentle stop; user request);
    // the cover keeps its spring.
    const easing = kind === "text" ? TRAIL.ease : spring.easing;
    // Words: longer lines take longer (their back follows later), see TRAIL.
    const duration = kind === "text"
      ? TRAIL.flightMs + Math.min(TRAIL.maxExtra, TRAIL.perLetter * Math.max(lettersIn(fromEl), lettersIn(toEl)))
      : kind === "box" ? TRAIL.flightMs : spring.duration;
    const anims = [];
    let copies;
    let landingFade = null;
    const sameFont = kind === "text" && getComputedStyle(fromEl).fontFamily === getComputedStyle(toEl).fontFamily;
    let trailMs = 0;
    // A word copy's trip. Picking up an interrupted glide, it keeps the old speed and
    // direction for a moment and curves round onto the new path (CARRY), instead of
    // stopping dead and setting off the other way (user).
    const moveWords = (copy, own) => {
      const p0 = poseOf(own, ends[0]), p1 = poseOf(own, ends[1]);
      const vel = from?.vel || null;
      const e = jsaEasing(easing);
      const vS = vel ? vel.w / (own.w || 1) : 0;
      copy._path = { p0, p1, e, dur: duration, vel, vS, own };
      if (!vel) return (copy._move = copy.animate([place(own, ends[0]), place(own, ends[1])], { duration, easing, fill: "both" }));
      const frames = [];
      for (let f = 0; f <= TRAIL.frames; f++) {
        const pose = wordPose(copy._path, (f / TRAIL.frames) * duration, f === TRAIL.frames);
        const ty = pose.cy - (own.r.height * pose.s) / 2 - own.r.top;
        frames.push({ transform: `translate(${(pose.left - own.r.left).toFixed(2)}px, ${ty.toFixed(2)}px) scale(${pose.s.toFixed(5)})`, offset: f / TRAIL.frames });
      }
      return (copy._move = copy.animate(frames, { duration, easing: "linear", fill: "both" }));
    };
    if (sameFont) {
      // Same typeface at both ends (the Lyrics and Up Next bars): one copy dressed like the
      // landing piece simply moves. Fading between two identical-looking copies only made
      // the words blink.
      const own = ends[1];
      const copy = lookCopy(own.el, own.r, kind);
      anims.push(moveWords(copy, own));
      trailMs = trailLetters(copy, a, b, duration, easing, textScale(own, ends[0]), textScale(own, ends[1]), from?.offsets);
      copies = [copy, copy];
    } else if (kind === "text") {
      // Fade-through: the old words are mostly gone before the new ones arrive, so the two
      // looks never sit on top of each other at half strength.
      // The new look fades fully in before the old one fades out, so the words stay solid
      // (fading both at once left them faint mid-move, which read as the title vanishing).
      const fades = [
        [{ opacity: 1, offset: 0 }, { opacity: 1, offset: 0.42 }, { opacity: 0, offset: 0.68 }, { opacity: 0, offset: 1 }],
        [{ opacity: 0, offset: 0 }, { opacity: 0, offset: 0.12 }, { opacity: 1, offset: 0.42 }, { opacity: 1, offset: 1 }],
      ];
      copies = ends.map((own, i) => {
        const copy = lookCopy(own.el, own.r, kind);
        anims.push(moveWords(copy, own));
        anims.push(copy.animate(fades[i], { duration, easing: "ease-in-out", fill: "both" }));
        trailMs = Math.max(trailMs, trailLetters(copy, a, b, duration, easing, textScale(own, ends[0]), textScale(own, ends[1]), from?.offsets));
        return copy;
      });
    } else {
      // A cover is one object: a single copy of the larger end grows or shrinks. Its corners
      // and shadow scale with it, which lands within a pixel of the small cover's own look,
      // and the sharper image never has to fade through a blurrier one.
      // The copy keeps the big cover's own corners and shadow, so the phone does no more
      // drawing work than for the real cover. (Shadows pre-scaled 6x to land exactly cost a
      // huge blur and dropped frames.)
      // On the phone all these covers share one corner-and-shadow proportion (styles.css,
      // --cov-*), so the shrunken copy lands exactly on the small cover: no fades needed.
      const own = ends[0].r.width * ends[0].r.height >= ends[1].r.width * ends[1].r.height ? ends[0] : ends[1];
      const copy = lookCopy(own.el, own.r, kind);
      copy.dataset.noMb = "1";
      // Room for its shadow inside the motion blur's filter box (own px).
      copy.dataset.mbPad = String(Math.ceil(own.r.width * 0.4));
      const shape = {};
      const moves = liquidFrames(own.r, a, b, shape);
      // Picking up an interrupted glide: start from the old copy's exact pose (its stretch and
      // tilt too, re-expressed for this copy's box) and blend onto the new path over the
      // first 40% of the trip, instead of snapping back to a plain rectangle.
      const fb = from?.box;
      const ease0 = jsaEasing(TRAIL.ease);
      const settle = (t) => ease0(Math.min(1, t / 0.4));
      const W1 = own.r.width, H1 = own.r.height;
      // It also keeps the old speed for a moment and curves round (CARRY).
      if (fb) {
        const toNew = (text) => new DOMMatrix().translate(fb.own.left - own.r.left, fb.own.top - own.r.top)
          .multiply(new DOMMatrix(text)).scale(fb.own.width / W1, fb.own.height / H1);
        const start = toNew(fb.matrix), next = toNew(fb.matrix2 || fb.matrix);
        const keys = ["a", "b", "c", "d", "e", "f"];
        const vel = Object.fromEntries(keys.map((k) => [k, (next[k] - start[k]) / (fb.dt || CARRY.sample)]));
        moves.forEach((k, idx) => {
          const m = new DOMMatrix(k.transform), w = settle(k.offset);
          const c = idx === moves.length - 1 ? 0 : carryAt(k.offset * duration) * (1 - w);
          const v = (key) => start[key] + (m[key] - start[key]) * w + vel[key] * c;
          const f = (n) => n.toFixed(5);
          k.transform = `matrix(${f(v("a"))}, ${f(v("b"))}, ${f(v("c"))}, ${f(v("d"))}, ${v("e").toFixed(2)}, ${v("f").toFixed(2)})`;
        });
      }
      anims.push(copy.animate(moves, { duration, easing: "linear", fill: "both" }));
      // Upright iPad: the player's cover has its own corners and a deeper shadow (28 px,
      // 0 30 70 at 0.4) while the bars' covers use the phone proportion, so a plain shrink
      // landed with the wrong shadow and it changed after the glide (user). The copy blends
      // from one end's corners and shadow to the other's, in its own (unscaled) pixels.
      const lookAt = (end) => {
        const cs = getComputedStyle(end.el);
        const f = own.r.width / (end.el.offsetWidth || end.r.width || 1);
        const px = (value) => value.replace(/(-?\d*\.?\d+)px/g, (_, n) => `${(parseFloat(n) * f).toFixed(3)}px`);
        return { boxShadow: px(cs.boxShadow), radius: (parseFloat(cs.borderRadius) || 0) * f };
      };
      const looks = ends.map(lookAt);
      // Hourglass (user request): mid-flight the sides along its path pull in at the middle,
      // like a drop of liquid necking as it stretches, and fill out again as it lands. A box
      // cannot take that shape, so the picture is cut to an outline that does (clip-path), and
      // the shadow is drawn from that outline (drop-shadow on a wrapper; a box-shadow would be
      // cut off by the clip). Layers: copy (moves, motion blur) > shade (shadow) > clip (picture).
      const shade = document.createElement("div");
      const clip = document.createElement("div");
      const fill = { position: "absolute", left: "0", top: "0", width: "100%", height: "100%" };
      Object.assign(shade.style, fill);
      Object.assign(clip.style, fill, { overflow: "hidden" });
      for (const child of [...copy.children]) { child.style.borderRadius = "0"; clip.appendChild(child); }
      shade.appendChild(clip);
      copy.appendChild(shade);
      Object.assign(copy.style, { boxShadow: "none", borderRadius: "0", overflow: "visible" });
      const dropOf = (shadow) => {
        const color = shadow.match(/rgba?\([^)]*\)/)?.[0] || "rgba(0, 0, 0, 0)";
        const [x = "0px", y = "0px", blur = "0px"] = shadow.replace(/rgba?\([^)]*\)/, "").match(/-?\d*\.?\d+px/g) || [];
        return shadow === "none" ? "drop-shadow(rgba(0, 0, 0, 0) 0px 0px 0px)" : `drop-shadow(${color} ${x} ${y} ${blur})`;
      };
      const blend = { duration, easing: TRAIL.ease, fill: "both" };
      // The old copy's shadow and outline were in its own px; this copy's px differ by W1/W0.
      const rescale = (text, k) => text.replace(/(-?\d*\.?\d+)px/g, (_, n) => `${(parseFloat(n) * k).toFixed(3)}px`);
      const k0 = fb ? W1 / (fb.own.width || W1) : 1;
      const startDrop = fb && /^drop-shadow/.test(fb.filter || "") ? rescale(fb.filter, k0) : dropOf(looks[0].boxShadow);
      anims.push(shade.animate([{ filter: startDrop }, { filter: dropOf(looks[1].boxShadow) }], blend));
      const W = W1, H = H1;
      const ease = ease0;
      const ptsOf = (text) => (text && /^polygon/.test(text)
        ? [...text.matchAll(/(-?[\d.]+)px (-?[\d.]+)px/g)].map((m) => [+m[1] * k0, +m[2] * (H1 / (fb.own.height || H1))])
        : null);
      const oldPts = fb ? ptsOf(fb.clip) : null;
      const nextPts = fb ? ptsOf(fb.clip2) : null;
      const outline = shape.rects.map((rect, i) => {
        const t = rect.t;
        const r = Math.min(W / 2, H / 2, looks[0].radius + (looks[1].radius - looks[0].radius) * ease(t));
        let path = hourglassPath(W, H, r, shape.edges[i]);
        if (oldPts) {
          const w = settle(t);
          const c = i === shape.rects.length - 1 ? 0 : carryAt(t * duration) * (1 - w) / (fb.dt || CARRY.sample);
          let j = 0;
          path = path.replace(/(-?[\d.]+)px (-?[\d.]+)px/g, (m, x, y) => {
            const p = oldPts[j], q = nextPts?.[j] || p;
            j++;
            if (!p) return m;
            return `${(p[0] + (+x - p[0]) * w + (q[0] - p[0]) * c).toFixed(2)}px ${(p[1] + (+y - p[1]) * w + (q[1] - p[1]) * c).toFixed(2)}px`;
          });
        }
        return { offset: t, clipPath: path };
      });
      anims.push(clip.animate(outline, { duration, easing: "linear", fill: "both" }));
      copy._box = { shade, clip, rects: shape.rects, moves, outline };
      copies = [copy, copy];
    }
    // A cover that fades in on landing stays visible (at opacity 0) rather than hidden.
    // Counted per element: a second flight starting before the first ends used to remember
    // "hidden" as the normal look and leave the Lyrics bar's title and artist invisible.
    const hidden = [fromEl, toEl].filter((el) => !(landingFade && el === toEl));
    for (const el of hidden) {
      const rec = FLY_HIDDEN.get(el) || { n: 0, was: el.style.visibility };
      rec.n++;
      FLY_HIDDEN.set(el, rec);
      el.style.visibility = "hidden";
    }
    let done = false;
    let revealed = false;
    // Shows the real pieces again (once per flight, so a new flight that hid them meanwhile
    // keeps its own count).
    const reveal = () => {
      if (revealed) return;
      revealed = true;
      for (const el of hidden) {
        const rec = FLY_HIDDEN.get(el);
        if (!rec || --rec.n > 0) continue;
        FLY_HIDDEN.delete(el);
        el.style.visibility = rec.was;
        // Covers too: their picture came back but their shadow did not (user, Up Next <-> Lyrics).
        if (IOS) iosRedraw(el);
      }
      // The words landed at the start of their scroll: the real title starts scrolling from there.
      if (kind === "text") restartMarquee(toEl);
    };
    const finish = () => {
      if (done) return;
      done = true;
      reveal();
      landingFade?.cancel();
      copies.forEach((copy) => copy.remove());
      setTimeout(unhideStuck, 60);
    };
    // Trailing letters can still be bouncing when the flight lands: keep the copy until they settle.
    // iPad: the copy flies as its own layer, which Safari draws once and then stretches, so at
    // the end its shadow, corners and letters looked a little off and visibly changed when the
    // real piece took over (user). Before the swap the copy drops its layer and is drawn fresh
    // for two frames, the same way the real piece is drawn.
    // The phone too (user: words moved slightly after landing in Up Next and Lyrics): there a
    // finished animation that holds its end pose keeps the piece on its own layer, so the
    // copy's animations are dropped too. Kept cheap, since this runs right as the glide ends
    // (folding dozens of letter animations into styles made the phone skip the last frames,
    // which read as the words jumping into place): a word copy's end pose is exactly where
    // it sits, so its animations are simply cancelled, and the faded-out look is removed;
    // only the cover's three are folded into styles. (On iOS the frame-loop engine leaves no
    // such animations.)
    //
    // 2026-12-05: that two-step swap (copy redrawn without its layer, then two frames later
    // the real piece) was itself two visible changes right after the stop: the user saw the
    // shadow, corners and words "tweak out" on landing (phone recording: cover edges and the
    // title redrawn ~40 ms after the motion ended). Now the real piece appears underneath at
    // the landing frame and the copy goes in that same frame: one change, at the stop.
    // (A fade of the copy over the real piece was tried: two stacked copies of the same words
    // made the text visibly brighter until the copy was gone, user "text changes brightness".)
    const land = () => {
      if (done) return;
      anims[0].oncancel = null;
      finish();
    };
    anims[0].onfinish = () => (trailMs > duration ? setTimeout(land, trailMs - duration) : land());
    anims[0].oncancel = finish;
    // If the page is hidden mid-flight its animations pause; never leave a copy behind.
    setTimeout(finish, Math.max(duration, trailMs) + 400);
    // What this glide looks like right now, for a new tap that interrupts it.
    const snapshot = () => {
      const copy = copies[1];
      if (!copy.isConnected) return null;
      if (kind === "text") {
        // The words' width as drawn right now (mid-way between the two sizes).
        const t = getComputedStyle(copy).transform;
        const scale = t && t !== "none" ? new DOMMatrixReadOnly(t).a : 1;
        const snap = { rect: shownRect(copy), offsets: groupOffsets(copy), w: copy._textW ? copy._textW * scale : 0 };
        // How fast it is moving and growing right now, from its own path a moment ahead.
        const path = copy._path;
        if (path && copy._move) {
          const now = Math.min(path.dur, Math.max(0, copy._move.currentTime || 0));
          const dt = Math.min(CARRY.sample, path.dur - now);
          if (dt > 1) {
            const a0 = wordPose(path, now), a1 = wordPose(path, now + dt);
            const w0 = a0.s * (path.own.w || 0), w1 = a1.s * (path.own.w || 0);
            snap.vel = { x: (a1.left - a0.left) / dt, y: (a1.cy - a0.cy) / dt, w: (w1 - w0) / dt };
          }
        }
        return snap;
      }
      const box = copy._box;
      const now = Math.min(duration, Math.max(0, anims[0].currentTime || 0));
      const p = now / duration;
      const rs = box.rects, at = p * (rs.length - 1), i = Math.min(rs.length - 2, Math.floor(at)), f = at - i;
      const mix = (k) => rs[i][k] + (rs[i + 1][k] - rs[i][k]) * f;
      const L = mix("L"), R = mix("R"), T = mix("T"), B = mix("B");
      // Its pose now and a moment ahead (from its own keyframes), so the next glide knows
      // which way and how fast it was going.
      const dt = Math.min(CARRY.sample, duration - now);
      const p2 = (now + Math.max(0, dt)) / duration;
      return {
        rect: { left: L, top: T, right: R, bottom: B, width: R - L, height: B - T },
        box: {
          matrix: sampleFrames(box.moves, "transform", p),
          matrix2: sampleFrames(box.moves, "transform", p2),
          clip: sampleFrames(box.outline, "clipPath", p),
          clip2: sampleFrames(box.outline, "clipPath", p2),
          dt: Math.max(1, dt),
          filter: getComputedStyle(box.shade).filter,
          own: { left: parseFloat(copy.style.left), top: parseFloat(copy.style.top), width: parseFloat(copy.style.width), height: parseFloat(copy.style.height) },
        },
      };
    };
    MORPH.flights.push({ toEl, copy: copies[1], snapshot, finish: () => { anims.forEach((anim) => anim.cancel()); finish(); } });
  }

  function morphPlay(cap, to, panel) {
    if (!cap) return;
    const dest = morphParts(to) || {};
    // Piece by piece: the Lyrics bar is bigger than Up Next's, so moving the bar as one
    // block stretched it, and a copy of the Lyrics bar vanished off the Lyrics tab.
    const pairs = [["art", "box"], ["title", "text"], ["artist", "text"]];
    for (const [key, kind] of pairs) {
      const a = cap.rects[key];
      const fromEl = cap.parts[key];
      const toEl = dest[key];
      const b = shownRect(toEl);
      if (!a || !b || !fromEl || !toEl) continue;
      if (Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1 && Math.abs(a.width - b.width) < 1) continue;
      fly(fromEl, a, toEl, b, kind, cap.live?.[key]);
    }
    // The rest of the new tab flows in from the side of the tab you came from, row by row
    // from the top down (user request: Lyrics -> Up Next comes in from the right, Search ->
    // Up Next from the left).
    if (panel) {
      const dir = Math.sign(tabX(to) - cap.x) || 1;
      // Coming from a tab with no song bar (Search, Output) nothing flies over, so the bar
      // with the cover and song info flows in first, like the rows (user: it just appeared).
      const extras = dest.row && !Object.keys(cap.parts).length ? [dest.row] : [];
      const rows = liquidEnter(panel, dir, extras);
      const { easing, duration } = springFor("snappy");
      // The rows are not kept here: a tap that interrupts the switch leaves them moving with
      // the tab they belong to, instead of snapping them into place.
      MORPH.entering = rows.length
        ? [panel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: "ease-out" })]
        : [
          panel.animate([{ transform: `translateX(${dir * 28}px)` }, { transform: "none" }], { duration, easing }),
          panel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 205, easing: "ease-out" }),
        ];
    }
  }

  // Liquid entry for a tab's rows: each row on screen slides in from the side `dir` points
  // to (+1 = from the right), a beat after the row above it. Its front edge arrives first
  // and its back edge catches up, so it stretches out on the way and gathers into place
  // ("liquid expansion"). Added on top of whatever a row already does (lyric lines move
  // themselves), and gone when done. The bars with the cover glide have their own motion.
  const ENTER = { distance: 64, stagger: 26, maxRows: 14, duration: 520, frames: 14 };
  const ENTER_ROWS = [
    ".sheet-title", ".line-btn", ".panel-head", ".list > *", ".search-box", ".suggest-chips > *",
    ".hint", ".vol-row", ".device-actions > *", ".lyrics-state",
  ].join(", ");
  function liquidEnter(panel, dir, extras = []) {
    if (reducedMotion) return [];
    // Lyrics: line by line from the top, each line a solid block that starts fully past the
    // panel edge and slides in whole (user: a short slide only pushed the ends of the lines
    // past the edge, so a few words got clipped instead of the line sliding in). Moved with
    // the separate `translate` property so the lines' own scroll springs (on transform) are
    // left alone.
    const box = panel.getBoundingClientRect();
    const top = Math.max(0, box.top), bottom = Math.min(innerHeight, box.bottom);
    const block = [];
    const lyrics = panel.querySelector(".lyrics-body");
    if (lyrics && lyrics.getBoundingClientRect().height > 0) {
      const lines = [...lyrics.querySelectorAll(".ly-line")]
        .map((el) => ({ el, r: el.getBoundingClientRect() }))
        .filter(({ r }) => r.height > 0 && r.bottom > top && r.top < bottom)
        .sort((a, b) => a.r.top - b.r.top)
        .slice(0, ENTER.maxRows);
      // Same distance, beat, length and fade as the Up Next rows (user: travelling in from past
      // the edge was far bigger than everything else), but each line stays solid: no stretch.
      const fast = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
      const frames = [];
      for (let f = 0; f <= ENTER.frames; f++) {
        const t = f / ENTER.frames;
        frames.push({ translate: `${(dir * ENTER.distance * (1 - fast(t / 0.72))).toFixed(2)}px 0px`, offset: t });
      }
      lines.forEach(({ el }, i) => {
        for (const old of ENTER_ANIMS.get(el) || []) old.cancel();
        el.dataset.mbCss = "1";
        const timing = { duration: ENTER.duration, delay: i * ENTER.stagger, easing: "linear", fill: "backwards" };
        const anims = [
          el.animate(frames, timing),
          el.animate([{ opacity: 0 }, { opacity: 1, offset: 0.45 }, { opacity: 1 }], timing),
        ];
        ENTER_ANIMS.set(el, anims);
        block.push(...anims);
      });
    }
    const found =[...panel.querySelectorAll(ENTER_ROWS)].filter((el) => {
      if (el.closest(".now-row")) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > top && r.top < bottom;
    });
    // Only the outermost of nested matches, in screen order.
    const rows = [
      ...extras.filter((el) => el.getBoundingClientRect().height > 0),
      ...found.filter((el) => !found.some((other) => other !== el && other.contains(el)))
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top),
    ].slice(0, ENTER.maxRows);
    const anims = [...block];
    rows.forEach((row, i) => anims.push(...enterRow(row, dir, i)));
    // Rows built while the tab opens (Up Next rebuilds its list) join in with the same entry
    // instead of their own rise-up animation.
    ENTER.live = { panel, dir, next: rows.length, until: nowMs() + 400 };
    return anims;
  }

  // While a tab is flowing in: the entry for a row just built inside `list`, or null.
  function enterLive(list) {
    const live = ENTER.live;
    if (!live || nowMs() > live.until || !live.panel.contains(list)) return null;
    return live;
  }

  const ENTER_ANIMS = new WeakMap();
  function enterRow(row, dir, i) {
    const fast = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
    const anims = [];
    // Coming back to a tab before its rows settled: the new entry replaces the old one.
    for (const old of ENTER_ANIMS.get(row) || []) old.cancel();
    ENTER_ANIMS.set(row, anims);
    {
      const w = row.offsetWidth || row.getBoundingClientRect().width || 1;
      const frames = [];
      for (let f = 0; f <= ENTER.frames; f++) {
        const t = f / ENTER.frames;
        const lead = fast(t / 0.72), back = fast((t - 0.16) / 0.84);
        // Edges measured from where they finally sit; the front is the edge facing the way it moves.
        const leadOff = dir * ENTER.distance * (1 - lead), backOff = dir * ENTER.distance * (1 - back);
        const left = dir > 0 ? leadOff : backOff;
        const right = w + (dir > 0 ? backOff : leadOff);
        const s = (right - left) / w;
        const x = left + (s * w) / 2 - w / 2; // scale works about the middle
        frames.push({ transform: `translateX(${x.toFixed(2)}px) scaleX(${s.toFixed(4)})`, offset: t });
      }
      // Blurred as it moves like everything else, with the plain (cheap) blur.
      row.dataset.mbCss = "1";
      const timing = { duration: ENTER.duration, delay: i * ENTER.stagger, easing: "linear", fill: "backwards" };
      const anim = row.animate(frames, { ...timing, composite: "add" });
      anims.push(anim);
      // Lyric lines set their own brightness, so they only move; everything else fades in too.
      if (!row.classList.contains("ly-line")) {
        anims.push(row.animate([{ opacity: 0 }, { opacity: 1, offset: 0.45 }, { opacity: 1 }], timing));
      }
    }
    return anims;
  }

  // Both layouts are tabs now. On the phone "now" is the player itself: no panel shows,
  // and the other tabs hide the cover and title but keep the seek bar and buttons.
  function showPadPanel(name, focus) {
    if (PAD.on && name === "now") name = "queue";
    RLOG.add("panel", name);
    const leaving = state.panel;
    // Where the shared pieces (cover, title, now-playing bar) are before the switch.
    const morph = leaving && leaving !== name ? morphCapture(leaving) : null;
    // Where the tab being left sits, measured before anything moves, so it can slide out
    // from exactly there.
    const oldPanel = morph && leaving !== "now" ? $(`tab-${leaving}`) : null;
    const oldBox = oldPanel ? { top: oldPanel.offsetTop, left: oldPanel.offsetLeft, width: oldPanel.offsetWidth, height: oldPanel.offsetHeight, scroll: oldPanel.scrollTop } : null;
    state.panel = name;
    const now = name === "now";
    const wasOther = document.body.classList.contains("tab-other");
    // Upright iPad: the seek bar and buttons move into the volume slider's space on other
    // tabs. Started here, with the same spring, so it moves together with the tab's glide.
    const ctl = [...document.querySelectorAll(".deck > .seek-wrap, .deck > .transport")];
    const ctlFrom = ctl.map((el) => new DOMMatrixReadOnly(getComputedStyle(el).transform === "none" ? undefined : getComputedStyle(el).transform).m42);
    document.body.classList.toggle("tab-now", now);
    document.body.classList.toggle("tab-other", !now && !PAD.on);
    if (wasOther !== document.body.classList.contains("tab-other") && !reducedMotion) {
      const { easing, duration } = springFor("snappy");
      ctl.forEach((el, i) => {
        const to = new DOMMatrixReadOnly(getComputedStyle(el).transform === "none" ? undefined : getComputedStyle(el).transform).m42;
        if (Math.abs(to - ctlFrom[i]) > 0.5) el.animate([{ transform: `translateY(${ctlFrom[i]}px)` }, { transform: `translateY(${to}px)` }], { duration, easing });
      });
    }
    document.body.dataset.panel = name;
    if (leaving === "search" && name !== "search") $("searchInput").blur();
    document.querySelectorAll(".tab-btn").forEach((node) => {
      const active = node.dataset.tab === name;
      node.classList.toggle("active", active);
      node.setAttribute("aria-expanded", String(active));
    });
    document.querySelectorAll(".tab-panel").forEach((panel) => panel.classList.toggle("active", panel.id === `tab-${name}`));
    $("panelSheet").setAttribute("aria-label", PANEL_NAMES[name] || "Remote panel");
    // Going back to Now Playing, the panel area stays until the old tab has slid out.
    $("panelSheet").hidden = now && !oldPanel;
    $("panelScrim").hidden = true;
    measureControls();
    placeDrop();
    DROP.scale.to(1);
    GLASS.dirty = true;
    Motion.wake();
    activatePanel(name, focus);
    morphPlay(morph, name, now ? null : $(`tab-${name}`));
    if (oldPanel && oldBox.height > 0) {
      slideOut(oldPanel, oldBox, Math.sign(tabX(name) - morph.x) || 1, morph.start, () => {
        if (state.panel === "now") $("panelSheet").hidden = true;
      });
    } else if (now) $("panelSheet").hidden = true;
  }

  function applyPadMode() {
    let on = PAD.query.matches && !EMBED;
    // The on-screen keyboard shrinks the window below the iPad height check, which would
    // flip to the phone layout and back, dropping the open tab. Typing never changes layout.
    const typing = document.activeElement?.matches?.("input:not([type=range]), textarea");
    // (An upright iPad with the keyboard up is wider than tall too, so hold either way.)
    if (PAD.ready && typing) on = PAD.on;
    if (PAD.ready && on === PAD.on) return;
    morphCancel();
    PAD.ready = true;
    PAD.on = on;
    document.body.classList.toggle("pad", on);
    // By the device, not the window, so the iPad keyboard never flips these:
    // "short" = the wide layout on a phone on its side, "tablet" = the tall layout on an upright iPad.
    const small = Math.min(screen.width, screen.height) < 600;
    document.body.classList.toggle("short", on && small);
    document.body.classList.toggle("tablet", !on && !small);
    // Drop whatever the other layout had open and park every spring at rest.
    SHEET.morph.jump(0);
    SHEET.width.jump(0);
    SHEET.drag.jump(0);
    DROP.scale.jump(0);
    $("sheetClip").style.clipPath = "";
    $("sheetContent").style.opacity = "";
    $("sheetContent").style.transform = "";
    $("panelScrim").style.opacity = "";
    $("app").style.transform = "";
    $("app").style.willChange = "";
    const was = state.panel || PAD.lastPanel;
    if (state.panel) PAD.lastPanel = state.panel;
    state.panel = null;
    document.querySelectorAll(".tab-btn").forEach((node) => {
      node.classList.remove("active");
      node.setAttribute("aria-expanded", "false");
    });
    hideSheet();
    measureSurfaces();
    showPadPanel(EMBED ? "lyrics" : on ? (was && was !== "now" ? was : "queue") : (was || "now"), false);
  }

  // Both layouts use tabs: the phone has a Now Playing tab, the iPad docks the panel.
  function openPanel(name) {
    showPadPanel(name, !PAD.on && name === "search");
  }

  function closePanel() {
    // On the phone, "closing" a tab means going back to Now Playing.
    if (!PAD.on && state.panel && state.panel !== "now") showPadPanel("now", false);
  }

  function scheduleQueueSync(delay = 800) {
    state.queueDirty = true;
    if (state.queueTimer) clearTimeout(state.queueTimer);
    state.queueTimer = setTimeout(() => {
      state.queueTimer = 0;
      if (!state.wsOpen || !state.data) return;
      if (state.queueLoading) { scheduleQueueSync(700); return; }
      if (nowMs() - state.queueFetchedAt < 1500) return;
      void fetchAppleQueue(false, true);
    }, delay);
  }

  function ensureQueueLoaded() {
    if (!state.data || state.queueLoading || state.queueDeferred) return;
    const age = nowMs() - state.queueFetchedAt;
    const count = state.appleQueue.length;
    // A failed read must back off, otherwise an open panel retries every render
    // and each attempt steals focus from whatever the user is typing in.
    const ttl = state.queueError ? 15000 : 20000;
    if ((state.queueDirty || !count || age > ttl) && (!state.queueError || age > 15000)) {
      state.queueDirty = false;
      void fetchAppleQueue(false, true);
    }
  }

  async function fetchAppleQueue(force, background = false) {
    if (!state.host || !state.token || state.queueLoading) return;
    const existing = state.appleQueue;
    const refreshButton = $("refreshQueue");
    state.queueLoading = true;
    state.queueDirty = false;
    if (refreshButton) {
      refreshButton.classList.add("busy");
      refreshButton.setAttribute("aria-busy", "true");
      refreshButton.disabled = true;
    }
    // Keep the current rows on screen during a background refresh; only show the
    // skeleton when there is nothing to show yet.
    if (!existing.length) renderAppleQueue(existing, state.data);
    try {
      const payload = await api(`/api/applequeue?force=${force ? "true" : "false"}${background ? "&bg=true" : ""}`);
      if (payload.deferred) {
        state.queueDeferred = true;
        state.queueFetchedAt = nowMs();
        scheduleQueueSync(3500);
        return;
      }
      state.queueDeferred = false;
      const items = payload.items || [];
      if (!items.length && existing.length && background && !payload.empty) {
        // A background read that finds nothing means Apple Music wasn't readable, so keep what is on screen.
        state.queueFetchedAt = nowMs();
        return;
      }
      // Filtering shifts positions, and the host counts skips against its own list.
      items.forEach((item, index) => { item.hostIndex = index; });
      state.appleQueue = withPending(withoutPlayed(withoutRemovals(items)));
      state.queueError = payload.error || "";
      state.queueFetchedAt = nowMs();
    } catch (e) {
      state.queueError = e.message || "Could not read the queue.";
      state.queueFetchedAt = nowMs();
      if (e.message === "Not paired") showConnect("Pairing expired. Enter the code from the tray.");
    } finally {
      state.queueLoading = false;
      if (refreshButton) {
        refreshButton.classList.remove("busy");
        refreshButton.removeAttribute("aria-busy");
        refreshButton.disabled = false;
      }
      renderAppleQueue(state.appleQueue, state.data);
      if (state.panel === "queue") renderQueueArt(state.appleQueue);
    }
  }

  function renderQueueArt(items) {
    items.forEach((item) => {
      const track = item?.track;
      if (!track) return;
      const artKey = `${track.title || ""}|${track.artist || ""}`.toLowerCase();
      const node = [...document.querySelectorAll("#appleQueue .row-art")]
        .find((candidate) => candidate.dataset.artKey === artKey);
      if (node && !node.querySelector("img")) applyRowArt(node.parentElement, track);
    });
  }

  // ==========================================================================
  // Search
  // ==========================================================================
  // History lives on the PC, so every paired device sees the same list.
  const searchHistory = { queries: [], picks: [], loaded: false };
  // How many of each the Search tab shows before you type. The full history is kept.
  const RECENT_SEARCHES_SHOWN = 5;
  const RECENT_PICKS_SHOWN = 5;
  let searchShown = { q: "", key: "" };

  async function loadSearchHistory() {
    try {
      const payload = await api("/api/search/history");
      searchHistory.queries = payload.queries || [];
      searchHistory.picks = payload.picks || [];
      searchHistory.loaded = true;
    } catch {
      // The request failed (offline or host error); the tab still works without history.
    }
  }

  function rememberSearch(q, track) {
    q = (q || "").trim();
    if (!q && !track) return;
    if (q) {
      searchHistory.queries = [q, ...searchHistory.queries.filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 25);
    }
    if (track) {
      const same = (p) => p.title.toLowerCase() === track.title.toLowerCase() && p.artist.toLowerCase() === track.artist.toLowerCase();
      searchHistory.picks = [track, ...searchHistory.picks.filter((p) => !same(p))].slice(0, 15);
    }
    api("/api/search/history", "POST", { q, track }).catch((e) => console.warn("search history save failed", e));
  }

  function forgetSearch(q) {
    searchHistory.queries = q ? searchHistory.queries.filter((x) => x.toLowerCase() !== q.toLowerCase()) : [];
    if (!q) searchHistory.picks = [];
    api(`/api/search/history${q ? `?q=${encodeURIComponent(q)}` : ""}`, "DELETE").catch(async (e) => {
      console.warn("search history delete failed", e);
      await loadSearchHistory();
      if (!$("searchInput").value.trim()) renderSearchHome();
    });
    if (!$("searchInput").value.trim()) renderSearchHome();
  }

  let searchTimer = 0;
  let deepTimer = 0;
  // A search picked or cleared by hand replaces whatever typing had lined up.
  function stopTypedSearch() {
    clearTimeout(searchTimer);
    clearTimeout(deepTimer);
  }

  function runSearchFor(text) {
    stopTypedSearch();
    $("searchInput").value = text;
    $("searchClear").hidden = !text;
    rememberSearch(text);
    void doSearch(text, true);
  }

  function renderSuggestions(q, fromServer) {
    const box = $("searchSuggest");
    const lower = q.toLowerCase();
    const seen = new Set([lower]);
    const chips = [];
    // Past searches that start with, or contain, what is typed come first.
    const past = searchHistory.queries.filter((x) => x.toLowerCase().startsWith(lower))
      .concat(searchHistory.queries.filter((x) => !x.toLowerCase().startsWith(lower) && x.toLowerCase().includes(lower)));
    for (const text of past) {
      if (chips.length >= 3 || seen.has(text.toLowerCase())) continue;
      seen.add(text.toLowerCase());
      chips.push({ text, recent: true });
    }
    for (const text of fromServer || []) {
      if (chips.length >= 7 || seen.has(text.toLowerCase())) continue;
      seen.add(text.toLowerCase());
      chips.push({ text, recent: false });
    }
    box.innerHTML = "";
    box.hidden = !chips.length;
    for (const chip of chips) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "suggest-chip";
      button.innerHTML = icon(chip.recent ? "history" : "search");
      const label = document.createElement("span");
      setPlainText(label, chip.text);
      button.appendChild(label);
      button.onclick = () => runSearchFor(chip.text);
      box.appendChild(button);
    }
  }

  function renderSearchHome() {
    const results = $("searchResults");
    const wasHome = searchShown.q === "" && results.childElementCount > 0;
    $("searchSuggest").hidden = true;
    $("searchHint").textContent = "";
    searchShown = { q: "", key: "" };
    // Opening the tab draws the saved history, then draws it again once the PC's copy
    // arrives. Redrawing the same rows wiped out their flow-in (user: Search did not animate).
    const sig = JSON.stringify([
      searchHistory.queries.slice(0, RECENT_SEARCHES_SHOWN),
      searchHistory.picks.slice(0, RECENT_PICKS_SHOWN).map((t) => `${t.title}|${t.artist}`),
    ]);
    if (wasHome && results.dataset.homeSig === sig) return;
    results.dataset.homeSig = sig;
    results.innerHTML = "";
    const live = enterLive(results);
    if (live) queueMicrotask(() => {
      for (const row of results.children) {
        const r = row.getBoundingClientRect();
        if (r.height <= 0 || r.bottom < 0 || r.top > innerHeight || live.next >= ENTER.maxRows) continue;
        enterRow(row, live.dir, live.next++);
      }
    });
    if (!searchHistory.queries.length && !searchHistory.picks.length) return;

    const head = (title, withClear) => {
      const row = document.createElement("div");
      row.className = "search-section-head";
      const h = document.createElement("h3");
      h.textContent = title;
      row.appendChild(h);
      if (withClear) {
        const clear = document.createElement("button");
        clear.type = "button";
        clear.textContent = "Clear";
        clear.onclick = () => forgetSearch("");
        row.appendChild(clear);
      }
      results.appendChild(row);
    };

    if (searchHistory.queries.length) {
      head("Recent searches", true);
      searchHistory.queries.slice(0, RECENT_SEARCHES_SHOWN).forEach((q) => {
        const row = document.createElement("div");
        row.className = "recent-row";
        row.innerHTML = icon("history");
        const text = document.createElement("span");
        text.className = "recent-text";
        setPlainText(text, q);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "clear-btn";
        remove.setAttribute("aria-label", `Remove ${q} from recent searches`);
        remove.innerHTML = icon("close");
        remove.onclick = (event) => {
          event.stopPropagation();
          forgetSearch(q);
        };
        row.append(text, remove);
        row.onclick = () => runSearchFor(q);
        results.appendChild(row);
      });
    }

    if (searchHistory.picks.length) {
      head("Recently picked", !searchHistory.queries.length);
      searchHistory.picks.slice(0, RECENT_PICKS_SHOWN).forEach((track, index) => results.appendChild(searchRow(track, index, "")));
    }
  }

  function showSearchHome() {
    renderSearchHome();
    if (!searchHistory.loaded) {
      void loadSearchHistory().then(() => {
        if (!$("searchInput").value.trim()) renderSearchHome();
      });
    }
  }

  async function doSearch(query, deep = false) {
    const q = query.trim();
    const results = $("searchResults");
    if (!q) {
      ++state.searchSeq;
      showSearchHome();
      return;
    }
    const seq = ++state.searchSeq;
    renderSuggestions(q, []);
    // The deep pass refines what the quick pass already showed, so no flash of skeletons.
    if (searchShown.q !== q) {
      $("searchHint").textContent = "";
      results.innerHTML = '<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>';
    }
    try {
      const payload = await api(`/api/search?q=${encodeURIComponent(q)}${deep ? "&deep=1" : ""}`);
      if (seq !== state.searchSeq) return;
      const items = payload.items || [];
      renderSuggestions(q, payload.suggestions || []);
      $("searchHint").textContent = payload.error && !items.length ? payload.error : "";
      const key = items.map((t) => t.id).join(",");
      // Nothing found twice still has to swap the loading bars for the "no songs" text.
      if (searchShown.q === q && searchShown.key === key && (items.length || !deep)) return;
      const animate = searchShown.q !== q;
      searchShown = { q, key };
      results.innerHTML = "";
      if (!items.length) {
        if (!payload.error) {
          results.innerHTML = deep
            ? '<div class="empty">No songs found. Try fewer words, or the artist\'s name.</div>'
            : '<div class="skeleton"></div><div class="skeleton"></div>';
        }
        return;
      }
      items.forEach((track, index) => results.appendChild(searchRow(track, index, q, animate)));
    } catch (e) {
      if (seq !== state.searchSeq) return;
      results.innerHTML = "";
      searchShown = { q: "", key: "" };
      $("searchHint").textContent = e.message || "Search failed.";
      if (e.message === "Not paired") showConnect("Pairing expired. Enter the code from the tray.");
    }
  }

  function searchRow(track, index, q, animate = true) {
    const picked = () => rememberSearch(q, track);
    const row = document.createElement("div");
    row.className = "row";
    row.appendChild(rowArt(track));
    const body = document.createElement("div");
    body.className = "row-body";
    const title = document.createElement("div");
    title.className = "row-title";
    setPlainText(title, track.title);
    const sub = document.createElement("div");
    sub.className = "row-sub";
    setPlainText(sub, artistOnly(track.artist));
    body.append(title, sub);
    row.appendChild(body);
    if (track.duration) {
      const time = document.createElement("span");
      time.className = "row-time";
      time.textContent = fmt(track.duration);
      row.appendChild(time);
    }
    const actions = document.createElement("div");
    actions.className = "row-actions";
    const play = document.createElement("button");
    play.className = "icon-btn";
    play.type = "button";
    play.setAttribute("aria-label", "Play");
    play.innerHTML = icon("play");
    play.onclick = () => {
      picked();
      send({ cmd: CMD.QUEUE_PLAY_NOW, track });
      showToast(`Opening ${track.title} in Apple Music…`);
    };
    const add = document.createElement("button");
    add.className = "icon-btn";
    add.type = "button";
    add.setAttribute("aria-label", "Queue options");
    add.innerHTML = icon("plus");
    add.onclick = (event) => {
      event.stopPropagation();
      openMenu(add, [
        { label: "Play next", action: () => { picked(); queueTrack(track, "next"); } },
        { label: "Add to queue", action: () => { picked(); queueTrack(track, "last"); } },
      ]);
    };
    actions.append(play, add);
    row.appendChild(actions);
    const swipe = makeSwipeRow(row, "right", "Play next", "playnext", () => { picked(); queueTrack(track, "next"); });
    if (animate) swipe.classList.add("search-enter");
    swipe.style.setProperty("--i", String(index));
    return swipe;
  }

  // Show a song the moment it is queued from here; the next host read confirms it.
  const QUEUE_PENDING_TTL = 10000;

  function addPendingQueueItem(track, position) {
    const item = {
      key: `pending:${nowMs()}:${Math.random().toString(36).slice(2, 7)}`,
      section: "manual",
      pending: true,
      track: { ...track },
    };
    const list = state.appleQueue;
    let at = 0;
    if (position !== "next") {
      while (at < list.length && list[at].section === "manual") at++;
    }
    list.splice(at, 0, item);
    state.queuePending.push({ item, track: item.track, at: nowMs() });
    if (state.panel === "queue") renderAppleQueue(state.appleQueue, state.data);
    else state.queueDirty = true;
  }

  // Keeps not-yet-confirmed songs on screen if a host read lands before Apple Music has them.
  function withPending(items) {
    const now = nowMs();
    state.queuePending = state.queuePending.filter((p) => {
      if (now - p.at > QUEUE_PENDING_TTL) return false;
      return !items.some((item) => sameSong(item.track, p.track) && !item.pending);
    });
    for (const p of state.queuePending) {
      let at = 0;
      while (at < items.length && items[at].section === "manual") at++;
      items.splice(p.item.position === "next" ? 0 : at, 0, p.item);
    }
    return items;
  }

  function queueTrack(track, position) {
    addPendingQueueItem(track, position);
    state.queuePending[state.queuePending.length - 1].item.position = position;
    send({ cmd: CMD.QUEUE_ADD, track, position });
  }

  // ==========================================================================
  // Menu
  // ==========================================================================
  let menuAnchor = null;

  const MENU = {
    morph: null,
    split: null,
    visible: false,
    src: null,
    dst: null,
    shape: null,
    pill: null,
    pillShape: null,
    timer: 0,
    icons: [],
  };

  // Each pill icon is its own body: they fan out of the pill's centre one after another.
  function buildMenuIcons() {
    const pill = $("menuPill");
    const middle = pill.offsetWidth / 2;
    MENU.icons = [...pill.querySelectorAll("button")].map((button) => {
      const glyph = button.querySelector("svg");
      const from = middle - (button.offsetLeft + button.offsetWidth / 2);
      const paint = (v) => {
        glyph.style.transform = `translate3d(${(from * (1 - v)).toFixed(1)}px, ${((1 - v) * 10).toFixed(1)}px, 0) scale(${(0.4 + 0.6 * v).toFixed(3)})`;
        MB.touch(glyph);
        glyph.style.opacity = clamp(v * 1.4, 0, 1).toFixed(3);
      };
      const spring = new Spring(0, SPRINGS.icon, paint);
      paint(0);
      return spring;
    });
  }

  // Menu rows fan out of the button that opened the menu, one after another, on the same
  // spring the pill icons use. Nothing is added: these are the existing rows.
  function buildMenuRows(anchorRect) {
    const cx = anchorRect.left + anchorRect.width / 2;
    const cy = anchorRect.top + anchorRect.height / 2;
    MENU.rows = [...$("menuList").querySelectorAll("button")].map((button) => {
      const box = button.getBoundingClientRect();
      const fromX = (cx - (box.left + box.width / 2)) * 0.5;
      const fromY = cy - (box.top + box.height / 2);
      const paint = (v) => {
        button.style.transform = `translate3d(${(fromX * (1 - v)).toFixed(1)}px, ${(fromY * (1 - v)).toFixed(1)}px, 0) scale(${(0.55 + 0.45 * v).toFixed(3)})`;
        MB.touch(button);
        button.style.opacity = clamp(v * 1.4, 0, 1).toFixed(3);
      };
      const spring = new Spring(0, SPRINGS.icon, paint);
      spring.paint = paint;
      paint(0);
      return spring;
    });
  }

  function clearMenuIconTimers() {
    (MENU.iconTimers || []).forEach(clearTimeout);
    MENU.iconTimers = [];
  }

  function applyMenu() {
    const p = MENU.morph.value;
    const pw = MENU.morphW ? MENU.morphW.value : p;
    const { src, dst } = MENU;
    if (!src || !dst) return;
    const x = lerp(src.x, dst.x, pw);
    const y = lerp(src.y, dst.y, p);
    const w = lerp(src.w, dst.w, pw);
    const h = lerp(src.h, dst.h, p);
    const ease = clamp(Math.min(p, pw), 0, 1);
    const speed = MENU.morph.velocity;
    const bow = clamp(speed * dst.h * 0.012, -16, 22) * clamp(w / dst.w, 0, 1);
    const r = Math.min(lerp(src.h / 2, 26, ease) + Math.min(26, Math.abs(speed) * 6), Math.min(w, h) / 2);
    MENU.shape = { x, y, w, h, r, bow };
    const list = $("menuList");
    list.style.clipPath = `inset(${(y - dst.y + Math.max(0, -bow)).toFixed(1)}px ${(dst.x + dst.w - x - w).toFixed(1)}px ${(dst.y + dst.h - y - h).toFixed(1)}px ${(x - dst.x).toFixed(1)}px round ${r.toFixed(1)}px)`;
    list.style.opacity = clamp((p - 0.2) / 0.4, 0, 1).toFixed(3);
    // Melt into the button rather than popping off at full strength.
    $("menuGlass").style.opacity = clamp(p / 0.16, 0, 1).toFixed(3);

    const pillNode = $("menuPill");
    if (MENU.pill) {
      const s = clamp(MENU.split.value, -0.05, 1.1);
      const pw = lerp(w * 0.6, MENU.pill.w, clamp(s, 0, 1));
      const ph = MENU.pill.h;
      const py = lerp(y + 4, MENU.pill.y, s);
      MENU.pillShape = { x: x + (w - pw) / 2, y: py, w: pw, h: ph, r: ph / 2 };
      pillNode.style.transform = `translate3d(0, ${(py - MENU.pill.y).toFixed(1)}px, 0)`;
      MB.touch(pillNode);
    } else {
      MENU.pillShape = null;
    }
    GLASS.dirty = true;
  }

  // The menu unfolds in two moves instead of scaling as one box: width runs out first on a
  // quick spring (morphW), height drops after it on the bouncier pop spring (morph).
  // Closing reverses it: height folds up first, then the width pulls back into the button.
  const MENU_WIDTH_OPEN = { response: 0.24, ratio: 0.86 };
  const MENU_WIDTH_CLOSE = { response: 0.36, ratio: 1 };

  function initMenu() {
    const hideWhenFolded = () => {
      if (MENU.morph.target !== 0 || MENU.morphW.target !== 0) return;
      if (Motion.live.has(MENU.morph) || Motion.live.has(MENU.morphW)) return;
      $("menu").hidden = true;
      $("menuBackdrop").hidden = true;
      MENU.visible = false;
      MENU.shape = null;
      GLASS.menu?.draw([]);
    };
    MENU.morph = new Spring(0, SPRINGS.pop, applyMenu, hideWhenFolded, 0.006);
    MENU.morphW = new Spring(0, MENU_WIDTH_OPEN, applyMenu, hideWhenFolded, 0.006);
    MENU.split = new Spring(0, SPRINGS.pop, applyMenu);
  }

  function menuButton(item, close) {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.onclick = () => { close(); item.action(); };
    return button;
  }

  function openMenu(anchor, items, actions = []) {
    const menu = $("menu");
    const list = $("menuList");
    const pill = $("menuPill");
    clearTimeout(MENU.timer);
    list.innerHTML = "";
    pill.innerHTML = "";
    items.forEach((item) => {
      if (item.separator) {
        const sep = document.createElement("div");
        sep.className = "menu-sep";
        sep.setAttribute("role", "separator");
        list.appendChild(sep);
        return;
      }
      const button = menuButton(item, closeMenu);
      button.textContent = item.label;
      if (item.danger) button.className = "danger";
      list.appendChild(button);
    });
    actions.forEach((item) => {
      const button = menuButton(item, closeMenu);
      button.setAttribute("aria-label", item.label);
      button.innerHTML = icon(item.icon);
      pill.appendChild(button);
    });
    pill.hidden = !actions.length;
    menu.hidden = false;
    $("menuBackdrop").hidden = false;
    MENU.visible = true;
    menuAnchor = anchor;
    anchor.setAttribute?.("aria-expanded", "true");

    const rect = anchor.getBoundingClientRect();
    const width = menu.offsetWidth;
    const height = list.offsetHeight;
    const reserve = actions.length ? 66 : 0;
    const x = Math.min(innerWidth - width - 10, Math.max(10, rect.right - width));
    let y = rect.bottom + 8;
    if (y + height > innerHeight - 10) y = Math.max(10 + reserve, rect.top - height - 8);
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    MENU.src = touchRect(rect);
    MENU.dst = { x, y, w: width, h: height };
    MENU.pill = actions.length ? { y: y - reserve, w: width, h: 58 } : null;
    GLASS.menu?.resize();
    AMBIENT.lastUpload = -1e9;
    uploadBackdrop(nowMs(), true);
    MENU.split.jump(0);
    clearTimeout(MENU.foldTimer);
    MENU.morphW.to(1, undefined, MENU_WIDTH_OPEN);
    MENU.foldTimer = setTimeout(() => MENU.morph.to(1, undefined, SPRINGS.pop), reducedMotion ? 0 : 45);
    // The action pill peels off late, as in the reference.
    clearMenuIconTimers();
    buildMenuIcons();
    buildMenuRows(rect);
    MENU.rows.forEach((spring, index) => {
      MENU.iconTimers.push(setTimeout(() => spring.to(1, undefined, SPRINGS.icon), reducedMotion ? 0 : 90 + index * 60));
    });
    if (MENU.pill) {
      MENU.timer = setTimeout(() => MENU.split.to(1, undefined, SPRINGS.pop), reducedMotion ? 0 : 170);
      MENU.icons.forEach((spring, index) => {
        MENU.iconTimers.push(setTimeout(() => spring.to(1, undefined, SPRINGS.icon), reducedMotion ? 0 : 240 + index * 55));
      });
    }
    list.querySelector("button")?.focus({ preventScroll: true });
  }

  function closeMenu() {
    if ($("menu").hidden) return;
    clearTimeout(MENU.timer);
    clearMenuIconTimers();
    MENU.icons.forEach((spring) => spring.to(0, undefined, SPRINGS.dismiss));
    (MENU.rows || []).forEach((spring) => spring.to(0, undefined, SPRINGS.dismiss));
    menuAnchor?.setAttribute?.("aria-expanded", "false");
    const target = menuAnchor;
    menuAnchor = null;
    if (target?.isConnected) target.focus({ preventScroll: true });
    MENU.split.to(0, undefined, SPRINGS.dismiss);
    clearTimeout(MENU.foldTimer);
    MENU.morph.to(0, undefined, SPRINGS.dismiss);
    MENU.foldTimer = setTimeout(() => MENU.morphW.to(0, undefined, MENU_WIDTH_CLOSE), reducedMotion ? 0 : 60);
  }

  // ==========================================================================
  // Wiring
  // ==========================================================================
  function togglePlay() {
    const s = state.data;
    if (!s) { showToast("Not connected", "error"); return; }
    const current = effectivePlaying(s);
    const next = !current;
    const sent = send({ cmd: CMD.TOGGLE });
    if (!sent) {
      state.pendingPlay = null;
      renderTransport(current);
      return;
    }
    state.pendingPlay = { playing: next, at: nowMs() };
    s.playing = next;
    render();
  }

  function wire() {
    SLIDERS.seek = new CometSlider($("seekSlider"), { lens: true, inPlayer: true });
    SLIDERS.volMain = new CometSlider($("volMainSlider"), { lens: true, inPlayer: true });
    SLIDERS.volApp = new CometSlider($("volAppSlider"), { lens: true });
    SLIDERS.volSys = new CometSlider($("volSysSlider"), { lens: true });

    // Fire on touch-down rather than on release, so the icon flips the moment a finger
    // lands; the click that follows is swallowed. Keyboard presses still use click.
    let playDownAt = 0;
    $("play").addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      playDownAt = nowMs();
      togglePlay();
    });
    $("play").onclick = () => {
      if (nowMs() - playDownAt < 1000) return;
      togglePlay();
    };
    $("next").onclick = () => skipTrack(1, 0, true);
    $("prev").onclick = () => skipTrack(-1, 0, true);
    $("shuffleBtn").onclick = () => send({ cmd: CMD.SHUFFLE });
    $("repeatBtn").onclick = () => send({ cmd: CMD.REPEAT });

    const seek = $("seek");

    // `exact` (a 0..1 fraction) skips the slider's 1/1000 steps, which are too coarse
    // for landing on a lyric line. As an event listener it receives the event instead.
    const commitSeek = (exact) => {
      if (!state.seeking) return;
      const duration = state.clock.duration || Number(state.data?.duration) || 0;
      state.seeking = false;
      if (!duration) { paintSeek(0); return; }
      const fraction = typeof exact === "number" ? clamp(exact, 0, 1) : Number(seek.value) / 1000;
      const id = `seek:${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`;
      const trackId = state.data?.track?.id || "";
      const rate = playbackRate(state.data);
      const playing = state.data ? effectivePlaying(state.data) : false;
      // Hold at the target until the PC confirms: Apple Music buffers after a seek, and
      // running on meanwhile put the lyrics ahead, then they jumped back.
      state.pendingSeek = { id, trackId, target: fraction * duration, duration, at: nowMs(), predictRate: rate, predictPlaying: false };
      state.clock = { base: fraction * duration, at: nowMs(), duration, playing: false, rate, trackId };
      LYR.clock.valid = false;
      LYR.clock.wasSeeking = true;
      if (!send({ cmd: CMD.SEEK, value: fraction, id, trackId })) {
        state.pendingSeek = null;
        LYR.clock.valid = false;
        LYR.clock.wasSeeking = false;
        if (state.data) render();
        return;
      }
      updateSeekUi(fraction * duration, duration);
    };

    state.seekFinish = () => {
      SLIDERS.seek.release();
      commitSeek();
    };

    // Apple Music has already jumped to `seconds` (a lyric line pressed inside it): hold the
    // lyrics there and have the PC anchor its clock to it, exactly as after our own seek.
    state.anchorSeekToSeconds = (seconds) => {
      const duration = state.clock.duration || Number(state.data?.duration) || 0;
      if (!duration || state.seeking) return false;
      const id = `seek:${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`;
      const trackId = state.data?.track?.id || "";
      const rate = playbackRate(state.data);
      const target = clamp(seconds, 0, duration);
      state.pendingSeek = { id, trackId, target, duration, at: nowMs(), predictRate: rate, predictPlaying: false };
      state.clock = { base: target, at: nowMs(), duration, playing: false, rate, trackId };
      LYR.clock.valid = false;
      LYR.clock.wasSeeking = true;
      if (!send({ cmd: CMD.SEEK_ANCHOR, value: target, id, trackId })) {
        state.pendingSeek = null;
        LYR.clock.wasSeeking = false;
        return false;
      }
      updateSeekUi(target, duration);
      return true;
    };

    state.seekToSeconds = (seconds) => {
      const duration = state.clock.duration || Number(state.data?.duration) || 0;
      if (!duration || state.seeking) return false;
      const fraction = clamp(seconds / duration, 0, 1);
      seek.value = String(Math.round(fraction * 1000));
      state.seeking = true;
      wakeClock();
      commitSeek(fraction);
      return true;
    };

    seek.addEventListener("input", () => {
      const duration = state.clock.duration || Number(state.data?.duration) || 0;
      if (!duration) return;
      state.lastSeekInputAt = nowMs();
      state.seeking = true;
      wakeClock();
      const position = Number(seek.value) / 1000 * duration;
      const label = fmt(position);
      if (state.lastPosText !== label) {
        state.lastPosText = label;
        $("pos").textContent = label;
        state.lastDurText = `-${fmt(duration - position)}`;
        $("dur").textContent = state.lastDurText;
      }
    });
    seek.addEventListener("pointerup", commitSeek);
    seek.addEventListener("pointercancel", commitSeek);
    seek.addEventListener("change", commitSeek);

    function bindVolume(ids, kind) {
      const isApp = kind === "app";
      const pendingKey = isApp ? "pendingVolApp" : "pendingVolSys";
      const timerKey = isApp ? "volumeTimerApp" : "volumeTimerSys";
      let pendingValue = -1;
      let lastSentAt = 0;
      let lastSentValue = -1;

      const flush = () => {
        state[timerKey] = 0;
        if (pendingValue === lastSentValue) return;
        const wait = Math.max(0, 55 - (nowMs() - lastSentAt));
        if (wait > 0) {
          state[timerKey] = setTimeout(flush, wait);
          return;
        }
        lastSentAt = nowMs();
        lastSentValue = pendingValue;
        send({ cmd: isApp ? CMD.VOLUME : CMD.SYSVOLUME, value: pendingValue / 100 });
      };

      ids.forEach((id) => {
        const input = $(id);
        input.addEventListener("input", () => {
          // Skipping a repeat is for one drag only. Later on the PC's volume may have been
          // changed elsewhere, so the same number is a real change again.
          if (nowMs() - lastSentAt > 1000) lastSentValue = -1;
          pendingValue = Number(input.value);
          $(isApp ? "volAppValue" : "volSysValue").textContent = String(pendingValue);
          state[pendingKey] = { value: pendingValue, at: nowMs() };
          for (const other of ids) {
            if (other !== id) { $(other).value = input.value; slidersByInput[other]?.set(pendingValue / 100); }
          }
          if (!state[timerKey]) state[timerKey] = setTimeout(flush, 55);
        });
        input.addEventListener("change", () => {
          pendingValue = Number(input.value);
          clearTimeout(state[timerKey]);
          state[timerKey] = 0;
          flush();
        });
      });
    }
    const slidersByInput = { volMain: SLIDERS.volMain, volApp: SLIDERS.volApp, volSys: SLIDERS.volSys };
    bindVolume(["volApp"], "app");
    bindVolume(["volMain", "volSys"], "sys");

    // The Android app routes the phone's volume buttons here. Steps the PC's
    // Windows volume through the same path as dragging the slider. Returns
    // false when not connected, so the app can change the phone's own volume.
    window.__amrVolumeStep = (delta) => {
      if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false;
      const input = $("volMain");
      const next = Math.max(0, Math.min(100, Math.round(Number(input.value) + Number(delta))));
      input.value = String(next);
      slidersByInput.volMain?.set(next / 100);
      input.dispatchEvent(new Event("input"));
      input.dispatchEvent(new Event("change"));
      return true;
    };

    const shufflePlaylist = () => {
      // The PC picks the playlist (QuickPlaylist in its config.json).
      send({ cmd: CMD.PLAY_PLAYLIST });
      showToast("Shuffling your playlist…");
    };
    const openApp = () => { send({ cmd: CMD.OPEN_APP }); showToast("Opening Apple Music…"); };

    // Output tab settings.
    if (lockSupported()) {
      const lockBtn = $("lockBtn");
      lockBtn.hidden = false;
      lockBtn.setAttribute("aria-pressed", String(lockEnabled()));
      lockBtn.onclick = () => {
        const on = !lockEnabled();
        try { localStorage.setItem("amr.lockscreen", on ? "1" : "0"); } catch (e) { /* ignore */ }
        lockBtn.setAttribute("aria-pressed", String(on));
        if (on) {
          startLockScreen();
          showToast("Lock screen player on. Other audio on this device will pause while it runs.");
        } else {
          stopLockScreen();
          showToast("Lock screen player off");
        }
      };
    }
    $("romanBtn").setAttribute("aria-pressed", String(romanPref()));
    $("romanBtn").onclick = () => {
      const on = !romanPref();
      try { localStorage.setItem("amr.lyricsRoman", on ? "1" : "0"); } catch (e) { /* ignore */ }
      $("romanBtn").setAttribute("aria-pressed", String(on));
      $("lyricsBody").classList.toggle("no-rom", !on);
      resetLyricView();
      if (on && LYR.data) void generateRomanization(LYR.data, LYR.rows, null);
      else cancelRomanization();
    };
    $("cleanBtn").setAttribute("aria-pressed", String(cleanPref()));
    $("cleanBtn").onclick = () => {
      const on = !cleanPref();
      try { localStorage.setItem("amr.lyricsClean", on ? "1" : "0"); } catch (e) { /* ignore */ }
      $("cleanBtn").setAttribute("aria-pressed", String(on));
      // Rebuild the lines that are loaded so the change shows straight away.
      if (LYR.data && LYR.status === "ready") setLyrics(LYR.data);
    };
    $("blurBtn").setAttribute("aria-pressed", String(MB.on));
    $("blurBtn").onclick = () => {
      MB.set(!MB.on);
      $("blurBtn").setAttribute("aria-pressed", String(MB.on));
    };
    // One tap arms it, a second tap within 4 seconds forgets, so a stray tap does nothing.
    let forgetArmed = 0;
    $("forgetBtn").onclick = () => {
      if (forgetArmed) {
        clearTimeout(forgetArmed);
        forgetArmed = 0;
        $("forgetLabel").textContent = "Forget this PC";
        forgetTarget();
        return;
      }
      $("forgetLabel").textContent = "Tap again to forget this PC";
      forgetArmed = setTimeout(() => {
        forgetArmed = 0;
        $("forgetLabel").textContent = "Forget this PC";
      }, 4000);
    };
    $("refreshQueue").onclick = () => void fetchAppleQueue(true);
    $("clearLocal").onclick = () => send({ cmd: CMD.QUEUE_CLEAR });
    $("openApp").onclick = openApp;
    $("openMusic").onclick = openApp;
    $("sysMute").onclick = () => send({ cmd: CMD.MUTE });
    $("shufflePlaylist").onclick = shufflePlaylist;

    document.querySelectorAll(".tab-btn").forEach((button) => {
      button.onclick = () => openPanel(button.dataset.tab);
    });
    initDockDrag();

    $("panelScrim").onclick = () => closePanel();
    $("connectClose").onclick = hideConnect;
    document.querySelector("#connectSheet .sheet-scrim").onclick = hideConnect;

    $("searchClear").onclick = () => {
      $("searchInput").value = "";
      $("searchClear").hidden = true;
      stopTypedSearch();
      void doSearch("");
      $("searchInput").focus();
    };

    // Quick results while typing (home store only); once typing pauses, a deeper
    // search that also checks other stores and looser versions of the words.
    $("searchInput").addEventListener("input", () => {
      const value = $("searchInput").value;
      $("searchClear").hidden = !value;
      clearTimeout(searchTimer);
      clearTimeout(deepTimer);
      if (!value.trim()) {
        void doSearch("");
        return;
      }
      searchTimer = setTimeout(() => void doSearch(value), 350);
      deepTimer = setTimeout(() => void doSearch(value, true), 1100);
    });
    $("searchInput").addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      const value = $("searchInput").value.trim();
      if (!value) return;
      clearTimeout(searchTimer);
      clearTimeout(deepTimer);
      rememberSearch(value);
      void doSearch(value, true);
      $("searchInput").blur();
    });

    $("connectBtn").onclick = () => void pairAndConnect();
    $("hostInput").addEventListener("keydown", (event) => {
      if (event.key === "Enter") $("codeInput").focus();
    });
    $("codeInput").addEventListener("keydown", (event) => {
      if (event.key === "Enter") void pairAndConnect();
    });

    if (window.Android && window.Android.discover) {
      $("discoverBtn").hidden = false;
      $("discoverBtn").onclick = () => {
        $("discoverLabel").textContent = "Looking…";
        window.Android.discover();
      };
      window.onHostsDiscovered = (json) => {
        let hosts = [];
        try { hosts = JSON.parse(json); } catch (e) { hosts = []; }
        if (state.autoDiscovering) { void followMovedHost(hosts); return; }
        $("discoverLabel").textContent = "Find my PC";
        if (!hosts.length) { showConnect("No PC found on this network"); return; }
        if (hosts.length === 1) {
          $("hostInput").value = `${hosts[0].ip}:${hosts[0].port}`;
          $("codeInput").focus();
          return;
        }
        openMenu($("discoverBtn"), hosts.map((host) => ({
          label: `${host.name} - ${host.ip}:${host.port}`,
          action: () => { $("hostInput").value = `${host.ip}:${host.port}`; $("codeInput").focus(); },
        })));
      };
    }

    $("menuBackdrop").onclick = closeMenu;
    $("menu").addEventListener("keydown", (event) => {
      const buttons = [...$("menuList").querySelectorAll("button")];
      if (!buttons.length) return;
      const index = buttons.indexOf(document.activeElement);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const next = index < 0 ? 0 : (index + delta + buttons.length) % buttons.length;
        buttons[next].focus();
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        buttons[event.key === "Home" ? 0 : buttons.length - 1].focus();
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        if (!$("connectSheet").hidden) { hideConnect(); return; }
        if (!$("menu").hidden) { closeMenu(); return; }
        if (state.panel) closePanel();
      }
    });

    // A finger resting on a button while it scrolls a list is not a press. The press
    // (shrink, haptic) waits a moment and is called off if the finger moves or the page
    // scrolls; a quick tap that lifts first still gets it, at the lift.
    const PRESS_DELAY = 90;
    const PRESS_SLOP = 8;
    let pressed = null;
    let candidate = null;

    const isToggle = (node) => node.hasAttribute("aria-pressed") || node.getAttribute("role") === "switch"
      || node.matches("#shuffleBtn, #repeatBtn");

    const startPress = () => {
      const c = candidate;
      if (!c) return;
      clearTimeout(c.timer);
      candidate = null;
      if (!c.node.isConnected || c.node.disabled) return;
      pressed = c.node;
      // Pivot on the touch point, so the far edge is what gives.
      const rect = c.node.getBoundingClientRect();
      c.node.style.transformOrigin = `${(c.x - rect.left).toFixed(1)}px ${(c.y - rect.top).toFixed(1)}px`;
      pressTo(c.node, c.node.classList.contains("play") ? 0.88 : 0.84);
      if (c.node.closest("#dock")) GLASS.swell.to(1);
      haptic(c.node.classList.contains("play") ? "press" : isToggle(c.node) ? "toggle" : "tap");
    };

    const dropCandidate = () => {
      if (!candidate) return;
      clearTimeout(candidate.timer);
      candidate = null;
    };

    document.addEventListener("pointerdown", (event) => {
      dropCandidate();
      const node = event.target.closest("button, .device-row");
      if (!node || node.disabled) return;
      lastTouch = { x: event.clientX, y: event.clientY, at: nowMs() };
      // A mouse has no scroll gesture to wait out.
      candidate = { node, x: event.clientX, y: event.clientY, id: event.pointerId, timer: 0 };
      if (event.pointerType === "mouse") startPress();
      else candidate.timer = setTimeout(startPress, PRESS_DELAY);
    }, { passive: true });

    document.addEventListener("pointermove", (event) => {
      if (!candidate || event.pointerId !== candidate.id) return;
      if (Math.hypot(event.clientX - candidate.x, event.clientY - candidate.y) > PRESS_SLOP) dropCandidate();
    }, { passive: true });
    // Only a scroll of something holding the button counts; lyrics following the song or a
    // scrolling title elsewhere on screen must not cancel a press.
    document.addEventListener("scroll", (event) => {
      if (!candidate) return;
      const box = event.target === document ? document.documentElement : event.target;
      if (box instanceof Node && box.contains(candidate.node)) dropCandidate();
    }, { passive: true, capture: true });

    const clearPressed = (event) => {
      // Lifted before the delay ran out without moving: a real tap, so press now and
      // let the release below spring it back.
      if (candidate && event?.type === "pointerup") startPress();
      dropCandidate();
      if (!pressed) return;
      // Only switches (shuffle, repeat and the like) bounce back; plain buttons settle.
      pressTo(pressed, 1, isToggle(pressed) ? SPRINGS.toggle : SPRINGS.press);
      if (pressed.closest("#dock")) GLASS.swell.to(0);
      pressed = null;
    };
    document.addEventListener("pointerup", clearPressed, { passive: true });
    document.addEventListener("pointercancel", clearPressed, { passive: true });

    window.__amrBack = () => {
      if (!$("connectSheet").hidden) { hideConnect(); return true; }
      if (!$("menu").hidden) { closeMenu(); return true; }
      if (state.panel && state.panel !== "now" && !PAD.on) { closePanel(); return true; }
      return false;
    };
  }

  let baseViewportHeight = 0;
  let lastViewportWidth = 0;
  // Keyboard height reported by the Android app (its full-screen window never shrinks the page).
  let nativeKeyboard = 0;
  window.__amrKeyboard = (height) => {
    nativeKeyboard = Math.max(0, Number(height) || 0);
    syncViewport();
    measureSurfaces();
    requestAnimationFrame(() => { measureControls(); measureSurfaces(); });
  };

  function syncViewport() {
    const vv = window.visualViewport;
    if (!vv) return;
    if (Math.abs(innerWidth - lastViewportWidth) > 120) {
      baseViewportHeight = 0;
      lastViewportWidth = innerWidth;
    }
    baseViewportHeight = Math.max(baseViewportHeight, innerHeight, vv.height);
    const layoutShrunk = innerHeight < baseViewportHeight - 80;
    const visualKeyboard = Math.max(0, baseViewportHeight - vv.height - vv.offsetTop);
    const keyboard = Math.max(nativeKeyboard, layoutShrunk ? 0 : visualKeyboard);
    document.documentElement.style.setProperty("--kb", `${Math.round(keyboard)}px`);
    document.body.classList.toggle("kb-open", layoutShrunk || visualKeyboard > 80 || nativeKeyboard > 80);
    if (layoutShrunk) document.documentElement.style.setProperty("--app-h", `${Math.round(baseViewportHeight)}px`);
    else document.documentElement.style.removeProperty("--app-h");
  }

  // Watches for a bare strip at the bottom of the iPad's Home Screen window.
  // Logs the sizes the page sees, so it can be worked out from the PC's remote.log.
  function logGeometry(why) {
    try {
      const probe = document.createElement("div");
      probe.style.cssText = "position:fixed;visibility:hidden;padding:env(safe-area-inset-top,0px) 0 env(safe-area-inset-bottom,0px);height:0";
      document.body.appendChild(probe);
      const inset = getComputedStyle(probe);
      const edge = document.createElement("div");
      edge.style.cssText = "position:fixed;visibility:hidden;top:0;bottom:0;left:0;width:0";
      document.body.appendChild(edge);
      const dvh = document.createElement("div");
      dvh.style.cssText = "position:fixed;visibility:hidden;top:0;left:0;width:0;height:100dvh";
      document.body.appendChild(dvh);
      const box = (el) => { if (!el) return "none"; const r = el.getBoundingClientRect(); return `${Math.round(r.top)}..${Math.round(r.bottom)}`; };
      const vv = window.visualViewport;
      RLOG.add("geom", `${why}: inner ${innerWidth}x${innerHeight} outer ${outerWidth}x${outerHeight} screen ${screen.width}x${screen.height} vv ${vv ? `${Math.round(vv.width)}x${Math.round(vv.height)}+${Math.round(vv.offsetTop)} s${vv.scale}` : "none"} fixed ${box(edge)} dvh ${box(dvh)} html ${box(document.documentElement)} body ${box(document.body)} bg ${box(document.querySelector(".bg"))} canvas ${box($("bgCanvas"))} app ${box(document.querySelector(".app"))} insets ${inset.paddingTop}/${inset.paddingBottom} scrollH ${document.documentElement.scrollHeight} scrollY ${Math.round(scrollY)} standalone ${matchMedia("(display-mode: standalone)").matches} app-h "${document.documentElement.style.getPropertyValue("--app-h")}" kb "${document.documentElement.style.getPropertyValue("--kb")}" cls "${document.body.className}"`);
      probe.remove(); edge.remove(); dvh.remove();
    } catch (e) { /* log only */ }
  }
  let geomTimer = 0;
  const logGeometrySoon = (why) => { clearTimeout(geomTimer); geomTimer = setTimeout(() => logGeometry(why), 1200); };

  function boot() {
    window.addEventListener("resize", () => logGeometrySoon("resize"));
    document.addEventListener("visibilitychange", () => { if (!document.hidden) logGeometrySoon("visible"); });
    for (const t of [1500, 6000, 20000]) setTimeout(() => logGeometry(`load+${t / 1000}s`), t);
    bakeSpringCss();
    renderIcons();
    initAmbient();
    initCover();
    initPanels();
    initMenu();
    playMorph = new Spring(0, { response: 0.2, ratio: 0.85 }, paintPlayIcon);
    paintPlayIcon(0);
    initGlass();
    wire();
    initLyrics();
    applyPadMode();
    PAD.query.addEventListener("change", applyPadMode);
    initAwake();
    Object.values(SLIDERS).forEach((slider) => slider.measure());
    // iPadOS can settle or resize the window without a resize event, which left the
    // backdrop and slider thumbs sized for the old layout. Watch the elements themselves.
    if ("ResizeObserver" in window) {
      let queued = false;
      const sizes = new Map();
      const watcher = new ResizeObserver((entries) => {
        let changed = false;
        for (const entry of entries) {
          const size = Math.round(entry.contentRect.width) + "x" + Math.round(entry.contentRect.height);
          if (sizes.get(entry.target) !== size) { sizes.set(entry.target, size); changed = true; }
        }
        if (!changed || queued) return;
        queued = true;
        requestAnimationFrame(() => { queued = false; relayout(); });
      });
      watcher.observe(AMBIENT.canvas.parentElement);
      Object.values(SLIDERS).forEach((slider) => watcher.observe(slider.root));
    }
    document.fonts?.ready.then(() => { AMBIENT.lastUpload = -1e9; refreshMarquees(); });
    syncViewport();
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", syncViewport);
      window.visualViewport.addEventListener("scroll", syncViewport);
    }
    window.addEventListener("orientationchange", syncViewport);
    wakeClock();
    document.addEventListener("visibilitychange", wakeClock);
    setInterval(() => {
      wakeClock();
      if (document.hidden || !state.wsOpen || !state.data) return;
      // The host sends state at least once a second. Silence means the socket is dead,
      // even if plain HTTP still works, and a dead socket can stay "open" for minutes.
      if (nowMs() - state.lastWsAt > 8000) {
        dropSocket();
        connect();
        return;
      }
      if (nowMs() - state.lastStateAt > 2500) void refreshState();
    }, 2000);

    const params = new URLSearchParams(location.search);
    if (params.has("debug")) {
      state.debug = true;
      document.title = `${innerWidth}x${innerHeight}@${devicePixelRatio}`;
      window.__amr = { Motion, SPRINGS, SHEET, MENU, COVER, SLIDERS, GLASS, AMBIENT, state, LYR, lyricPosition, setLyrics, learnSkip, neighbourTrack };
    }
    const urlToken = params.get("t");
    if (urlToken && location.protocol.startsWith("http")) {
      saveTarget(location.host, urlToken);
      history.replaceState(null, "", location.pathname + (EMBED ? "?embed=lyrics" : "") + location.hash);
    }

    // Links and QR codes from the PC carry a one-time pairing code, never the permanent
    // key, so a link someone glimpsed stops working once used or after 5 minutes.
    const urlPair = params.get("pair");
    if (urlPair) history.replaceState(null, "", location.pathname + location.hash);
    const pending = bridgePairCode()
      || (/^\d{6}$/.test(urlPair || "") && location.protocol.startsWith("http") ? { host: location.host, code: urlPair } : null);

    // A QR scan writes the Android target, so it has to beat what localStorage remembers.
    const saved = bridgeTarget() || loadTarget();
    // The PC's "Open remote" always carries a code; a browser already paired with this PC
    // keeps its key instead of pairing again (each pairing adds a device on the PC).
    const alreadyPaired = pending && urlPair && saved && saved.host === pending.host;
    if (pending && !alreadyPaired) {
      state.host = pending.host;
      showConnect();
      $("hostInput").value = pending.host;
      $("codeInput").value = pending.code;
      void pairAndConnect();
    } else if (saved) {
      state.host = saved.host;
      state.token = saved.token;
      saveTarget(saved.host, saved.token);
      connect();
    } else if (location.protocol.startsWith("http") && location.host) {
      state.host = location.host;
      showConnect();
    } else {
      showConnect();
    }
  }

  // Stall probe (Android WebView; Safari has no long-animation-frame timing): any frame the
  // page held up for 90 ms or more is logged as "stall ..." with the tab, whether a glide was
  // running and the scripts that ran longest (file:char position maps to app.js). Added after
  // the user reported "2 massive stutters" that left no trace (2026-12-05).
  try {
    if (PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")) {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.duration < 90 || document.hidden) continue;
          const scripts = [...(e.scripts || [])].sort((a, b) => b.duration - a.duration).slice(0, 3)
            .map((s) => `${s.invoker || s.invokerType || "?"} ${s.sourceFunctionName || ""}@${(s.sourceURL || "").split("/").pop().split("?")[0]}:${s.sourceCharPosition} ${s.duration.toFixed(0)}ms`);
          const layout = e.styleAndLayoutStart ? (e.startTime + e.duration - e.styleAndLayoutStart).toFixed(0) : "?";
          RLOG.add("stall", `${e.duration.toFixed(0)} ms frame (blocking ${(e.blockingDuration || 0).toFixed(0)}, style+layout ${layout} ms), tab ${state?.panel}, glide ${document.querySelector('body > [aria-hidden="true"][style*="position: fixed"]') ? "yes" : "no"}: ${scripts.join(" | ") || "no script"}`);
        }
      }).observe({ type: "long-animation-frame", buffered: false });
    }
  } catch (e) { /* probe only */ }

  document.addEventListener("DOMContentLoaded", boot);
})();
