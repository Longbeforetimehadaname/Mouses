import { useEffect, useMemo, useRef } from "react";
import type { LyricWord } from "../types";
import "./player.css";

/** Used only when the words carry no line breaks (songs saved before lines existed). */
const WORDS_PER_LINE = 6;
/** Light the word a moment early: eyes need a beat to find it, and late feels wrong. */
const LEAD_SEC = 0.1;

export function LyricsView({
  words,
  time,
  onSeek,
}: {
  words: LyricWord[];
  time: number;
  /** Tap a word to play from it. */
  onSeek?: (seconds: number) => void;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLParagraphElement>(null);

  // Lines as index ranges into `words`.
  const lines = useMemo(() => {
    const ranges: { start: number; end: number }[] = [];
    const marked = words.some((word) => word.lineStart);
    for (let i = 0; i < words.length; i++) {
      const breakHere = i === 0 || (marked ? Boolean(words[i]?.lineStart) : i % WORDS_PER_LINE === 0);
      if (breakHere) ranges.push({ start: i, end: i + 1 });
      else {
        const last = ranges[ranges.length - 1];
        if (last) last.end = i + 1;
      }
    }
    return ranges;
  }, [words]);

  const now = time + LEAD_SEC;

  // The word being sung, and the last word that has started (for the line and the past).
  const { activeIndex, reachedIndex } = useMemo(() => {
    let active = -1;
    let reached = -1;
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      if (!word || word.start > now) break;
      reached = i;
      if (now <= word.end) active = i;
    }
    return { activeIndex: active, reachedIndex: reached };
  }, [words, now]);

  const activeLine = useMemo(() => {
    if (reachedIndex < 0) return -1;
    return lines.findIndex((line) => reachedIndex >= line.start && reachedIndex < line.end);
  }, [lines, reachedIndex]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || activeLine < 0) return;

    const center = () => {
      const el = lineRef.current;
      if (!el) return;
      const sRect = scroller.getBoundingClientRect();
      const eRect = el.getBoundingClientRect();
      if (sRect.height === 0 || eRect.height === 0) return;
      // Keep the current line a little above the middle, so the next lines are visible.
      const delta = eRect.top + eRect.height / 2 - (sRect.top + sRect.height * 0.4);
      if (Math.abs(delta) < 1) return;
      scroller.scrollTo({ top: scroller.scrollTop + delta, behavior: scrollBehavior() });
    };

    center();
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) center();
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [activeLine]);

  if (words.length === 0) {
    return (
      <div className="lyrics-view is-empty">
        <p>Lyrics will show up here after the song is processed.</p>
      </div>
    );
  }

  return (
    <div className="lyrics-view" ref={scrollerRef}>
      {lines.map((line, lineIndex) => {
        const lineClass =
          lineIndex === activeLine ? " is-current-line" : lineIndex < activeLine ? " is-past-line" : "";
        return (
          <p
            className={`lyric-line${lineClass}`}
            key={line.start}
            ref={lineIndex === activeLine ? lineRef : undefined}
          >
            {words.slice(line.start, line.end).map((word, offset) => {
              const index = line.start + offset;
              const active = index === activeIndex;
              const past = !active && index <= reachedIndex;
              const className = active ? "lyric-word is-current" : past ? "lyric-word is-past" : "lyric-word";
              if (!onSeek) {
                return (
                  <span key={index} className={className} aria-current={active ? "true" : undefined}>
                    {word.text}
                  </span>
                );
              }
              return (
                <button
                  type="button"
                  key={index}
                  className={className}
                  aria-current={active ? "true" : undefined}
                  onClick={() => onSeek(Math.max(0, word.start - 0.05))}
                >
                  {word.text}
                </button>
              );
            })}
          </p>
        );
      })}
    </div>
  );
}

function scrollBehavior(): ScrollBehavior {
  if (typeof window === "undefined") return "auto";
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}
