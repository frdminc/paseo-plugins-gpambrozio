import { describe, expect, it, vi } from "vitest";
import type { PaseoAgentHandle } from "@getpaseo/client";
import type { PaseoApi } from "./host-types";

import {
  DEFAULT_CONFIG,
  DEFAULT_SUMMARIZER_FALLBACKS,
  DEFAULT_SUMMARY_PROMPT,
  HeraldConfigSchema,
} from "../shared/herald";
import {
  HELPER_TITLE,
  buildPrompt,
  isSummarizerQuotaFailure,
  parseSummaryText,
  renderPrompt,
  summarizerProviderChain,
  summarize,
  type SummaryRequest,
} from "./summarize";

const request: SummaryRequest = {
  agent: { id: "a1", workspaceId: "w1", workspaceTitle: "Shop", cwd: "/Users/me/repo", title: "Login fix" },
  reason: "finished",
  headline: "Finished",
  detail: "I fixed it.",
  output: "I fixed **auth.ts**. ".repeat(3),
  lastUser: "Fix the login bug",
};

describe("buildPrompt", () => {
  it("names the agent, the event, and what was said", () => {
    const prompt = buildPrompt(request);
    expect(prompt).toContain('Agent: "Login fix", working in the workspace "Shop" (folder repo).');
    expect(prompt).toContain("Event: The agent finished its turn");
    expect(prompt).toContain("Detail: I fixed it.");
    expect(prompt).toContain("What the user last asked for: Fix the login bug");
    expect(prompt).toContain("What the agent said: I fixed **auth.ts**.");
    expect(prompt).toContain("Start with the agent's name");
  });

  it("strips reference lines from output and detail before rendering or clipping", () => {
    const output = `Ref: CLAUDE-1pf\n${"x".repeat(5990)}\nRef: CODEX-2a\nTail.`;
    expect(
      buildPrompt({ ...request, output, detail: "Ref: CLAUDE-1pf\r\nRef is a label." }, "{{detail}}\n{{output}}"),
    ).toBe(`Ref is a label.\n${"x".repeat(5990)}\nTail.`);
  });

  it("clips a long final message and skips empty sections", () => {
    const prompt = buildPrompt({
      ...request,
      output: "x".repeat(7000),
      lastUser: null,
      detail: null,
      agent: { ...request.agent, title: null, workspaceTitle: null },
    });
    expect(prompt).toContain("[…truncated]");
    expect(prompt).not.toContain("What the user last asked for");
    expect(prompt).not.toContain("Detail:");
    expect(prompt).toContain('Agent: "an agent", working in the workspace "repo"');
    // An untitled agent takes the workspace's title as its name.
    expect(buildPrompt({ ...request, agent: { ...request.agent, title: null } })).toContain('Agent: "Shop"');
  });

  it("renders the user's template, and reads a blank one as the default", () => {
    const prompt = buildPrompt(request, "Tell me about {{agent}} in German.\nEvent: {{event}}");
    expect(prompt).toBe(
      "Tell me about Login fix in German.\nEvent: The agent finished its turn and is waiting for the user.",
    );
    expect(buildPrompt(request, "   ")).toBe(buildPrompt(request));
    expect(buildPrompt(request, DEFAULT_SUMMARY_PROMPT)).toBe(buildPrompt(request));
  });
});

describe("renderPrompt", () => {
  const values = { agent: "Login fix", detail: "", output: "It is done." };

  it("drops a whole line whose placeholder is empty for this event", () => {
    expect(renderPrompt("Agent: {{agent}}\nDetail: {{detail}}\nSaid: {{output}}", values)).toBe(
      "Agent: Login fix\nSaid: It is done.",
    );
  });

  it("collapses the blank lines a dropped line leaves behind", () => {
    expect(renderPrompt("A\n\n{{detail}}\n\nB", values)).toBe("A\n\nB");
  });

  it("leaves a name it does not know exactly as typed", () => {
    expect(renderPrompt("Say {{agent}} and {{nonsense}}.", values)).toBe("Say Login fix and {{nonsense}}.");
  });

  it("accepts spaces inside the braces", () => {
    expect(renderPrompt("{{ agent }}", values)).toBe("Login fix");
  });
});

