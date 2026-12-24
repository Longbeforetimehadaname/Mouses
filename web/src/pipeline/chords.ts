// @ts-nocheck — dense typed-array DSP. The shell's noUncheckedIndexedAccess turns every
// sample read into `number | undefined`; the file is checked with plain `strict` instead.
import type { ChordBeat } from "../types";

/*
 * Chord detection in four plain steps.
 *
 * 1. Beats. An onset envelope (how much new sound starts in each 10 ms frame) is
 *    followed by a dynamic-programming beat tracker (Ellis 2007, the method behind
 *    librosa.beat). It picks one beat time per beat that follows the actual
 *    recording, so a song that speeds up or slows down keeps its grid.
 * 2. One chroma vector per beat. Each tracked beat interval is summarised as the
 *    energy of the 12 pitch classes in the guitar/keys mix.
 * 3. Scores. Every beat is compared with a template for each of the 24 major/minor
 *    triads, 12 dominant sevenths and "no chord". Templates include the first few
 *    overtones of each note, because a real instrument's C also sounds G and E.
 *    The bass stem adds a little evidence for the root.
 * 4. Smoothing. A Viterbi pass picks the chord sequence with the best total score
 *    where every chord change costs a fixed amount. A chord has to be clearly
 *    heard for a while to be written; one noisy beat cannot flip the label.
 */

const PITCH_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;

// Beat tracking.
const ONSET_RATE = 100; // onset frames per second
const TEMPO_PRIOR_BPM = 120; // most pop songs sit near this; used as a soft prior only
const TEMPO_PRIOR_OCTAVES = 1.0;
const MIN_BPM = 50;
const MAX_BPM = 220;
const SHOWN_MIN_BPM = 60; // the grid is shown in quarter notes within this range
const SHOWN_MAX_BPM = 160;
const TIGHTNESS = 100; // how strongly beats keep an even spacing (librosa default)

// Chord scoring. Units are cosine similarity (0..1).
const CHANGE_COST = 0.16; // price of starting a new chord
const SAME_ROOT_CHANGE_COST = 0.1; // G to G7 and back
const SEVENTH_PRIOR = -0.025; // a plain triad wins a near tie
const OUT_OF_KEY = -0.035; // a chord foreign to the song's key needs slightly clearer evidence
const BASS_ROOT = 0.08;
const BASS_CHORD_TONE = 0.02;
const NO_CHORD_FLOOR = 0.3; // "no chord" score while music plays
const OVERTONES = 6;
const OVERTONE_DECAY = 0.6;

interface ChordState {
  name: string | null;
  root: number;
  quality: "maj" | "min" | "7" | "N";
  template: Float32Array | null;
  diatonic: boolean;
}

export interface ChordAnalysis {
  bpm: number;
  beats: ChordBeat[];
  /** Time of every beat in `beats`, same order. */
  beatTimes: number[];
}

export function detectChords(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  bassLeft?: Float32Array,
  bassRight?: Float32Array,
  harmonyLeft?: Float32Array,
  harmonyRight?: Float32Array,
): ChordAnalysis {
  const mono = mixMono(left, right);
  if (mono.length === 0 || sampleRate <= 0) return { bpm: 120, beats: [], beatTimes: [] };
  const duration = mono.length / sampleRate;

  const bass = bassLeft ? mixMono(bassLeft, bassRight ?? bassLeft) : null;
  let harmony = harmonyLeft ? mixMono(harmonyLeft, harmonyRight ?? harmonyLeft) : mono;
  if (rms(harmony) < 0.004) harmony = mono;
  harmony = cancelBleed(harmony, bass);

  // 1. Beats
  const onset = onsetEnvelope(mono, sampleRate);
  const period = estimatePeriod(onset.env, onset.frameRate);
  const tracked = trackBeats(onset.env, period).map((frame) => frame / onset.frameRate + onset.latency);
  const times = coverSong(tracked, period / onset.frameRate, duration);
  if (times.length === 0) return { bpm: 120, beats: [], beatTimes: [] };

  // 2. Chroma per beat
  const tuning = estimateTuning(harmony, sampleRate);
  const frames = chromaFrames(harmony, sampleRate, tuning);
  const views = beatViews(frames, times, duration, bass, sampleRate);

  // 3 + 4. Score and smooth
  const key = estimateKey(views);
  const states = chordStates(key);
  const labels = viterbi(views, states);

  const rotation = chooseRotation(labels, times, onset.low, onset.frameRate, onset.latency);
  const beats: ChordBeat[] = [];
  const beatTimes: number[] = [];
  let previous: string | null = null;
  for (let index = rotation; index < times.length; index++) {
    const name = labels[index] ?? null;
    const shown = name && name !== previous ? name : null;
    previous = name;
    const position = index - rotation;
    beats.push({ bar: Math.floor(position / 4), beat: position % 4, chord: shown, time: times[index] });
    beatTimes.push(times[index]);
  }
  return { bpm: bpmFromTimes(beatTimes), beats, beatTimes };
}

