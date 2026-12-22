// Run with: node tools/lyrics-memory-checks.cjs
// Uses the real client functions with small DOM/Worker substitutes. No music control.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../client/app.js'), 'utf8');
function extract(name) {
  const start = source.search(new RegExp(`^  (?:async )?function ${name}\\(`, 'm'));
  assert(start >= 0, name);
  const end = source.indexOf('\n  }', start) + 4;
  assert(end > start, name + ' end');
  return source.slice(start, end);
}
// Copies a one-line constant from app.js so the test can never drift from the app.
function constant(name) {
  const match = source.match(new RegExp(`^  const ${name} = [^\\n]+;$`, 'm'));
  assert(match, 'constant ' + name);
  return match[0];
}
class Element {
  constructor() {
    this.children = [];
    this.classes = new Set();
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    this.classList = {
      remove: k => this.classes.delete(k),
      contains: k => this.classes.has(k),
      toggle: (k, value) => value ? this.classes.add(k) : this.classes.delete(k),
    };
  }
  set textContent(text) { this.text = text; this.children = []; }
  get textContent() { return this.children.length ? this.children.map(n => n.textContent).join('') : this.text || ''; }
  appendChild(node) { this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute() {}
}
const workers = [];
class FakeWorker {
  constructor(url) { this.url = url; workers.push(this); }
  terminate() { this.terminated = true; }
}
const context = vm.createContext({ Element,
  console, URL, Worker: FakeWorker, setTimeout, clearTimeout,
  location: { protocol: 'http:' },
  document: {
    hidden: false, baseURI: 'http://localhost/',
    createElement: () => new Element(),
    createTextNode: text => { const node = new Element(); node.textContent = text; return node; },
  },
  cancelAnimationFrame: () => {},
});
vm.runInContext(`
  const reducedMotion = false;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const CJK = /[\\u3400-\\u9fff]/;
  const JOINED_SCRIPT = /[\\u0600-\\u06ff]/;
  const graphemes = text => Array.from(new Intl.Segmenter(undefined, {granularity:'grapheme'}).segment(text), p => p.segment);
  ${['LY_UNSUNG', 'LY_SUNG', 'LY_NOW', 'LY_RADIUS', 'LY_SWELL_SPRING', 'LY_GLIDE'].map(constant).join('\n')}
  const ROMAN_WORKER_V = 'test', ROMAN_KEEP_MS = 0; // 0: let the worker go at once
  const PAD = {on: false}; // phone layout
  const IOS = false; // phone paths (the iPad has its own frame-loop branches)
  const $ = () => new Element(); // a page element that is not mid slide-out
  const LYR = {settling: new Set(), romanWorkerReady:null, romanWorker:null, romanWorkerEpoch:0,
    romanRequest:0, romanJob:null, romanGeneratingFor:null, suspended:false, rows:[], raf:1};
  ${['stepSpring', 'splitHyphenated', 'lyricSoftness', 'buildLyricWords', 'lyricGlideRamp', 'lyricWavePosition', 'lyricSwell',
    'prepareLyricRow', 'paintRow', 'clearRow', 'romanizationWorker', 'restRomanizationWorker',
    'retireRomanizationWorker', 'cancelRomanization', 'suspendLyrics'].map(extract).join('\n')}
  globalThis.api = {LYR, LY_GLIDE, buildLyricWords, paintRow, clearRow, romanizationWorker,
    cancelRomanization, suspendLyrics};
`, context);
const api = context.api;
const row = text => {
  const value = {built: true, letters: [], syls: [], waves: []};
  api.buildLyricWords(new Element(), [{x:text, t:0, e:8}], value, 0);
  return value;
};
const rows = Array.from({length:160}, () => row('Held letters \u4eca\u5929'));
const overlays = () => rows.reduce((sum, r) => sum + r.letters.filter(l => l.ready).length, 0);
assert.equal(overlays(), 0, 'off-screen rows start with plain text, no duplicate fill overlays');
for (let i = 0; i < rows.length; i++) {
  if (i) api.clearRow(rows[i - 1]);
  api.paintRow(rows[i], 3.123);
  assert.equal(overlays(), rows[i].letters.length, 'only the active row retains overlays');
  // The soft sung edge (lyricSoftness) fades over up to 2 letters, so 3 can be mid-fill.
  assert(rows[i].letters.filter(l => l.partial).length <= 3, 'only the soft edge letters have a mask');
}
const last = rows.at(-1);
// The fill eases out over LY_GLIDE past the line's last timing.
const END = 8 + context.api.LY_GLIDE;
api.paintRow(last, END);
assert(last.letters.every(l => !l.partial && !l.el.classes.has('filling')), 'completed characters release masks');
api.clearRow(last);
assert.equal(overlays(), 0, 'finished lines release all duplicate glyphs');
for (const r of rows) for (const l of r.letters) {
  assert.equal(l.el.children.length, 0);
  assert.equal(l.el.textContent, l.text);
  assert.equal(l.el.style.willChange, '');
  assert.equal(l.el.style.transform, '');
}
const held = row('\u4e2d');
api.paintRow(held, 7.99999);
assert(held.letters[0].partial);
api.paintRow(held, END);
assert(!held.letters[0].partial, 'the final frame removes the mask even below the fill update threshold');
api.clearRow(held);
// New pronunciation letters can arrive after an active row has already been prepared.
const extended = row('Sing');
api.paintRow(extended, 2);
api.buildLyricWords(new Element(), [{x:'romaji', t:0, e:8}], extended, 1);
api.paintRow(extended, 3);
assert(extended.letters.every(l => l.ready));
api.clearRow(extended);

(async () => {
  const first = await api.romanizationWorker();
  let result;
  api.LYR.romanJob = {id:1, resolve: value => {result = value;}};
  first.onmessage({data:{id:1, results:[]}});
  assert(result && first.terminated, 'successful conversion terminates its dictionary worker');
  assert.equal(api.LYR.romanWorkerReady, null);
  assert.equal(api.LYR.romanWorker, null);
  const second = await api.romanizationWorker();
  let cancelled = false;
  api.LYR.romanJob = {id:2, resolve: value => {cancelled = value.cancelled;}};
  api.cancelRomanization();
  assert(cancelled && second.terminated, 'leaving a track cancels conversion and releases its worker');
  const third = await api.romanizationWorker();
  let rejected = false;
  api.LYR.romanJob = {id:3, reject: () => {rejected = true;}};
  second.onmessage({data:{id:2, results:[]}});
  assert.equal(api.LYR.romanWorker, third, 'late replies cannot terminate a newer worker');
  third.onerror();
  assert(rejected && third.terminated, 'worker errors also release memory');
  const fourth = await api.romanizationWorker();
  api.LYR.rows = [extended];
  api.LYR.suspended = false;
  api.paintRow(extended, 3);
  api.suspendLyrics();
  assert(fourth.terminated && api.LYR.suspended);
  assert.equal(api.LYR.raf, 0);
  assert(extended.letters.every(l => !l.ready && l.el.children.length === 0));
  assert.equal(workers.length, 4);
  console.log('PASS: 160-line lifecycle, partial-character masks, added pronunciation, worker completion/cancellation/errors, stale replies and suspension');
})().catch(error => {console.error(error); process.exitCode = 1;});
