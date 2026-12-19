import type { ElasticPlanStep } from "../schemas/pipeline.js";

/**
 * Maps an exact timestamp `srcSec` in the normalized CFR source recording to its
 * exact millisecond position `outSec` in the final elastic-warped timeline.
 *
 * Works accurately across all 3 warp regimes (normal, 3-zone heavy_compress,
 * and freeze_pad).
 */
export function mapSourceTimeToOutputTime(
  srcSec: number,
  plan: ElasticPlanStep[]
): number | null {
  if (plan.length === 0) return null;

  for (let i = 0; i < plan.length; i++) {
    const step = plan[i]!;
    const isLast = i === plan.length - 1;
    const withinStep = isLast
      ? srcSec >= step.vidStart - 0.001 && srcSec <= step.vidEnd + 0.05
      : srcSec >= step.vidStart - 0.001 && srcSec < step.vidEnd;

    if (!withinStep) continue;

    const clampedSrc = Math.max(step.vidStart, Math.min(step.vidEnd, srcSec));

    if (step.mode === "freeze_pad") {
      // Action plays at 1.0x from step.cumulativeStartSec, followed by cloned tail
      const localOut = Math.min(step.targetDurationSec, clampedSrc - step.vidStart);
      return Number((step.cumulativeStartSec + localOut).toFixed(4));
    }

    // Piecewise-linear walk across the step's warp zones
    let localOut = 0;
    for (const z of step.zones) {
      if (clampedSrc <= z.srcStart) break;
      if (clampedSrc >= z.srcEnd) {
        localOut += (z.srcEnd - z.srcStart) / z.speed;
      } else {
        localOut += (clampedSrc - z.srcStart) / z.speed;
        break;
      }
    }

    const bounded = Math.min(step.targetDurationSec, localOut);
    return Number((step.cumulativeStartSec + bounded).toFixed(4));
  }

  return null;
}

export interface TimedEvent<T> {
  outTimeSec: number;
  group?: string;
  minSpacingSec?: number;
  payload: T;
}

/**
 * Filters rapid one-shot audio cues within the same group so speed-compressed
 * Telegram pop-up notifications never overlap or muddy each other.
 */
export function deduplicateAudioEvents<T>(
  events: TimedEvent<T>[],
  defaultMinSpacingSec = 0.55
): TimedEvent<T>[] {
  const sorted = [...events].sort((a, b) => a.outTimeSec - b.outTimeSec);
  const lastGroupTime = new Map<string, number>();
  const kept: TimedEvent<T>[] = [];

  for (const ev of sorted) {
    if (ev.group) {
      const spacing = ev.minSpacingSec ?? defaultMinSpacingSec;
      const prev = lastGroupTime.get(ev.group);
      if (prev !== undefined && ev.outTimeSec - prev < spacing) {
        continue;
      }
      lastGroupTime.set(ev.group, ev.outTimeSec);
    }
    kept.push(ev);
  }

  return kept;
}
