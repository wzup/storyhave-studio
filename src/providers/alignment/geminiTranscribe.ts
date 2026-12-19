import { GoogleGenAI } from "@google/genai";
import type { WordTimestamp } from "../../schemas/pipeline.js";
import type { CostTracker } from "../../utils/costTracker.js";
import { applyTokenLock } from "../tts/types.js";
import type { AlignmentProvider, AlignmentRequest } from "./types.js";

function parseOffsetSeconds(offset: string | undefined): number {
  if (!offset) return 0;
  const parsed = Number.parseFloat(offset.replace(/s$/i, ""));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export class GeminiTranscribeAligner implements AlignmentProvider {
  readonly name = "gemini-transcribe-1";

  constructor(
    private readonly apiKey: string,
    private readonly costTracker?: CostTracker
  ) {}

  async align(request: AlignmentRequest): Promise<WordTimestamp[]> {
    const ai = new GoogleGenAI({
      apiKey: this.apiKey,
      httpOptions: { apiVersion: "v1beta" },
    });

    const uploaded = await ai.files.upload({
      file: request.audioPath,
      config: { mimeType: request.mimeType },
    });

    if (!uploaded.name || !uploaded.uri) {
      throw new Error("Failed to upload audio file to Gemini Files API for alignment.");
    }

    try {
      const interaction = await ai.interactions.create({
        model: "gemini-transcribe-1",
        input: [
          {
            type: "audio",
            uri: uploaded.uri,
            mime_type: request.mimeType,
          },
        ],
        generation_config: {
          transcription_config: {
            mode: {
              type: "verbatim",
              timestamp_granularities: ["word"],
            },
            custom_vocabulary: request.customVocabulary ?? [
              "storyhave_bot",
              "@storyhave_bot",
              "StoryHave",
              "Telegram",
              "Instagram",
            ],
          },
        },
      });

      const words: WordTimestamp[] = [];
      for (const step of interaction.steps ?? []) {
        if (step.type !== "model_output") continue;
        for (const content of step.content ?? []) {
          if (content.type !== "text") continue;
          for (const ann of content.annotations ?? []) {
            if (ann.type === "word_info" && ann.text) {
              const start = parseOffsetSeconds(ann.start_offset);
              const end = Math.max(start + 0.04, parseOffsetSeconds(ann.end_offset));
              words.push({
                word: ann.text.trim(),
                start,
                end,
              });
            }
          }
        }
      }

      if (this.costTracker && words.length > 0) {
        const lastEnd = words[words.length - 1]?.end ?? 0;
        this.costTracker.recordAlignmentUsage(lastEnd);
      }

      return applyTokenLock(words, request.expectedDisplayText);
    } finally {
      await ai.files.delete({ name: uploaded.name }).catch(() => {});
    }
  }
}