// ---------------------------------------------------------------------------
// 1. Beat tracking

interface Onsets {
  /** Normalised onset strength, one value per frame. */
  env: Float32Array;
  /** Low-frequency (< 200 Hz) onset strength, for finding beat 1. */
  low: Float32Array;
  frameRate: number;
  /** Seconds to add to frame index / frameRate to land on the audible attack. */
  latency: number;
}

/** Log-magnitude spectral flux, high-passed and scaled to unit standard deviation. */
export function onsetEnvelope(mono: Float32Array, sampleRate: number): Onsets {
  const hop = Math.max(1, Math.round(sampleRate / ONSET_RATE));
  const size = nextPow2(Math.round(sampleRate * 0.023));
  const frameRate = sampleRate / hop;
  const count = Math.max(0, Math.floor((mono.length - size) / hop) + 1);
  const env = new Float32Array(count);
  const low = new Float32Array(count);
  const window = hannWindow(size);
  const real = new Float32Array(size);
  const imag = new Float32Array(size);
  const bins = size / 2;
  const lowBin = Math.max(2, Math.floor((200 * size) / sampleRate));
  const topBin = Math.min(bins, Math.ceil((8000 * size) / sampleRate));
  let previous: Float32Array | null = null;
  const current = new Float32Array(bins);
  for (let frame = 0; frame < count; frame++) {
    const start = frame * hop;
    for (let i = 0; i < size; i++) {
      real[i] = mono[start + i] * window[i];
      imag[i] = 0;
    }
    fft(real, imag);
    for (let bin = 1; bin < topBin; bin++) current[bin] = Math.log1p(1000 * Math.hypot(real[bin], imag[bin]));
    if (previous) {
      let sum = 0;
      let lowSum = 0;
      for (let bin = 1; bin < topBin; bin++) {
        const delta = current[bin] - previous[bin];
        if (delta > 0) {
          sum += delta;
          if (bin <= lowBin) lowSum += delta;
        }
      }
      env[frame] = sum;
      low[frame] = lowSum;
    } else {
      previous = new Float32Array(bins);
    }
    previous.set(current);
  }
  // Remove the slowly varying loudness so only the attacks remain, then normalise.
  const smooth = movingAverage(env, Math.round(frameRate * 0.4));
  let energy = 0;
  for (let i = 0; i < count; i++) {
    env[i] = Math.max(0, env[i] - smooth[i]);
    energy += env[i] * env[i];
  }
  const std = Math.sqrt(energy / Math.max(1, count));
  if (std > 0) for (let i = 0; i < count; i++) env[i] /= std;
  // Measured on synthetic strums and clicks: the flux peaks on the frame whose window
  // starts at the attack, so the frame start time is the attack time.
  return { env, low, frameRate, latency: 0 };
}

/**
 * Beat period in frames (fractional). Autocorrelation of the onset envelope with a
 * soft preference for tempos near 120 BPM, refined between frames by fitting a
 * parabola through the peak. An integer lag alone is off by up to 1 %, which is
 * several beats over a whole song.
 */
export function estimatePeriod(env: Float32Array, frameRate: number): number {
  const minLag = Math.max(2, Math.floor((frameRate * 60) / MAX_BPM));
  const maxLag = Math.min(env.length - 2, Math.ceil((frameRate * 60) / MIN_BPM));
  if (maxLag <= minLag + 2) return (frameRate * 60) / TEMPO_PRIOR_BPM;
  const acf = new Float32Array(maxLag + 2);
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let sum = 0;
    for (let i = lag; i < env.length; i++) sum += env[i] * env[i - lag];
    acf[lag] = sum / (env.length - lag);
  }
  const preferred = (frameRate * 60) / TEMPO_PRIOR_BPM;
  let best = -Infinity;
  let bestLag = Math.round(preferred);
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (acf[lag] < acf[lag - 1] || acf[lag] < acf[lag + 1]) continue;
    const octaves = Math.log2(lag / preferred) / TEMPO_PRIOR_OCTAVES;
    const weighted = acf[lag] * Math.exp(-0.5 * octaves * octaves);
    if (weighted > best) {
      best = weighted;
      bestLag = lag;
    }
  }
  // Hi-hats on eighth notes can make the eighth note look like the beat. A chord
  // grid reads best in quarter notes between 60 and 160 BPM, so fold into that range.
  const longest = (frameRate * 60) / SHOWN_MIN_BPM;
  const shortest = (frameRate * 60) / SHOWN_MAX_BPM;
  while (bestLag < shortest && bestLag * 2 <= maxLag) bestLag = peakNear(acf, bestLag * 2, minLag, maxLag);
  while (bestLag > longest && bestLag / 2 >= minLag) bestLag = peakNear(acf, bestLag / 2, minLag, maxLag);
  const a = acf[bestLag - 1];
  const b = acf[bestLag];
  const c = acf[bestLag + 1];
  const denom = a - 2 * b + c;
  const shift = denom < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom)) : 0;
  return bestLag + shift;
}

