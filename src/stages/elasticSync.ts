import { access, mkdir } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "../config/env.js";
import { buildElasticPlan, TARGET_FPS } from "../ffmpeg/elasticSolver.js";
import { runFfmpeg } from "../ffmpeg/runner.js";
import type {
  AnalysisResult,
  ElasticPlanStep,
  IngestResult,
  PrivacyBlur,
  RenderedSegment,
  SynthesizedStep,
} from "../schemas/pipeline.js";
import { shortHash } from "../utils/hash.js";

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds a source-time-locked privacy blur chain applied BEFORE elastic speed warping
 * so blurred regions (e.g., personal Telegram contacts) stay 100% frame-accurate.
 */
function buildPrivacyBlurPrefix(params: {
  inLabel: string;
  outLabel: string;
  blurs: PrivacyBlur[];
  width: number;
  height: number;
}): string {
  const { inLabel, outLabel, blurs, width, height } = params;
  if (blurs.length === 0) return "";

  const chains: string[] = [];
  let current = inLabel;

  for (let i = 0; i < blurs.length; i++) {
    const b = blurs[i]!;
    const px = Math.max(0, Math.min(width - 2, Math.round(b.x * width)));
    const py = Math.max(0, Math.min(height - 2, Math.round(b.y * height)));
    const pw = Math.max(2, Math.min(width - px, Math.floor((b.w * width) / 2) * 2));
    const ph = Math.max(2, Math.min(height - py, Math.floor((b.h * height) / 2) * 2));
    const rad = Math.min(b.radius ?? 28, Math.floor(Math.min(pw, ph) / 4));
    const next = i === blurs.length - 1 ? outLabel : `_pb${i}`;

    chains.push(
      `[${current}]split=2[_pbase${i}][_pcrop${i}]`,
      `[_pcrop${i}]crop=${pw}:${ph}:${px}:${py},boxblur=${rad}:2[_pblur${i}]`,
      `[_pbase${i}][_pblur${i}]overlay=${px}:${py}:enable='between(t,${b.src_start.toFixed(3)},${b.src_end.toFixed(3)})'[${next}]`
    );
    current = next;
  }

  return chains.join(";");
}

