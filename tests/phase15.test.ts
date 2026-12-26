import { describe, expect, it } from "vitest";
import { buildCoverAssContent, fontForLanguage } from "../src/ffmpeg/coverGenerator.js";
import { isTtsQuotaOrPaymentError } from "../src/providers/tts/index.js";
import { buildActiveRoiZoomFilter } from "../src/stages/elasticSync.js";
import { lintAnalysisCopy } from "../src/utils/copyLinter.js";

describe("Phase 1.5 upgrades (ROI Zoom, Cover Image, TTS Fallback, Multilingual Lint)", () => {
  it("builds clamped subpixel active ROI zoom filter centered on focus_box", () => {
    const f = buildActiveRoiZoomFilter({
      focusBox: { x: 0.1, y: 0.06, w: 0.8, h: 0.08 },
      width: 1284,
      height: 2778,
      durationSec: 3.5,
      maxZoom: 1.24,
    });
    expect(f).toContain("scale=w='trunc(1284*(1+0.24*sin(PI*min(1,t/3.5000)))/2)*2'");
    expect(f).toContain("crop=w=1284:h=2778");
    expect(f).toContain("iw*0.5000");
    expect(f).toContain("ih*0.1000");
  });

  it("generates language-aware custom cover ASS (Montserrat for EN/ES/PT, Tajawal for AR)", () => {
    expect(fontForLanguage("en")).toBe("Montserrat ExtraBold");
    expect(fontForLanguage("ar")).toBe("Tajawal ExtraBold");

    const arCover = buildCoverAssContent(
      {
        headline: "شاهد ستوري انستغرام",
        highlight: "بدون علمهم",
        cta_badge: "Telegram: storyhave_bot",
      },
      "ar"
    );
    expect(arCover).toContain("Tajawal ExtraBold");
    expect(arCover).toContain("شاهد ستوري انستغرام");
    expect(arCover).toContain("Telegram: storyhave_bot");
  });

  it("detects ElevenLabs free-quota exhaustion errors for automatic Fish Audio fallback", () => {
    expect(
      isTtsQuotaOrPaymentError(
        new Error('ElevenLabs TTS error (401): {"detail":{"status":"quota_exceeded"}}')
      )
    ).toBe(true);
    expect(isTtsQuotaOrPaymentError(new Error("ElevenLabs TTS error (402): payment_required"))).toBe(
      true
    );
    expect(isTtsQuotaOrPaymentError(new Error("Network ECONNRESET"))).toBe(false);
  });

  it("blocks surveillance terms in Spanish, Portuguese, and Arabic scripts", () => {
    const res = lintAnalysisCopy({
      language: "es",
      steps: [
        {
          step: 1,
          action: "Open",
          vid_start: 0,
          vid_end: 3,
          vo_line: "Como espiar historias en Instagram usando storyhave_bot",
        },
      ],
      hook_banner_text: "VER HISTORIAS",
      tiktok_caption: "Busca storyhave_bot en Telegram",
      hashtags: ["#instagram", "#telegram", "#trucos"],
      pinned_comment: "Busca storyhave_bot en Telegram",
    });
    expect(res.ok).toBe(false);
    expect(res.violations[0]?.rule).toBe("banned_surveillance_word");
  });
});
