export const meta = {
  name: "red-team-panel",
  description: "Cross-family adversarial review (GPT-6.3-Astra + Claude Opus 5.5) in clean context",
  inputSchema: {
    type: "object",
    required: ["title", "artifact"],
    additionalProperties: false,
    properties: {
      title: { type: "string", minLength: 1 },
      artifact: { type: "string", minLength: 1 },
      context: { type: "string" },
      focus: { type: "string" },
    },
  },
  phases: [
    { title: "Red Team", detail: "Independent cross-family adversarial reviews" },
  ],
};

const reviewSchema = {
  type: "object",
  required: ["reviewer", "verdict", "findings"],
  additionalProperties: false,
  properties: {
    reviewer: { type: "string" },
    verdict: { enum: ["ship", "fix-first", "rethink"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["severity", "title", "evidence", "failureMode", "recommendation"],
        additionalProperties: false,
        properties: {
          severity: { enum: ["critical", "high", "medium", "low"] },
          title: { type: "string" },
          evidence: { type: "string" },
          failureMode: { type: "string" },
          recommendation: { type: "string" },
        },
      },
    },
  },
};

function buildPrompt(reviewerName) {
  return [
    "You are an independent, strictly READ-ONLY adversarial reviewer (" + reviewerName + ").",
    "Do NOT edit files, do NOT run git writes, and do NOT post externally. Run inline without asking strategy questions.",
    "",
    "Subject: " + args.title,
    args.context ? "Context: " + args.context : "",
    args.focus ? "Priority lens: " + args.focus : "",
    "",
    "Artifact / target to attack (may be inline text, file paths, or git refs to inspect in the workspace):",
    args.artifact,
    "",
    "Instructions:",
    "- Verify claims against the actual repository/files when paths or code are referenced.",
    "- Hunt for REAL production failure modes: race conditions, retry bugs, upgrade/rollback traps, broken assumptions, security/operational hazards, and contract mismatches.",
    "- Zero praise, zero filler, zero generic advice. Every finding must cite concrete evidence and a specific failure scenario.",
    "- Set reviewer='" + reviewerName + "' in the structured result.",
  ]
    .filter(Boolean)
    .join("\n");
}

const results = await parallel([
  () =>
    agent(buildPrompt("GPT-6.3-Astra"), {
      label: "red-team:GPT-6.3-Astra",
      phase: "Red Team",
      provider: "codex",
      model: "gpt-6.3-astra",
      reasoningLevel: "high",
      outputSchema: reviewSchema,
    }),
  () =>
    agent(buildPrompt("Claude Opus 5.5"), {
      label: "red-team:Claude Opus 5.5",
      phase: "Red Team",
      provider: "acp-antigravity",
      model: "claude-opus-5-5",
      reasoningLevel: "high",
      outputSchema: reviewSchema,
    }),
]);

return {
  title: args.title,
  reviews: results.filter(Boolean),
  droppedReviewers: results.filter((r) => !r).length,
};