describe("parseSummaryText", () => {
  it("reads the structured output and strips markdown", () => {
    expect(parseSummaryText('{"speech":"Login fix is **done**."}')).toBe("Login fix is done.");
  });

  it("strips reference lines from plain replies and decoded speech", () => {
    expect(parseSummaryText("Ref: CLAUDE-1pf\r\n\r\nThe Ref label is ready.\r\nRef: CODEX-2a")).toBe(
      "The Ref label is ready.",
    );
    const message = JSON.stringify({ speech: "Ref: CLAUDE-1pf\nThe Ref label is ready.\nRef: CODEX-2a" });
    expect(parseSummaryText("```json\n" + message + "\n```\nRef: CLAUDE-1pf")).toBe("The Ref label is ready.");
    expect(() => parseSummaryText("Ref: CLAUDE-1pf")).toThrow("returned nothing");
    expect(() => parseSummaryText(JSON.stringify({ speech: "Ref: CLAUDE-1pf" }))).toThrow("returned nothing");
  });

  it("finds JSON inside prose or fences, and falls back to the prose itself", () => {
    expect(parseSummaryText('```json\n{"speech": "Hello there."}\n```')).toBe("Hello there.");
    // Seen from a live helper: the object fenced and under a key of the model's own choosing.
    expect(parseSummaryText('```json\n{\n  "spoken": "Herald test finished. No changes needed."\n}\n```')).toBe(
      "Herald test finished. No changes needed.",
    );
    expect(parseSummaryText('Here you go:\n{"speech": "Done.", "note": "x"}')).toBe("Done.");
    expect(parseSummaryText("```\nJust prose in a fence.\n```")).toBe("Just prose in a fence.");
    expect(parseSummaryText("Login fix finished the work. Nothing is left.")).toBe(
      "Login fix finished the work.",
    );
    expect(() => parseSummaryText("   ")).toThrow("returned nothing");
    expect(() => parseSummaryText(null)).toThrow("returned nothing");
  });
});

interface FakeHelper {
  handle: PaseoAgentHandle;
  archive: ReturnType<typeof vi.fn>;
  respondToPermission: ReturnType<typeof vi.fn>;
}

function fakePaseo(finish: unknown): { paseo: PaseoApi; create: ReturnType<typeof vi.fn>; helper: FakeHelper } {
  const archive = vi.fn(async () => ({ archivedAt: "now" }));
  const respondToPermission = vi.fn(async () => {});
  const handle = {
    id: "h1",
    waitForFinish: vi.fn(async () => finish),
    archive,
    respondToPermission,
  } as unknown as PaseoAgentHandle;
  const create = vi.fn(async () => handle);
  const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
  return { paseo, create, helper: { handle, archive, respondToPermission } };
}

describe("DEFAULT_SUMMARIZER_FALLBACKS", () => {
  it("defaults to an empty opt-in list and preserves configured fallbacks", () => {
    expect(DEFAULT_SUMMARIZER_FALLBACKS).toEqual([]);
    expect(DEFAULT_CONFIG.summarizer.fallbackProviders).toEqual([]);
    expect(HeraldConfigSchema.parse({}).summarizer.fallbackProviders).toEqual([]);
    const configured = ["codex/gpt-5.1-codex-mini", "antigravity/gemini-3-flash"];
    expect(
      HeraldConfigSchema.parse({ summarizer: { fallbackProviders: configured } }).summarizer.fallbackProviders,
    ).toEqual(configured);
  });
});

describe("summarizerProviderChain", () => {
  it("trims whitespace, drops blanks, and deduplicates preserving order", () => {
    expect(summarizerProviderChain(" a/m ", ["", "  ", "b/m", "a/m", " c/m ", "b/m"])).toEqual(["a/m", "b/m", "c/m"]);
  });
});

