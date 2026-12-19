import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { VideoProbeSchema, type VideoProbe } from "../schemas/pipeline.js";

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export function spawnProcess(bin: string, args: string[]): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => reject(new Error(`Failed to spawn "${bin}": ${err.message}`)));
    child.on("close", (code) => {
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code ?? 1,
      });
    });
  });
}

export async function runFfmpeg(ffmpegPath: string, args: string[]): Promise<ExecResult> {
  const res = await spawnProcess(ffmpegPath, ["-hide_banner", "-y", ...args]);
  if (res.exitCode !== 0) {
    const tail = res.stderr.split("\n").slice(-25).join("\n");
    throw new Error(`ffmpeg exited with code ${res.exitCode}:\n${tail}`);
  }
  return res;
}

export async function runFfprobe(ffprobePath: string, args: string[]): Promise<ExecResult> {
  const res = await spawnProcess(ffprobePath, ["-v", "quiet", ...args]);
  if (res.exitCode !== 0) {
    throw new Error(`ffprobe exited with code ${res.exitCode}: ${res.stderr}`);
  }
  return res;
}

function parseFraction(rate: string | undefined): number {
  if (!rate || rate === "0/0") return 0;
  const [numStr, denStr] = rate.split("/");
  const num = Number(numStr);
  const den = denStr ? Number(denStr) : 1;
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return 0;
  return num / den;
}

export async function verifyFfmpegCapabilities(
  ffmpegPath: string,
  ffprobePath: string
): Promise<void> {
  const ver = await spawnProcess(ffmpegPath, ["-version"]);
  if (ver.exitCode !== 0) {
    throw new Error(`FFmpeg not executable at "${ffmpegPath}": ${ver.stderr}`);
  }
  const probeVer = await spawnProcess(ffprobePath, ["-version"]);
  if (probeVer.exitCode !== 0) {
    throw new Error(`FFprobe not executable at "${ffprobePath}": ${probeVer.stderr}`);
  }

  const filtersRes = await spawnProcess(ffmpegPath, ["-hide_banner", "-filters"]);
  const requiredFilters = [
    "ass",
    "drawtext",
    "loudnorm",
    "tpad",
    "sidechaincompress",
    "acompressor",
    "alimiter",
    "eq",
    "noise",
    "volumedetect",
    "blackdetect",
    "freezedetect",
  ];

  const missing = requiredFilters.filter(
    (f) => !new RegExp(`\\s${f}\\s`).test(filtersRes.stdout)
  );
  if (missing.length > 0) {
    throw new Error(
      `Installed ffmpeg is missing required filters: ${missing.join(", ")}. Ensure libass/freetype/fontconfig are compiled in.`
    );
  }
}

interface FfprobeStream {
  codec_type?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  pix_fmt?: string;
  color_transfer?: string;
  color_range?: string;
  duration?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: {
    duration?: string;
    size?: string;
  };
}

export async function probeVideo(ffprobePath: string, filePath: string): Promise<VideoProbe> {
  const fileInfo = await stat(filePath);
  if (fileInfo.size === 0) {
    throw new Error(`Video file is empty (0 bytes): ${filePath}`);
  }

  const res = await runFfprobe(ffprobePath, [
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    filePath,
  ]);

  const parsed = JSON.parse(res.stdout) as FfprobeOutput;
  const videoStream = parsed.streams?.find((s) => s.codec_type === "video");
  if (!videoStream || !videoStream.width || !videoStream.height) {
    throw new Error(`No valid video stream found in: ${filePath}`);
  }

  const hasAudio = Boolean(parsed.streams?.some((s) => s.codec_type === "audio"));
  const durationSec = Number(videoStream.duration ?? parsed.format?.duration ?? 0);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(`Unable to determine video duration for: ${filePath}`);
  }

  const rFrameRate = parseFraction(videoStream.r_frame_rate) || 30;
  const avgFrameRate = parseFraction(videoStream.avg_frame_rate) || rFrameRate;
  const isVfr = Math.abs(rFrameRate - avgFrameRate) > 0.5;

  const pixFmt = videoStream.pix_fmt ?? "unknown";
  const colorTransfer = videoStream.color_transfer;
  const colorRange = videoStream.color_range;
  const isHdr =
    colorTransfer === "arib-std-b67" ||
    colorTransfer === "smpte2084" ||
    pixFmt.includes("10le") ||
    pixFmt.includes("10be");
  const isFullColorRange = colorRange === "pc" || pixFmt.startsWith("yuvj");

  return VideoProbeSchema.parse({
    path: filePath,
    durationSec,
    width: videoStream.width,
    height: videoStream.height,
    rFrameRate,
    avgFrameRate,
    isVfr,
    pixFmt,
    colorTransfer,
    colorRange,
    isHdr,
    isFullColorRange,
    hasAudio,
    fileSizeBytes: fileInfo.size,
  });
}

export async function probeAudioDuration(ffprobePath: string, filePath: string): Promise<number> {
  const res = await runFfprobe(ffprobePath, [
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    filePath,
  ]);
  const parsed = JSON.parse(res.stdout) as FfprobeOutput;
  const audioStream = parsed.streams?.find((s) => s.codec_type === "audio");
  const dur = Number(audioStream?.duration ?? parsed.format?.duration ?? 0);
  if (!Number.isFinite(dur) || dur <= 0) {
    throw new Error(`Unable to determine audio duration for: ${filePath}`);
  }
  return dur;
}

export async function detectEdgeSilence(
  ffmpegPath: string,
  audioPath: string,
  totalDurationSec: number
): Promise<{ trimStart: number; trimEnd: number }> {
  const res = await spawnProcess(ffmpegPath, [
    "-hide_banner",
    "-i",
    audioPath,
    "-af",
    "silencedetect=noise=-42dB:d=0.05",
    "-f",
    "null",
    "-",
  ]);

  let trimStart = 0;
  let trimEnd = totalDurationSec;

  const starts: number[] = [];
  const ends: number[] = [];

  for (const line of res.stderr.split("\n")) {
    const mStart = /silence_start:\s*([0-9.]+)/.exec(line);
    if (mStart) starts.push(Number(mStart[1]));
    const mEnd = /silence_end:\s*([0-9.]+)/.exec(line);
    if (mEnd) ends.push(Number(mEnd[1]));
  }

  // Leading silence begins near t=0
  if (starts.length > 0 && (starts[0] ?? 99) <= 0.05 && ends.length > 0) {
    trimStart = Math.max(0, (ends[0] ?? 0) - 0.025);
  }

  // Trailing silence starts near end and continues to EOF (no closing silence_end, or ends at EOF)
  if (starts.length > 0) {
    const lastStart = starts[starts.length - 1] ?? totalDurationSec;
    const hasClosingEndAfterLastStart = ends.some((e) => e > lastStart && e < totalDurationSec - 0.05);
    if (!hasClosingEndAfterLastStart && lastStart > trimStart + 0.15) {
      trimEnd = Math.min(totalDurationSec, lastStart + 0.04);
    }
  }

  if (trimEnd - trimStart < 0.15) {
    return { trimStart: 0, trimEnd: totalDurationSec };
  }
  return {
    trimStart: Number(trimStart.toFixed(4)),
    trimEnd: Number(trimEnd.toFixed(4)),
  };
}
