import { GoogleGenAI } from "@google/genai";
import {
  ANALYSIS_JSON_SCHEMA,
  AnalysisResultSchema,
  type AnalysisResult,
} from "../schemas/pipeline.js";
import type { CostTracker } from "../utils/costTracker.js";

export interface AnalyzeScreenRecordingOptions {
  apiKey: string;
  model: string;
  fallbackModel?: string;
  videoProxyPath: string;
  videoDurationSec: number;
  fps: number;
  resolution: "low" | "medium" | "high";
  lintFeedback?: string;
  costTracker?: CostTracker;
}

function buildAnalysisPrompt(videoDurationSec: number, lintFeedback?: string): string {
  const base = [
    `You are a Principal Short-Form Viral Video Editor & UGC Scriptwriter creating a 25-30 second TikTok/Reels tutorial for a brand-new 0-follower account.`,
    ``,
    `VIDEO CONTEXT:`,
    `- The attached video is a ${videoDurationSec.toFixed(2)}-second iPhone screen recording with an exact MM:SS.d timecode burned into the top-left corner.`,
    `- ALWAYS read timestamps directly from that burned-in top-left clock so vid_start, vid_end, idle_middle_start, and idle_middle_end are exact to 0.1s.`,
    `- The workflow shows how to anonymously preview Instagram stories using the Telegram bot storyhave_bot:`,
    `  1. Open Telegram`,
    `  2. Type storyhave_bot in the search bar and tap the StoryHave bot`,
    `  3. Click "Start" inside StoryHave bot`,
    `  4. Swipe over to the Instagram app`,
    `  5. Copy an Instagram profile URL`,
    `  6. Paste the URL into the bot's prompt field and tap Go`,
    `  7. Stories immediately start pouring in`,
    `- Match the exact steps actually visible in the video (typically 7 steps). Steps MUST be contiguous, monotonically ordered, cover the active workflow cleanly from 0.0s to ${videoDurationSec.toFixed(2)}s, with no overlaps and no vid_end > ${videoDurationSec.toFixed(2)}.`,
    `- When a step has long typing latency or a loading spinner in the middle, populate idle_middle_start and idle_middle_end strictly inside [vid_start + 0.3, vid_end - 0.3].`,
    `- Optionally populate focus_box ({x, y, w, h} normalized 0..1) around the key UI target (search bar, Start button, Copy Profile URL button, input field, stories feed).`,
    ``,
    `COPYWRITING & CONVERSION HARD RULES:`,
    `1. PATTERN-INTERRUPT HOOK: Step 1 vo_line MUST open with a curiosity hook (never boring "First, open Telegram") and smoothly lead into opening Telegram. Pair with a 3-6 word scroll-stopping hook_banner_text.`,
    `2. TIKTOK SEARCH SEO & SAVE-BAIT: Weave high-intent search phrases naturally into spoken VO, caption, and hashtags (e.g., "watch Instagram stories without showing up on seen list", "Instagram story viewer Telegram bot"), and include a soft save cue near the end ("Save this so you don't forget the name").`,
    `3. PACING BUDGET: Keep each step vo_line punchy (5-14 words; total script 65-85 words across all steps) so the final reel lands right at 22-28 seconds.`,
    `4. SINGLE CTA ONLY: Focus 100% on searching "storyhave_bot" in Telegram. NEVER mention storyhave.com, NEVER write https:// or t.me/ URLs, and NEVER say "link in bio" (0-follower accounts cannot add bio links).`,
    `5. ZERO SURVEILLANCE / MODERATION TRIGGERS: Strictly NEVER use any form of: stalk, spy, hack, creep, snoop, cyberstalk, surveillance. Prefer calm privacy framing ("privately", "without showing up on their seen list") over "secretly".`,
    `6. NATURAL UGC VOICE: Casual, helpful friend-sharing-a-tip tone. Avoid robotic marketing buzzwords.`,
  ];

  if (lintFeedback) {
    base.push(
      ``,
      `PREVIOUS ATTEMPT FAILED LINTING — FIX THESE EXACT VIOLATIONS:`,
      lintFeedback
    );
  }

  return base.join("\n");
}

