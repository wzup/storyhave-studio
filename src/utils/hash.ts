import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

export function sha256String(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export function shortHash(input: string, len = 12): string {
  return sha256String(input).slice(0, len);
}
