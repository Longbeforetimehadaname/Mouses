import assert from "node:assert/strict";
import { test } from "node:test";
import { detectChords } from "../web/src/pipeline/chords.ts";
import { renderSong, type SongSpec } from "./synth.ts";

interface Score {
  chordAccuracy: number;
  rootQualityAccuracy: number;
  beatsFound: number;
  beatsTrue: number;
  endErrorMs: number;
  maxEndErrorMs: number;
  medianErrorMs: number;
  downbeatAccuracy: number;
  bpm: number;
}

function evaluate(spec: SongSpec): Score {
  const song = renderSong(spec);
  const found = detectChords(song.mix, song.mix, song.sampleRate, song.bass, song.bass, song.harmony, song.harmony);

  // Labels per detected beat, forward-filled (a name is only written where it changes).
  const labels: (string | null)[] = [];
  let current: string | null = null;
  for (const beat of found.beats) {
    if (beat.chord) current = beat.chord;
    labels.push(current);
  }
  const labelAt = (time: number): string | null => {
    let label: string | null = null;
    for (let i = 0; i < found.beatTimes.length; i++) {
      if ((found.beatTimes[i] ?? Infinity) <= time) label = labels[i] ?? null;
      else break;
    }
    return label;
  };

  // Chord accuracy is measured on every true beat, in the middle of the beat.
  let correct = 0;
  let rootQuality = 0;
  let total = 0;
  for (let k = 0; k + 1 < song.beatTimes.length; k++) {
    const mid = ((song.beatTimes[k] ?? 0) + (song.beatTimes[k + 1] ?? 0)) / 2;
    const truth = song.beatChords[k] ?? "";
    const guess = labelAt(mid) ?? "";
    total += 1;
    if (guess === truth) correct += 1;
    if (guess.replace(/7$/, "") === truth.replace(/7$/, "")) rootQuality += 1;
  }

  // Beat placement: distance from each true beat to the nearest tracked beat.
  const nearestIndex = (time: number): number => {
    let best = 0;
    for (let k = 1; k < song.beatTimes.length; k++) {
      if (Math.abs((song.beatTimes[k] ?? 0) - time) < Math.abs((song.beatTimes[best] ?? 0) - time)) best = k;
    }
    return best;
  };
  const nearest = (time: number): number => {
    let best = Infinity;
    for (const t of found.beatTimes) best = Math.min(best, Math.abs(t - time));
    return best;
  };
  const errors = song.beatTimes.map(nearest).sort((a, b) => a - b);
  const lastTen = song.beatTimes.filter((t) => t > spec.durationSec - 10).map(nearest);

  // Beat 1 of every printed bar should be a true downbeat (every 4th true beat).
  let bars = 0;
  let downbeats = 0;
  for (const beat of found.beats) {
    if (beat.beat !== 0 || beat.time < (song.beatTimes[0] ?? 0) - 0.1) continue;
    bars += 1;
    if (nearestIndex(beat.time) % 4 === 0) downbeats += 1;
  }

  return {
    chordAccuracy: correct / total,
    rootQualityAccuracy: rootQuality / total,
    beatsFound: found.beatTimes.length,
    beatsTrue: song.beatTimes.length,
    endErrorMs: (1000 * lastTen.reduce((a, b) => a + b, 0)) / Math.max(1, lastTen.length),
    maxEndErrorMs: 1000 * Math.max(...lastTen),
    medianErrorMs: 1000 * (errors[Math.floor(errors.length / 2)] ?? 0),
    downbeatAccuracy: downbeats / Math.max(1, bars),
    bpm: found.bpm,
  };
}

