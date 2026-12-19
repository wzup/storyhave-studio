import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { requireEnvKey, type AppConfig } from "../config/env.js";
import { sanitizeTimeline } from "../ffmpeg/elasticSolver.js";
import { analyzeScreenRecordingWithGemini } from "../providers/gemini.js";
import { AnalysisResultSchema, type AnalysisResult, type IngestResult } from "../schemas/pipeline.js";
import { lintAnalysisCopy } from "../utils/copyLinter.js";
import type { CostTracker } from "../utils/costTracker.js";

export interface AnalyzeStageOptions {
  ingest: IngestResult;
  config: AppConfig;
  costTracker: CostTracker;
  forceAnalyze?: boolean;
  scriptOverridePath?: string;
}

export interface AnalyzeStageOutput {
  analysis: AnalysisResult;
  cachePath: string;
  cached: boolean;
  modelUsed: string;
  lintWarnings: string[];
}

export async function runAnalyzeStage(options: AnalyzeStageOptions): Promise<AnalyzeStageOutput> {
  const { ingest, config, costTracker, forceAnalyze = false, scriptOverridePath } = options;
  const cacheDir = path.resolve("cache");
  await mkdir(cacheDir, { recursive: true });
  const cachePath = path.join(cacheDir, `${ingest.inputHash}_analysis.json`);

  // 1. Operator-supplied script JSON override (--script)
  if (scriptOverridePath) {
    const raw = await readFile(path.resolve(scriptOverridePath), "utf8");
    const parsed = AnalysisResultSchema.parse(JSON.parse(raw));
    const sanitized = sanitizeTimeline(parsed, ingest.cfrProbe.durationSec);
    const lint = lintAnalysisCopy(sanitized);
    if (!lint.ok) {
      const msg = lint.violations.map((v) => `  - [${v.field}] ${v.detail}`).join("\n");
      throw new Error(`Script override failed TikTok-safe copy linter:\n${msg}`);
    }
    return {
      analysis: sanitized,
      cachePath: path.resolve(scriptOverridePath),
      cached: true,
      modelUsed: "script-override",
      lintWarnings: lint.warnings,
    };
  }

  // 2. Disk cache hit ($0 API cost)
  if (!forceAnalyze) {
    try {
      const cachedRaw = await readFile(cachePath, "utf8");
      const parsed = AnalysisResultSchema.parse(JSON.parse(cachedRaw));
      const sanitized = sanitizeTimeline(parsed, ingest.cfrProbe.durationSec);
      const lint = lintAnalysisCopy(sanitized);
      if (lint.ok) {
        return {
          analysis: sanitized,
          cachePath,
          cached: true,
          modelUsed: "cached",
          lintWarnings: lint.warnings,
        };
      }
      console.warn("[Stage 1] Cached analysis failed copy lint; regenerating via Gemini...");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn("[Stage 1] Cached analysis unreadable; regenerating via Gemini...");
      }
    }
  }

  // 3. Live Gemini multimodal analysis with automatic banned-word retry loop
  const apiKey = requireEnvKey(
    config.GEMINI_API_KEY,
    "GEMINI_API_KEY",
    "Stage 1 Gemini multimodal video analysis"
  );

  let lintFeedback: string | undefined;
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { analysis: rawAnalysis, modelUsed } = await analyzeScreenRecordingWithGemini({
      apiKey,
      model: config.GEMINI_MODEL,
      fallbackModel: config.GEMINI_FALLBACK_MODEL || undefined,
      videoProxyPath: ingest.geminiProxyPath,
      videoDurationSec: ingest.cfrProbe.durationSec,
      fps: config.GEMINI_VIDEO_FPS,
      resolution: config.GEMINI_VIDEO_RESOLUTION,
      lintFeedback,
      costTracker,
    });

    const sanitized = sanitizeTimeline(rawAnalysis, ingest.cfrProbe.durationSec);
    const lint = lintAnalysisCopy(sanitized);

    if (lint.ok) {
      await writeFile(cachePath, JSON.stringify(sanitized, null, 2) + "\n", "utf8");
      return { analysis: sanitized, cachePath, cached: false, modelUsed, lintWarnings: lint.warnings };
    }

    lintFeedback = lint.violations.map((v) => `- [${v.field}] ${v.detail}`).join("\n");
    if (attempt === maxAttempts) {
      throw new Error(
        `Gemini analysis failed copy linter after ${maxAttempts} attempts:\n${lintFeedback}`
      );
    }
    console.warn(`[Stage 1] Copy lint caught violations on attempt ${attempt}; retrying...\n${lintFeedback}`);
  }

  throw new Error("Unreachable: Gemini analysis retry loop exhausted.");
}
