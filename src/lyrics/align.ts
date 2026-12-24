import type { WordLyric } from "../contract";

/*
 * Exact lyrics, live timing.
 *
 * Whisper hears most sung words and knows roughly when each was sung, but it
 * mishears some, drops some and invents a few. The lyric text the user supplies
 * (pasted, a .txt file, or found on LRCLIB) has every word right but no timing.
 * This file lines the two up the way a diff tool lines up two versions of a file:
 * a dynamic-programming alignment that pairs each written word with the heard
 * word that sounds most like it, allowing skipped and extra words on both sides.
 * Paired words take the time Whisper heard. Words with no partner are placed
 * between their timed neighbours in proportion to their length. When the text is
 * an LRC file, its line timestamps are used as extra anchors.
 *
 * Nothing in this file is specific to one song.
 */

export type LyricLine = {
  words: string[];
  /** Start time of the line from an LRC timestamp, if the text had one. */
  timeSec?: number;
};

/** Heard words, sorted by time. `endSec` is optional. */
export type HeardWord = { word: string; timeSec: number; endSec?: number };

// Alignment scores. A pair of words scores between -0.6 (nothing alike) and 1.4
// (identical); skipping a word on either side costs 0.5. So a misheard word that is
// still in the right place pairs up (it costs less than two skips), while a written
// word with no heard counterpart nearby is simply left out of the pairing.
const GAP = -0.5;
const SPLIT_BONUS = -0.15; // "woodbines" heard as "wood binds" is slightly less sure
const MIN_TRUSTED_SIMILARITY = 0.34; // below this a pair keeps its place but not its time
const LRC_WINDOW_SEC = 2.5; // a heard word may pair with a line only this close to the line's time

// ---------------------------------------------------------------------------
// Parsing

const TIME_TAG = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
const META_TAG = /^\[(ar|ti|al|au|by|length|offset|re|ve|#)\s*:[^\]]*\]$/i;
const SECTION = /^[[(]\s*(verse|chorus|pre-?chorus|bridge|intro|outro|hook|refrain|instrumental|interlude|solo)[^\])]*[\])]$/i;

/**
 * Lines and words of a lyric text. Accepts plain text or LRC (`[mm:ss.xx] line`).
 * Blank lines, LRC metadata and section labels such as "[Chorus]" are dropped.
 */
export function parseLyricText(text: string): LyricLine[] {
  const lines: LyricLine[] = [];
  let offsetSec = 0;
  const offsetMatch = /\[offset\s*:\s*([+-]?\d+)\s*\]/i.exec(text);
  if (offsetMatch) offsetSec = Number(offsetMatch[1]) / 1000;
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed || META_TAG.test(trimmed)) continue;
    const times: number[] = [];
    const body = trimmed
      .replace(TIME_TAG, (_, minutes: string, seconds: string) => {
        times.push(Number(minutes) * 60 + Number(seconds.replace(":", ".")));
        return "";
      })
      // Word-level LRC (<mm:ss.xx>) is not used; drop the tags.
      .replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, "")
      .trim();
    if (!body || SECTION.test(body)) continue;
    const words = body.split(/\s+/).filter((word) => normalizeWord(word).length > 0);
    if (words.length === 0) continue;
    if (times.length === 0) {
      lines.push({ words });
      continue;
    }
    // "[00:12.00][01:30.00] Chorus line" repeats the line at each time.
    for (const time of times) {
      const at = time - offsetSec;
      lines.push(Number.isFinite(at) ? { words, timeSec: Math.max(0, at) } : { words });
    }
  }
  if (lines.some((line) => line.timeSec !== undefined)) {
    // Timed lines in time order; untimed ones stay after the line they followed.
    const order = lines.map((line, index) => ({ line, index, key: line.timeSec }));
    let last = 0;
    for (const entry of order) {
      if (entry.key === undefined) entry.key = last;
      else last = entry.key;
    }
    order.sort((a, b) => (a.key ?? 0) - (b.key ?? 0) || a.index - b.index);
    return order.map((entry) => entry.line);
  }
  return lines;
}

