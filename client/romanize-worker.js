"use strict";

// Dictionaries and conversion stay off the animation thread. All assets are
// bundled locally; lyric text is never sent to a romanization service.
const assetBase = self.AMR_ASSET_BASE || new URL("./", self.location.href).href;
const kana = /[\u3040-\u30ff\uff66-\uff9f]/u;
const han = /[\u3400-\u9fff\uf900-\ufaff]/u;
const hangul = /[\uac00-\ud7a3]/u;
const asianJoin = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/u;
let tokenizerPromise = null;
let latestRequest = 0;

// Resolve dictionary requests against the PC's asset folder even when Android
// starts this worker from a blob URL with no relative network base of its own.
const NativeRequest = self.XMLHttpRequest;
self.XMLHttpRequest = class extends NativeRequest {
  constructor() {
    super();
    this.timeout = 20000;
    this.ontimeout = () => this.onerror?.(new Error("Pronunciation dictionary request timed out"));
  }
  open(method, url, asynchronous = true) {
    return super.open(method, new URL(url, assetBase).href, asynchronous);
  }
};

function japaneseTokenizer() {
  if (!tokenizerPromise) {
    tokenizerPromise = new Promise((resolve, reject) => {
      importScripts(assetBase + "vendor/wanakana-5.3.1/wanakana.min.js");
      importScripts(assetBase + "vendor/kuromoji-0.1.2/build/kuromoji.js");
      self.kuromoji.builder({ dicPath: "vendor/kuromoji-0.1.2/dict/" }).build((error, tokenizer) => {
        if (error) { tokenizerPromise = null; reject(new Error("Japanese pronunciation dictionary could not load")); }
        else resolve(tokenizer);
      });
    }).catch(error => { tokenizerPromise = null; throw error; });
  }
  return tokenizerPromise;
}

function tidy(text) {
  return text.replace(/\s+/g, " ").replace(/\s+([,.;:!?\u3001\u3002\uff01\uff1f])/gu, "$1").trim();
}

function sourceFor(line) {
  if (!line.words?.length) return { text: line.text || "", ranges: [] };
  let text = "";
  const ranges = [];
  line.words.forEach((word, index) => {
    const x = String(word.x || "");
    const start = text.length;
    text += x;
    ranges.push({ start, end: text.length, t: Number(word.t) || 0, e: Number(word.e) || 0 });
    const next = String(line.words[index + 1]?.x || "");
    // Apple splits CJK into timed syllables. Those divisions are not spaces in
    // a sentence, and retaining them would break dictionary phrase readings.
    if (word.j !== true && next && !(asianJoin.test(x.slice(-1)) && asianJoin.test(next[0]))) text += " ";
  });
  return { text, ranges };
}

function alignedLine(line, source, segments, language) {
  const text = tidy(segments.map(segment => segment.x).join(" "));
  if (!text || text === tidy(source.text)) return null;
  const result = { text, t: line.t, e: line.e, generated: true, language };
  if (!source.ranges.length) return result;
  // A dictionary word can span several timed kanji. Merge those timing pieces
  // instead of asking for each kanji's reading in isolation (今日 is "kyou").
  const parents = source.ranges.map((_, index) => index);
  function root(index) { while (parents[index] !== index) index = parents[index]; return index; }
  const assigned = [];
  for (const segment of segments) {
    const matches = [];
    source.ranges.forEach((range, index) => {
      if (segment.start < range.end && segment.end > range.start) matches.push(index);
    });
    if (!matches.length) continue;
    for (const index of matches) parents[root(index)] = root(matches[0]);
    assigned.push({ segment, index: matches[0] });
  }
  const groups = new Map();
  source.ranges.forEach((range, index) => {
    const key = root(index);
    if (!groups.has(key)) groups.set(key, { t: range.t, e: range.e, parts: [] });
    const group = groups.get(key);
    group.t = Math.min(group.t, range.t);
    group.e = Math.max(group.e, range.e);
  });
  for (const { segment, index } of assigned) groups.get(root(index)).parts.push(segment.x);
  const words = [...groups.values()].map(group => ({ t: group.t, e: group.e, x: tidy(group.parts.join(" ")) }))
    .filter(word => word.x).sort((a, b) => a.t - b.t);
  if (words.length) result.words = words;
  return result;
}

