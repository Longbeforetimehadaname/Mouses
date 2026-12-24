import assert from "node:assert/strict";
import { test } from "node:test";
import { alignLyrics, parseLyricText, withLineBreaks, type HeardWord } from "../src/lyrics/align.ts";

// Written for these tests; not from any real song.
const LYRIC = `Morning light across the harbour wall
Gulls are calling out my name
I keep a lantern for the ones who fall
And every tide comes back the same

Hold on, hold on, the river knows the way
Hold on, hold on, we'll make it through today
Woodbines creep along the garden gate
Little lamb so mild, you never have to wait

Paper boats are drifting out to sea
Counting every wave that carried me
Don't you worry, darling, don't you cry
We'll be singing when the sun is high`;

function rng(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** True times for every written word: a natural pace, breaths between lines, a solo. */
function truthTimes(lines: string[][], random: () => number): { time: number; end: number }[] {
  const out: { time: number; end: number }[] = [];
  let time = 12;
  lines.forEach((line, lineIndex) => {
    if (lineIndex === 8) time += 14; // instrumental break before the last verse
    for (const word of line) {
      const length = 0.18 + 0.05 * word.length + random() * 0.25;
      out.push({ time, end: time + length * 0.85 });
      time += length;
    }
    time += 0.6 + random() * 1.2;
  });
  return out;
}

const NONSENSE = ["uh", "yeah", "the", "oh", "and", "baby"];
const MISHEAR: Record<string, string> = {
  woodbines: "wood binds", creep: "green", lamb: "lens", harbour: "harbor", gulls: "goals",
  lantern: "lanterns", tide: "time", darling: "darlin", drifting: "drifted", knows: "nose",
};

/** Whisper-like output: misheard, dropped, invented words and timing noise. */
function corrupt(words: string[], truth: { time: number; end: number }[], random: () => number): HeardWord[] {
  const heard: HeardWord[] = [];
  words.forEach((word, index) => {
    const t = truth[index];
    if (!t) return;
    const jitter = () => (random() - 0.5) * 0.16;
    const roll = random();
    if (roll < 0.1) return; // dropped
    const clean = word.toLowerCase().replace(/[^a-z']/g, "");
    let text = word;
    if (MISHEAR[clean] && random() < 0.8) text = MISHEAR[clean] ?? word;
    else if (roll > 0.88) text = NONSENSE[Math.floor(random() * NONSENSE.length)] ?? "uh"; // substituted
    const parts = text.split(" ");
    parts.forEach((part, k) => {
      const share = (t.end - t.time) / parts.length;
      heard.push({ word: part, timeSec: t.time + k * share + jitter(), endSec: t.time + (k + 1) * share });
    });
    if (random() < 0.05) heard.push({ word: "oh", timeSec: t.end + 0.05, endSec: t.end + 0.25 }); // inserted
  });
  // A hallucinated phrase during the solo.
  const solo = truth[60];
  if (solo) {
    heard.push({ word: "thank", timeSec: solo.time - 6, endSec: solo.time - 5.8 });
    heard.push({ word: "you", timeSec: solo.time - 5.7, endSec: solo.time - 5.5 });
  }
  return heard;
}

function stats(errors: number[]): { median: number; p95: number; max: number; within300: number } {
  const sorted = [...errors].sort((a, b) => a - b);
  return {
    median: sorted[Math.floor(sorted.length / 2)] ?? 0,
    p95: sorted[Math.floor(sorted.length * 0.95)] ?? 0,
    max: sorted[sorted.length - 1] ?? 0,
    within300: sorted.filter((e) => e <= 0.3).length / sorted.length,
  };
}

function check(name: string, seed: number): void {
  const lines = parseLyricText(LYRIC);
  const words = lines.flatMap((line) => line.words);
  const random = rng(seed);
  const truth = truthTimes(lines.map((line) => line.words), random);
  const heard = corrupt(words, truth, random);
  const aligned = alignLyrics(lines, heard, 200);

  assert.equal(aligned.length, words.length, "every written word is kept");
  assert.deepEqual(aligned.map((w) => w.word), words, "words are the written words, in order");
  for (let i = 1; i < aligned.length; i++) {
    assert.ok(aligned[i]!.timeSec > aligned[i - 1]!.timeSec, `time increases at word ${i}`);
  }
  assert.equal(aligned.filter((w) => w.lineStart).length, lines.length, "one line start per written line");
  const errors = aligned.map((w, i) => Math.abs(w.timeSec - truth[i]!.time));
  const s = stats(errors);
  console.log(
    `${name}: ${heard.length} heard words for ${words.length} written; error median ${(s.median * 1000).toFixed(0)} ms, ` +
      `95th percentile ${(s.p95 * 1000).toFixed(0)} ms, max ${(s.max * 1000).toFixed(0)} ms, ` +
      `${(s.within300 * 100).toFixed(0)}% within 0.3 s`,
  );
  assert.ok(s.median <= 0.1, `median ${s.median}`);
  assert.ok(s.p95 <= 0.5, `95th percentile ${s.p95}`);
  assert.ok(s.max <= 1.5, `max ${s.max}`);
  assert.ok(s.within300 >= 0.9, `within 0.3 s ${s.within300}`);
}

test("aligns written lyrics to a corrupted Whisper transcript (seed 1)", () => check("align seed 1", 1));
test("aligns written lyrics to a corrupted Whisper transcript (seed 2)", () => check("align seed 2", 2));
test("aligns written lyrics to a corrupted Whisper transcript (seed 3)", () => check("align seed 3", 3));

test("LRC line times place lines Whisper missed entirely, even when the LRC is shifted", () => {
  const plain = parseLyricText(LYRIC);
  const random = rng(9);
  const truth = truthTimes(plain.map((line) => line.words), random);
  // LRC from another release: everything 1.5 s later than this recording.
  let index = 0;
  const lrc = plain
    .map((line) => {
      const time = truth[index]!.time + 1.5;
      index += line.words.length;
      const minutes = Math.floor(time / 60);
      const seconds = (time - minutes * 60).toFixed(2).padStart(5, "0");
      return `[${String(minutes).padStart(2, "0")}:${seconds}] ${line.words.join(" ")}`;
    })
    .join("\n");
  const lines = parseLyricText(`[ar: Nobody]\n[Chorus]\n${lrc}`);
  assert.equal(lines.length, plain.length);
  assert.ok(lines.every((line) => line.timeSec !== undefined));
  const words = lines.flatMap((line) => line.words);
  // Whisper heard only the first half of the song.
  const half = Math.floor(words.length / 2);
  const heard = corrupt(words.slice(0, half), truth.slice(0, half), random);
  const aligned = alignLyrics(lines, heard, 200);
  const errors = aligned.map((w, i) => Math.abs(w.timeSec - truth[i]!.time));
  const firstHalf = stats(errors.slice(0, half));
  const secondHalf = stats(errors.slice(half));
  console.log(
    `LRC shifted 1.5 s, second half unheard: heard half median ${(firstHalf.median * 1000).toFixed(0)} ms; ` +
      `unheard half median ${(secondHalf.median * 1000).toFixed(0)} ms, max ${(secondHalf.max * 1000).toFixed(0)} ms`,
  );
  for (let i = 1; i < aligned.length; i++) assert.ok(aligned[i]!.timeSec > aligned[i - 1]!.timeSec);
  assert.ok(firstHalf.median <= 0.1);
  // Line starts land on the shifted LRC time; words inside a line are paced.
  assert.ok(secondHalf.median <= 0.3, `unheard median ${secondHalf.median}`);
  assert.ok(secondHalf.max <= 1.5, `unheard max ${secondHalf.max}`);
});

test("nothing heard and no timestamps still gives increasing times inside the song", () => {
  const lines = parseLyricText("one two three\nfour five six");
  const aligned = alignLyrics(lines, [], 60);
  assert.equal(aligned.length, 6);
  for (let i = 1; i < aligned.length; i++) assert.ok(aligned[i]!.timeSec > aligned[i - 1]!.timeSec);
  assert.ok(aligned.every((w) => w.timeSec >= 0 && w.timeSec <= 60));
});

test("automatic lyrics get line breaks at pauses", () => {
  const words = withLineBreaks([
    { word: "a", timeSec: 0, endSec: 0.3 },
    { word: "b", timeSec: 0.35, endSec: 0.6 },
    { word: "c", timeSec: 2, endSec: 2.3 },
  ]);
  assert.deepEqual(words.map((w) => Boolean(w.lineStart)), [true, false, true]);
});
