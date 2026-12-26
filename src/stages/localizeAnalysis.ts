import { GoogleGenAI } from "@google/genai";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { requireEnvKey, type AppConfig } from "../config/env.js";
import {
  AnalysisResultSchema,
  type AnalysisResult,
  type LanguageCode,
} from "../schemas/pipeline.js";
import { lintAnalysisCopy } from "../utils/copyLinter.js";
import type { CostTracker } from "../utils/costTracker.js";

const LANGUAGE_GUIDANCE: Record<
  Exclude<LanguageCode, "en">,
  { name: string; seoHints: string; ctaExample: string }
> = {
  es: {
    name: "Spanish (neutral Latin America / Spain TikTok UGC tone)",
    seoHints:
      "como ver historias de instagram sin que se den cuenta, ver historias instagram anonimo telegram, bot telegram historias instagram",
    ctaExample: "Telegram: storyhave_bot",
  },
  ar: {
    name: "Arabic (clean Modern Standard / relatable Gulf-friendly TikTok UGC tone)",
    seoHints:
      "مشاهدة ستوري انستغرام بدون علمهم, بوت تيليجرام لمشاهدة ستوري انستغرام, رؤية ستوري انستقرام بدون ظهور الاسم",
    ctaExample: "Telegram: storyhave_bot",
  },
  pt: {
    name: "Portuguese (natural Brazilian TikTok UGC tone)",
    seoHints:
      "como ver stories do instagram sem aparecer visto, ver stories anonimo telegram, bot telegram stories instagram",
    ctaExample: "Telegram: storyhave_bot",
  },
};

const LocalizedPayloadSchema = z.object({
  steps: z.array(
    z.object({
      step: z.number().int().positive(),
      vo_line: z.string().min(2),
    })
  ),
  hook_banner_text: z.string().min(3).max(90),
  cover: z.object({
    headline: z.string().min(3).max(55),
    highlight: z.string().min(3).max(55),
    cta_badge: z.string().min(3).max(55),
  }),
  tiktok_caption: z.string().min(5).max(500),
  hashtags: z.array(z.string().min(2)).min(3).max(12),
  pinned_comment: z.string().min(5).max(350),
});

const LOCALIZED_JSON_SCHEMA = {
  type: "object",
  properties: {
    steps: {
      type: "array",
      items: {
        type: "object",
        properties: {
          step: { type: "integer" },
          vo_line: { type: "string" },
        },
        required: ["step", "vo_line"],
      },
    },
    hook_banner_text: { type: "string" },
    cover: {
      type: "object",
      properties: {
        headline: { type: "string" },
        highlight: { type: "string" },
        cta_badge: { type: "string" },
      },
      required: ["headline", "highlight", "cta_badge"],
    },
    tiktok_caption: { type: "string" },
    hashtags: { type: "array", items: { type: "string" } },
    pinned_comment: { type: "string" },
  },
  required: ["steps", "hook_banner_text", "cover", "tiktok_caption", "hashtags", "pinned_comment"],
} as const;

function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(429|500|502|503|504)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded/i.test(msg);
}

