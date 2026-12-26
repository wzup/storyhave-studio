import { readFile } from "node:fs/promises";
import path from "node:path";

export interface TelegramHandoffPayload {
  botToken: string;
  chatId: string;
  videoPath: string;
  coverImagePath?: string | null;
  experimentId: string;
  width: number;
  height: number;
  durationSec: number;
  caption: string;
  hashtags: string[];
  pinnedComment: string;
  costUsd: number;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

async function telegramPost(
  botToken: string,
  method: string,
  body: FormData | Record<string, unknown>
): Promise<void> {
  const url = `https://api.telegram.org/bot${botToken}/${method}`;
  const init: RequestInit =
    body instanceof FormData
      ? { method: "POST", body }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        };

  const res = await fetch(url, init);
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Telegram API ${method} failed (${res.status}): ${errText}`);
  }
  const json = (await res.json()) as { ok: boolean; description?: string };
  if (!json.ok) {
    throw new Error(`Telegram API ${method} returned ok=false: ${json.description ?? "unknown"}`);
  }
}

export async function pushReelToTelegram(payload: TelegramHandoffPayload): Promise<void> {
  const videoBytes = await readFile(payload.videoPath);
  const fileName = path.basename(payload.videoPath);

  const form = new FormData();
  form.append("chat_id", payload.chatId);
  form.append("supports_streaming", "true");
  form.append("width", String(payload.width));
  form.append("height", String(payload.height));
  form.append("duration", String(Math.round(payload.durationSec)));
  form.append(
    "caption",
    `🎬 ${payload.experimentId} (${payload.durationSec.toFixed(1)}s | $${payload.costUsd.toFixed(4)})`
  );
  form.append("video", new Blob([videoBytes], { type: "video/mp4" }), fileName);

  await telegramPost(payload.botToken, "sendVideo", form);

  if (payload.coverImagePath) {
    const coverBytes = await readFile(payload.coverImagePath);
    const coverForm = new FormData();
    coverForm.append("chat_id", payload.chatId);
    coverForm.append(
      "caption",
      `🖼️ Custom Cover — ${payload.experimentId} (use as TikTok / Reels / Shorts cover)`
    );
    coverForm.append(
      "photo",
      new Blob([coverBytes], { type: "image/png" }),
      path.basename(payload.coverImagePath)
    );
    await telegramPost(payload.botToken, "sendPhoto", coverForm);
  }

  const fullCaptionBlock = `${payload.caption}\n\n${payload.hashtags.join(" ")}`;
  const copyHtml = [
    `<b>📋 1-Tap Copy Package — ${escapeHtml(payload.experimentId)}</b>`,
    ``,
    `<b>Caption + Hashtags (tap to copy):</b>`,
    `<code>${escapeHtml(fullCaptionBlock)}</code>`,
    ``,
    `<b>Pinned Comment (tap to copy):</b>`,
    `<code>${escapeHtml(payload.pinnedComment)}</code>`,
  ].join("\n");

  await telegramPost(payload.botToken, "sendMessage", {
    chat_id: payload.chatId,
    text: copyHtml,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}