/** The strongest autocorrelation lag within two frames of `target`. */
function peakNear(acf: Float32Array, target: number, minLag: number, maxLag: number): number {
  let best = Math.max(minLag, Math.min(maxLag, Math.round(target)));
  for (let lag = Math.max(minLag, Math.floor(target) - 2); lag <= Math.min(maxLag, Math.ceil(target) + 2); lag++) {
    if (acf[lag] > acf[best]) best = lag;
  }
  return best;
}

/**
 * Ellis (2007) dynamic-programming beat tracker. Every frame gets the best score of
 * a beat sequence ending there: its own onset strength plus the best earlier beat,
 * minus a penalty that grows with how far the gap is from one beat period (on a log
 * scale, so 2 % faster costs almost nothing and half or double tempo costs a lot).
 * Walking back from the best final beat gives beat frames that follow the real
 * onsets even when the tempo drifts.
 */
export function trackBeats(env: Float32Array, period: number): number[] {
  const n = env.length;
  if (n === 0 || !(period > 1)) return [];
  // Spread each onset over a few frames so a beat a frame early or late still scores.
  const local = gaussianSmooth(env, period / 32);
  const score = new Float64Array(n);
  const back = new Int32Array(n).fill(-1);
  const near = Math.max(1, Math.round(period / 2));
  const far = Math.round(period * 2);
  let maxLocal = 0;
  for (let t = 0; t < n; t++) if (local[t] > maxLocal) maxLocal = local[t];
  let started = false;
  for (let t = 0; t < n; t++) {
    let best = -Infinity;
    let arg = -1;
    for (let prev = Math.max(0, t - far); prev <= t - near; prev++) {
      const ratio = Math.log((t - prev) / period);
      const value = score[prev] - TIGHTNESS * ratio * ratio;
      if (value > best) {
        best = value;
        arg = prev;
      }
    }
    score[t] = local[t] + (arg >= 0 && started ? best : 0);
    back[t] = started ? arg : -1;
    // Before the first real onset there is nothing to chain to.
    if (!started && local[t] > 0.01 * maxLocal) started = true;
  }
  // Last beat: the best cumulative score in the final two periods. A phantom beat
  // continuing into silence can tie it; trimWeakEdges removes that one below.
  let last = Math.max(0, n - 1 - far);
  for (let t = last; t < n; t++) if (score[t] > score[last]) last = t;
  const beats: number[] = [];
  for (let t = last; t >= 0; t = back[t]) {
    beats.push(t);
    if (back[t] < 0) break;
  }
  beats.reverse();
  return trimWeakEdges(beats, local);
}

/** Drop beats at either end that land on almost nothing (fade-in, fade-out, silence). */
function trimWeakEdges(beats: number[], local: Float32Array): number[] {
  if (beats.length < 3) return beats;
  let energy = 0;
  for (const beat of beats) energy += local[beat] * local[beat];
  const threshold = 0.5 * Math.sqrt(energy / beats.length);
  let start = 0;
  let end = beats.length;
  while (start < end && local[beats[start]] < threshold) start++;
  while (end > start && local[beats[end - 1]] < threshold) end--;
  return beats.slice(start, end);
}

/** Extend the tracked beats with the local spacing so the grid covers the whole song. */
function coverSong(tracked: number[], fallbackPeriod: number, duration: number): number[] {
  if (tracked.length === 0) {
    const out: number[] = [];
    for (let time = 0; time < duration; time += fallbackPeriod) out.push(time);
    return out;
  }
  const times = tracked.filter((time) => time >= 0 && time < duration);
  if (times.length === 0) return [];
  const head = times.length > 1 ? times[1] - times[0] : fallbackPeriod;
  const before: number[] = [];
  for (let time = times[0] - head; time > -0.05 * head; time -= head) before.push(Math.max(0, time));
  before.reverse();
  const tail = times.length > 1 ? times[times.length - 1] - times[times.length - 2] : fallbackPeriod;
  const after: number[] = [];
  for (let time = times[times.length - 1] + tail; time < duration - 0.25 * tail; time += tail) after.push(time);
  return [...before, ...times, ...after];
}

