import type { CostBreakdown } from "../schemas/pipeline.js";

/**
 * Conservative USD pricing table for cost telemetry & budget guardrails.
 * Updated for 2026 Gemini Interactions + TTS rates.
 */
const GEMINI_PRICING_PER_1M: Record<string, { input: number; output: number }> = {
  "gemini-4-hydrogen": { input: 0.3, output: 1.2 },
  "gemini-3.5-flash-lite": { input: 0.08, output: 0.3 },
  "gemini-3.1-flash-lite": { input: 0.075, output: 0.3 },
  "gemini-4-neon": { input: 1.25, output: 5.0 },
};

const TTS_PRICING_PER_1K_CHARS: Record<string, number> = {
  elevenlabs: 0.22, // Starter/Creator blended estimate ($0.15-$0.30 / 1k chars)
  fish: 0.015, // Ultra-low-cost Fish Audio API estimate
  local: 0,
};

const ALIGNMENT_PRICING_PER_MINUTE_USD = 0.002; // gemini-transcribe-1 audio tokens estimate

export class CostTracker {
  private geminiInputTokens = 0;
  private geminiOutputTokens = 0;
  private geminiUsd = 0;
  private ttsCharacters = 0;
  private ttsUsd = 0;
  private alignmentUsd = 0;

  recordGeminiUsage(model: string, inputTokens: number, outputTokens: number): void {
    this.geminiInputTokens += inputTokens;
    this.geminiOutputTokens += outputTokens;
    const rate = GEMINI_PRICING_PER_1M[model] ?? { input: 0.3, output: 1.2 };
    this.geminiUsd +=
      (inputTokens / 1_000_000) * rate.input + (outputTokens / 1_000_000) * rate.output;
  }

  recordTtsUsage(provider: string, characters: number): void {
    this.ttsCharacters += characters;
    const rate = TTS_PRICING_PER_1K_CHARS[provider] ?? 0.22;
    this.ttsUsd += (characters / 1_000) * rate;
  }

  recordAlignmentUsage(audioDurationSec: number): void {
    this.alignmentUsd += (audioDurationSec / 60) * ALIGNMENT_PRICING_PER_MINUTE_USD;
  }

  snapshot(): CostBreakdown {
    const geminiUsd = Number(this.geminiUsd.toFixed(6));
    const ttsUsd = Number(this.ttsUsd.toFixed(6));
    const alignmentUsd = Number(this.alignmentUsd.toFixed(6));
    const totalUsd = Number((geminiUsd + ttsUsd + alignmentUsd).toFixed(6));
    return {
      geminiUsd,
      ttsUsd,
      alignmentUsd,
      totalUsd,
      geminiInputTokens: this.geminiInputTokens,
      geminiOutputTokens: this.geminiOutputTokens,
      ttsCharacters: this.ttsCharacters,
    };
  }
}