/** Lowercase letters and digits only: "Don't," -> "dont". */
export function normalizeWord(word: string): string {
  return word
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

// ---------------------------------------------------------------------------
// Similarity

/** A rough sound-alike key: common spellings of the same sound collapse. */
function soundKey(word: string): string {
  let key = word
    .replace(/ph/g, "f")
    .replace(/ck/g, "k")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/c/g, "k")
    .replace(/q/g, "k")
    .replace(/x/g, "ks")
    .replace(/z/g, "s")
    .replace(/gh/g, "")
    .replace(/^kn/, "n")
    .replace(/^wr/, "r")
    .replace(/^wh/, "w")
    .replace(/dg/g, "j")
    .replace(/(.)\1+/g, "$1");
  // Vowels blur in singing; keep the first letter, drop the rest of the vowels.
  key = key.charAt(0) + key.slice(1).replace(/[aeiouy]/g, "");
  return key;
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = new Array<number>(b.length + 1);
  let current = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) previous[j] = j;
  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length] ?? Math.max(a.length, b.length);
}

/** 0 (nothing alike) .. 1 (same word), by spelling and by sound. */
export function wordSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const spelled = 1 - editDistance(a, b) / Math.max(a.length, b.length);
  const ka = soundKey(a);
  const kb = soundKey(b);
  const sounded = ka && kb ? 1 - editDistance(ka, kb) / Math.max(ka.length, kb.length) : 0;
  return Math.max(spelled, 0.9 * sounded);
}

function pairScore(similarity: number): number {
  return 2 * similarity - 0.6;
}

// ---------------------------------------------------------------------------
// Alignment

type Step = "pair" | "skipRef" | "skipHeard" | "refSplit" | "heardSplit";

type Pairing = {
  /** For each written word: the heard word it pairs with, or -1. */
  heardIndex: number[];
  /** For each written word: how alike it is to its partner. */
  similarity: number[];
  /** For a written word that is the second half of a two-to-one pair: the share of the heard word before it. */
  splitShare: number[];
};

/**
 * Needleman-Wunsch alignment of written words to heard words, with one extra move
 * each way for a word split in two ("woodbines" / "wood binds").
 * `allowed(i, j)` can forbid pairing written word i with heard word j.
 */
function pairWords(
  ref: readonly string[],
  heard: readonly string[],
  allowed: (refIndex: number, heardIndex: number) => boolean,
): Pairing {
  const n = ref.length;
  const m = heard.length;
  const width = m + 1;
  const score = new Float64Array((n + 1) * width);
  const move = new Array<Step>((n + 1) * width);
  for (let i = 1; i <= n; i++) {
    score[i * width] = i * GAP;
    move[i * width] = "skipRef";
  }
  for (let j = 1; j <= m; j++) {
    score[j] = j * GAP;
    move[j] = "skipHeard";
  }
  const at = (i: number, j: number) => score[i * width + j] ?? -Infinity;
  for (let i = 1; i <= n; i++) {
    const r = ref[i - 1] ?? "";
    for (let j = 1; j <= m; j++) {
      const h = heard[j - 1] ?? "";
      let best = at(i - 1, j) + GAP;
      let step: Step = "skipRef";
      const skipHeard = at(i, j - 1) + GAP;
      if (skipHeard > best) {
        best = skipHeard;
        step = "skipHeard";
      }
      if (allowed(i - 1, j - 1)) {
        const pair = at(i - 1, j - 1) + pairScore(wordSimilarity(r, h));
        if (pair > best) {
          best = pair;
          step = "pair";
        }
        if (i >= 2) {
          const joined = (ref[i - 2] ?? "") + r;
          const split = at(i - 2, j - 1) + pairScore(wordSimilarity(joined, h)) + SPLIT_BONUS;
          if (split > best) {
            best = split;
            step = "refSplit";
          }
        }
        if (j >= 2) {
          const joined = (heard[j - 2] ?? "") + h;
          const split = at(i - 1, j - 2) + pairScore(wordSimilarity(r, joined)) + SPLIT_BONUS;
          if (split > best) {
            best = split;
            step = "heardSplit";
          }
        }
      }
      score[i * width + j] = best;
      move[i * width + j] = step;
    }
  }

  const heardIndex = new Array<number>(n).fill(-1);
  const similarity = new Array<number>(n).fill(0);
  const splitShare = new Array<number>(n).fill(0);
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const step = move[i * width + j];
    if (step === "pair") {
      heardIndex[i - 1] = j - 1;
      similarity[i - 1] = wordSimilarity(ref[i - 1] ?? "", heard[j - 1] ?? "");
      i -= 1;
      j -= 1;
    } else if (step === "refSplit") {
      const first = ref[i - 2] ?? "";
      const second = ref[i - 1] ?? "";
      const sim = wordSimilarity(first + second, heard[j - 1] ?? "");
      heardIndex[i - 2] = j - 1;
      heardIndex[i - 1] = j - 1;
      similarity[i - 2] = sim;
      similarity[i - 1] = sim;
      splitShare[i - 1] = first.length / Math.max(1, first.length + second.length);
      i -= 2;
      j -= 1;
    } else if (step === "heardSplit") {
      heardIndex[i - 1] = j - 2;
      similarity[i - 1] = wordSimilarity(ref[i - 1] ?? "", (heard[j - 2] ?? "") + (heard[j - 1] ?? ""));
      i -= 1;
      j -= 2;
    } else if (step === "skipRef" || (j === 0 && i > 0)) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return { heardIndex, similarity, splitShare };
}