export async function localizeAnalysis(params: {
  baseAnalysis: AnalysisResult;
  inputHash: string;
  targetLanguage: LanguageCode;
  config: AppConfig;
  costTracker: CostTracker;
  forceLocalize?: boolean;
}): Promise<{ analysis: AnalysisResult; cached: boolean }> {
  const { baseAnalysis, inputHash, targetLanguage, config, costTracker, forceLocalize = false } =
    params;

  if (targetLanguage === "en") {
    return { analysis: { ...baseAnalysis, language: "en" }, cached: true };
  }

  const cacheDir = path.resolve("cache");
  await mkdir(cacheDir, { recursive: true });
  const cachePath = path.join(cacheDir, `${inputHash}_analysis_${targetLanguage}.json`);

  if (!forceLocalize) {
    try {
      const raw = await readFile(cachePath, "utf8");
      const parsed = AnalysisResultSchema.parse(JSON.parse(raw));
      const lint = lintAnalysisCopy(parsed);
      if (lint.ok) {
        return { analysis: parsed, cached: true };
      }
    } catch {
      // Cache miss — generate below
    }
  }

  const apiKey = requireEnvKey(
    config.GEMINI_API_KEY,
    "GEMINI_API_KEY",
    `localizing Reel script into ${targetLanguage}`
  );
  const ai = new GoogleGenAI({ apiKey });
  const guide = LANGUAGE_GUIDANCE[targetLanguage];

  const modelsToTry = [config.GEMINI_MODEL];
  if (config.GEMINI_FALLBACK_MODEL && config.GEMINI_FALLBACK_MODEL !== config.GEMINI_MODEL) {
    modelsToTry.push(config.GEMINI_FALLBACK_MODEL);
  }

  let lintFeedback = "";
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const prompt = [
      `You are a native ${guide.name} TikTok UGC scriptwriter and Search SEO specialist.`,
      `Translate and culturally adapt the following short-form video script into natural, punchy ${guide.name}.`,
      ``,
      `RULES:`,
      `1. Keep the EXACT same step count (${baseAnalysis.steps.length} steps) and similar speaking length per step so video sync stays tight.`,
      `2. Keep the Telegram handle EXACTLY as "storyhave_bot" (never translate the bot handle!).`,
      `3. NEVER use surveillance/hacking terms (no stalk/spy/hack/espiar/acosar/espionar/تجسس/اختراق). Frame calmly around privacy / not appearing on the seen list.`,
      `4. NEVER include raw https:// or t.me/ URLs, NEVER mention storyhave.com, and NEVER say "link in bio".`,
      `5. Weave natural local TikTok Search SEO phrases into the caption and hashtags: ${guide.seoHints}`,
      `6. For cover.headline (2-4 punchy words) and cover.highlight (2-4 punchy words), write ultra-clear, click-worthy thumbnail text in ${guide.name}, with cover.cta_badge = "${guide.ctaExample}".`,
      `7. Keep a soft save reminder in the last step or pinned comment ("Save this so you don't forget").`,
      ``,
      `SOURCE ENGLISH SCRIPT JSON:`,
      JSON.stringify(
        {
          steps: baseAnalysis.steps.map((s) => ({ step: s.step, vo_line: s.vo_line })),
          hook_banner_text: baseAnalysis.hook_banner_text,
          cover: baseAnalysis.cover ?? {
            headline: "WATCH IG STORIES",
            highlight: "WITHOUT SEEN LIST",
            cta_badge: "Telegram: storyhave_bot",
          },
          tiktok_caption: baseAnalysis.tiktok_caption,
          hashtags: baseAnalysis.hashtags,
          pinned_comment: baseAnalysis.pinned_comment,
        },
        null,
        2
      ),
      lintFeedback ? `\nFIX THESE LINT VIOLATIONS:\n${lintFeedback}` : "",
    ].join("\n");

    let interaction: Awaited<ReturnType<typeof ai.interactions.create>> | null = null;
    let activeModel = config.GEMINI_MODEL;
    let lastError: unknown;

    for (const candidateModel of modelsToTry) {
      for (let retry = 0; retry <= 2; retry++) {
        try {
          activeModel = candidateModel;
          interaction = await ai.interactions.create({
            model: candidateModel,
            input: prompt,
            response_format: {
              type: "text",
              mime_type: "application/json",
              schema: LOCALIZED_JSON_SCHEMA as unknown as Record<string, unknown>,
            },
          });
          break;
        } catch (err) {
          lastError = err;
          if (!isTransientError(err)) throw err;
          if (retry < 2) {
            await new Promise((r) => setTimeout(r, 1500 * Math.pow(2, retry)));
          }
        }
      }
      if (interaction) break;
    }

    if (!interaction || !interaction.output_text) {
      throw lastError ?? new Error(`Localization to ${targetLanguage} failed.`);
    }

    if (interaction.usage) {
      costTracker.recordGeminiUsage(
        activeModel,
        interaction.usage.total_input_tokens ?? 0,
        interaction.usage.total_output_tokens ?? 0
      );
    }

    const localized = LocalizedPayloadSchema.parse(JSON.parse(interaction.output_text));
    const mergedSteps = baseAnalysis.steps.map((orig) => {
      const tr = localized.steps.find((s) => s.step === orig.step);
      return {
        ...orig,
        vo_line: tr?.vo_line ?? orig.vo_line,
      };
    });

    const merged: AnalysisResult = AnalysisResultSchema.parse({
      ...baseAnalysis,
      language: targetLanguage,
      steps: mergedSteps,
      hook_banner_text: localized.hook_banner_text,
      cover: {
        ...localized.cover,
        src_frame_time: baseAnalysis.cover?.src_frame_time,
      },
      tiktok_caption: localized.tiktok_caption,
      hashtags: localized.hashtags,
      pinned_comment: localized.pinned_comment,
    });

    const lint = lintAnalysisCopy(merged);
    if (lint.ok) {
      await writeFile(cachePath, JSON.stringify(merged, null, 2) + "\n", "utf8");
      return { analysis: merged, cached: false };
    }

    lintFeedback = lint.violations.map((v) => `- [${v.field}] ${v.detail}`).join("\n");
    if (attempt === maxAttempts) {
      throw new Error(`Localized (${targetLanguage}) copy failed linter:\n${lintFeedback}`);
    }
  }

  throw new Error(`Unreachable localization loop exit for ${targetLanguage}`);
}