async function waitForFileActive(ai: GoogleGenAI, fileName: string, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const file = await ai.files.get({ name: fileName });
    if (file.state === "ACTIVE") return;
    if (file.state === "FAILED") {
      throw new Error(`Gemini Files API processing failed for ${fileName}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  throw new Error(`Timed out waiting for Gemini file ${fileName} to become ACTIVE`);
}

function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(429|500|502|503|504)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded/i.test(msg);
}

export interface GeminiAnalysisOutcome {
  analysis: AnalysisResult;
  modelUsed: string;
}

export async function analyzeScreenRecordingWithGemini(
  options: AnalyzeScreenRecordingOptions
): Promise<GeminiAnalysisOutcome> {
  const ai = new GoogleGenAI({ apiKey: options.apiKey });

  const uploaded = await ai.files.upload({
    file: options.videoProxyPath,
    config: {
      mimeType: "video/mp4",
      displayName: "storyhave-screen-recording-proxy",
    },
  });

  if (!uploaded.name || !uploaded.uri) {
    throw new Error("Gemini Files API upload did not return a valid file name/URI.");
  }

  try {
    await waitForFileActive(ai, uploaded.name);

    const modelsToTry = [options.model];
    if (options.fallbackModel && options.fallbackModel !== options.model) {
      modelsToTry.push(options.fallbackModel);
    }

    let interaction: Awaited<ReturnType<typeof ai.interactions.create>> | null = null;
    let activeModel = options.model;
    let lastError: unknown;

    for (const candidateModel of modelsToTry) {
      const maxRetries = 2;
      for (let retry = 0; retry <= maxRetries; retry++) {
        try {
          activeModel = candidateModel;
          interaction = await ai.interactions.create({
            model: candidateModel,
            input: [
              {
                type: "video",
                uri: uploaded.uri,
                mime_type: "video/mp4",
                resolution: options.resolution,
                processing: {
                  type: "static",
                  fps: options.fps,
                  content_layers: ["frames"],
                },
              },
              {
                type: "text",
                text: buildAnalysisPrompt(options.videoDurationSec, options.lintFeedback),
              },
            ],
            response_format: {
              type: "text",
              mime_type: "application/json",
              schema: ANALYSIS_JSON_SCHEMA as unknown as Record<string, unknown>,
            },
          });
          break;
        } catch (err) {
          lastError = err;
          if (!isTransientError(err)) throw err;
          if (retry < maxRetries) {
            const delayMs = 2000 * Math.pow(2, retry);
            console.warn(
              `  ⚠ ${candidateModel} transient error (retrying in ${delayMs / 1000}s)...`
            );
            await new Promise((r) => setTimeout(r, delayMs));
          } else if (candidateModel !== modelsToTry[modelsToTry.length - 1]) {
            console.warn(
              `  ⚠ ${candidateModel} still busy (503/429); falling back to ${modelsToTry[modelsToTry.length - 1]}...`
            );
          }
        }
      }
      if (interaction) break;
    }

    if (!interaction) {
      throw lastError ?? new Error("Gemini interaction failed across all configured models.");
    }

    const usage = interaction.usage;
    if (options.costTracker && usage) {
      const inputTokens = usage.total_input_tokens ?? 0;
      const outputTokens = usage.total_output_tokens ?? 0;
      options.costTracker.recordGeminiUsage(activeModel, inputTokens, outputTokens);
    }

    const rawText = interaction.output_text;
    if (!rawText) {
      throw new Error("Gemini returned empty output_text for video analysis.");
    }

    const parsedJson: unknown = JSON.parse(rawText);
    return {
      analysis: AnalysisResultSchema.parse(parsedJson),
      modelUsed: activeModel,
    };
  } finally {
    await ai.files.delete({ name: uploaded.name }).catch(() => {
      // Best-effort cleanup so remote file storage doesn't accumulate
    });
  }
}
