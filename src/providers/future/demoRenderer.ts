import type { StepItem } from "../../schemas/pipeline.js";

/**
 * Phase 2 Provider Contract: B-Roll & UI Demo Sources.
 * Supports interchangeable B-roll feeds behind or alongside AI avatar hooks:
 * - Real phone screen recordings (.MOV/.mp4)
 * - Filmed physical phone-in-hand B-roll clips
 * - Programmatic Playwright / Remotion mocked UI captures emitting ground-truth step timings
 */
export type BrollKind = "screen_recording" | "filmed_phone_broll" | "playwright_demo" | "remotion_demo";

export interface BrollAssetResult {
  kind: BrollKind;
  videoPath: string;
  durationSec: number;
  width: number;
  height: number;
  /**
   * Optional ground-truth step timeline (populated natively by Playwright/Remotion
   * or pre-annotated real recordings to skip Stage 1 Gemini timestamp estimation).
   */
  knownSteps?: StepItem[];
}

export interface DemoRenderer {
  readonly kind: BrollKind;
  render(params: {
    scenarioId: string;
    outputDir: string;
    targetWidth: number;
    targetHeight: number;
    targetFps: 30;
  }): Promise<BrollAssetResult>;
}
