import type {
  AnalysisResult,
  ElasticPlanStep,
  StepItem,
  WarpZone,
} from "../schemas/pipeline.js";

export const TARGET_FPS = 30;
export const BREATH_PAUSE_SEC = 0.15;
export const MIN_NORMAL_SPEED = 0.85;
export const MAX_NORMAL_SPEED = 2.5;
export const DEFAULT_EDGE_SPEED = 1.2;
export const MAX_UNIFORM_SPEED = 6.0;
export const MAX_MIDDLE_SPEED = 8.0;
export const MAX_RECOMMENDED_FREEZE_SEC = 2.0;

/**
 * Sanitizes Gemini step boundaries against actual video duration so downstream
 * elastic sync never hits inverted intervals, out-of-bounds timestamps, or invalid
 * idle_middle slices.
 */
export function sanitizeTimeline(
  analysis: AnalysisResult,
  videoDurationSec: number
): AnalysisResult {
  const sorted = [...analysis.steps].sort((a, b) => a.step - b.step);
  const minStepDur = 0.25;
  const sanitizedSteps: StepItem[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i]!;
    const prevEnd = i === 0 ? 0 : (sanitizedSteps[i - 1]?.vid_end ?? 0);

    let vidStart = Math.max(prevEnd, Math.min(s.vid_start, videoDurationSec - minStepDur));
    if (i === 0 && vidStart > 0.5) {
      // Preserve clean start if model started slightly late, otherwise keep exact cue
      vidStart = Math.max(0, Math.min(s.vid_start, videoDurationSec - minStepDur));
    }

    const remainingSteps = sorted.length - 1 - i;
    const maxAllowedEnd = videoDurationSec - remainingSteps * minStepDur;
    let vidEnd = Math.min(Math.max(s.vid_end, vidStart + minStepDur), Math.max(vidStart + minStepDur, maxAllowedEnd));

    // Close tiny gaps (< 0.15s) between consecutive steps cleanly
    if (i > 0 && vidStart - prevEnd > 0 && vidStart - prevEnd < 0.15) {
      vidStart = prevEnd;
    }

    // Validate optional idle_middle bounds strictly inside [vidStart + 0.25, vidEnd - 0.25]
    let idleStart: number | null = null;
    let idleEnd: number | null = null;
    if (
      typeof s.idle_middle_start === "number" &&
      typeof s.idle_middle_end === "number" &&
      s.idle_middle_start >= vidStart + 0.25 &&
      s.idle_middle_end <= vidEnd - 0.25 &&
      s.idle_middle_end - s.idle_middle_start >= 0.3
    ) {
      idleStart = Number(s.idle_middle_start.toFixed(3));
      idleEnd = Number(s.idle_middle_end.toFixed(3));
    }

    sanitizedSteps.push({
      ...s,
      step: i + 1,
      vid_start: Number(vidStart.toFixed(3)),
      vid_end: Number(vidEnd.toFixed(3)),
      idle_middle_start: idleStart,
      idle_middle_end: idleEnd,
    });
  }

  return {
    ...analysis,
    steps: sanitizedSteps,
  };
}

/**
 * Snaps desired audio duration + breath pause onto an exact 30fps integer frame grid
 * so concatenated video segments and audio segments maintain 0.000ms cumulative drift.
 */
export function snapDurationToFrames(
  audioDurationSec: number,
  breathPauseSec = BREATH_PAUSE_SEC,
  fps = TARGET_FPS
): { targetFrames: number; targetDurationSec: number } {
  const rawTarget = Math.max(0.2, audioDurationSec + breathPauseSec);
  const targetFrames = Math.ceil(rawTarget * fps);
  return {
    targetFrames,
    targetDurationSec: Number((targetFrames / fps).toFixed(6)),
  };
}

/**
 * Solves a single step's elastic video-to-audio warp strategy deterministically across
 * all 3 speed regimes with crash-proof edge-case guards (never negative middle budgets).
 */
