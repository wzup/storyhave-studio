import { access, mkdir } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "../config/env.js";
import { buildElasticPlan, TARGET_FPS } from "../ffmpeg/elasticSolver.js";
import { runFfmpeg } from "../ffmpeg/runner.js";
import type {
  AnalysisResult,
  ElasticPlanStep,
  IngestResult,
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

async function renderSingleSegment(params: {
  plan: ElasticPlanStep;
  synth: SynthesizedStep;
  ingest: IngestResult;
  config: AppConfig;
  segmentsDir: string;
}): Promise<RenderedSegment> {
  const { plan, synth, ingest, config, segmentsDir } = params;
  const { width, height } = ingest.cfrProbe;

  const segKey = shortHash(
    JSON.stringify({
      inputHash: ingest.inputHash,
      plan,
      audioPath: synth.audioPath,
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

  // 2. Frame-exact elastic video warp
  if (!hasVideo) {
    let filterComplex: string;

    if (plan.mode === "freeze_pad") {
      // Play action at 1.0x, clone final frame with subtle smooth 1.0x -> 1.04x push-in zoom
      const padSec = (plan.freezePadDurationSec + 0.35).toFixed(4);
      const totalDur = plan.targetDurationSec.toFixed(4);
      filterComplex = [
        `[0:v]trim=start=${plan.vidStart}:end=${plan.vidEnd},setpts=PTS-STARTPTS`,
        `tpad=stop_mode=clone:stop_duration=${padSec}`,
        `fps=${TARGET_FPS}`,
        `scale=w='trunc(iw*(1+0.04*min(1,t/${totalDur}))/2)*2':h=-2:eval=frame:flags=bicubic`,
        `crop=${width}:${height}:(iw-${width})/2:(ih-${height})/2`,
        `trim=end_frame=${plan.targetFrames},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[vout]`,
      ].join(",");
    } else if (plan.zones.length === 1) {
      const z = plan.zones[0]!;
      filterComplex = [
        `[0:v]trim=start=${z.srcStart}:end=${z.srcEnd},setpts=(PTS-STARTPTS)/${z.speed}`,
        `tpad=stop_mode=clone:stop_duration=0.25`,
        `fps=${TARGET_FPS}`,
        `trim=end_frame=${plan.targetFrames},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[vout]`,
      ].join(",");
    } else {
      // Multi-zone (lead / compressed middle / tail)
      const zoneChains = plan.zones.map(
        (z, idx) =>
          `[0:v]trim=start=${z.srcStart}:end=${z.srcEnd},setpts=(PTS-STARTPTS)/${z.speed},fps=${TARGET_FPS}[z${idx}]`
      );
      const concatInputs = plan.zones.map((_, idx) => `[z${idx}]`).join("");
      filterComplex = [
        ...zoneChains,
        `${concatInputs}concat=n=${plan.zones.length}:v=1:a=0,tpad=stop_mode=clone:stop_duration=0.25,fps=${TARGET_FPS},trim=end_frame=${plan.targetFrames},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[vout]`,
      ].join(";");
    }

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
          config,
          segmentsDir,
        })
      )
    );
    results.push(...rendered);
  }

  return results;
}
