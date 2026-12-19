import { describe, expect, it } from "vitest";
import {
  buildElasticPlan,
  sanitizeTimeline,
  snapDurationToFrames,
  solveElasticStep,
} from "../src/ffmpeg/elasticSolver.js";
import type { AnalysisResult, StepItem } from "../src/schemas/pipeline.js";

describe("snapDurationToFrames", () => {
  it("snaps duration + breath pause onto exact 30fps integer frames", () => {
    const res = snapDurationToFrames(2.0, 0.15, 30);
    expect(res.targetFrames).toBe(65); // ceil(2.15 * 30 = 64.5) = 65
    expect(res.targetDurationSec).toBeCloseTo(65 / 30, 5);
  });
});

describe("solveElasticStep", () => {
  it("uses normal single-zone warp when 0.85 <= R <= 2.5", () => {
    const step: StepItem = {
      step: 1,
      action: "Open Telegram",
      vid_start: 0,
      vid_end: 4.0,
      vo_line: "Open Telegram right now.",
    };
    const plan = solveElasticStep({ step, audioDurationSec: 2.35, cumulativeStartSec: 0 });
    expect(plan.mode).toBe("normal");
    expect(plan.zones).toHaveLength(1);
    expect(plan.speedRatio).toBeGreaterThanOrEqual(0.85);
    expect(plan.speedRatio).toBeLessThanOrEqual(2.5);
  });

  it("uses 3-zone heavy compression preferring explicit idle_middle bounds", () => {
    const step: StepItem = {
      step: 2,
      action: "Type storyhave_bot in search bar",
      vid_start: 4.0,
      vid_end: 14.0,
      vo_line: "Search storyhave_bot in Telegram.",
      idle_middle_start: 5.0,
      idle_middle_end: 13.0,
    };
    const plan = solveElasticStep({ step, audioDurationSec: 2.85, cumulativeStartSec: 2.5 });
    expect(plan.mode).toBe("heavy_compress");
    expect(plan.zones).toHaveLength(3);
    expect(plan.zones[0]?.label).toBe("lead");
    expect(plan.zones[1]?.label).toBe("middle");
    expect(plan.zones[2]?.label).toBe("tail");
    expect(plan.zones[1]!.speed).toBeGreaterThan(2.5);
    // Verify total output duration of 3 zones matches targetDurationSec tightly
    const computedOut = plan.zones.reduce((sum, z) => sum + (z.srcEnd - z.srcStart) / z.speed, 0);
    expect(computedOut).toBeCloseTo(plan.targetDurationSec, 2);
  });

  it("never crashes with negative middle time budget when V_i is short and R_i > 2.5", () => {
    const step: StepItem = {
      step: 3,
      action: "Quick load",
      vid_start: 10.0,
      vid_end: 13.0, // V_i = 3.0s
      vo_line: "Tap Start.",
    };
    // T_i ~ 1.1s -> R_i ~ 2.73 > 2.5, where hardcoded 0.8+0.8 at 1.2x = 1.333s > 1.1s!
    const plan = solveElasticStep({ step, audioDurationSec: 0.95, cumulativeStartSec: 5.0 });
    expect(plan.mode).toBe("heavy_compress");
    for (const z of plan.zones) {
      expect(z.speed).toBeGreaterThan(0);
      expect(z.srcEnd).toBeGreaterThan(z.srcStart);
    }
  });

  it("uses freeze_pad with push-in zoom when R < 0.85 and warns on long freezes", () => {
    const step: StepItem = {
      step: 4,
      action: "Tap Start",
      vid_start: 14.0,
      vid_end: 14.6, // 0.6s tap
      vo_line: "Tap Start and watch how fast this sets up for you automatically.",
    };
    const plan = solveElasticStep({ step, audioDurationSec: 3.5, cumulativeStartSec: 8.0 });
    expect(plan.mode).toBe("freeze_pad");
    expect(plan.zones[0]?.speed).toBe(1.0);
    expect(plan.freezePadDurationSec).toBeGreaterThan(2.0);
    expect(plan.warnings.length).toBeGreaterThan(0);
  });
});

describe("buildElasticPlan & sanitizeTimeline", () => {
  it("produces zero cumulative drift across frame-snapped steps", () => {
    const steps: StepItem[] = [
      { step: 1, action: "A", vid_start: 0, vid_end: 5, vo_line: "One" },
      { step: 2, action: "B", vid_start: 5, vid_end: 12, vo_line: "Two" },
      { step: 3, action: "C", vid_start: 12, vid_end: 16, vo_line: "Three" },
    ];
    const plan = buildElasticPlan(steps, [2.11, 3.07, 1.83], 30);
    let expectedOffset = 0;
    for (const p of plan) {
      expect(p.cumulativeStartSec).toBeCloseTo(expectedOffset, 5);
      expect(p.targetDurationSec).toBeCloseTo(p.targetFrames / 30, 5);
      expectedOffset += p.targetDurationSec;
    }
  });

  it("clamps out-of-bounds timestamps and strips invalid idle_middle ranges", () => {
    const raw: AnalysisResult = {
      steps: [
        {
          step: 1,
          action: "Open",
          vid_start: 0,
          vid_end: 10,
          vo_line: "Open Telegram",
          idle_middle_start: 9.9,
          idle_middle_end: 10.5, // invalid
        },
        {
          step: 2,
          action: "Finish",
          vid_start: 9.5, // overlaps previous
          vid_end: 50, // exceeds actual 20s duration
          vo_line: "Search storyhave_bot",
        },
      ],
      hook_banner_text: "PRIVATE IG VIEW",
      tiktok_caption: "Search storyhave_bot in Telegram",
      hashtags: ["#telegram", "#instagram", "#tech"],
      pinned_comment: "Search storyhave_bot on Telegram",
    };
    const clean = sanitizeTimeline(raw, 20);
    expect(clean.steps[0]?.idle_middle_start).toBeNull();
    expect(clean.steps[1]?.vid_start).toBeGreaterThanOrEqual(clean.steps[0]!.vid_end);
    expect(clean.steps[1]?.vid_end).toBeLessThanOrEqual(20);
  });
});
