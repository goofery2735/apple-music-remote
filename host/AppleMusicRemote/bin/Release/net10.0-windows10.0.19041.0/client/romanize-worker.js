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

// One song can mix languages (a Mandarin and Japanese duet), so every phrase is told apart by
// itself. Kana is Japanese and hangul is Korean. Chinese characters alone could be either, so
// they are judged by the ones only one side writes: characters missing from the other side's
// own character set, plus everyday Chinese ones that modern Japanese does not use.
const chineseOnly = /[你您妳她們這哪嗎吧呢啊麼沒很讓說會來對從裡國變氣樣聽點當發經與將應實覺擁淚藉]/u;
let charsets = null;
function charsetOf(label, leads, trails) {
  const bytes = [];
  for (const [leadFrom, leadTo] of leads) for (let lead = leadFrom; lead <= leadTo; lead++) {
    for (const [from, to] of trails) for (let trail = from; trail <= to; trail++) bytes.push(lead, trail);
  }
  return new Set(new TextDecoder(label).decode(new Uint8Array(bytes)));
}

// "zh", "ja", or "" when the characters do not say.
function hanLanguage(text) {
  charsets ||= {
    japanese: charsetOf("shift_jis", [[0x88, 0x9f], [0xe0, 0xea]], [[0x40, 0x7e], [0x80, 0xfc]]),
    simplified: charsetOf("gbk", [[0xb0, 0xf7]], [[0xa1, 0xfe]]),
    traditional: charsetOf("big5", [[0xa4, 0xc6], [0xc9, 0xf9]], [[0x40, 0x7e], [0xa1, 0xfe]]),
  };
  let score = 0;
  for (const x of text) {
    if (x === "々") score--;
    else if (!han.test(x)) continue;
    else if (chineseOnly.test(x) || !charsets.japanese.has(x)) score++;
    else if (!charsets.simplified.has(x) && !charsets.traditional.has(x)) score--;
  }
  return score > 0 ? "zh" : score < 0 ? "ja" : "";
}

// Cuts every line into runs of one language: [{ start, end, language }], language "" when there
// is nothing to romanise. Spaces, punctuation and Latin words stay with the run before them.
function languageRuns(texts, hint) {
  const hinted = /^ja\b/i.test(hint) ? "ja" : /^(zh|yue)\b/i.test(hint) ? "zh" : "";
  const mayBeJapanese = hinted === "ja" || texts.some(text => kana.test(text));
  const lines = texts.map(text => [...text.matchAll(/[^\s()\[\]"“”（）「」『』、，。,!?！？…]+/gu)].map(match => {
    const x = match[0];
    const chunk = { start: match.index, language: "" };
    if (hangul.test(x)) chunk.language = "ko";
    else if (kana.test(x)) chunk.language = "ja";
    else if (han.test(x)) {
      chunk.language = mayBeJapanese ? hanLanguage(x) : "zh";
      chunk.unsure = !chunk.language;
    } else return null;
    // Chinese lyrics borrow a lone の.
    if (chunk.language === "ja" && hinted !== "ja" && /^[^\u3040-\u30ff]*の[^\u3040-\u30ff]*$/u.test(x) && hanLanguage(x) === "zh") chunk.language = "zh";
    return chunk;
  }).filter(Boolean));

  // A phrase that does not say goes with the rest of its line, else with the nearest line that
  // does. One odd line is not enough to call the lines around it Chinese.
  const sure = lines.map(chunks => chunks.find(chunk => chunk.language === "ja" || chunk.language === "zh")?.language || "");
  const mixed = hinted === "zh" || sure.filter(language => language === "zh").length >= 2;
  const nearest = (index) => {
    if (!mixed) return "ja";
    for (let step = 1; step < lines.length; step++) {
      const language = sure[index - step] || sure[index + step];
      if (language) return language;
    }
    return hinted || "ja";
  };
  return lines.map((chunks, index) => {
    const runs = [];
    for (const chunk of chunks) {
      const language = chunk.unsure ? sure[index] || nearest(index) : chunk.language;
      const last = runs[runs.length - 1];
      if (last?.language === language) continue;
      if (last) last.end = chunk.start;
      runs.push({ start: last ? chunk.start : 0, end: texts[index].length, language });
    }
    return runs;
  });
}

const readers = { ko: koreanSegments, ja: japaneseSegments, zh: chineseSegments };
async function segmentsFor(text, runs, cantonese) {
  const segments = [];
  for (const { start, end, language } of runs) {
    const part = text.slice(start, end);
    const found = language === "zh" && cantonese ? [{ start: 0, end: part.length, x: part }] : await readers[language](part);
    for (const segment of found) segments.push({ ...segment, start: segment.start + start, end: segment.end + start });
  }
  return segments;
}

self.onmessage = async ({ data }) => {
  const { id, lines, language } = data;
  const hint = language || "";
  latestRequest = id;
  try {
    const sources = lines.map(sourceFor);
    const runs = languageRuns(sources.map(source => source.text), hint);
    const chinese = sources.flatMap(({ text }, index) =>
      runs[index].filter(run => run.language === "zh").map(run => text.slice(run.start, run.end))).join("\n");
    const cantonese = isCantonese(chinese, hint);
    const results = [];
    for (let index = 0; index < lines.length; index++) {
      if (id !== latestRequest) return;
      const line = lines[index];
      if (line.rom?.text?.trim() || line.rom?.words?.some(word => word.x?.trim())) continue;
      const readable = runs[index].filter(run => !(run.language === "zh" && cantonese));
      if (!readable.length) continue;
      const segments = await segmentsFor(sources[index].text, runs[index], cantonese);
      const rom = alignedLine(line, sources[index], segments, readable[0].language);
      if (rom) results.push({ index, rom });
    }
    if (id === latestRequest) self.postMessage({ id, results });
  } catch (error) {
    self.postMessage({ id, error: error.message || "Pronunciation could not be generated" });
  }
};