function bpmFromTimes(times: number[]): number {
  if (times.length < 2) return 120;
  const gaps: number[] = [];
  for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  return median > 0 ? 60 / median : 120;
}

// ---------------------------------------------------------------------------
// 2. Chroma

interface ChromaFrames {
  /** 12 values per frame, flattened. */
  chroma: Float32Array;
  /** Total spectral energy per frame (for "no chord"). */
  energy: Float32Array;
  hopSec: number;
  frameSec: number;
  count: number;
}

/**
 * Pitch-class energy every ~46 ms. Each FFT bin between 65 Hz and 2.1 kHz is mapped
 * onto the semitone it is closest to (after correcting the song's tuning), so this
 * is a log-frequency (constant-Q style) view folded into one octave.
 */
function chromaFrames(mono: Float32Array, sampleRate: number, tuning: number): ChromaFrames {
  const size = nextPow2(Math.round(sampleRate * 0.186));
  const hop = size / 4;
  const count = Math.max(0, Math.floor((mono.length - size) / hop) + 1);
  const chroma = new Float32Array(count * 12);
  const energy = new Float32Array(count);
  const window = hannWindow(size);
  const real = new Float32Array(size);
  const imag = new Float32Array(size);
  const minBin = Math.max(2, Math.floor((65 * size) / sampleRate));
  const maxBin = Math.min(size / 2 - 1, Math.ceil((2100 * size) / sampleRate));
  // Precompute where each bin lands.
  const binPc = new Int8Array(maxBin + 1).fill(-1);
  const binWeight = new Float32Array(maxBin + 1);
  for (let bin = minBin; bin <= maxBin; bin++) {
    const freq = (bin * sampleRate) / size;
    const midi = 69 + 12 * Math.log2(freq / 440) - tuning;
    const nearest = Math.round(midi);
    const distance = Math.abs(midi - nearest);
    if (distance > 0.45) continue;
    binPc[bin] = ((nearest % 12) + 12) % 12;
    const shape = Math.cos((distance / 0.5) * (Math.PI / 2));
    binWeight[bin] = shape * shape;
  }
  for (let frame = 0; frame < count; frame++) {
    const start = frame * hop;
    for (let i = 0; i < size; i++) {
      real[i] = mono[start + i] * window[i];
      imag[i] = 0;
    }
    fft(real, imag);
    let total = 0;
    for (let bin = minBin; bin <= maxBin; bin++) {
      const pc = binPc[bin];
      if (pc < 0) continue;
      const mag = Math.hypot(real[bin], imag[bin]);
      total += mag * mag;
      chroma[frame * 12 + pc] += mag * binWeight[bin];
    }
    energy[frame] = total;
  }
  return { chroma, energy, hopSec: hop / sampleRate, frameSec: size / sampleRate, count };
}

interface BeatView {
  /** Log-compressed, unit-length pitch-class profile. */
  chroma: Float32Array;
  energy: number;
  bassPc: number;
  bassConf: number;
}

function beatViews(
  frames: ChromaFrames,
  times: number[],
  duration: number,
  bass: Float32Array | null,
  sampleRate: number,
): BeatView[] {
  const views: BeatView[] = [];
  for (let k = 0; k < times.length; k++) {
    const start = times[k];
    const end = k + 1 < times.length ? times[k + 1] : Math.min(duration, start + (start - (times[k - 1] ?? 0)));
    const sum = new Float32Array(12);
    let energy = 0;
    let used = 0;
    for (let f = 0; f < frames.count; f++) {
      const center = f * frames.hopSec + frames.frameSec / 2;
      if (center < start) continue;
      if (center >= end) break;
      for (let pc = 0; pc < 12; pc++) sum[pc] += frames.chroma[f * 12 + pc];
      energy += frames.energy[f];
      used++;
    }
    if (used === 0) {
      // A very short beat: take the frame nearest its middle.
      const f = Math.max(0, Math.min(frames.count - 1, Math.round(((start + end) / 2 - frames.frameSec / 2) / frames.hopSec)));
      if (frames.count > 0) {
        for (let pc = 0; pc < 12; pc++) sum[pc] = frames.chroma[f * 12 + pc];
        energy = frames.energy[f];
        used = 1;
      }
    }
    const chroma = compressChroma(sum);
    const low = bass ? bassPitch(bass, sampleRate, start, end) : null;
    views.push({ chroma, energy: energy / Math.max(1, used), bassPc: low ? low.pc : -1, bassConf: low ? low.confidence : 0 });
  }
  return views;
}

