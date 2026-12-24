export const STEM_IDS = ["drums", "vocals", "bass", "guitar", "rest"] as const;
export type StemId = (typeof STEM_IDS)[number];
/**
 * One sung word. `endSec` and `lineStart` are optional so songs saved before they
 * existed still load: without `lineStart` the view groups words itself.
 */
export type WordLyric = { timeSec: number; word: string; endSec?: number; lineStart?: boolean };
export type ChordChange = { beat: number; name: string; timeSec?: number };
export type SplitResult = {
  stems: Record<StemId, AudioBuffer>;
  durationSec: number;
  bpm: number;
  /** The words shown in the Lyrics tab. */
  lyrics: WordLyric[];
  chords: ChordChange[];
  /**
   * Time of every beat, indexed like ChordChange.beat. Follows tempo changes in the
   * recording. Missing on songs split before beat tracking; the grid then uses bpm.
   */
  beatTimes?: number[];
  /**
   * What Whisper heard, kept so supplied lyric text can be re-timed later without
   * transcribing again. Missing on older songs, where `lyrics` is still what Whisper heard.
   */
  heardLyrics?: WordLyric[];
  /** Lyric text the user supplied or picked (plain or LRC). Missing when the lyrics are automatic. */
  lyricText?: string;
};
export type SplitProgress = { stage: string; fraction: number };
export type SplitMp3 = (file: ArrayBuffer, onProgress: (progress: SplitProgress) => void) => Promise<SplitResult>;
