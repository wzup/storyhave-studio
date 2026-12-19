import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ExperimentRecordSchema, type ExperimentRecord } from "../schemas/pipeline.js";

const LedgerSchema = z.object({
  version: z.literal(1),
  experiments: z.array(ExperimentRecordSchema),
});

type LedgerFile = z.infer<typeof LedgerSchema>;

const DEFAULT_LEDGER_PATH = path.resolve("data/experiments.json");

export async function readLedger(ledgerPath = DEFAULT_LEDGER_PATH): Promise<LedgerFile> {
  try {
    const raw = await readFile(ledgerPath, "utf8");
    return LedgerSchema.parse(JSON.parse(raw));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { version: 1, experiments: [] };
    }
    throw err;
  }
}

export async function nextExperimentId(
  prefix = "R001_TG_TUTORIAL",
  ledgerPath = DEFAULT_LEDGER_PATH
): Promise<string> {
  const ledger = await readLedger(ledgerPath);
  const matching = ledger.experiments.filter((e) => e.experimentId.startsWith(`${prefix}_V`));
  const maxVersion = matching.reduce((max, e) => {
    const m = /_V(\d+)$/.exec(e.experimentId);
    const n = m ? Number(m[1]) : 0;
    return Math.max(max, n);
  }, 0);
  return `${prefix}_V${String(maxVersion + 1).padStart(2, "0")}`;
}

export async function appendExperiment(
  record: ExperimentRecord,
  ledgerPath = DEFAULT_LEDGER_PATH
): Promise<void> {
  const ledger = await readLedger(ledgerPath);
  const filtered = ledger.experiments.filter((e) => e.experimentId !== record.experimentId);
  filtered.push(record);
  const updated: LedgerFile = { version: 1, experiments: filtered };

  await mkdir(path.dirname(ledgerPath), { recursive: true });
  const tmpPath = `${ledgerPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, JSON.stringify(updated, null, 2) + "\n", "utf8");
  await rename(tmpPath, ledgerPath);
}
