// Synthetic songs for the chord tests: strummed chords built from harmonic-rich
// tones, a bass line, an optional click track and an optional melody that wanders
// over non-chord notes. The tempo drifts linearly, like a band without a click.

const NOTE_INDEX: Record<string, number> = {
  C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11,
};

export interface SongSpec {
  sampleRate?: number;
  durationSec: number;
  bpmStart: number;
  bpmEnd: number;
  /** Chord name and length in beats, repeated until the song ends. */
  progression: [string, number][];
  click?: boolean;
  melody?: boolean;
  /** Seconds of near-silence before the band starts. */
  introSec?: number;
  /** Kick on 1 and 3, snare on 2 and 4, hi-hat on eighth notes (all in the mix only). */
  drums?: boolean;
  /** Random timing error per strum, in seconds (a human player). */
  humanizeSec?: number;
  /** Whole band tuned off A=440 by this many cents. */
  detuneCents?: number;
  seed?: number;
}

export interface SynthSong {
  sampleRate: number;
  mix: Float32Array;
  harmony: Float32Array;
  bass: Float32Array;
  beatTimes: number[];
  /** Chord sounding on each true beat. */
  beatChords: string[];
}

export function parseChord(name: string): { root: number; intervals: number[] } {
  const match = /^([A-G][#b]?)(m|7)?$/.exec(name);
  if (!match) throw new Error(`Bad chord ${name}`);
  const root = NOTE_INDEX[match[1] ?? "C"] ?? 0;
  const intervals = match[2] === "m" ? [0, 3, 7] : match[2] === "7" ? [0, 4, 7, 10] : [0, 4, 7];
  return { root, intervals };
}

function rng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 1_000_000) / 1_000_000;
  };
}

const TABLE_SIZE = 4096;
function wavetable(harmonics: number, rolloff: number): Float32Array {
  const table = new Float32Array(TABLE_SIZE + 1);
  for (let i = 0; i <= TABLE_SIZE; i++) {
    let value = 0;
    for (let h = 1; h <= harmonics; h++) value += Math.sin((2 * Math.PI * h * i) / TABLE_SIZE) / Math.pow(h, rolloff);
    table[i] = value;
  }
  return table;
}

let tuningCents = 0;
function midiFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69 + tuningCents / 100) / 12);
}

function addNoiseBurst(
  out: Float32Array,
  sampleRate: number,
  random: () => number,
  start: number,
  gain: number,
  decay: number,
  lowpass: number,
): void {
  const a = Math.max(0, Math.floor(start * sampleRate));
  const b = Math.min(out.length, a + Math.floor(decay * 6 * sampleRate));
  let low = 0;
  for (let i = a; i < b; i++) {
    const env = Math.exp(-(i - a) / sampleRate / decay);
    low += lowpass * ((random() - 0.5) - low);
    out[i] = (out[i] ?? 0) + low * env * gain;
  }
}

/** Add a tone that starts at `start` with a pluck envelope until `end`. */
function addTone(
  out: Float32Array,
  sampleRate: number,
  table: Float32Array,
  freq: number,
  start: number,
  end: number,
  gain: number,
  decay: number,
  sustain: number,
): void {
  const a = Math.max(0, Math.floor(start * sampleRate));
  const b = Math.min(out.length, Math.floor(end * sampleRate));
  const step = (freq * TABLE_SIZE) / sampleRate;
  let phase = 0;
  const attack = Math.floor(0.004 * sampleRate);
  for (let i = a; i < b; i++) {
    const t = (i - a) / sampleRate;
    let env = sustain + (1 - sustain) * Math.exp(-t / decay);
    if (i - a < attack) env *= (i - a) / attack;
    const release = b - i;
    if (release < 200) env *= release / 200;
    const index = Math.floor(phase);
    const frac = phase - index;
    const sample = (table[index] ?? 0) * (1 - frac) + (table[index + 1] ?? 0) * frac;
    out[i] = (out[i] ?? 0) + sample * env * gain;
    phase += step;
    if (phase >= TABLE_SIZE) phase -= TABLE_SIZE;
  }
}