/** Rough time a sung word takes, from its length. */
function naturalSec(word: string): number {
  return Math.max(0.2, Math.min(0.8, 0.16 + 0.055 * word.length));
}

/**
 * Give every written word a time.
 *
 * @param lines   the lyric text, from parseLyricText
 * @param heard   Whisper's words with times (any order)
 * @param durationSec song length, so nothing is placed after the end
 */
export function alignLyrics(lines: readonly LyricLine[], heard: readonly HeardWord[], durationSec: number): WordLyric[] {
  type Ref = { text: string; key: string; line: number; lineStart: boolean };
  const refs: Ref[] = [];
  lines.forEach((line, lineIndex) => {
    line.words.forEach((word, index) => {
      refs.push({ text: word, key: normalizeWord(word), line: lineIndex, lineStart: index === 0 });
    });
  });
  if (refs.length === 0) return [];
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : Infinity;

  const sorted = heard
    .filter((word) => Number.isFinite(word.timeSec) && normalizeWord(word.word).length > 0)
    .slice()
    .sort((a, b) => a.timeSec - b.timeSec);
  const heardKeys = sorted.map((word) => normalizeWord(word.word));
  const refKeys = refs.map((ref) => ref.key);
  const lineTimes = lines.map((line) => line.timeSec);
  const hasLineTimes = lineTimes.some((time) => time !== undefined);

  // Pass 1: free pairing. With LRC times, it tells how far the LRC file is shifted
  // from this recording (another release, a longer intro).
  let pairing = pairWords(refKeys, heardKeys, () => true);
  let lrcShift = 0;
  if (hasLineTimes) {
    const shifts: number[] = [];
    refs.forEach((ref, index) => {
      const time = lineTimes[ref.line];
      const partner = pairing.heardIndex[index] ?? -1;
      if (!ref.lineStart || time === undefined || partner < 0 || (pairing.similarity[index] ?? 0) < 0.8) return;
      shifts.push((sorted[partner]?.timeSec ?? 0) - time);
    });
    if (shifts.length >= 3) {
      shifts.sort((a, b) => a - b);
      lrcShift = shifts[Math.floor(shifts.length / 2)] ?? 0;
    }
    // Pass 2: a word may only pair with something heard near its line.
    const windows = lineWindows(lineTimes, lrcShift);
    pairing = pairWords(refKeys, heardKeys, (refIndex, heardIndex) => {
      const window = windows[refs[refIndex]?.line ?? 0];
      const time = sorted[heardIndex]?.timeSec ?? 0;
      return !window || (time >= window[0] && time <= window[1]);
    });
  }

  // Times from paired words.
  const start = new Array<number | undefined>(refs.length).fill(undefined);
  const end = new Array<number | undefined>(refs.length).fill(undefined);
  refs.forEach((_, index) => {
    const partner = pairing.heardIndex[index] ?? -1;
    if (partner < 0 || (pairing.similarity[index] ?? 0) < MIN_TRUSTED_SIMILARITY) return;
    const word = sorted[partner];
    if (!word) return;
    const wordEnd = word.endSec !== undefined && word.endSec > word.timeSec ? word.endSec : undefined;
    const share = pairing.splitShare[index] ?? 0;
    if (share > 0) {
      const span = (wordEnd ?? word.timeSec + naturalSec(refs[index]?.text ?? "")) - word.timeSec;
      start[index] = word.timeSec + span * share;
      end[index] = wordEnd;
      const previous = index - 1;
      if (end[previous] === wordEnd) end[previous] = start[index];
      return;
    }
    start[index] = word.timeSec;
    end[index] = wordEnd;
  });

  // LRC line starts anchor the first word of lines that were not heard.
  if (hasLineTimes) {
    refs.forEach((ref, index) => {
      const time = lineTimes[ref.line];
      if (!ref.lineStart || time === undefined || start[index] !== undefined) return;
      start[index] = Math.max(0, time + lrcShift);
    });
  }

  keepIncreasing(start, end);
  fillGaps(refs, start, end, duration);

  return refs.map((ref, index) => {
    const timeSec = round(start[index] ?? 0);
    const next = start[index + 1];
    let endSec = end[index] ?? timeSec + naturalSec(ref.text);
    if (next !== undefined) endSec = Math.min(endSec, next);
    endSec = Math.min(endSec, duration);
    const lyric: WordLyric = { timeSec, word: ref.text };
    if (endSec > timeSec) lyric.endSec = round(endSec);
    if (ref.lineStart) lyric.lineStart = true;
    return lyric;
  });
}

