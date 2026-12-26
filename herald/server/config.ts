/**
 * The daemon's own file: `$PASEO_HOME/plugin-data/herald/config.json`. It holds
 * what the hooks act on — which events get a summary and which model writes
 * it — and nothing the app only draws.
 *
 * Read on every event rather than cached: a save from the settings screen has
 * to take effect on the next event, and the file is a few hundred bytes.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  DEFAULT_CONFIG,
  FallbackProvidersSchema,
  HeraldConfigSchema,
  ProviderModelSchema,
  ReadHeraldConfigSchema,
  type HeraldConfig,
} from "../shared/herald";
import { dataPath } from "./data-dir";

function configPath(): string {
  return dataPath("config.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatBoundedIssue(error: {
  issues?: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey>; message?: string }>;
}): string {
  const first = error.issues?.[0];
  const pathText = first?.path && first.path.length > 0 ? first.path.map(String).join(".") : "config";
  const raw = `${pathText}: ${first?.message ?? "invalid value"}`;
  const cleaned = raw
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, "")
    .replace(/ {2,}/g, " ")
    .trim();
  return cleaned.length <= 160 ? cleaned : `${cleaned.slice(0, 159)}…`;
}

/**
 * A missing file is the normal first run and yields the defaults. When only
 * `summarizer.fallbackProviders` is invalid on disk, it is disabled (`[]`) so
 * the operator's saved primary model and announcement settings stay intact.
 * Other invalid files are reported (bounded) and fall back to defaults so a
 * hook never throws and silently stops announcing.
 */
export async function readHeraldConfig(): Promise<HeraldConfig> {
  let raw: string;
  try {
    raw = await readFile(configPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(DEFAULT_CONFIG);
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    const detail = formatBoundedIssue({
      issues: [{ path: ["json"], message: error instanceof Error ? error.message : String(error) }],
    });
    console.error(`[herald] ${configPath()} is not JSON, using defaults (${detail})`);
    return structuredClone(DEFAULT_CONFIG);
  }
  const parsed = HeraldConfigSchema.safeParse(json);
  if (!parsed.success) {
    if (isRecord(json) && isRecord(json.summarizer)) {
      const hasInvalidProvider =
        "provider" in json.summarizer && !ProviderModelSchema.safeParse(json.summarizer.provider).success;
      const hasInvalidFallbacks =
        "fallbackProviders" in json.summarizer &&
        !FallbackProvidersSchema.safeParse(json.summarizer.fallbackProviders).success;
      if (hasInvalidProvider) {
        const recovered = ReadHeraldConfigSchema.safeParse({
          ...json,
          summarizer: { ...json.summarizer, provider: "", fallbackProviders: [] },
        });
        if (recovered.success) {
          const invalidFields = hasInvalidFallbacks
            ? "summarizer.provider and summarizer.fallbackProviders"
            : "summarizer.provider";
          console.warn(
            `[herald] ignoring invalid ${invalidFields} in ${configPath()}; suppressing summaries while keeping other saved settings (${formatBoundedIssue(parsed.error)})`,
          );
          return recovered.data;
        }
      } else if (hasInvalidFallbacks) {
        const recovered = HeraldConfigSchema.safeParse({
          ...json,
          summarizer: { ...json.summarizer, fallbackProviders: [] },
        });
        if (recovered.success) {
          console.warn(
            `[herald] ignoring invalid summarizer.fallbackProviders in ${configPath()}; keeping other saved settings (${formatBoundedIssue(parsed.error)})`,
          );
          return recovered.data;
        }
      }
    }
    console.error(`[herald] ${configPath()} is invalid, using defaults (${formatBoundedIssue(parsed.error)})`);
    return structuredClone(DEFAULT_CONFIG);
  }
  return parsed.data;
}

export async function writeHeraldConfig(config: HeraldConfig): Promise<HeraldConfig> {
  const parsed = HeraldConfigSchema.parse(config);
  const path = configPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  return parsed;
}
