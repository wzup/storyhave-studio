import { describe, expect, it } from "vitest";
import { buildElasticPlan } from "../src/ffmpeg/elasticSolver.js";
import { deduplicateAudioEvents, mapSourceTimeToOutputTime } from "../src/ffmpeg/timeMap.js";
import type { StepItem } from "../src/schemas/pipeline.js";

describe("mapSourceTimeToOutputTime", () => {
  it("maps source timestamps accurately across freeze_pad, normal, and 3-zone heavy_compress", () => {
    const steps: StepItem[] = [
      { step: 1, action: "Tap", vid_start: 0, vid_end: 1.5, vo_line: "One" },
      { step: 2, action: "Search", vid_start: 1.5, vid_end: 8.5, vo_line: "Two" },
      {
        step: 3,
        action: "Stories",
        vid_start: 8.5,
        vid_end: 23.5,
        idle_middle_start: 9.5,
        idle_middle_end: 20.5,
        vo_line: "Three",
      },
    ];
    const plan = buildElasticPlan(steps, [3.0, 3.35, 4.35], 30);

    // Step 1 is freeze_pad: 0.5s in source maps directly to 0.5s in output
    expect(mapSourceTimeToOutputTime(0.5, plan)).toBeCloseTo(0.5, 2);

    // Step 2 start maps exactly to Step 2 cumulativeStartSec
    expect(mapSourceTimeToOutputTime(1.5, plan)).toBeCloseTo(plan[1]!.cumulativeStartSec, 2);

    // Step 3 end maps cleanly to total reel end
    const totalDur = plan.reduce((s, p) => s + p.targetDurationSec, 0);
    expect(mapSourceTimeToOutputTime(23.5, plan)).toBeCloseTo(totalDur, 1);

    // Monotonicity check across all cues
    const tA = mapSourceTimeToOutputTime(9.2, plan)!;
    const tB = mapSourceTimeToOutputTime(15.0, plan)!;
    const tC = mapSourceTimeToOutputTime(22.0, plan)!;
    expect(tA).toBeLessThan(tB);
    expect(tB).toBeLessThan(tC);
  });
});

describe("deduplicateAudioEvents", () => {
  it("drops colliding rapid story pop-ups within minSpacingSec while keeping separate groups", () => {
    const kept = deduplicateAudioEvents(
      [
        { outTimeSec: 18.0, group: "story_pop", minSpacingSec: 0.55, payload: "pop1" },
        { outTimeSec: 18.25, group: "story_pop", minSpacingSec: 0.55, payload: "pop2_overlap" },
        { outTimeSec: 18.6, group: "story_pop", minSpacingSec: 0.55, payload: "pop3" },
        { outTimeSec: 18.3, group: "send_tap", minSpacingSec: 0.55, payload: "tap" },
      ],
      0.55
    );

    expect(kept.map((e) => e.payload)).toEqual(["pop1", "tap", "pop3"]);
  });
});
