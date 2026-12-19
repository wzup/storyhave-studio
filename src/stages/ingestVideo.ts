import { access, mkdir } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "../config/env.js";
import { escapeFilterPath } from "../ffmpeg/filters.js";
import { probeVideo, runFfmpeg } from "../ffmpeg/runner.js";
import type { IngestResult } from "../schemas/pipeline.js";
import { sha256File } from "../utils/hash.js";

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stage 0: Ingest & CFR Normalization.
 * - Probes the raw iPhone .MOV (handles 120Hz VFR, full-range yuvj420p, and HDR 10-bit).
 * - Produces a cached 30fps CFR BT.709 yuv420p .mp4 (audio stripped) used identically
 *   by Stage 1 & Stage 3 so timestamps match to the exact frame (0ms VFR drift).
 * - Produces a compact 540px-wide timecode-burned proxy sent ONLY to Gemini so the
 *   model reads exact seconds off the top-left corner clock.
 */
export async function runIngestStage(params: {
  inputPath: string;
  config: AppConfig;
  forceNormalize?: boolean;
}): Promise<IngestResult> {
  const { inputPath, config, forceNormalize = false } = params;
  const resolvedInput = path.resolve(inputPath);
  const rawProbe = await probeVideo(config.FFPROBE_PATH, resolvedInput);
  const fullHash = await sha256File(resolvedInput);
  const inputHash = fullHash.slice(0, 16);

  const cacheDir = path.resolve("cache");
  await mkdir(cacheDir, { recursive: true });

  const cfrVideoPath = path.join(cacheDir, `${inputHash}_cfr.mp4`);
  const geminiProxyPath = path.join(cacheDir, `${inputHash}_gemini_proxy.mp4`);
  const rawAudioPath = rawProbe.hasAudio
    ? path.join(cacheDir, `${inputHash}_raw_audio.wav`)
    : null;

  const hasCfr = !forceNormalize && (await fileExists(cfrVideoPath));
  const hasProxy = !forceNormalize && (await fileExists(geminiProxyPath));
  const hasRawAudio = !rawAudioPath || (!forceNormalize && (await fileExists(rawAudioPath)));

  if (!hasCfr) {
    const colorFilters: string[] = [];
    if (rawProbe.isHdr) {
      colorFilters.push(
        "zscale=t=linear:npl=100",
        "format=gbrpf32le",
        "zscale=p=bt709",
        "tonemap=tonemap=hable:desat=0",
        "zscale=t=bt709:m=bt709:r=tv",
        "format=yuv420p"
      );
    } else if (rawProbe.isFullColorRange) {
      colorFilters.push("scale=in_range=full:out_range=tv", "format=yuv420p");
    } else {
      colorFilters.push("format=yuv420p");
    }

    const vf = ["fps=30", ...colorFilters, "setsar=1"].join(",");

    await runFfmpeg(config.FFMPEG_PATH, [
      "-i",
      resolvedInput,
      "-an",
      "-vf",
      vf,
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-crf",
      "15",
      "-pix_fmt",
      "yuv420p",
      "-color_range",
      "tv",
      "-colorspace",
      "bt709",
      "-color_primaries",
      "bt709",
      "-color_trc",
      "bt709",
      "-movflags",
      "+faststart",
      cfrVideoPath,
    ]);
  }

  if (!hasProxy) {
    const fontPath = path.resolve("assets/fonts/Montserrat-ExtraBold.ttf");
    const fontOpt = (await fileExists(fontPath))
      ? `fontfile='${escapeFilterPath(fontPath)}':`
      : "";

    // Burn exact elapsed seconds (e.g. "12.40s") into the top-left corner of the Gemini-only proxy
    const proxyVf = [
      "scale=540:-2:flags=lanczos",
      "fps=10",
      `drawtext=${fontOpt}text='%{pts\\:flt}s':x=18:y=18:fontsize=34:fontcolor=yellow:box=1:boxcolor=black@0.78:boxborderw=8`,
      "format=yuv420p",
    ].join(",");

    await runFfmpeg(config.FFMPEG_PATH, [
      "-i",
      cfrVideoPath,
      "-an",
      "-vf",
      proxyVf,
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "26",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      geminiProxyPath,
    ]);
  }

  if (rawAudioPath && !hasRawAudio) {
    await runFfmpeg(config.FFMPEG_PATH, [
      "-i",
      resolvedInput,
      "-vn",
      "-ar",
      "48000",
      "-ac",
      "2",
      "-c:a",
      "pcm_s16le",
      rawAudioPath,
    ]);
  }

  const cfrProbe = await probeVideo(config.FFPROBE_PATH, cfrVideoPath);

  return {
    inputHash,
    rawProbe,
    cfrVideoPath,
    geminiProxyPath,
    rawAudioPath,
    cfrProbe,
    cached: hasCfr && hasProxy && hasRawAudio,
  };
}
