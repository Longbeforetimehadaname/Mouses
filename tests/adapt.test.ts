import assert from "node:assert/strict";
import { test } from "node:test";
import { chordBeats, lyricWords } from "../src/player/adapt.ts";

test("chord cells sit on the tracked beat times, not on a constant-tempo grid", () => {
  // A song that speeds up: beats get closer together.
  const times = [0.5, 1.0, 1.49, 1.97, 2.44, 2.9, 3.35, 3.79];
  const beats = chordBeats([{ beat: 0, name: "C" }, { beat: 4, name: "Am" }], 4.2, 120, times);
  assert.deepEqual(beats.slice(0, 8).map((b) => b.time), times);
  assert.equal(beats[4]?.chord, "Am");
  assert.equal(beats.length % 4, 0);
});

test("older songs without beat times keep the constant-tempo grid", () => {
  const beats = chordBeats([{ beat: 0, name: "C", timeSec: 1 }], 10, 120);
  assert.equal(beats[0]?.time, 1);
  assert.equal(beats[2]?.time, 2);
});

test("a word goes dark during a long instrumental gap and keeps its line flag", () => {
  const words = lyricWords([
    { word: "hello", timeSec: 1, endSec: 1.4, lineStart: true },
    { word: "again", timeSec: 20 },
  ]);
  assert.ok((words[0]?.end ?? 99) < 4);
  assert.equal(words[0]?.lineStart, true);
});
