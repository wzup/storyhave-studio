import type { FocusBox, FramingMode } from "../../schemas/pipeline.js";

/**
 * Phase 2 Provider Contract: Multi-Layer Layout Compositor.
 * - Phase 1 supports `"framed"` (default) and `"smart-crop"`.
 * - Phase 1.1 / Phase 2 extends cleanly to `"active_roi_zoom"` (dynamic zoom-in/out on
 *   active UI zones like search bar, Start button, Instagram Copy URL popup),
 *   `"pip_avatar_bottom_right"`, and `"split_screen_50_50"` without altering Stage 4's
 *   ASS safe-zone engine or broadcast audio mastering chain.
 */
export type CompositeLayoutMode =
  | FramingMode
  | "active_roi_zoom"
  | "pip_avatar_bottom_right"
  | "split_screen_50_50";

export interface LayoutCompositeInput {
  mode: CompositeLayoutMode;
  brollVideoLabel: string;
  avatarVideoLabel?: string;
  /** Optional per-step focus region for active_roi_zoom transitions */
  focusBox?: FocusBox | null;
  outputLabel: string;
}

export interface LayoutCompositor {
  readonly supportedModes: readonly CompositeLayoutMode[];
  buildFilterGraph(input: LayoutCompositeInput): string;
}
