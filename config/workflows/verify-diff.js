export const meta = {
  name: "verify-diff",
  description: "Fresh-context read-only verification of a git diff against the task goal and edge cases",
  inputSchema: {
    type: "object",
    required: ["goal"],
    additionalProperties: false,
    properties: {
      goal: { type: "string", minLength: 1 },
      diffCmd: { type: "string" },
      focus: { type: "string" },
    },
  },
  phases: [
    { title: "Verify", detail: "Fresh-context read-only diff and edge-case verification" },
  ],
};

const verifySchema = {
  type: "object",
  required: ["verdict", "findings", "checksRun"],
  additionalProperties: false,
  properties: {
    verdict: { enum: ["clean", "needs-fixes"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["severity", "location", "issue", "fix"],
        additionalProperties: false,
        properties: {
          severity: { enum: ["critical", "high", "medium", "low"] },
          location: { type: "string" },
          issue: { type: "string" },
          fix: { type: "string" },
        },
      },
    },
    checksRun: {
      type: "array",
      items: { type: "string" },
    },
  },
};

const diffCmd = args.diffCmd || "git status --short && git diff";
const focusLine = args.focus ? "Extra focus: " + args.focus : "Extra focus: none";

const result = await agent(
  [
    "You are an independent, fresh-context READ-ONLY diff verifier. Do NOT edit files, do NOT run git writes, and do NOT post externally.",
    "Run inline without asking strategy questions.",
    "",
    "Task goal: " + args.goal,
    "Inspect the current workspace changes using: `" + diffCmd + "` (plus `git diff --cached` if staged changes exist).",
    focusLine,
    "",
    "What to verify:",
    "1. Correctness & edge cases: unhandled error paths, races, retries, nil/empty inputs, rollback/upgrade behavior.",
    "2. Contract & scope integrity: stale names/references in callers/tests/docs, accepted-but-ignored fields, accidental edits outside scope.",
    "3. Read surrounding code of modified hunks when needed to verify control flow.",
    "4. Skip praise, style nitpicks, and hypothetical issues not supported by actual code.",
    "",
    "Return verdict='clean' only if no critical/high/medium bugs remain; otherwise return verdict='needs-fixes' with concrete file:line findings.",
  ].join("\n"),
  {
    label: "verify:diff",
    phase: "Verify",
    provider: "acp-antigravity",
    model: "gemini-4-neon",
    reasoningLevel: "high",
    outputSchema: verifySchema,
  },
);

return result;