async function renderSingleSegment(params: {
  plan: ElasticPlanStep;
  synth: SynthesizedStep;
  ingest: IngestResult;
  privacyBlurs: PrivacyBlur[];
  config: AppConfig;
  segmentsDir: string;
}): Promise<RenderedSegment> {
  const { plan, synth, ingest, privacyBlurs, config, segmentsDir } = params;
  const { width, height } = ingest.cfrProbe;

  // Keep only privacy blurs that overlap this step's source time range
  const activeBlurs = privacyBlurs.filter(
    (b) => b.src_end > plan.vidStart && b.src_start < plan.vidEnd
  );

  const segKey = shortHash(
    JSON.stringify({
      inputHash: ingest.inputHash,
      plan,
      audioPath: synth.audioPath,
      activeBlurs,
    }),
    16
  );

  const videoPath = path.join(segmentsDir, `step_${plan.step}_${segKey}.mkv`);
  const paddedAudioPath = path.join(segmentsDir, `step_${plan.step}_${segKey}.wav`);

  const hasVideo = await fileExists(videoPath);
  const hasAudio = await fileExists(paddedAudioPath);

  // 1. Frame-exact audio padding (exact match to targetDurationSec = targetFrames / 30)
  if (!hasAudio) {
    await runFfmpeg(config.FFMPEG_PATH, [
      "-i",
      synth.audioPath,
      "-af",
      `apad=whole_dur=${plan.targetDurationSec.toFixed(6)},atrim=0:${plan.targetDurationSec.toFixed(6)},asetpts=PTS-STARTPTS`,
      "-ar",
      "48000",
      "-ac",
      "2",
      paddedAudioPath,
    ]);
  }

  // 2. Frame-exact elastic video warp (with optional source-locked privacy blurs)
  if (!hasVideo) {
    const srcLabel = activeBlurs.length > 0 ? "vsrc_blurred" : "0:v";
    const blurPrefix =
      activeBlurs.length > 0
        ? buildPrivacyBlurPrefix({
            inLabel: "0:v",
            outLabel: srcLabel,
            blurs: activeBlurs,
            width,
            height,
          }) + ";"
        : "";

    let warpGraph: string;

    if (plan.mode === "freeze_pad") {
      // Play action at 1.0x, clone final frame with subtle smooth 1.0x -> 1.04x push-in zoom
      const padSec = (plan.freezePadDurationSec + 0.35).toFixed(4);
      const totalDur = plan.targetDurationSec.toFixed(4);
      warpGraph = [
        `[${srcLabel}]trim=start=${plan.vidStart}:end=${plan.vidEnd},setpts=PTS-STARTPTS`,
        `tpad=stop_mode=clone:stop_duration=${padSec}`,
        `fps=${TARGET_FPS}`,
        `scale=w='trunc(iw*(1+0.04*min(1,t/${totalDur}))/2)*2':h=-2:eval=frame:flags=bicubic`,
        `crop=${width}:${height}:(iw-${width})/2:(ih-${height})/2`,
        `trim=end_frame=${plan.targetFrames},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[vout]`,
      ].join(",");
    } else if (plan.zones.length === 1) {
      const z = plan.zones[0]!;
      warpGraph = [
        `[${srcLabel}]trim=start=${z.srcStart}:end=${z.srcEnd},setpts=(PTS-STARTPTS)/${z.speed}`,
        `tpad=stop_mode=clone:stop_duration=0.25`,
        `fps=${TARGET_FPS}`,
        `trim=end_frame=${plan.targetFrames},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[vout]`,
      ].join(",");
    } else {
      // Multi-zone (lead / compressed middle / tail) — split blurred stream for each zone
      const splitOutputs = plan.zones.map((_, idx) => `[s${idx}]`).join("");
      const splitLine = `[${srcLabel}]split=${plan.zones.length}${splitOutputs}`;
      const zoneChains = plan.zones.map(
        (z, idx) =>
          `[s${idx}]trim=start=${z.srcStart}:end=${z.srcEnd},setpts=(PTS-STARTPTS)/${z.speed},fps=${TARGET_FPS}[z${idx}]`
      );
      const concatInputs = plan.zones.map((_, idx) => `[z${idx}]`).join("");
      warpGraph = [
        splitLine,
        ...zoneChains,
        `${concatInputs}concat=n=${plan.zones.length}:v=1:a=0,tpad=stop_mode=clone:stop_duration=0.25,fps=${TARGET_FPS},trim=end_frame=${plan.targetFrames},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[vout]`,
      ].join(";");
    }

    const filterComplex = `${blurPrefix}${warpGraph}`;

    await runFfmpeg(config.FFMPEG_PATH, [
      "-i",
      ingest.cfrVideoPath,
      "-filter_complex",
      filterComplex,
      "-map",
      "[vout]",
      "-an",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "14",
      "-pix_fmt",
      "yuv420p",
      videoPath,
    ]);
  }

  return {
    step: plan.step,
    videoPath,
    audioPath: paddedAudioPath,
    plan,
    cached: hasVideo && hasAudio,
  };
}

/**
 * Stage 3: Segment-Driven Elastic Video-to-Audio Sync.
 * Renders frame-snapped per-step intermediates in bounded parallel batches (max 3).
 */
export async function runElasticSyncStage(params: {
  analysis: AnalysisResult;
  synthesizedSteps: SynthesizedStep[];
  ingest: IngestResult;
  config: AppConfig;
}): Promise<RenderedSegment[]> {
  const { analysis, synthesizedSteps, ingest, config } = params;
  const segmentsDir = path.resolve("cache/segments");
  await mkdir(segmentsDir, { recursive: true });

  const plan = buildElasticPlan(
    analysis.steps,
    synthesizedSteps.map((s) => s.durationSec),
    TARGET_FPS
  );

  const results: RenderedSegment[] = [];
  const concurrency = 3;

  for (let i = 0; i < plan.length; i += concurrency) {
    const batch = plan.slice(i, i + concurrency);
    const rendered = await Promise.all(
      batch.map((stepPlan, offset) =>
        renderSingleSegment({
          plan: stepPlan,
          synth: synthesizedSteps[i + offset]!,
          ingest,
          privacyBlurs: analysis.privacy_blurs ?? [],
          config,
          segmentsDir,
        })
      )
    );
    results.push(...rendered);
  }

  return results;
}
