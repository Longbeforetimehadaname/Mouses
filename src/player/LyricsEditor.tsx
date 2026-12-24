import { useEffect, useRef, useState } from "react";
import type { JSX } from "react/jsx-runtime";
import { isLyricTextFile, searchLyrics, type LyricMatch } from "../lyrics/lrclib";

/**
 * Give a song its real lyrics: paste them, open a .txt/.lrc file, or search LRCLIB.
 * Nothing replaces the current lyrics until "Use these lyrics" is tapped.
 */
export function LyricsEditor(props: {
  title: string;
  initialText: string;
  canRevert: boolean;
  onSave: (text: string) => Promise<void>;
  onRevert: () => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const [text, setText] = useState(props.initialText);
  const [query, setQuery] = useState(props.title);
  const [results, setResults] = useState<LyricMatch[] | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  async function find() {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setSearching(true);
    setNote(null);
    try {
      const found = await searchLyrics(query, controller.signal);
      setResults(found);
      setPicked(null);
      if (found.length === 0) setNote({ text: "No lyrics found. Try the artist and title.", error: false });
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "AbortError") return;
      setNote({ text: caught instanceof Error ? caught.message : "The search failed.", error: true });
    } finally {
      if (abortRef.current === controller) setSearching(false);
    }
  }

  function pick(match: LyricMatch) {
    setPicked(match.id);
    // Line timestamps help the timing, so the LRC version is used when there is one.
    setText(match.syncedLyrics.trim() ? match.syncedLyrics : match.plainLyrics);
    setNote({
      text: match.syncedLyrics.trim()
        ? "Loaded with line times in [brackets]; leave them in, they help the timing. Check the words, then tap Use these lyrics."
        : "Loaded. Check the words, then tap Use these lyrics.",
      error: false,
    });
  }

  async function readFile(file: File) {
    if (!isLyricTextFile(file)) {
      setNote({ text: "Choose a .txt or .lrc file.", error: true });
      return;
    }
    try {
      const content = await file.text();
      if (!content.trim()) {
        setNote({ text: "That file is empty.", error: true });
        return;
      }
      setText(content);
      setNote({ text: "Loaded. Check the words, then tap Use these lyrics.", error: false });
    } catch {
      setNote({ text: "Could not read that file.", error: true });
    }
  }

  async function run(action: () => Promise<void>) {
    setSaving(true);
    setNote(null);
    try {
      await action();
    } catch (caught) {
      setNote({ text: caught instanceof Error && caught.message ? caught.message : "Could not save the lyrics.", error: true });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="lyric-editor" aria-label="Song lyrics">
      <h2>Lyrics for this song</h2>
      <p className="lyric-note">
        Automatic lyrics are only mostly right. Paste the real lyrics, open a text file, or find them online; they
        are then timed to the singing automatically.
      </p>
      <div className="lyric-row">
        <input
          type="search"
          value={query}
          aria-label="Search for lyrics"
          placeholder="Artist and title"
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void find();
          }}
        />
        <button type="button" className="lyric-button" disabled={searching || !query.trim()} onClick={() => void find()}>
          {searching ? "Searching…" : "Find lyrics"}
        </button>
      </div>
      {results && results.length > 0 ? (
        <ul className="lyric-results" aria-label="Search results from LRCLIB">
          {results.map((match) => (
            <li key={match.id}>
              <button
                type="button"
                className={picked === match.id ? "is-picked" : undefined}
                aria-pressed={picked === match.id}
                onClick={() => pick(match)}
              >
                {match.trackName}
                <small>
                  {[match.artistName, match.albumName, formatLength(match.durationSec), match.syncedLyrics ? "line times" : ""]
                    .filter(Boolean)
                    .join(" · ")}
                </small>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <textarea
        value={text}
        aria-label="Lyric text, one sung line per line"
        placeholder="Paste the lyrics here, one line per sung line."
        onChange={(event) => setText(event.currentTarget.value)}
      />
      <div className="lyric-row">
        <button
          type="button"
          className="lyric-button is-primary"
          disabled={saving || !text.trim()}
          onClick={() => void run(() => props.onSave(text))}
        >
          {saving ? "Timing…" : "Use these lyrics"}
        </button>
        <label className="lyric-button lyric-file">
          Open file
          <input
            type="file"
            accept=".txt,.lrc,text/plain"
            onChange={(event) => {
              const input = event.currentTarget;
              const file = input.files?.[0];
              input.value = "";
              if (file) void readFile(file);
            }}
          />
        </label>
        {props.canRevert ? (
          <button type="button" className="lyric-button" disabled={saving} onClick={() => void run(props.onRevert)}>
            Back to automatic
          </button>
        ) : null}
        <button type="button" className="lyric-button" disabled={saving} onClick={props.onClose}>
          Cancel
        </button>
      </div>
      {note ? (
        <p className={note.error ? "lyric-note is-error" : "lyric-note"} role={note.error ? "alert" : "status"}>
          {note.text}
        </p>
      ) : null}
      <p className="lyric-note">Searches send only the text in the search box to lrclib.net.</p>
    </section>
  );
}

function formatLength(seconds: number): string {
  if (!(seconds > 0)) return "";
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
