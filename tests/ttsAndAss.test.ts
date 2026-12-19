import { describe, expect, it } from "vitest";
import { formatAssTime, generateAssSubtitles } from "../src/ffmpeg/assGenerator.js";
import {
  applyTokenLock,
  charactersToWordTimestamps,
  prepareTtsText,
  shiftWordTimestamps,
} from "../src/providers/tts/types.js";

describe("TTS pronunciation, alignment & token-lock", () => {
  it("converts brand handle to natural spoken TTS text", () => {
    expect(prepareTtsText("Search @storyhave_bot inside Telegram.")).toBe(
      "Search Story Have bot inside Telegram."
    );
  });

  it("converts ElevenLabs character timestamps into word timestamps", () => {
    const chars = ["S", "t", "o", "r", "y", " ", "H", "a", "v", "e", " ", "b", "o", "t"];
    const starts = [0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75];
    const ends = [0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.85];
    const words = charactersToWordTimestamps(chars, starts, ends);
    expect(words).toHaveLength(3);
    expect(words[0]).toEqual({ word: "Story", start: 0.1, end: 0.35 });
    expect(words[2]).toEqual({ word: "bot", start: 0.65, end: 0.85 });

    const locked = applyTokenLock(words, "Search storyhave_bot!");
    expect(locked).toEqual([{ word: "storyhave_bot", start: 0.1, end: 0.85 }]);
  });

  it("shifts word timestamps cleanly after exact audio lead-in trimming", () => {
    const shifted = shiftWordTimestamps(
      [
        { word: "Open", start: 0.22, end: 0.55 },
        { word: "Telegram", start: 0.58, end: 1.12 },
      ],
      0.19,
      1.0
    );
    expect(shifted[0]?.start).toBeCloseTo(0.03, 3);
    expect(shifted[1]?.end).toBeCloseTo(0.93, 3);
  });
});

describe("ASS Subtitle & Hook Banner Generator", () => {
  it("formats ASS centisecond timestamps accurately", () => {
    expect(formatAssTime(0)).toBe("0:00:00.00");
    expect(formatAssTime(65.436)).toBe("0:01:05.44");
  });

  it("emits 1080x1920 PlayRes, dual safe-zone margins, hook banner, and active-word highlight", () => {
    const ass = generateAssSubtitles({
      hookBannerText: "Private IG Story Hack-Free Preview",
      hookBannerDurationSec: 2.2,
      words: [
        { word: "Search", start: 0.1, end: 0.4 },
        { word: "storyhave_bot", start: 0.42, end: 1.05 },
        { word: "now.", start: 1.08, end: 1.35 },
      ],
    });
    expect(ass).toContain("PlayResX: 1080");
    expect(ass).toContain("PlayResY: 1920");
    expect(ass).toContain(",2,90,160,520,1"); // Caption dual safe-zone
    expect(ass).toContain("Dialogue: 1,0:00:00.00,0:00:02.20,HookBanner");
    expect(ass).toContain("{\\c&H0000EAFF&\\fscx106\\fscy106}storyhave_bot");
  });
});