export function solveElasticStep(params: {
  step: StepItem;
  audioDurationSec: number;
  cumulativeStartSec: number;
  breathPauseSec?: number;
  fps?: number;
}): ElasticPlanStep {
  const { step, audioDurationSec, cumulativeStartSec } = params;
  const fps = params.fps ?? TARGET_FPS;
  const breathPauseSec = params.breathPauseSec ?? BREATH_PAUSE_SEC;

  const vidStart = step.vid_start;
  const vidEnd = step.vid_end;
  const rawVideoDurationSec = Number(Math.max(0.1, vidEnd - vidStart).toFixed(4));

  const { targetFrames, targetDurationSec } = snapDurationToFrames(
    audioDurationSec,
    breathPauseSec,
    fps
  );

  const speedRatio = Number((rawVideoDurationSec / targetDurationSec).toFixed(4));
  const warnings: string[] = [];

  // Regime 3: Short-Action Freeze-Pad (R_i < 0.85)
  if (speedRatio < MIN_NORMAL_SPEED) {
    const freezePadDurationSec = Number(Math.max(0, targetDurationSec - rawVideoDurationSec).toFixed(4));
    if (freezePadDurationSec > MAX_RECOMMENDED_FREEZE_SEC) {
      warnings.push(
        `Step ${step.step}: freeze-pad is ${freezePadDurationSec.toFixed(2)}s (> ${MAX_RECOMMENDED_FREEZE_SEC}s). Consider shortening vo_line.`
      );
    }
    return {
      step: step.step,
      mode: "freeze_pad",
      vidStart,
      vidEnd,
      rawVideoDurationSec,
      audioDurationSec,
      targetFrames,
      targetDurationSec,
      cumulativeStartSec,
      speedRatio,
      freezePadDurationSec,
      zones: [{ label: "full", srcStart: vidStart, srcEnd: vidEnd, speed: 1.0 }],
      warnings,
    };
  }

  // Regime 1: Normal Speed-Ramp (0.85 <= R_i <= 2.5)
  if (speedRatio <= MAX_NORMAL_SPEED) {
    return {
      step: step.step,
      mode: "normal",
      vidStart,
      vidEnd,
      rawVideoDurationSec,
      audioDurationSec,
      targetFrames,
      targetDurationSec,
      cumulativeStartSec,
      speedRatio,
      freezePadDurationSec: 0,
      zones: [{ label: "full", srcStart: vidStart, srcEnd: vidEnd, speed: speedRatio }],
      warnings,
    };
  }

  // Regime 2: Heavy Dead-Time Compression (R_i > 2.5)
  // Prefer Gemini's explicit idle_middle bounds; otherwise preserve up to 0.8s (max 25% each) at head/tail.
  const hasExplicitIdle =
    typeof step.idle_middle_start === "number" &&
    typeof step.idle_middle_end === "number" &&
    step.idle_middle_start > vidStart + 0.2 &&
    step.idle_middle_end < vidEnd - 0.2 &&
    step.idle_middle_end - step.idle_middle_start >= 0.25;

  const leadDur = hasExplicitIdle
    ? step.idle_middle_start! - vidStart
    : Math.min(0.8, rawVideoDurationSec * 0.25);
  const tailDur = hasExplicitIdle
    ? vidEnd - step.idle_middle_end!
    : Math.min(0.8, rawVideoDurationSec * 0.25);
  const midStart = vidStart + leadDur;
  const midEnd = vidEnd - tailDur;
  const midDur = midEnd - midStart;

  // Attempt 3-zone compression with edge speed 1.2x (or raise edge speed up to 2.0x if tight)
  let chosenZones: WarpZone[] | null = null;
  for (const edgeSpeed of [DEFAULT_EDGE_SPEED, 1.5, 1.8, 2.0]) {
    if (midDur < 0.25) break;
    const edgesOutTime = (leadDur + tailDur) / edgeSpeed;
    const midBudget = targetDurationSec - edgesOutTime;
    if (midBudget <= 0.12) continue;

    const midSpeed = midDur / midBudget;
    if (midSpeed >= 1.5 && midSpeed <= MAX_MIDDLE_SPEED) {
      chosenZones = [
        { label: "lead", srcStart: Number(vidStart.toFixed(4)), srcEnd: Number(midStart.toFixed(4)), speed: edgeSpeed },
        { label: "middle", srcStart: Number(midStart.toFixed(4)), srcEnd: Number(midEnd.toFixed(4)), speed: Number(midSpeed.toFixed(4)) },
        { label: "tail", srcStart: Number(midEnd.toFixed(4)), srcEnd: Number(vidEnd.toFixed(4)), speed: edgeSpeed },
      ];
      break;
    }
  }

  if (!chosenZones) {
    // Graceful fallback: uniform compression capped at MAX_UNIFORM_SPEED
    const clampedSpeed = Math.min(speedRatio, MAX_UNIFORM_SPEED);
    if (speedRatio > MAX_UNIFORM_SPEED) {
      warnings.push(
        `Step ${step.step}: required speed ${speedRatio.toFixed(2)}x exceeded ${MAX_UNIFORM_SPEED}x cap; clamped to ${clampedSpeed.toFixed(2)}x.`
      );
    }
    chosenZones = [{ label: "full", srcStart: vidStart, srcEnd: vidEnd, speed: Number(clampedSpeed.toFixed(4)) }];
  }

  return {
    step: step.step,
    mode: "heavy_compress",
    vidStart,
    vidEnd,
    rawVideoDurationSec,
    audioDurationSec,
    targetFrames,
    targetDurationSec,
    cumulativeStartSec,
    speedRatio,
    freezePadDurationSec: 0,
    zones: chosenZones,
    warnings,
  };
}

export function buildElasticPlan(
  steps: StepItem[],
  audioDurationsSec: number[],
  fps = TARGET_FPS
): ElasticPlanStep[] {
  if (steps.length !== audioDurationsSec.length) {
    throw new Error(
      `Step count (${steps.length}) does not match audio duration count (${audioDurationsSec.length}).`
    );
  }

  const plan: ElasticPlanStep[] = [];
  let cursor = 0;

  for (let i = 0; i < steps.length; i++) {
    const solved = solveElasticStep({
      step: steps[i]!,
      audioDurationSec: audioDurationsSec[i]!,
      cumulativeStartSec: Number(cursor.toFixed(6)),
      fps,
    });
    plan.push(solved);
    cursor += solved.targetDurationSec;
  }

  return plan;
}
