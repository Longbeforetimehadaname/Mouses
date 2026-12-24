/**
 * LRCLIB (https://lrclib.net) is a free, open lyrics database with no key. It
 * allows requests from any web page. Called only when the user taps "Find lyrics",
 * with the search text the user can see and edit.
 */
export type LyricMatch = {
  id: number;
  trackName: string;
  artistName: string;
  albumName: string;
  durationSec: number;
  plainLyrics: string;
  /** LRC text with line timestamps, when LRCLIB has it. */
  syncedLyrics: string;
};

export async function searchLyrics(query: string, signal?: AbortSignal): Promise<LyricMatch[]> {
  const text = query.trim();
  if (!text) return [];
  const url = `https://lrclib.net/api/search?q=${encodeURIComponent(text)}`;
  let response: Response;
  try {
    response = await fetch(url, signal ? { signal } : {});
  } catch (caught) {
    if (caught instanceof DOMException && caught.name === "AbortError") throw caught;
    throw new Error("Could not reach the lyrics search. Check the connection.");
  }
  if (!response.ok) throw new Error(`The lyrics search answered ${response.status}.`);
  const body: unknown = await response.json();
  if (!Array.isArray(body)) return [];
  const matches: LyricMatch[] = [];
  for (const entry of body) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const plain = typeof record.plainLyrics === "string" ? record.plainLyrics : "";
    const synced = typeof record.syncedLyrics === "string" ? record.syncedLyrics : "";
    if (record.instrumental === true || (!plain.trim() && !synced.trim())) continue;
    matches.push({
      id: typeof record.id === "number" ? record.id : matches.length,
      trackName: typeof record.trackName === "string" ? record.trackName : "Unknown title",
      artistName: typeof record.artistName === "string" ? record.artistName : "",
      albumName: typeof record.albumName === "string" ? record.albumName : "",
      durationSec: typeof record.duration === "number" ? record.duration : 0,
      plainLyrics: plain,
      syncedLyrics: synced,
    });
  }
  return matches.slice(0, 12);
}

/** A .txt or .lrc name, or the text/plain type iPhone Safari sometimes sends alone. */
export function isLyricTextFile(file: Pick<File, "name" | "type">): boolean {
  const name = file.name.trim().toLowerCase();
  if (name.endsWith(".txt") || name.endsWith(".lrc")) return true;
  const type = file.type.trim().toLowerCase();
  return type === "text/plain" || type.startsWith("text/plain;");
}