async function japaneseSegments(text) {
  const tokenizer = await japaneseTokenizer();
  let cursor = 0;
  return tokenizer.tokenize(text).map(token => {
    const start = Math.max(cursor, text.indexOf(token.surface_form, cursor));
    cursor = start + token.surface_form.length;
    let reading = token.reading && token.reading !== "*" ? token.reading : token.pronunciation;
    if (!reading || reading === "*") reading = token.surface_form;
    if (token.pos === "助詞") reading = ({ "は": "ワ", "へ": "エ", "を": "オ" })[token.surface_form] || reading;
    return { start, end: cursor, x: self.wanakana.toRomaji(reading) };
  });
}

function chineseSegments(text) {
  if (!self.pinyinPro) importScripts(assetBase + "vendor/pinyin-pro-3.29.5/dist/index.js");
  let cursor = 0;
  const segments = [];
  for (const piece of self.pinyinPro.pinyin(text, { type: "all" })) {
    const start = cursor;
    cursor += piece.origin.length;
    const last = segments[segments.length - 1];
    if (!piece.isZh && last?.literal && last.end === start) {
      last.x += piece.origin;
      last.end = cursor;
    } else segments.push({ start, end: cursor, x: piece.isZh ? piece.pinyin : piece.origin, literal: !piece.isZh });
  }
  return segments;
}

const koInitial = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"];
const koMedial = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"];
const koFinal = ["", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "l", "l", "l", "p", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t"];
const koLinked = ["", "g", "kk", "ks", "n", "nj", "n", "d", "r", "lg", "lm", "lb", "ls", "lt", "lp", "r", "m", "b", "ps", "s", "ss", "ng", "j", "ch", "k", "t", "p", ""];
function koreanSegments(text) {
  return [...text.matchAll(/\S+/gu)].map(match => {
    const letters = [...match[0]];
    const x = letters.map((letter, index) => {
      const code = letter.codePointAt(0) - 0xac00;
      if (code < 0 || code >= 11172) return letter;
      const next = (letters[index + 1]?.codePointAt(0) ?? 0) - 0xac00;
      const linked = next >= 0 && next < 11172 && Math.floor(next / 588) === 11;
      return koInitial[Math.floor(code / 588)] + koMedial[Math.floor(code / 28) % 21]
        + (linked ? koLinked : koFinal)[code % 28];
    }).join("");
    return { start: match.index, end: match.index + match[0].length, x };
  });
}

// Cantonese is written in Chinese characters but read differently, so pinyin would be wrong.
// Told by the lyrics' language, or by characters only written Cantonese uses. A Cantonese song
// written in standard Chinese with no language given cannot be told apart.
const cantoneseOnly = /[嘅咗唔冇嘢喺哋佢啲嚟咁嗰噉攞嘥瞓]/gu;
function isCantonese(text, hint) {
  return /^(yue|zh-(hant-)?hk)\b/i.test(hint) || new Set(text.match(cantoneseOnly)).size >= 2;
}

self.onmessage = async ({ data }) => {
  const { id, lines, language: hint } = data;
  latestRequest = id;
  try {
    const combined = lines.map(line => line.text || line.words?.map(word => word.x).join("") || "").join("\n");
    const japanese = /^ja\b/i.test(hint || "") || kana.test(combined);
    const cantonese = !japanese && isCantonese(combined, hint || "");
    const results = [];
    for (let index = 0; index < lines.length; index++) {
      if (id !== latestRequest) return;
      const line = lines[index];
      if (line.rom?.text?.trim() || line.rom?.words?.some(word => word.x?.trim())) continue;
      const source = sourceFor(line);
      let segments, language;
      if (hangul.test(source.text)) { language = "ko"; segments = koreanSegments(source.text); }
      else if (kana.test(source.text) || (japanese && han.test(source.text))) { language = "ja"; segments = await japaneseSegments(source.text); }
      else if (han.test(source.text) && !cantonese) { language = "zh"; segments = chineseSegments(source.text); }
      else continue;
      const rom = alignedLine(line, source, segments, language);
      if (rom) results.push({ index, rom });
    }
    if (id === latestRequest) self.postMessage({ id, results });
  } catch (error) {
    self.postMessage({ id, error: error.message || "Pronunciation could not be generated" });
  }
};