function lineWindows(lineTimes: readonly (number | undefined)[], shift: number): ([number, number] | null)[] {
  return lineTimes.map((time, index) => {
    if (time === undefined) return null;
    let next: number | undefined;
    for (let k = index + 1; k < lineTimes.length; k++) {
      const candidate = lineTimes[k];
      if (candidate !== undefined && candidate > time) {
        next = candidate;
        break;
      }
    }
    return [time + shift - LRC_WINDOW_SEC, (next ?? Infinity) + shift + LRC_WINDOW_SEC];
  });
}

/** Drop any anchor that would make time run backwards (keeps the longest increasing set). */
function keepIncreasing(start: (number | undefined)[], end: (number | undefined)[]): void {
  const indices: number[] = [];
  start.forEach((time, index) => {
    if (time !== undefined) indices.push(index);
  });
  if (indices.length < 2) return;
  // Longest strictly increasing subsequence of anchor times (patience sorting).
  const tails: number[] = [];
  const previous = new Array<number>(indices.length).fill(-1);
  const tailAt: number[] = [];
  indices.forEach((refIndex, k) => {
    const time = start[refIndex] ?? 0;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((tails[mid] ?? 0) < time - 1e-3) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = time;
    tailAt[lo] = k;
    previous[k] = lo > 0 ? (tailAt[lo - 1] ?? -1) : -1;
  });
  const keep = new Set<number>();
  for (let k = tailAt[tails.length - 1] ?? -1; k >= 0; k = previous[k] ?? -1) keep.add(indices[k] ?? -1);
  for (const refIndex of indices) {
    if (!keep.has(refIndex)) {
      start[refIndex] = undefined;
      end[refIndex] = undefined;
    }
  }
}