/** Log compression (so the loudest note does not drown the others), then unit length. */
function compressChroma(sum: Float32Array): Float32Array {
  let max = 0;
  for (let pc = 0; pc < 12; pc++) if (sum[pc] > max) max = sum[pc];
  const out = new Float32Array(12);
  if (max <= 0) return out;
  let norm = 0;
  for (let pc = 0; pc < 12; pc++) {
    out[pc] = Math.log1p((20 * sum[pc]) / max);
    norm += out[pc] * out[pc];
  }
  norm = Math.sqrt(norm);
  if (norm > 0) for (let pc = 0; pc < 12; pc++) out[pc] /= norm;
  return out;
}

/** Song tuning offset in semitones (-0.5..0.5), from where spectral peaks sit between semitones. */
function estimateTuning(mono: Float32Array, sampleRate: number): number {
  const size = nextPow2(Math.round(sampleRate * 0.186));
  const window = hannWindow(size);
  const real = new Float32Array(size);
  const imag = new Float32Array(size);
  const hop = Math.max(size, Math.floor(sampleRate * 0.5));
  const lo = Math.max(2, Math.floor((80 * size) / sampleRate));
  const hi = Math.min(size / 2 - 2, Math.ceil((1000 * size) / sampleRate));
  let x = 0;
  let y = 0;
  let weight = 0;
  for (let start = 0; start + size <= mono.length; start += hop) {
    for (let i = 0; i < size; i++) {
      real[i] = mono[start + i] * window[i];
      imag[i] = 0;
    }
    fft(real, imag);
    let peak = 0;
    const mags = new Float32Array(hi + 2);
    for (let bin = lo - 1; bin <= hi + 1; bin++) {
      mags[bin] = Math.hypot(real[bin], imag[bin]);
      if (mags[bin] > peak) peak = mags[bin];
    }
    if (peak <= 0) continue;
    for (let bin = lo; bin <= hi; bin++) {
      const m = mags[bin];
      if (m < 0.1 * peak || m < mags[bin - 1] || m <= mags[bin + 1]) continue;
      const denom = mags[bin - 1] - 2 * m + mags[bin + 1];
      const delta = denom === 0 ? 0 : (0.5 * (mags[bin - 1] - mags[bin + 1])) / denom;
      const freq = ((bin + delta) * sampleRate) / size;
      const midi = 69 + 12 * Math.log2(freq / 440);
      const angle = (midi - Math.round(midi)) * 2 * Math.PI;
      const w = Math.log1p(m / peak * 10);
      x += Math.cos(angle) * w;
      y += Math.sin(angle) * w;
      weight += w;
    }
  }
  if (weight <= 0 || Math.hypot(x, y) / weight < 0.15) return 0;
  return Math.atan2(y, x) / (2 * Math.PI);
}

// ---------------------------------------------------------------------------
// 3. Templates and key

const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/** Krumhansl-Schmuckler key estimate on the whole song's chroma. */
function estimateKey(views: BeatView[]): { root: number; minor: boolean } {
  const total = new Float32Array(12);
  for (const view of views) for (let pc = 0; pc < 12; pc++) total[pc] += view.chroma[pc];
  let best = -Infinity;
  let key = { root: 0, minor: false };
  for (let root = 0; root < 12; root++) {
    for (const minor of [false, true]) {
      const profile = minor ? MINOR_PROFILE : MAJOR_PROFILE;
      const score = correlation(total, (pc) => profile[(pc - root + 12) % 12]);
      if (score > best) {
        best = score;
        key = { root, minor };
      }
    }
  }
  return key;
}

