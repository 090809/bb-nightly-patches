export const meta = {
  name: "parallel-recon",
  description: "Run 2-3 independent read-only reconnaissance workers and return distilled file:line facts",
  inputSchema: {
    type: "object",
    required: ["goal", "tracks"],
    additionalProperties: false,
    properties: {
      goal: { type: "string", minLength: 1 },
      tracks: {
        type: "array",
        minItems: 1,
        maxItems: 3,
        items: {
          type: "object",
          required: ["label", "scope", "question"],
          additionalProperties: false,
          properties: {
            label: { type: "string", minLength: 1 },
            scope: { type: "string", minLength: 1 },
            question: { type: "string", minLength: 1 },
          },
        },
      },
    },
  },
  phases: [
    { title: "Recon", detail: "Independent read-only codebase and context reconnaissance" },
  ],
};

const tracks = (args.tracks || []).slice(0, 3);
if (tracks.length === 0) {
  throw new Error("parallel-recon requires at least 1 track in args.tracks");
}

const reconSchema = {
  type: "object",
  required: ["track", "summary", "keyFacts", "openQuestions"],
  additionalProperties: false,
  properties: {
    track: { type: "string" },
    summary: { type: "string" },
    keyFacts: {
      type: "array",
      items: {
        type: "object",
        required: ["fact", "evidence"],
        additionalProperties: false,
        properties: {
          fact: { type: "string" },
          evidence: { type: "string" },
        },
      },
    },
    openQuestions: {
      type: "array",
      items: { type: "string" },
    },
  },
};

const results = await parallel(
  tracks.map((t) => () =>
    agent(
      [
        "You are a strictly READ-ONLY reconnaissance worker. Do NOT edit files, do NOT run git writes, and do NOT post to external systems.",
        "Run inline without asking strategy questions.",
        "",
        "Overall goal: " + args.goal,
        "Your track: " + t.label,
        "Scope to inspect: " + t.scope,
        "Specific question: " + t.question,
        "",
        "Instructions:",
        "- Verify every claim against actual files, command output, or MCP reads.",
        "- Return a compact, high-signal summary (<= 20 lines equivalent) with exact file:line or URL/ID evidence for every key fact.",
        "- Omit raw file dumps and boilerplate; include only facts the parent thread needs to reason accurately.",
      ].join("\n"),
      {
        label: "recon:" + t.label,
        phase: "Recon",
        provider: "acp-antigravity",
        model: "gemini-4-neon",
        reasoningLevel: "medium",
        outputSchema: reconSchema,
      },
    ),
  ),
);

return {
  goal: args.goal,
  results: results.filter(Boolean),
  failedTracks: results.filter((r) => !r).length,
};
