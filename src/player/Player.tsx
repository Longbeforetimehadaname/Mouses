import { useEffect, useMemo, useState } from "react";
import type { JSX } from "react/jsx-runtime";
import { StemEngine } from "../../web/src/audio/engine";
import { ChordsView } from "../../web/src/components/ChordsView";
import { LyricsView } from "../../web/src/components/LyricsView";
import { Mixer } from "../../web/src/components/Mixer";
import { SongTabs } from "../../web/src/components/SongTabs";
import "../../web/src/components/player.css";
import { STEM_IDS } from "../../web/src/types";
import type { StemId } from "../../web/src/types";
import { alignLyrics, lyricsToText, parseLyricText } from "../lyrics/align";
import { chordBeats, lyricWords, type ChordChange, type TimedWord } from "./adapt";
import { LyricsEditor } from "./LyricsEditor";
import { audioBufferToWav, silentWav } from "./wav";

export function Player(props: {
  title: string;
  stems: Record<StemId, AudioBuffer>;
  durationSec: number;
  bpm: number;
  lyrics: TimedWord[];
  chords: ChordChange[];
  /** Tracked beat times; missing on older songs. */
  beatTimes?: number[];
  /** What Whisper heard; missing on older songs (then lyrics is what it heard). */
  heardLyrics?: TimedWord[];
  /** Lyric text the user supplied, if any. */
  lyricText?: string;
  /** Save new shown lyrics; no text means back to automatic. */
  onSaveLyrics?: (lyrics: TimedWord[], lyricText: string | undefined) => Promise<void>;
  onBack: () => void;
}): JSX.Element {
  const { title, stems, durationSec, bpm, lyrics, chords, beatTimes, heardLyrics, lyricText, onSaveLyrics, onBack } = props;
  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState<"mixer" | "lyrics" | "chords">("mixer");
  const [time, setTime] = useState(0);
  const [engine, setEngine] = useState<StemEngine | null>(null);
  const [error, setError] = useState<string | null>(null);
  const words = useMemo(() => lyricWords(lyrics), [lyrics]);
  const beats = useMemo(() => chordBeats(chords, durationSec, bpm, beatTimes), [chords, durationSec, bpm, beatTimes]);
  const heard = heardLyrics ?? (lyricText ? [] : lyrics);

  async function saveText(text: string) {
    if (!onSaveLyrics) return;
    const lines = parseLyricText(text);
    if (lines.length === 0) throw new Error("There are no words in that text.");
    await onSaveLyrics(alignLyrics(lines, heard, durationSec), text);
    setEditing(false);
  }

  async function revert() {
    if (!onSaveLyrics || !heardLyrics) return;
    await onSaveLyrics(heardLyrics, undefined);
    setEditing(false);
  }

  useEffect(() => {
    const urls = urlsFor(stems, durationSec);
    let next: StemEngine;
    try {
      next = new StemEngine(urls);
    } catch (caught) {
      revoke(urls);
      setEngine(null);
      setError(caught instanceof Error ? caught.message : "Playback couldn't start in this browser.");
      return;
    }
    next.setSongBpm(bpm > 0 ? bpm : 120);
    setEngine(next);
    setError(null);
    const unsubscribe = next.subscribe((value) => setTime(value));
    void next.attach();
    return () => {
      unsubscribe();
      next.dispose();
      setEngine(null);
      revoke(urls);
    };
  }, [stems, durationSec, bpm]);

  return (
    <section className="player-screen" aria-label="Stem player">
      <header className="player-top">
        <button type="button" className="player-back" onClick={onBack}>
          Back
        </button>
        <h1 className="player-title">{title}</h1>
      </header>
      <SongTabs tab={tab} onChange={setTab} />
      {tab === "lyrics" && onSaveLyrics && !editing ? (
        <div className="lyric-tools">
          <p>{lyricText ? "Your lyrics, timed to the singing." : "Heard automatically; some words may be wrong."}</p>
          <button type="button" className="lyric-button" onClick={() => setEditing(true)}>
            {lyricText ? "Edit lyrics" : "Fix lyrics"}
          </button>
        </div>
      ) : null}
      <div className="player-body">
        {error ? <p className="player-status">{error}</p> : null}
        {tab === "mixer" ? (
          engine ? (
            <Mixer engine={engine} bpm={bpm} />
          ) : (
            <p className="player-status">Loading stems…</p>
          )
        ) : null}
        {tab === "lyrics" ? (
          <div role="tabpanel" aria-labelledby="song-tab-lyrics">
            {editing ? (
              <LyricsEditor
                title={title}
                initialText={lyricText ?? lyricsToText(lyrics)}
                canRevert={Boolean(lyricText && heardLyrics)}
                onSave={saveText}
                onRevert={revert}
                onClose={() => setEditing(false)}
              />
            ) : (
              <LyricsView words={words} time={time} onSeek={engine ? (seconds) => engine.seek(seconds) : undefined} />
            )}
          </div>
        ) : null}
        {tab === "chords" ? (
          <div role="tabpanel" aria-labelledby="song-tab-chords">
            <ChordsView beats={beats} time={time} />
          </div>
        ) : null}
      </div>
    </section>
  );
}

function urlsFor(stems: Record<StemId, AudioBuffer>, durationSec: number): Record<StemId, string> {
  const urls = {} as Record<StemId, string>;
  for (const id of STEM_IDS) {
    const stem = stems[id];
    const blob = stem && stem.length > 0 ? audioBufferToWav(stem) : silentWav(durationSec);
    urls[id] = URL.createObjectURL(blob);
  }
  return urls;
}

function revoke(urls: Record<StemId, string>): void {
  for (const id of STEM_IDS) {
    const url = urls[id];
    if (url) URL.revokeObjectURL(url);
  }
}