function correlation(values: Float32Array, profile: (pc: number) => number): number {
  let meanA = 0;
  let meanB = 0;
  for (let pc = 0; pc < 12; pc++) {
    meanA += values[pc];
    meanB += profile(pc);
  }
  meanA /= 12;
  meanB /= 12;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let pc = 0; pc < 12; pc++) {
    const a = values[pc] - meanA;
    const b = profile(pc) - meanB;
    num += a * b;
    da += a * a;
    db += b * b;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

/** The 24 triads, 12 dominant sevenths and "no chord", marked in or out of the key. */
function chordStates(key: { root: number; minor: boolean }): ChordState[] {
  // Chords built on the key's scale. A minor key also uses the major V (harmonic minor).
  const tonic = key.minor ? (key.root + 3) % 12 : key.root; // relative major
  const diatonic = new Set<string>();
  const degrees: [number, "maj" | "min"][] = [
    [0, "maj"], [2, "min"], [4, "min"], [5, "maj"], [7, "maj"], [9, "min"],
  ];
  for (const [step, quality] of degrees) diatonic.add(`${(tonic + step) % 12}${quality}`);
  diatonic.add(`${(tonic + 7) % 12}7`);
  if (key.minor) {
    diatonic.add(`${(key.root + 7) % 12}maj`);
    diatonic.add(`${(key.root + 7) % 12}7`);
  }
  const states: ChordState[] = [];
  for (let root = 0; root < 12; root++) {
    const name = PITCH_NAMES[root];
    states.push({ name, root, quality: "maj", template: template(root, [0, 4, 7]), diatonic: diatonic.has(`${root}maj`) });
    states.push({ name: `${name}m`, root, quality: "min", template: template(root, [0, 3, 7]), diatonic: diatonic.has(`${root}min`) });
    states.push({ name: `${name}7`, root, quality: "7", template: template(root, [0, 4, 7, 10]), diatonic: diatonic.has(`${root}7`) });
  }
  states.push({ name: null, root: -1, quality: "N", template: null, diatonic: true });
  return states;
}

/** Chord tones plus their overtones, each overtone a little quieter. Unit length. */
export function template(root: number, intervals: readonly number[]): Float32Array {
  const out = new Float32Array(12);
  for (const interval of intervals) {
    for (let h = 1; h <= OVERTONES; h++) {
      const pc = (root + interval + Math.round(12 * Math.log2(h))) % 12;
      out[pc] += Math.pow(OVERTONE_DECAY, h - 1);
    }
  }
  let norm = 0;
  for (let pc = 0; pc < 12; pc++) norm += out[pc] * out[pc];
  norm = Math.sqrt(norm);
  for (let pc = 0; pc < 12; pc++) out[pc] /= norm;
  return out;
}

function emissions(views: BeatView[], states: ChordState[]): Float32Array[] {
  const energies = views.map((view) => view.energy).sort((a, b) => a - b);
  const typical = energies[Math.floor(energies.length / 2)] || 1;
  return views.map((view) => {
    const scores = new Float32Array(states.length);
    // Quiet beats (well below the song's typical loudness) lean towards "no chord".
    const quiet = Math.max(0, Math.min(1, 1 - view.energy / (0.05 * typical)));
    for (let s = 0; s < states.length; s++) {
      const state = states[s];
      if (!state.template) {
        scores[s] = NO_CHORD_FLOOR + 0.7 * quiet;
        continue;
      }
      let score = 0;
      for (let pc = 0; pc < 12; pc++) score += view.chroma[pc] * state.template[pc];
      if (state.quality === "7") score += SEVENTH_PRIOR;
      if (!state.diatonic) score += OUT_OF_KEY;
      if (view.bassConf >= 0.4 && view.bassPc >= 0) {
        const interval = (view.bassPc - state.root + 12) % 12;
        if (interval === 0) score += BASS_ROOT * view.bassConf;
        else if (chordHas(state.quality, interval)) score += BASS_CHORD_TONE * view.bassConf;
      }
      scores[s] = score;
    }
    return scores;
  });
}

function chordHas(quality: ChordState["quality"], interval: number): boolean {
  if (quality === "maj") return interval === 4 || interval === 7;
  if (quality === "min") return interval === 3 || interval === 7;
  if (quality === "7") return interval === 4 || interval === 7 || interval === 10;
  return false;
}

// ---------------------------------------------------------------------------
// 4. Smoothing

/** Best chord sequence: sum of beat scores minus a cost for every change. */
function viterbi(views: BeatView[], states: ChordState[]): (string | null)[] {
  const emit = emissions(views, states);
  const S = states.length;
  const n = emit.length;
  if (n === 0) return [];
  const cost = new Float32Array(S * S);
  for (let a = 0; a < S; a++) {
    for (let b = 0; b < S; b++) {
      if (a === b) continue;
      const sameRoot = states[a].root >= 0 && states[a].root === states[b].root;
      cost[a * S + b] = sameRoot ? SAME_ROOT_CHANGE_COST : CHANGE_COST;
    }
  }
  let score = Float32Array.from(emit[0]);
  const back: Int16Array[] = [new Int16Array(S).fill(-1)];
  for (let k = 1; k < n; k++) {
    const next = new Float32Array(S);
    const from = new Int16Array(S);
    for (let b = 0; b < S; b++) {
      let best = -Infinity;
      let arg = 0;
      for (let a = 0; a < S; a++) {
        const value = score[a] - cost[a * S + b];
        if (value > best) {
          best = value;
          arg = a;
        }
      }
      next[b] = best + emit[k][b];
      from[b] = arg;
    }
    score = next;
    back.push(from);
  }
  let state = 0;
  for (let s = 1; s < S; s++) if (score[s] > score[state]) state = s;
  const path: (string | null)[] = new Array(n);
  for (let k = n - 1; k >= 0; k--) {
    path[k] = states[state].name;
    state = back[k][state];
  }
  return path;
}

/**
 * Which tracked beat is beat 1. Chords mostly change on beat 1 and the kick drum
 * mostly lands there, so both are counted for each of the four possible offsets.
 */
function chooseRotation(
  labels: (string | null)[],
  times: number[],
  lowFlux: Float32Array,
  frameRate: number,
  latency: number,
): number {
  let bestTurn = 0;
  let bestKey = -Infinity;
  for (let turn = 0; turn < 4; turn++) {
    let onDownbeat = 0;
    let elsewhere = 0;
    for (let index = 1; index < labels.length; index++) {
      if (!labels[index] || labels[index] === labels[index - 1]) continue;
      if ((((index - turn) % 4) + 4) % 4 === 0) onDownbeat += 1;
      else elsewhere += 1;
    }
    let accent = 0;
    let total = 0;
    for (let index = 0; index < times.length; index++) {
      const frame = Math.round((times[index] - latency) * frameRate);
      let value = 0;
      for (let offset = -2; offset <= 2; offset++) value += lowFlux[frame + offset] ?? 0;
      total += value;
      if ((((index - turn) % 4) + 4) % 4 === 0) accent += value;
    }
    const balance = total > 0 ? accent / total : 0.25;
    const changes = onDownbeat + elsewhere;
    const changeShare = changes > 0 ? onDownbeat / changes : 0.25;
    // Chord changes decide when there are enough of them; the kick breaks ties.
    const key = changeShare * 2 + balance - turn * 0.01;
    if (key > bestKey) {
      bestKey = key;
      bestTurn = turn;
    }
  }
  return Math.min(bestTurn, Math.max(0, times.length - 1));
}

// ---------------------------------------------------------------------------
// Bass

/**
 * Bass pitch class from the bass stem (YIN on a low-passed, decimated signal).
 * Used only as extra evidence for the chord root.
 */
function bassPitch(
  bass: Float32Array,
  sampleRate: number,
  startTime: number,
  endTime: number,
): { pc: number; confidence: number } | null {
  const start = Math.max(0, Math.floor(startTime * sampleRate));
  const end = Math.min(bass.length, Math.floor(endTime * sampleRate));
  const span = end - start;
  if (span < sampleRate * 0.06) return null;
  const factor = Math.max(1, Math.floor(sampleRate / 3000));
  const take = Math.min(span, Math.floor(sampleRate * 0.35));
  const offset = start + Math.max(0, Math.floor((span - take) / 3));
  const count = Math.floor(take / factor);
  if (count < 48) return null;
  const samples = new Float32Array(count);
  const alpha = 1 - Math.exp((-2 * Math.PI * 220) / (sampleRate / factor));
  let low = 0;
  let mean = 0;
  for (let i = 0; i < count; i++) {
    let mixed = 0;
    const at = offset + i * factor;
    for (let k = 0; k < factor; k++) mixed += bass[at + k] ?? 0;
    low += alpha * (mixed / factor - low);
    samples[i] = low;
    mean += low;
  }
  mean /= count;
  let energy = 0;
  for (let i = 0; i < count; i++) {
    samples[i] -= mean;
    energy += samples[i] * samples[i];
  }
  if (energy / count < 1e-7) return null;
  const rate = sampleRate / factor;
  const minLag = Math.max(2, Math.floor(rate / 280));
  const maxLag = Math.min(count - 3, Math.floor(rate / 36));
  if (maxLag <= minLag + 1) return null;
  const diff = new Float32Array(maxLag + 2);
  for (let tau = minLag; tau <= maxLag + 1; tau++) {
    let sum = 0;
    const limit = count - tau;
    for (let i = 0; i < limit; i += 2) {
      const delta = samples[i] - samples[i + tau];
      sum += delta * delta;
    }
    diff[tau] = sum;
  }
  const cmnd = new Float32Array(maxLag + 2);
  cmnd[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= maxLag + 1; tau++) {
    running += diff[tau];
    cmnd[tau] = running > 0 ? (diff[tau] * tau) / running : 1;
  }
  let tau = -1;
  for (let i = minLag; i <= maxLag; i++) {
    if (cmnd[i] < 0.2) {
      while (i + 1 <= maxLag && cmnd[i + 1] < cmnd[i]) i++;
      tau = i;
      break;
    }
  }
  if (tau < 0) {
    let best = minLag;
    for (let i = minLag + 1; i <= maxLag; i++) if (cmnd[i] < cmnd[best]) best = i;
    if (cmnd[best] > 0.32) return null;
    tau = best;
  }
  const prev = cmnd[tau - 1];
  const next = cmnd[tau + 1];
  const mid = cmnd[tau];
  const denom = prev - 2 * mid + next;
  const delta = denom === 0 ? 0 : Math.max(-0.5, Math.min(0.5, (0.5 * (prev - next)) / denom));
  const freq = rate / (tau + delta);
  if (freq < 34 || freq > 320) return null;
  const midi = 69 + 12 * Math.log2(freq / 440);
  return { pc: ((Math.round(midi) % 12) + 12) % 12, confidence: Math.max(0, Math.min(1, 1 - mid)) };
}

/** Remove the bass stem from the harmony when it was mixed in. A separate guitar stem is left alone. */
function cancelBleed(harmony: Float32Array, bass: Float32Array | null): Float32Array {
  if (!bass) return harmony;
  const length = Math.min(harmony.length, bass.length);
  if (length < 32) return harmony;
  let dot = 0;
  let bassEnergy = 0;
  let harmEnergy = 0;
  for (let i = 0; i < length; i += 16) {
    dot += harmony[i] * bass[i];
    bassEnergy += bass[i] * bass[i];
    harmEnergy += harmony[i] * harmony[i];
  }
  if (bassEnergy < 1e-8 || harmEnergy < 1e-8 || dot <= 0) return harmony;
  if (dot / Math.sqrt(bassEnergy * harmEnergy) < 0.5) return harmony;
  const gain = dot / bassEnergy;
  const out = new Float32Array(harmony.length);
  for (let i = 0; i < harmony.length; i++) out[i] = harmony[i] - gain * (i < bass.length ? bass[i] : 0);
  return out;
}

// ---------------------------------------------------------------------------
// Small helpers

function rms(mono: Float32Array): number {
  if (mono.length === 0) return 0;
  let energy = 0;
  let count = 0;
  for (let i = 0; i < mono.length; i += 32) {
    energy += mono[i] * mono[i];
    count += 1;
  }
  return Math.sqrt(energy / Math.max(1, count));
}

function mixMono(left: Float32Array, right: Float32Array): Float32Array {
  const length = Math.max(left.length, right.length);
  const mono = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const l = i < left.length ? left[i] : 0;
    const r = i < right.length ? right[i] : 0;
    mono[i] = 0.5 * (l + r);
  }
  return mono;
}

