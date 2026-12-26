import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CoverSpec, LanguageCode } from "../schemas/pipeline.js";
import { escapeAssText } from "./assGenerator.js";
import { escapeFilterPath } from "./filters.js";
import { runFfmpeg } from "./runner.js";

export interface CoverRenderOptions {
  ffmpegPath: string;
  cfrVideoPath: string;
  videoDurationSec: number;
  language: LanguageCode;
  cover: CoverSpec;
  outputPath: string;
  workDir: string;
}

export function fontForLanguage(language: LanguageCode): string {
  return language === "ar" ? "Tajawal ExtraBold" : "Montserrat ExtraBold";
}

/**
 * Generates an ASS overlay script tailored for a 1080x1920 high-CTR cover image.
 * All text lives inside the central 3:4 safe zone (y = 580..1340) so it renders
 * cleanly in BOTH TikTok Search/Profile 3:4 grids AND 9:16 Reels/Shorts feeds.
 */
export function buildCoverAssContent(cover: CoverSpec, language: LanguageCode): string {
  const fontName = fontForLanguage(language);
  const isArabic = language === "ar";
  const headline = isArabic ? cover.headline.trim() : cover.headline.trim().toUpperCase();
  const highlight = isArabic ? cover.highlight.trim() : cover.highlight.trim().toUpperCase();
  const badge = cover.cta_badge.trim();

  const fitSize = (text: string, base: number): number => {
    if (text.length > 22) return Math.round(base * 0.78);
    if (text.length > 18) return Math.round(base * 0.88);
    return base;
  };
  const headlineSize = fitSize(headline, isArabic ? 86 : 82);
  const highlightSize = fitSize(highlight, isArabic ? 92 : 88);
  const badgeSize = isArabic ? 46 : 44;
  // CRITICAL: Spacing MUST be 0 for Arabic so libass/harfbuzz joins cursive glyphs properly!
  const spacing = isArabic ? 0 : 1;

  // Center-safe dark glass card using ASS vector drawing (\p1) at Layer 0
  // Rectangle from (70, 620) to (1010, 1290) -> 940x670 centered inside 1080x1920
  const cardDrawing =
    "{\\an7\\pos(0,0)\\1c&H101012&\\1a&H38&\\3c&H00EAFF&\\3a&H20&\\bord5\\shad0\\p1}m 75 640 l 1005 640 l 1005 1275 l 75 1275{\\p0}";

  // Top yellow accent bar inside card
  const accentBar =
    "{\\an7\\pos(0,0)\\1c&H00EAFF&\\1a&H00&\\bord0\\shad0\\p1}m 420 685 l 660 685 l 660 698 l 420 698{\\p0}";

  // Bottom CTA pill backing
  const badgeBox =
    "{\\an7\\pos(0,0)\\1c&H00EAFF&\\1a&H00&\\bord0\\shad0\\p1}m 200 1135 l 880 1135 l 880 1225 l 200 1225{\\p0}";

  return [
    "[Script Info]",
    "; StoryHave Custom Click-Worthy Cover",
    "ScriptType: v4.00+",
    "PlayResX: 1080",
    "PlayResY: 1920",
    "ScaledBorderAndShadow: yes",
    "WrapStyle: 2",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Draw,${fontName},40,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1`,
    `Style: Headline,${fontName},${headlineSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,${spacing},0,1,6,3,5,105,105,0,1`,
    `Style: Highlight,${fontName},${highlightSize},&H0000EAFF,&H0000EAFF,&H00000000,&H80000000,-1,0,0,0,100,100,${spacing},0,1,7,3,5,105,105,0,1`,
    `Style: BadgeText,${fontName},${badgeSize},&H00101012,&H00101012,&H0000EAFF,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,5,120,120,0,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    `Dialogue: 0,0:00:00.00,0:00:02.00,Draw,,0,0,0,,${cardDrawing}`,
    `Dialogue: 1,0:00:00.00,0:00:02.00,Draw,,0,0,0,,${accentBar}`,
    `Dialogue: 1,0:00:00.00,0:00:02.00,Draw,,0,0,0,,${badgeBox}`,
    `Dialogue: 2,0:00:00.00,0:00:02.00,Headline,,0,0,0,,{\\pos(540,810)}${escapeAssText(headline)}`,
    `Dialogue: 2,0:00:00.00,0:00:02.00,Highlight,,0,0,0,,{\\pos(540,985)}${escapeAssText(highlight)}`,
    `Dialogue: 3,0:00:00.00,0:00:02.00,BadgeText,,0,0,0,,{\\pos(540,1180)}${escapeAssText(badge)}`,
    "",
  ].join("\n");
}

/**
 * Renders a 1080x1920 high-contrast custom cover PNG over the video's best climax frame
 * at $0.00 API cost using native FFmpeg + libass (with full Latin & Arabic RTL shaping).
 */
export async function renderCoverImage(options: CoverRenderOptions): Promise<string> {
  const { ffmpegPath, cfrVideoPath, videoDurationSec, language, cover, outputPath, workDir } =
    options;

  await mkdir(workDir, { recursive: true });
  await mkdir(path.dirname(outputPath), { recursive: true });

  const sampleTime = Math.max(
    0.2,
    Math.min(videoDurationSec - 0.2, cover.src_frame_time ?? videoDurationSec * 0.94)
  );

  const assPath = path.join(workDir, `cover_${language}.ass`);
  await writeFile(assPath, buildCoverAssContent(cover, language), "utf8");

  const fontsDir = path.resolve("assets/fonts");

  // Full-bleed vibrant climax background with sleek darkening & contrast boost + crisp ASS typography card
  const vf = [
    "scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos",
    "crop=1080:1920",
    "eq=brightness=-0.08:contrast=1.08:saturation=1.12",
    "vignette=PI/4",
    `ass=filename='${escapeFilterPath(assPath)}':fontsdir='${escapeFilterPath(fontsDir)}'`,
  ].join(",");

  await runFfmpeg(ffmpegPath, [
    "-ss",
    sampleTime.toFixed(3),
    "-i",
    cfrVideoPath,
    "-vf",
    vf,
    "-frames:v",
    "1",
    outputPath,
  ]);

  return outputPath;
}
