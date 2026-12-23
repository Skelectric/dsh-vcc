import { describe, it, expect } from "../bun-test.js";
import { compile } from "../../src/core/summarize.ts";
import { compileBrief } from "../../src/core/brief.ts";
import { normalize } from "../../src/core/normalize.ts";
import { rankBriefBlocks, selectRankedBriefBlocks } from "../../src/core/rank.ts";
import { extractCommits } from "../../src/extract/commits.ts";
import { extractTrackedCommands } from "../../src/extract/tracked-commands.ts";
import { renderMessage } from "../../src/core/render-entries.ts";
import type { NestedCall, NormalizedBlock } from "../../src/types.ts";
import { assistantText, userMsg, isolateConfig } from "./fixtures.ts";

isolateConfig();

// A codemode call: the model writes a script, the script calls tools. Pi
// records the calls that ran as `nestedCalls` on the script's result message.

const SCRIPT = [
  'const files = ["src/a.ts", "src/b.ts"];',
  "const out = await Promise.all(files.map((path) => tools.read({ path })));",
  'const r = await tools.bash({ command: "bun test tests/a.test.ts" });',
  'await tools.write({ path: "notes/result.md", content: "# Result\\n" + r.output });',
].join("\n");

const CALLS = [
  { id: "c1/1", name: "read", arguments: { path: "src/a.ts" }, status: "ok" },
  { id: "c1/2", name: "read", arguments: { path: "src/b.ts" }, status: "ok" },
  { id: "c1/3", name: "bash", arguments: { command: "bun test tests/a.test.ts" }, status: "ok" },
  { id: "c1/4", name: "write", arguments: { path: "notes/result.md", content: "# Result\n3 pass" }, status: "ok" },
];

const scriptCall = (id: string, code = SCRIPT): any => ({
  role: "assistant",
  content: [{ type: "toolCall", id, name: "codemode", arguments: { code } }],
  timestamp: 0,
});

const scriptResult = (id: string, calls: unknown[] = CALLS, complete = true): any => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "codemode",
  content: [{ type: "text", text: "Script completed in 1.2s\nsaved" }],
  isError: false,
  timestamp: 0,
  nestedCalls: { calls, complete },
});

const script = (code: string, nested?: NestedCall[]): NormalizedBlock =>
  ({ kind: "tool_call", name: "codemode", args: { code }, sourceIndex: 7, ...(nested ? { nested } : {}) });

// Summary text with wrapped lines (wrapLongLines, 120 chars) rejoined.
const unwrap = (s: string) => s.replace(/\n[ \t]+/g, " ");

describe("summary: calls made from a script", () => {
  it("shows them on the script's line and counts their files, through the whole pipeline", () => {
    const out = unwrap(compile({ messages: [userMsg("check a and b"), scriptCall("c1"), scriptResult("c1")] }));
    expect(out).toContain(
      '* codemode: read "src/a.ts", read "src/b.ts", bash "bun test tests/a.test.ts", write "notes/result.md" (#1)',
    );
    expect(out).toContain("- Modified: notes/result.md");
    expect(out).toContain("- Read: src/a.ts, src/b.ts");
  });

  it("takes them only from the call's own result, not from a later result reusing the id", () => {
    const blocks = normalize([scriptCall("c1"), assistantText("interrupted"), scriptResult("c1")]);
    expect(blocks[0]).toEqual({ kind: "tool_call", name: "codemode", args: { code: SCRIPT }, sourceIndex: 0 });
  });

  it("collapses repeated calls and counts the ones past the line budget", () => {
    const fetches: NestedCall[] = Array.from({ length: 3 }, () => ({ name: "web_fetch", args: { url: "https://example.com" } }));
    expect(compileBrief([script(SCRIPT, fetches)])).toBe("[assistant]\n* codemode: web_fetch x3 (#7)");

    const long: NestedCall[] = Array.from({ length: 6 }, (_, i) => ({ name: "bash", args: { command: `echo ${i} ${"x".repeat(100)}` } }));
    const line = compileBrief([script(SCRIPT, long)]);
    expect(line).toContain('bash "echo 0 ');
    expect(line).toContain('bash "echo 3 ');
    expect(line).not.toContain('bash "echo 4 ');
    expect(line).toEndWith(", +2 more (#7)");
  });

  it("shows a `// @goal:` the script opens with, and not one further down", () => {
    const goal = '// @options: {"timeout_ms": 60000}\n// @goal: Inspect the integration\nconst a = 1;';
    expect(compileBrief([script(goal, [{ name: "read", args: { path: "a.ts" } }])]))
      .toContain('* codemode: read "a.ts" | goal: Inspect the integration (#7)');
    expect(compileBrief([script(goal)])).toContain("* codemode | goal: Inspect the integration (#7)");
    expect(compileBrief([script("const a = 1;\n// @goal: not the opening comment")])).toContain('* codemode "const a = 1;" (#7)');
  });

  it("falls back to the script's first real line when no call was recorded", () => {
    const out = compileBrief([script(`// @options: {"timeout_ms": 60000}\n\n${SCRIPT}`)]);
    expect(out).toContain('* codemode "const files = ["src/a.ts", "src/b.ts"];" (#7)');
  });

  it("ranks a script by its most valuable call, so a tight summary keeps it as it would keep that call", () => {
    const blocks: NormalizedBlock[] = [
      script("// edits a file", [{ name: "read", args: { path: "src/a.ts" } }, { name: "edit", args: { path: "src/a.ts" } }]),
      script("// fetches a page", [{ name: "web_fetch", args: { url: "https://example.com" } }]),
      { kind: "tool_call", name: "web_fetch", args: { url: "https://example.com/2" } },
    ];
    const [editing, fetching] = rankBriefBlocks(blocks, { fileOps: { modifiedFiles: ["src/a.ts"] } });
    expect(editing.reasons).toEqual(["recency", "edit-tool", "hook-modified-file"]);
    expect(fetching.reasons).toEqual(["recency", "tool-call"]);
    // Room for one block: the oldest wins, because it holds the edit.
    expect(selectRankedBriefBlocks(blocks, { maxBlocks: 1, preserveRecentBlocks: 0 })).toEqual([blocks[0]]);
  });

  it("counts a nested bash call for commits and tracked commands", () => {
    const blocks = [script(SCRIPT, [
      { name: "bash", args: { command: 'git commit -m "feat: add result notes"' } },
      { name: "bash", args: { command: "kubectl get pods -n staging" } },
    ])];
    expect(extractCommits(blocks)).toEqual([{ hash: undefined, message: "feat: add result notes" }]);
    expect([...extractTrackedCommands(blocks, ["kubectl"]).byCommand.get("kubectl")!]).toEqual(["kubectl get pods -n staging"]);
  });
});