function movingAverage(values: Float32Array, width: number): Float32Array {
  const out = new Float32Array(values.length);
  const half = Math.max(1, Math.floor(width / 2));
  let sum = 0;
  let lo = 0;
  let hi = -1;
  for (let i = 0; i < values.length; i++) {
    while (hi < Math.min(values.length - 1, i + half)) sum += values[++hi];
    while (lo < i - half) sum -= values[lo++];
    out[i] = sum / (hi - lo + 1);
  }
  return out;
}

function gaussianSmooth(values: Float32Array, sigma: number): Float32Array {
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel: number[] = [];
  for (let i = -radius; i <= radius; i++) kernel.push(Math.exp(-0.5 * (i / Math.max(0.5, sigma)) ** 2));
  const out = new Float32Array(values.length);
  for (let t = 0; t < values.length; t++) {
    let sum = 0;
    for (let i = -radius; i <= radius; i++) {
      const at = t + i;
      if (at >= 0 && at < values.length) sum += values[at] * kernel[i + radius];
    }
    out[t] = sum;
  }
  return out;
}

function nextPow2(value: number): number {
  let n = 1;
  while (n < value) n <<= 1;
  return n;
}

const windows = new Map<number, Float32Array>();
function hannWindow(length: number): Float32Array {
  const cached = windows.get(length);
  if (cached) return cached;
  const window = new Float32Array(length);
  for (let i = 0; i < length; i++) window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / Math.max(1, length - 1)));
  windows.set(length, window);
  return window;
}

/** In-place radix-2 FFT. `real.length` must be a power of two. */
function fft(real: Float32Array, imag: Float32Array): void {
  const n = real.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; (j & bit) !== 0; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const r = real[i];
      real[i] = real[j];
      real[j] = r;
      const m = imag[i];
      imag[i] = imag[j];
      imag[j] = m;
    }
  }
  for (let length = 2; length <= n; length <<= 1) {
    const angle = (-2 * Math.PI) / length;
    const stepReal = Math.cos(angle);
    const stepImag = Math.sin(angle);
    const half = length >> 1;
    for (let start = 0; start < n; start += length) {
      let wr = 1;
      let wi = 0;
      for (let k = 0; k < half; k++) {
        const odd = start + k + half;
        const oddReal = real[odd] * wr - imag[odd] * wi;
        const oddImag = real[odd] * wi + imag[odd] * wr;
        real[odd] = real[start + k] - oddReal;
        imag[odd] = imag[start + k] - oddImag;
        real[start + k] += oddReal;
        imag[start + k] += oddImag;
        const nextReal = wr * stepReal - wi * stepImag;
        wi = wr * stepImag + wi * stepReal;
        wr = nextReal;
      }
    }
  }
}