describe("isSummarizerQuotaFailure", () => {
  it("matches billing and quota messages", () => {
    expect(isSummarizerQuotaFailure(new Error("You've hit your weekly limit"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("out of usage credits"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("Add a payment method to continue"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("spend cap reached"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("rate limit exceeded"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("The summary agent tried to use a tool."))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("The summary agent ended with status timeout."))).toBe(false);
  });
});

describe("summarize", () => {
  it("tries the next configured pool when the primary hits quota", async () => {
    const finishes = [
      { status: "error" as const, final: null, error: "You've hit your weekly limit", lastMessage: null },
      { status: "idle" as const, final: null, error: null, lastMessage: '{"speech":"Backup worked."}' },
    ];
    const archives: Array<ReturnType<typeof vi.fn>> = [];
    let call = 0;
    const create = vi.fn(async (_options: { config: { provider: string } }) => {
      const finish = finishes[call] ?? finishes[finishes.length - 1]!;
      call += 1;
      const archive = vi.fn(async () => ({ archivedAt: "now" }));
      archives.push(archive);
      return {
        id: `h${call}`,
        waitForFinish: vi.fn(async () => finish),
        archive,
        respondToPermission: vi.fn(async () => {}),
      };
    });
    const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
    const seenHelpers: string[] = [];
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const summary = await summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["codex/gpt-5.1-codex-mini"],
        timeoutMs: 1000,
        onHelperCreated: (id) => seenHelpers.push(id),
      });
      expect(summary).toEqual({ text: "Backup worked.", model: "codex/gpt-5.1-codex-mini" });
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[0]?.[0]?.config.provider).toBe("claude/claude-haiku-4-5");
      expect(create.mock.calls[1]?.[0]?.config.provider).toBe("codex/gpt-5.1-codex-mini");
      expect(seenHelpers).toEqual(["h1", "h2"]);
      expect(archives[0]).toHaveBeenCalled();
      expect(archives[1]).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it("does not retry on quota failure when fallbackProviders is empty or defaulted", async () => {
    const { paseo, create } = fakePaseo({
      status: "error",
      final: null,
      error: "You've hit your weekly limit",
      lastMessage: null,
    });
    await expect(
      summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("weekly limit");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("does not try configured fallbacks on non-quota failures", async () => {
    const { paseo, create } = fakePaseo({
      status: "timeout",
      final: null,
      error: null,
      lastMessage: null,
    });
    await expect(
      summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["codex/gpt-5.1-codex-mini"],
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("status timeout");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("walks multiple configured fallbacks after quota and billing failures", async () => {
    const finishes = [
      { status: "error" as const, final: null, error: "You've hit your weekly limit", lastMessage: null },
      { status: "error" as const, final: null, error: "Add a payment method to continue", lastMessage: null },
      { status: "idle" as const, final: null, error: null, lastMessage: '{"speech":"Third pool worked."}' },
    ];
    let call = 0;
    const create = vi.fn(async (_options: { config: { provider: string } }) => {
      const finish = finishes[call] ?? finishes[finishes.length - 1]!;
      call += 1;
      return {
        id: `h${call}`,
        waitForFinish: vi.fn(async () => finish),
        archive: vi.fn(async () => ({ archivedAt: "now" })),
        respondToPermission: vi.fn(async () => {}),
      };
    });
    const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const summary = await summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["codex/gpt-5.1-codex-mini", "antigravity/gemini-3-flash"],
        timeoutMs: 1000,
      });
      expect(summary).toEqual({ text: "Third pool worked.", model: "antigravity/gemini-3-flash" });
      expect(create).toHaveBeenCalledTimes(3);
      expect(create.mock.calls.map((c) => c[0].config.provider)).toEqual([
        "claude/claude-haiku-4-5",
        "codex/gpt-5.1-codex-mini",
        "antigravity/gemini-3-flash",
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it("creates a delegated, auto-archived helper and returns its sentence", async () => {
    const { paseo, create, helper } = fakePaseo({
      status: "idle",
      final: null,
      error: null,
      lastMessage: '{"speech":"Login fix is done."}',
    });
    const seen: string[] = [];
    const summary = await summarize(request, {
      paseo,
      provider: "claude/claude-haiku-4-5",
      timeoutMs: 1000,
      prompt: "Summarise {{agent}}.",
      onHelperCreated: (id) => seen.push(id),
    });
    expect(summary).toEqual({ text: "Login fix is done.", model: "claude/claude-haiku-4-5" });
    expect(seen).toEqual(["h1"]);
    const options = create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options).toMatchObject({
      config: { provider: "claude/claude-haiku-4-5" },
      parent: "a1",
      title: HELPER_TITLE,
      autoArchive: true,
      labels: { "herald.role": "summarizer" },
    });
    expect(options.outputSchema).toMatchObject({ required: ["speech"] });
    expect(options.prompt).toBe("Summarise Login fix.");
    expect(helper.archive).not.toHaveBeenCalled();
  });

  it("denies a helper that asks for a tool, archives it, and fails", async () => {
    const { paseo, helper } = fakePaseo({
      status: "permission",
      final: { pendingPermissions: [{ id: "p9" }] },
      error: null,
      lastMessage: null,
    });
    await expect(summarize(request, { paseo, provider: "p/m", timeoutMs: 1000 })).rejects.toThrow(
      "tried to use a tool",
    );
    expect(helper.respondToPermission).toHaveBeenCalledWith({
      requestId: "p9",
      response: { behavior: "deny", message: "Herald summaries must not use tools.", interrupt: true },
    });
    expect(helper.archive).toHaveBeenCalled();
  });

  it("archives a helper that timed out or errored", async () => {
    const { paseo, helper } = fakePaseo({ status: "timeout", final: null, error: null, lastMessage: null });
    await expect(summarize(request, { paseo, provider: "p/m", timeoutMs: 1000 })).rejects.toThrow(
      "status timeout",
    );
    expect(helper.archive).toHaveBeenCalled();
  });

  it("deletes the helper when the config asks, without archiving it too", async () => {
    const { paseo, helper } = fakePaseo({
      status: "idle",
      final: null,
      error: null,
      lastMessage: '{"speech":"Done."}',
    });
    const deleteAgent = vi.fn(async () => {});
    await summarize(request, { paseo, provider: "p/m", timeoutMs: 1000, deleteHelper: true, deleteAgent });
    // Fire-and-forget: the sentence does not wait on a child process.
    await vi.waitFor(() => expect(deleteAgent).toHaveBeenCalledWith("h1"));
    expect(helper.archive).not.toHaveBeenCalled();
  });

  it("archives a helper whose delete failed, so it does not sit in the subagent track", async () => {
    const { paseo, helper } = fakePaseo({ status: "timeout", final: null, error: null, lastMessage: null });
    const deleteAgent = vi.fn(async () => {
      throw new Error("Cannot connect to daemon");
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        summarize(request, { paseo, provider: "p/m", timeoutMs: 1000, deleteHelper: true, deleteAgent }),
      ).rejects.toThrow("status timeout");
      await vi.waitFor(() => expect(helper.archive).toHaveBeenCalled());
    } finally {
      logged.mockRestore();
    }
  });

  it("leaves the helper alone when deleting is switched off", async () => {
    const { paseo, helper } = fakePaseo({
      status: "idle",
      final: null,
      error: null,
      lastMessage: '{"speech":"Done."}',
    });
    const deleteAgent = vi.fn(async () => {});
    await summarize(request, { paseo, provider: "p/m", timeoutMs: 1000, deleteAgent });
    expect(deleteAgent).not.toHaveBeenCalled();
    expect(helper.archive).not.toHaveBeenCalled();
  });

  it("refuses an agent without a workspace", async () => {
    const { paseo, create } = fakePaseo(null);
    await expect(
      summarize({ ...request, agent: { ...request.agent, workspaceId: null } }, { paseo, provider: "p/m", timeoutMs: 1 }),
    ).rejects.toThrow("no workspace");
    expect(create).not.toHaveBeenCalled();
  });
});
