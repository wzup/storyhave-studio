import type { AnalysisResult } from "../schemas/pipeline.js";

export interface LintViolation {
  field: string;
  rule: string;
  matched: string;
  detail: string;
}

export interface CopyLintReport {
  ok: boolean;
  violations: LintViolation[];
  warnings: string[];
  totalWords: number;
}

/**
 * Stem-aware banned patterns that trigger TikTok/IG surveillance/hacking moderation
 * or violate 0-follower conversion constraints.
 */
const BANNED_SURVEILLANCE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "stalk*", regex: /\bstalk(?:s|ed|er|ers|ing|ear|eando)?\b/gi },
  { label: "spy*", regex: /\bsp(?:y|ies|ied|ying|yware)\b/gi },
  { label: "hack*", regex: /\bhack(?:s|ed|er|ers|ing|ear|eando)?\b/gi },
  { label: "creep*", regex: /\bcreep(?:s|ed|y|ier|iest|ing|er|ers)?\b/gi },
  { label: "snoop*", regex: /\bsnoop(?:s|ed|er|ers|ing)?\b/gi },
  { label: "cyberstalk*", regex: /\bcyberstalk(?:s|ed|er|ing)?\b/gi },
  { label: "surveillance", regex: /\bsurveillance\b/gi },
  { label: "espiar* (ES/PT)", regex: /\bespi(?:ar|ando|onar|onando|a|as)\b/gi },
  { label: "acosar* (ES)", regex: /\bacos(?:ar|o|ando)\b/gi },
  { label: "تجسس / اختراق (AR)", regex: /تجسس|اختراق|هكر/g },
];

const OFF_PLATFORM_SPAM_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "raw URL (https://)", regex: /https?:\/\/\S+/gi },
  { label: "raw t.me link", regex: /\bt\.me\/\S*/gi },
  { label: "raw www link", regex: /\bwww\.\S+/gi },
  { label: "0-follower dead CTA ('link in bio')", regex: /\b(?:link\s+in\s+(?:my\s+)?bio|bio\s+link)\b/gi },
];

const SPLIT_CTA_PATTERN = /\bstoryhave\.com\b/gi;

function checkText(
  field: string,
  text: string,
  violations: LintViolation[],
  enforceSingleCta: boolean
): void {
  for (const { label, regex } of BANNED_SURVEILLANCE_PATTERNS) {
    regex.lastIndex = 0;
    const match = regex.exec(text);
    if (match) {
      violations.push({
        field,
        rule: "banned_surveillance_word",
        matched: match[0],
        detail: `Forbidden surveillance/hacking term (${label}): "${match[0]}"`,
      });
    }
  }

  for (const { label, regex } of OFF_PLATFORM_SPAM_PATTERNS) {
    regex.lastIndex = 0;
    const match = regex.exec(text);
    if (match) {
      violations.push({
        field,
        rule: "off_platform_spam_or_dead_cta",
        matched: match[0],
        detail: `Disallowed off-platform URL or 0-follower dead CTA (${label}): "${match[0]}"`,
      });
    }
  }

  if (enforceSingleCta) {
    SPLIT_CTA_PATTERN.lastIndex = 0;
    const splitMatch = SPLIT_CTA_PATTERN.exec(text);
    if (splitMatch) {
      violations.push({
        field,
        rule: "single_cta_violation",
        matched: splitMatch[0],
        detail:
          'Single-CTA rule violated: do not mention "storyhave.com" in a Reel #1 video dedicated to Telegram search "storyhave_bot".',
      });
    }
  }
}

export function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).length;
}

export function lintAnalysisCopy(
  analysis: AnalysisResult,
  options: { enforceSingleCta?: boolean; maxTotalWords?: number; minTotalWords?: number } = {}
): CopyLintReport {
  const enforceSingleCta = options.enforceSingleCta ?? true;
  const maxTotalWords = options.maxTotalWords ?? 105;
  const minTotalWords = options.minTotalWords ?? 35;

  const violations: LintViolation[] = [];
  const warnings: string[] = [];

  checkText("hook_banner_text", analysis.hook_banner_text, violations, enforceSingleCta);
  checkText("tiktok_caption", analysis.tiktok_caption, violations, enforceSingleCta);
  checkText("pinned_comment", analysis.pinned_comment, violations, enforceSingleCta);

  for (const [idx, tag] of analysis.hashtags.entries()) {
    checkText(`hashtags[${idx}]`, tag, violations, enforceSingleCta);
  }

  let totalWords = 0;
  let mentionsBotHandle = false;

  for (const step of analysis.steps) {
    checkText(`steps[${step.step}].vo_line`, step.vo_line, violations, enforceSingleCta);
    const words = countWords(step.vo_line);
    totalWords += words;
    if (words > 20) {
      warnings.push(
        `Step ${step.step} vo_line has ${words} words (target 5-15 words to avoid long freeze-pads).`
      );
    }
    if (/storyhave_bot/i.test(step.vo_line)) {
      mentionsBotHandle = true;
    }
  }

  if (
    !mentionsBotHandle &&
    !/storyhave_bot/i.test(analysis.tiktok_caption) &&
    !/storyhave_bot/i.test(analysis.pinned_comment)
  ) {
    violations.push({
      field: "cta",
      rule: "missing_primary_cta",
      matched: "",
      detail: 'Primary CTA "storyhave_bot" must appear in the voiceover, caption, or pinned comment.',
    });
  }

  if (totalWords > maxTotalWords) {
    warnings.push(
      `Total script is ${totalWords} words (recommended <= ${maxTotalWords} words for a snappy 24-30s reel).`
    );
  } else if (totalWords < minTotalWords) {
    warnings.push(
      `Total script is only ${totalWords} words (may produce a reel shorter than 18s).`
    );
  }

  return {
    ok: violations.length === 0,
    violations,
    warnings,
    totalWords,
  };
}
