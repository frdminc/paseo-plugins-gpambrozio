import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_CONFIG,
  MAX_SUMMARIZER_FALLBACKS,
  writeConfig,
  type HeraldConfig,
} from "../shared/herald";
import { readHeraldConfig, writeHeraldConfig } from "./config";
import { pluginDir } from "./data-dir";

let paseoHome = "";
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  paseoHome = await mkdtemp(join(tmpdir(), "herald-config-"));
  process.env.PASEO_HOME = paseoHome;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(paseoHome, { recursive: true, force: true });
});

async function saveRawConfig(content: unknown): Promise<void> {
  await mkdir(pluginDir(), { recursive: true });
  const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
  await writeFile(join(pluginDir(), "config.json"), text, "utf8");
}

describe("readHeraldConfig", () => {
  it("preserves custom primary and announcement settings when only fallbackProviders is malformed", async () => {
    const cases: Array<{ label: string; fallbackProviders: unknown }> = [
      { label: "non-array string", fallbackProviders: "antigravity/gemini-3-flash" },
      { label: "non-string items", fallbackProviders: [123, null] },
      { label: "bare model item", fallbackProviders: ["bare-model"] },
      {
        label: "exceeds MAX_SUMMARIZER_FALLBACKS",
        fallbackProviders: Array.from({ length: MAX_SUMMARIZER_FALLBACKS + 1 }, (_, i) => `codex/m-${i}`),
      },
    ];

    for (const testCase of cases) {
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await saveRawConfig({
          summarizer: {
            provider: "codex/gpt-5.1-codex-mini",
            fallbackProviders: testCase.fallbackProviders,
          },
          announce: {
            question: true,
            plan: true,
            permission: false,
            finished: false,
            error: true,
          },
          cleanup: { deleteHelpers: false },
        });

        const loaded = await readHeraldConfig();
        expect(loaded.summarizer.provider, testCase.label).toBe("codex/gpt-5.1-codex-mini");
        expect(loaded.summarizer.fallbackProviders, testCase.label).toEqual([]);
        expect(loaded.announce.finished, testCase.label).toBe(false);
        expect(loaded.announce.permission, testCase.label).toBe(false);
        expect(loaded.cleanup.deleteHelpers, testCase.label).toBe(false);
        expect(warned, testCase.label).toHaveBeenCalledTimes(1);
        const line = String(warned.mock.calls[0]?.[0] ?? "");
        expect(line, testCase.label).not.toMatch(/[\r\n\u0000-\u001f\u007f]/);
        expect(line.length, testCase.label).toBeLessThan(350);
      } finally {
        warned.mockRestore();
      }
    }
  });

  it("loads valid fallbackProviders including model ids containing slashes", async () => {
    await saveRawConfig({
      summarizer: {
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["openrouter/openai/gpt-4o-mini", "codex/gpt-5.1-codex-mini"],
      },
    });
    const loaded = await readHeraldConfig();
    expect(loaded.summarizer.fallbackProviders).toEqual([
      "openrouter/openai/gpt-4o-mini",
      "codex/gpt-5.1-codex-mini",
    ]);
  });

  it("returns fresh defaults on missing file and invalid JSON without mutating DEFAULT_CONFIG", async () => {
    const missing = await readHeraldConfig();
    expect(missing).toEqual(DEFAULT_CONFIG);
    missing.summarizer.fallbackProviders.push("codex/gpt-5.1-codex-mini");
    expect(DEFAULT_CONFIG.summarizer.fallbackProviders).toEqual([]);

    const errored = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await saveRawConfig("{not json");
      const broken = await readHeraldConfig();
      expect(broken).toEqual(DEFAULT_CONFIG);
      broken.summarizer.fallbackProviders.push("antigravity/gemini-3-flash");
      expect(DEFAULT_CONFIG.summarizer.fallbackProviders).toEqual([]);
      expect(errored).toHaveBeenCalledTimes(1);
    } finally {
      errored.mockRestore();
    }
  });
});

describe("writeHeraldConfig and writeConfig RPC", () => {
  it("strictly rejects malformed primaries, malformed fallbacks, and over-cap lists without writing", async () => {
    const invalidConfigs: unknown[] = [
      { ...DEFAULT_CONFIG, summarizer: { ...DEFAULT_CONFIG.summarizer, fallbackProviders: "codex/m" } },
      { ...DEFAULT_CONFIG, summarizer: { ...DEFAULT_CONFIG.summarizer, fallbackProviders: [42] } },
      { ...DEFAULT_CONFIG, summarizer: { ...DEFAULT_CONFIG.summarizer, fallbackProviders: ["bare-model"] } },
      {
        ...DEFAULT_CONFIG,
        summarizer: {
          ...DEFAULT_CONFIG.summarizer,
          fallbackProviders: Array.from({ length: MAX_SUMMARIZER_FALLBACKS + 1 }, (_, i) => `codex/m-${i}`),
        },
      },
      { ...DEFAULT_CONFIG, summarizer: { ...DEFAULT_CONFIG.summarizer, provider: "   " } },
      { ...DEFAULT_CONFIG, summarizer: { ...DEFAULT_CONFIG.summarizer, provider: "claude-haiku-4-5" } },
    ];

    for (const bad of invalidConfigs) {
      expect(writeConfig.input.safeParse(bad).success).toBe(false);
      await expect(writeHeraldConfig(bad as HeraldConfig)).rejects.toThrow();
    }
    expect(existsSync(join(pluginDir(), "config.json"))).toBe(false);
  });
});