function report(name: string, score: Score): void {
  console.log(
    `${name}: chords ${(score.chordAccuracy * 100).toFixed(1)}% exact, ` +
      `${(score.rootQualityAccuracy * 100).toFixed(1)}% root+major/minor; ` +
      `beats ${score.beatsFound}/${score.beatsTrue}, median error ${score.medianErrorMs.toFixed(1)} ms, ` +
      `last 10 s mean ${score.endErrorMs.toFixed(1)} ms / max ${score.maxEndErrorMs.toFixed(1)} ms; ` +
      `bars starting on beat 1 ${(score.downbeatAccuracy * 100).toFixed(0)}%; bpm ${score.bpm.toFixed(2)}`,
  );
}

function assertGood(score: Score, exact: boolean): void {
  assert.ok(score.rootQualityAccuracy >= 0.9, `root+quality accuracy ${score.rootQualityAccuracy}`);
  if (exact) assert.ok(score.chordAccuracy >= 0.9, `exact chord accuracy ${score.chordAccuracy}`);
  assert.ok(score.endErrorMs <= 50, `beats in the last 10 s are ${score.endErrorMs} ms off on average`);
  assert.ok(score.maxEndErrorMs <= 60, `a beat in the last 10 s is ${score.maxEndErrorMs} ms off`);
  // No double or half tempo.
  assert.ok(Math.abs(score.beatsFound - score.beatsTrue) <= 8, `beat count ${score.beatsFound} vs ${score.beatsTrue}`);
  assert.ok(score.downbeatAccuracy >= 0.9, `bars starting on beat 1: ${score.downbeatAccuracy}`);
}

// C to Am is the relative-minor change the old detector kept missing.
const POP: [string, number][] = [
  ["C", 4], ["Am", 4], ["F", 4], ["G", 4],
  ["C", 4], ["Am", 4], ["Dm", 4], ["G7", 4],
  ["Em", 4], ["Am", 4], ["F", 2], ["G", 2], ["C", 4],
];

test("3-minute song drifting 118 to 122 BPM with click, bass and melody", () => {
  const score = evaluate({ durationSec: 180, bpmStart: 118, bpmEnd: 122, progression: POP, click: true, melody: true, seed: 3 });
  report("pop 118->122 click", score);
  assertGood(score, true);
});

test("same song played loosely: drums, +-15 ms timing, band 30 cents sharp", () => {
  const score = evaluate({
    durationSec: 180, bpmStart: 118, bpmEnd: 122, progression: POP, melody: true, drums: true,
    humanizeSec: 0.015, detuneCents: 30, seed: 21,
  });
  report("pop loose", score);
  assertGood(score, true);
});

test("minor key slowing 96 to 92 BPM, eighth-note hi-hats, no click, 40 cents flat", () => {
  const progression: [string, number][] = [
    ["Am", 4], ["F", 4], ["C", 4], ["E7", 4],
    ["Am", 4], ["Dm", 4], ["E", 4], ["Am", 4],
  ];
  const score = evaluate({
    durationSec: 180, bpmStart: 96, bpmEnd: 92, progression, melody: true, drums: true,
    humanizeSec: 0.02, detuneCents: -40, seed: 11,
  });
  report("minor 96->92 drums flat", score);
  assertGood(score, true);
});

test("sharp keys and two-beat changes, 140 to 144 BPM, 3 s quiet intro", () => {
  const progression: [string, number][] = [
    ["E", 4], ["B", 4], ["C#m", 4], ["A", 4],
    ["E", 2], ["B", 2], ["F#m", 2], ["A", 2], ["E", 4], ["B7", 4],
  ];
  const score = evaluate({
    durationSec: 120, bpmStart: 140, bpmEnd: 144, progression, click: true, melody: true, introSec: 3, seed: 5,
  });
  report("sharp 140->144", score);
  assertGood(score, true);
});

test("silence and very short input do not invent chords", () => {
  const silence = new Float32Array(44100 * 5);
  const quiet = detectChords(silence, silence, 44100);
  assert.equal(quiet.beats.filter((beat) => beat.chord).length, 0);
  const short = detectChords(new Float32Array(2000), new Float32Array(2000), 44100);
  assert.equal(short.beats.length, short.beatTimes.length);
});
