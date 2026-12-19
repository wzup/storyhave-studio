import { describe, expect, it } from "vitest";
import type { AnalysisResult } from "../src/schemas/pipeline.js";
import { lintAnalysisCopy } from "../src/utils/copyLinter.js";

function makeValidAnalysis(): AnalysisResult {
  return {
    steps: [
      {
        step: 1,
        action: "Open Telegram",
        vid_start: 0,
        vid_end: 5,
        vo_line: "Want to preview an IG story privately without showing up? Open Telegram.",
      },
      {
        step: 2,
        action: "Search storyhave_bot",
        vid_start: 5,
        vid_end: 12,
        vo_line: "Type storyhave_bot in the search bar and tap the bot.",
      },
      {
        step: 3,
        action: "Tap Start",
        vid_start: 12,
        vid_end: 15,
        vo_line: "Tap Start to activate your free anonymous preview.",
      },
      {
        step: 4,
        action: "Switch to Instagram",
        vid_start: 15,
        vid_end: 19,
        vo_line: "Now swipe over to Instagram and open the profile.",
      },
      {
        step: 5,
        action: "Copy profile URL",
        vid_start: 19,
        vid_end: 25,
        vo_line: "Tap the three dots and hit Copy Profile URL.",
      },
      {
        step: 6,
        action: "Paste URL and send",
        vid_start: 25,
        vid_end: 31,
        vo_line: "Paste it right into storyhave_bot and tap Go.",
      },
      {
        step: 7,
        action: "Stories load",
        vid_start: 31,
        vid_end: 38,
        vo_line: "Every current story pops up instantly. Just search storyhave_bot.",
      },
    ],
    hook_banner_text: "VIEW IG STORIES PRIVATELY",
    tiktok_caption: "Free private IG story preview right inside Telegram — search storyhave_bot.",
    hashtags: ["#techtips", "#instagramtips", "#telegrambot", "#privacy"],
    pinned_comment: "Just search storyhave_bot in Telegram — takes 10 seconds.",
  };
}

describe("lintAnalysisCopy", () => {
  it("passes clean privacy-framed copy with single CTA", () => {
    const report = lintAnalysisCopy(makeValidAnalysis());
    expect(report.ok).toBe(true);
    expect(report.violations).toHaveLength(0);
  });

  it("blocks morphological variants of surveillance/hacking words", () => {
    const bad = makeValidAnalysis();
    bad.steps[0]!.vo_line = "Stop stalking your ex manually and use this instead.";
    bad.tiktok_caption = "No more snooping or spying on Instagram.";
    const report = lintAnalysisCopy(bad);
    expect(report.ok).toBe(false);
    expect(report.violations.length).toBeGreaterThanOrEqual(3);
  });

  it("blocks raw https URLs, 'link in bio' 0-follower dead CTAs, and split storyhave.com CTA", () => {
    const bad = makeValidAnalysis();
    bad.tiktok_caption = "Check https://storyhave.com or click the link in bio!";
    const report = lintAnalysisCopy(bad);
    expect(report.ok).toBe(false);
    const rules = report.violations.map((v) => v.rule);
    expect(rules).toContain("off_platform_spam_or_dead_cta");
    expect(rules).toContain("single_cta_violation");
  });
});