export function renderSong(spec: SongSpec): SynthSong {
  const sampleRate = spec.sampleRate ?? 44100;
  const length = Math.floor(spec.durationSec * sampleRate);
  const harmony = new Float32Array(length);
  const bass = new Float32Array(length);
  const extra = new Float32Array(length);
  const random = rng(spec.seed ?? 7);
  tuningCents = spec.detuneCents ?? 0;
  const guitar = wavetable(10, 1.2);
  const bassTable = wavetable(4, 1.5);
  const voice = wavetable(4, 1.8);

  // True beat times with a linear tempo drift.
  const beatTimes: number[] = [];
  let time = spec.introSec ?? 0.5;
  while (time < spec.durationSec - 0.05) {
    beatTimes.push(time);
    const bpm = spec.bpmStart + ((spec.bpmEnd - spec.bpmStart) * time) / spec.durationSec;
    time += 60 / bpm;
  }

  const beatChords: string[] = [];
  let step = 0;
  let left = spec.progression[0]?.[1] ?? 4;
  for (let k = 0; k < beatTimes.length; k++) {
    const current = spec.progression[step % spec.progression.length];
    if (!current) break;
    beatChords.push(current[0]);
    left -= 1;
    if (left === 0) {
      step += 1;
      left = spec.progression[step % spec.progression.length]?.[1] ?? 4;
    }
  }

  for (let k = 0; k < beatTimes.length; k++) {
    const beat = beatTimes[k] ?? 0;
    const start = beat + (spec.humanizeSec ?? 0) * (random() * 2 - 1);
    const end = beatTimes[k + 1] ?? Math.min(spec.durationSec, start + 0.5);
    const chord = parseChord(beatChords[k] ?? "C");
    // Guitar-like voicing: root, chord tones, and the root an octave up.
    const strum = 0.85 + 0.3 * random();
    const notes = chord.intervals.map((interval) => 48 + chord.root + interval);
    notes.push(60 + chord.root);
    notes.forEach((midi, index) => {
      const offset = index * 0.008; // a strum is not perfectly together
      addTone(harmony, sampleRate, guitar, midiFreq(midi), start + offset, end, 0.06 * strum, 0.35, 0.35);
    });
    addTone(bass, sampleRate, bassTable, midiFreq(36 + chord.root), start, end, 0.18, 0.5, 0.5);
    if (spec.click) {
      const accent = k % 4 === 0 ? 1.4 : 1;
      addTone(extra, sampleRate, wavetable(1, 1), 1500, start, start + 0.02, 0.25 * accent, 0.01, 0);
    }
    if (spec.drums) {
      if (k % 2 === 0) {
        // Kick: a low thump.
        addTone(extra, sampleRate, wavetable(1, 1), 55, beat, beat + 0.15, 0.5, 0.05, 0);
      } else {
        addNoiseBurst(extra, sampleRate, random, beat, 0.5, 0.06, 0.5);
      }
      addNoiseBurst(extra, sampleRate, random, beat, 0.15, 0.015, 0.95);
      addNoiseBurst(extra, sampleRate, random, (beat + end) / 2, 0.12, 0.015, 0.95);
    }
    if (spec.melody) {
      // Two melody notes per beat, from the C major scale shifted to the chord's
      // neighbourhood. Often not a chord tone.
      const scale = [0, 2, 4, 5, 7, 9, 11];
      for (let half = 0; half < 2; half++) {
        const degree = scale[Math.floor(random() * scale.length)] ?? 0;
        const midi = 72 + ((chord.root + degree) % 12);
        const noteStart = start + ((end - start) * half) / 2;
        addTone(extra, sampleRate, voice, midiFreq(midi), noteStart, noteStart + (end - start) / 2, 0.05, 0.2, 0.6);
      }
    }
  }

  const mix = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const noise = (random() - 0.5) * 0.004;
    // The melody leaks into the harmony stem a little, as a real separator leaves bleed.
    const melodyBleed = spec.melody ? 0.3 * (extra[i] ?? 0) : 0;
    harmony[i] = (harmony[i] ?? 0) + noise + melodyBleed;
    mix[i] = (harmony[i] ?? 0) + (bass[i] ?? 0) + (extra[i] ?? 0);
  }
  return { sampleRate, mix, harmony, bass, beatTimes, beatChords };
}
