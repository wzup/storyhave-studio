import type { WordTimestamp } from "../../schemas/pipeline.js";

export interface TtsSynthesizeRequest {
  /** Pronunciation-friendly text sent to the TTS engine */
  ttsText: string;
  /** Canonical display text with exact brand handles (e.g. storyhave_bot) */
  displayText: string;
  previousText?: string;
  nextText?: string;
  seed?: number;
}

export interface TtsSynthesizeResult {
  audioBuffer: Buffer;
  format: "mp3" | "wav";
  /** Populated natively by ElevenLabs; undefined for providers needing external alignment */
  words?: WordTimestamp[];
  charsBilled: number;
}

export interface TTSProvider {
  readonly name: string;
  readonly voiceCacheKey: string;
  synthesize(request: TtsSynthesizeRequest): Promise<TtsSynthesizeResult>;
}

/**
 * Converts brand handles into natural spoken pronunciation for TTS engines so they
 * never read "underscore" aloud.
 */
export function prepareTtsText(displayText: string): string {
  return displayText
    .replaceAll("@storyhave_bot", "Story Have bot")
    .replaceAll("storyhave_bot", "Story Have bot")
    .replaceAll("StoryHave", "Story Have")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Converts ElevenLabs character-level alignment arrays into clean word-level timestamps.
 */
export function charactersToWordTimestamps(
  characters: string[],
  starts: number[],
  ends: number[]
): WordTimestamp[] {
  const words: WordTimestamp[] = [];
  let buf = "";
  let wordStart: number | null = null;
  let wordEnd = 0;

  const len = Math.min(characters.length, starts.length, ends.length);
  for (let i = 0; i < len; i++) {
    const ch = characters[i] ?? "";
    const st = starts[i] ?? 0;
    const en = ends[i] ?? st;

    if (/\s/.test(ch)) {
      if (buf.length > 0 && wordStart !== null) {
        words.push({ word: buf, start: wordStart, end: Math.max(wordEnd, wordStart + 0.02) });
        buf = "";
        wordStart = null;
      }
    } else {
      if (wordStart === null) wordStart = st;
      buf += ch;
      wordEnd = en;
    }
  }

  if (buf.length > 0 && wordStart !== null) {
    words.push({ word: buf, start: wordStart, end: Math.max(wordEnd, wordStart + 0.02) });
  }

  return words;
}

function normalizeToken(w: string): string {
  return w.toLowerCase().replace(/^[^a-z0-9@_]+|[^a-z0-9@_]+$/g, "");
}

/**
 * Deterministic token-lock post-processor:
 * Collapses spoken variants like ["Story", "Have", "bot"] or ["storyhave", "bot"]
 * back into canonical brand handles ("@storyhave_bot" or "storyhave_bot") while
 * preserving exact merged [start, end] timestamps.
 */
export function applyTokenLock(
  words: WordTimestamp[],
  expectedDisplayText: string
): WordTimestamp[] {
  const wantsAtHandle = /@storyhave_bot/i.test(expectedDisplayText);
  const canonicalHandle = wantsAtHandle ? "@storyhave_bot" : "storyhave_bot";

  const out: WordTimestamp[] = [];
  let i = 0;
  while (i < words.length) {
    const w0 = words[i]!;
    const n0 = normalizeToken(w0.word);
    const w1 = words[i + 1];
    const w2 = words[i + 2];
    const n1 = w1 ? normalizeToken(w1.word) : "";
    const n2 = w2 ? normalizeToken(w2.word) : "";

    // Match 3-token spoken sequence: "story" + "have" + "bot"
    if (n0 === "story" && (n1 === "have" || n1 === "half") && n2 === "bot" && w2) {
      const trailingPunct = /[.,!?]+$/.exec(w2.word)?.[0] ?? "";
      out.push({
        word: `${canonicalHandle}${trailingPunct}`,
        start: w0.start,
        end: w2.end,
      });
      i += 3;
      continue;
    }

    // Match 2-token sequence: "storyhave" + "bot"
    if ((n0 === "storyhave" || n0 === "@storyhave") && n1 === "bot" && w1) {
      const trailingPunct = /[.,!?]+$/.exec(w1.word)?.[0] ?? "";
      out.push({
        word: `${canonicalHandle}${trailingPunct}`,
        start: w0.start,
        end: w1.end,
      });
      i += 2;
      continue;
    }

    // Match 1-token variant: "storyhave_bot" / "storyhavebot"
    if (
      n0 === "storyhave_bot" ||
      n0 === "@storyhave_bot" ||
      n0 === "storyhavebot" ||
      n0 === "@storyhavebot"
    ) {
      const trailingPunct = /[.,!?]+$/.exec(w0.word)?.[0] ?? "";
      out.push({
        word: `${canonicalHandle}${trailingPunct}`,
        start: w0.start,
        end: w0.end,
      });
      i += 1;
      continue;
    }

    // Match 2-token brand name: "story" + "have" (not followed by "bot")
    if (n0 === "story" && n1 === "have" && w1) {
      const trailingPunct = /[.,!?]+$/.exec(w1.word)?.[0] ?? "";
      out.push({
        word: `StoryHave${trailingPunct}`,
        start: w0.start,
        end: w1.end,
      });
      i += 2;
      continue;
    }

    out.push(w0);
    i += 1;
  }

  return out;
}

/**
 * Shifts all word timestamps after exact lead-in audio trimming (`trimStartSec`)
 * and clamps to `[0, trimmedDurationSec]`.
 */
export function shiftWordTimestamps(
  words: WordTimestamp[],
  trimStartSec: number,
  trimmedDurationSec: number
): WordTimestamp[] {
  return words.map((w) => {
    const start = Math.max(0, Math.min(trimmedDurationSec, Number((w.start - trimStartSec).toFixed(4))));
    const end = Math.max(
      start + 0.02,
      Math.min(trimmedDurationSec, Number((w.end - trimStartSec).toFixed(4)))
    );
    return { word: w.word, start, end };
  });
}
