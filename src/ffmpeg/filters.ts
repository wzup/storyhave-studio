import type { FramingMode } from "../schemas/pipeline.js";

export interface PerceptualEntropyParams {
  brightness: number; // [-0.02, +0.02]
  contrast: number; // [0.98, 1.02]
  saturation: number; // [0.98, 1.02]
  cropScale: number; // [1.01, 1.025]
  noiseStrength: number; // 2..3
}

export interface LoudnormMeasuredStats {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
}

/**
 * Escapes file paths for FFmpeg filter option values (e.g., ass=filename='...').
 */
export function escapeFilterPath(filePath: string): string {
  return filePath
    .replaceAll("\\", "\\\\")
    .replaceAll(":", "\\:")
    .replaceAll("'", "\\'")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]");
}

function randBetween(min: number, max: number, rng: () => number): number {
  return min + (max - min) * rng();
}

export function generateEntropyParams(rng: () => number = Math.random): PerceptualEntropyParams {
  return {
    brightness: Number(randBetween(-0.02, 0.02, rng).toFixed(4)),
    contrast: Number(randBetween(0.98, 1.02, rng).toFixed(4)),
    saturation: Number(randBetween(0.98, 1.02, rng).toFixed(4)),
    cropScale: Number(randBetween(1.01, 1.025, rng).toFixed(4)),
    noiseStrength: Math.round(randBetween(2, 3, rng)),
  };
}

/**
 * Builds the 1080x1920 framing filtergraph for an input stream labeled `[inLabel]`
 * and outputs `[outLabel]`:
 * - `framed`: preserves 100% of tall iPhone UI (zero top/bottom crop) centered on a
 *   blurred, dimmed 1080x1920 ambient background.
 * - `smart-crop`: edge-to-edge 1080x1920 crop biased slightly upward (38%) to trim
 *   redundant top status bar & bottom home indicator while keeping search/input visible.
 */
export function buildFramingFilter(
  inLabel: string,
  outLabel: string,
  mode: FramingMode
): string {
  if (mode === "smart-crop") {
    return `[${inLabel}]scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920:(iw-1080)/2:(ih-1920)*0.38,setsar=1[${outLabel}]`;
  }

  // Both "framed" and "active-roi-zoom" (where ROI zoom happens per-step in Stage 3)
  // wrap the razor-sharp phone screen over a blurred dimmed 1080x1920 backdrop.
  return [
    `[${inLabel}]split=2[_bg][_fg]`,
    `[_bg]scale=1080:1920:force_original_aspect_ratio=increase:flags=bilinear,crop=1080:1920,boxblur=24:6,eq=brightness=-0.22:saturation=0.82[_bg_blur]`,
    `[_fg]scale=1080:1920:force_original_aspect_ratio=decrease:flags=lanczos,pad=iw+8:ih:4:0:color=0x161616[_fg_fit]`,
    `[_bg_blur][_fg_fit]overlay=(W-w)/2:(H-h)/2,setsar=1[${outLabel}]`,
  ].join(";");
}

/**
 * Builds perceptual anti-duplicate entropy transforms + ASS subtitle burn-in.
 */
export function buildMasterVideoChain(params: {
  inLabel: string;
  outLabel: string;
  framingMode: FramingMode;
  assFilePath: string;
  fontsDir: string;
  entropy: PerceptualEntropyParams;
}): string {
  const { inLabel, outLabel, framingMode, assFilePath, fontsDir, entropy } = params;
  const framedStep = buildFramingFilter(inLabel, "_framed", framingMode);

  const cropW = Math.floor(1080 / entropy.cropScale / 2) * 2;
  const cropH = Math.floor(1920 / entropy.cropScale / 2) * 2;

  const postChain = [
    `[_framed]crop=${cropW}:${cropH}:(iw-${cropW})/2:(ih-${cropH})/2`,
    `scale=1080:1920:flags=lanczos`,
    `eq=brightness=${entropy.brightness}:contrast=${entropy.contrast}:saturation=${entropy.saturation}`,
    `ass=filename='${escapeFilterPath(assFilePath)}':fontsdir='${escapeFilterPath(fontsDir)}'`,
    `noise=alls=${entropy.noiseStrength}:allf=t+u`,
    `fps=30,format=yuv420p,setsar=1[${outLabel}]`,
  ].join(",");

  return `${framedStep};${postChain}`;
}

/**
 * Parses the JSON summary printed by FFmpeg's `loudnorm=print_format=json` first pass.
 */
export function parseLoudnormStats(stderr: string): LoudnormMeasuredStats {
  const jsonBlocks = stderr.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/g);
  if (!jsonBlocks || jsonBlocks.length === 0) {
    throw new Error("Could not parse loudnorm JSON stats from FFmpeg pass 1 stderr.");
  }
  const raw = JSON.parse(jsonBlocks[jsonBlocks.length - 1]!) as Partial<LoudnormMeasuredStats>;
  if (
    !raw.input_i ||
    !raw.input_tp ||
    !raw.input_lra ||
    !raw.input_thresh ||
    !raw.target_offset
  ) {
    throw new Error("Incomplete loudnorm stats returned by FFmpeg pass 1.");
  }
  return raw as LoudnormMeasuredStats;
}