/** Place every word without a time between its timed neighbours. */
function fillGaps(
  refs: readonly { text: string; line: number }[],
  start: (number | undefined)[],
  end: (number | undefined)[],
  duration: number,
): void {
  const n = refs.length;
  const natural = refs.map((ref) => naturalSec(ref.text));
  const anchors: number[] = [];
  start.forEach((time, index) => {
    if (time !== undefined) anchors.push(index);
  });

  if (anchors.length === 0) {
    // Nothing heard and no LRC: spread over the song at a singing pace.
    const total = natural.reduce((a, b) => a + b, 0);
    const span = Number.isFinite(duration) ? duration : total;
    const scale = Math.min(1, span / Math.max(total, 1e-6));
    let time = Number.isFinite(duration) ? Math.max(0, (duration - total * scale) / 2) : 0;
    for (let i = 0; i < n; i++) {
      start[i] = time;
      time += (natural[i] ?? 0.3) * scale;
    }
    return;
  }

  const first = anchors[0] ?? 0;
  const last = anchors[anchors.length - 1] ?? 0;

  // Before the first timed word: sung at a natural pace up to it.
  if (first > 0) {
    let time = start[first] ?? 0;
    const need = natural.slice(0, first).reduce((a, b) => a + b, 0);
    const scale = need > time ? time / need : 1;
    for (let i = first - 1; i >= 0; i--) {
      time -= (natural[i] ?? 0.3) * scale;
      start[i] = Math.max(0, time);
    }
  }

  // After the last timed word: at a natural pace, squeezed if the song ends first.
  if (last < n - 1) {
    let time = end[last] ?? (start[last] ?? 0) + (natural[last] ?? 0.3);
    const limit = Number.isFinite(duration) ? duration : Infinity;
    const need = natural.slice(last + 1).reduce((a, b) => a + b, 0);
    const room = limit - time;
    const scale = need > room && room > 0 ? room / need : 1;
    for (let i = last + 1; i < n; i++) {
      start[i] = Math.min(time, limit);
      time += (natural[i] ?? 0.3) * scale;
    }
  }

  // Between two timed words.
  for (let k = 0; k + 1 < anchors.length; k++) {
    const a = anchors[k] ?? 0;
    const b = anchors[k + 1] ?? 0;
    if (b - a < 2) continue;
    const startA = start[a] ?? 0;
    const from = Math.min(Math.max(startA + 0.1, end[a] ?? startA + (natural[a] ?? 0.3)), start[b] ?? startA);
    const to = start[b] ?? from;
    const run: number[] = [];
    for (let i = a + 1; i < b; i++) run.push(i);
    const need = run.reduce((sum, i) => sum + (natural[i] ?? 0.3), 0);
    const room = to - from;
    const sameLine = refs[a]?.line === refs[b]?.line;
    if (need >= room || sameLine) {
      // Not enough room, or all on one line: share the gap by word length.
      spread(run, natural, start, from, to);
      continue;
    }
    // Words on the line of the earlier anchor follow it; words on the line of the
    // later anchor lead into it; whole lines in between share what is left.
    const lineA = refs[a]?.line;
    const lineB = refs[b]?.line;
    const tailOfA = run.filter((i) => refs[i]?.line === lineA);
    const headOfB = run.filter((i) => refs[i]?.line === lineB);
    const middle = run.filter((i) => refs[i]?.line !== lineA && refs[i]?.line !== lineB);
    // When the rest of a line is all that sits before the next timed line (typical
    // with LRC line times), sing it a little slower to fill the gap, keeping a breath.
    let pace = 1;
    if (headOfB.length === 0 && middle.length === 0 && tailOfA.length > 0) {
      const tailNeed = tailOfA.reduce((sum, i) => sum + (natural[i] ?? 0.3), 0);
      pace = Math.max(1, Math.min(1.5, (room - 0.5) / tailNeed));
    }
    let time = from;
    for (const i of tailOfA) {
      start[i] = time;
      time += (natural[i] ?? 0.3) * pace;
    }
    let back = to;
    for (let x = headOfB.length - 1; x >= 0; x--) {
      const i = headOfB[x] ?? 0;
      back -= natural[i] ?? 0.3;
      start[i] = back;
    }
    if (middle.length > 0) {
      const middleNeed = middle.reduce((sum, i) => sum + (natural[i] ?? 0.3), 0);
      const middleRoom = back - time;
      // Unheard whole lines sit at a natural pace, centred in the gap.
      const pad = Math.max(0, (middleRoom - middleNeed) / 2);
      if (middleNeed >= middleRoom) spread(middle, natural, start, time, back);
      else {
        let t = time + pad;
        for (const i of middle) {
          start[i] = t;
          t += natural[i] ?? 0.3;
        }
      }
    }
  }
}

function spread(run: number[], natural: number[], start: (number | undefined)[], from: number, to: number): void {
  const total = run.reduce((sum, i) => sum + (natural[i] ?? 0.3), 0);
  let used = 0;
  for (const i of run) {
    start[i] = from + ((to - from) * used) / Math.max(total, 1e-6);
    used += natural[i] ?? 0.3;
  }
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Automatic lyrics (no text supplied)

/**
 * Line breaks for Whisper's words: a new line after a breath (a pause) or once a
 * line gets long, so the view shows phrases instead of fixed-size chunks.
 */
export function withLineBreaks(words: readonly WordLyric[]): WordLyric[] {
  const out: WordLyric[] = [];
  let lineLength = 0;
  words.forEach((word, index) => {
    const previous = words[index - 1];
    const previousEnd = previous ? (previous.endSec ?? previous.timeSec + 0.3) : -Infinity;
    const pause = word.timeSec - previousEnd;
    const breakHere = index === 0 || pause > 0.65 || lineLength >= 9 || (lineLength >= 5 && pause > 0.35);
    if (breakHere) lineLength = 0;
    lineLength += 1;
    const next: WordLyric = { ...word };
    if (breakHere) next.lineStart = true;
    else delete next.lineStart;
    out.push(next);
  });
  return out;
}

/** The written form of a lyric list, one line per text line (for editing). */
export function lyricsToText(words: readonly WordLyric[]): string {
  const lines: string[] = [];
  let current: string[] = [];
  for (const word of words) {
    if (word.lineStart && current.length > 0) {
      lines.push(current.join(" "));
      current = [];
    }
    current.push(word.word);
  }
  if (current.length > 0) lines.push(current.join(" "));
  return lines.join("\n");
}
