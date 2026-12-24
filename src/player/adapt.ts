import type { ChordBeat, LyricWord } from "../../web/src/types";

export type TimedWord = { timeSec: number; word: string; endSec?: number; lineStart?: boolean };
export type ChordChange = { beat: number; name: string; timeSec?: number };

/** Map shell words onto the lyric view, which centers the active word. */
export function lyricWords(lyrics: readonly TimedWord[]): LyricWord[] {
  const ordered = lyrics
    .filter((lyric) => Number.isFinite(lyric.timeSec))
    .map((lyric, index) => ({ ...lyric, index }))
    .sort((a, b) => a.timeSec - b.timeSec || a.index - b.index);

  return ordered.map((lyric, index) => {
    const next = ordered[index + 1];
    // A word stays lit until the next one starts, unless a long gap follows
    // (an instrumental break): then it goes out shortly after it was sung.
    const sung = lyric.endSec !== undefined && lyric.endSec > lyric.timeSec ? lyric.endSec : lyric.timeSec + 0.5;
    let end = next ? next.timeSec : sung + 1;
    if (next && next.timeSec - lyric.timeSec > 4) end = Math.min(end, Math.max(sung, lyric.timeSec + 0.6) + 1.2);
    const word: LyricWord = { text: lyric.word, start: lyric.timeSec, end: Math.max(end, lyric.timeSec) };
    if (lyric.lineStart) word.lineStart = true;
    return word;
  });
}

/**
 * One cell per beat in 4/4. The chord name is stored only on the beat where it changes.
 */
export function chordBeats(
  changes: readonly ChordChange[],
  durationSec: number,
  bpm: number,
  beatTimes?: readonly number[],
): ChordBeat[] {
  const tracked = (beatTimes ?? []).filter((time) => Number.isFinite(time));
  if (tracked.length >= 2) return trackedChordBeats(changes, durationSec, tracked);
  const tempo = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const beatDur = 60 / tempo;
  const origin = gridOrigin(changes, beatDur);
  const durationBeats = durationSec > origin ? Math.ceil((durationSec - origin) / beatDur) : 0;
  const names = new Map<number, string>();
  let lastChange = 0;
  const sorted = changes
    .filter((change) => Number.isFinite(change.beat))
    .slice()
    .sort((a, b) => a.beat - b.beat);
  for (const change of sorted) {
    const beat = Math.round(change.beat);
    if (beat < 0) continue;
    names.set(beat, change.name);
    if (beat + 1 > lastChange) lastChange = beat + 1;
  }
  const count = Math.ceil(Math.max(4, durationBeats, lastChange) / 4) * 4;
  const beats: ChordBeat[] = [];
  for (let index = 0; index < count; index++) {
    beats.push({
      bar: Math.floor(index / 4),
      beat: index % 4,
      chord: names.get(index) ?? null,
      time: origin + index * beatDur,
    });
  }
  return beats;
}

/**
 * Cells at the beat times the detector tracked, so the highlight follows the
 * recording when its tempo drifts. Index k is beat k, as in ChordChange.beat.
 */
function trackedChordBeats(changes: readonly ChordChange[], durationSec: number, times: readonly number[]): ChordBeat[] {
  const names = new Map<number, string>();
  let lastChange = 0;
  for (const change of changes) {
    if (!Number.isFinite(change.beat)) continue;
    const beat = Math.round(change.beat);
    if (beat < 0) continue;
    names.set(beat, change.name);
    lastChange = Math.max(lastChange, beat + 1);
  }
  const last = times[times.length - 1] ?? 0;
  const before = times[times.length - 2] ?? last - 0.5;
  const step = last - before > 0 ? last - before : 0.5;
  let count = Math.max(times.length, lastChange);
  while (durationSec > 0 && last + (count - times.length + 1) * step < durationSec - step / 2 && count < times.length + 64) count++;
  count = Math.ceil(Math.max(4, count) / 4) * 4;
  const beats: ChordBeat[] = [];
  for (let index = 0; index < count; index++) {
    beats.push({
      bar: Math.floor(index / 4),
      beat: index % 4,
      chord: names.get(index) ?? null,
      time: times[index] ?? last + (index - times.length + 1) * step,
    });
  }
  return beats;
}

function gridOrigin(changes: readonly ChordChange[], beatDur: number): number {
  for (const change of changes) {
    if (typeof change.timeSec !== "number" || !Number.isFinite(change.timeSec)) continue;
    const origin = change.timeSec - change.beat * beatDur;
    if (Number.isFinite(origin)) return origin;
  }
  return 0;
}
