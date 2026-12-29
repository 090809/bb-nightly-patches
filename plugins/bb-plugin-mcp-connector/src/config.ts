import { z } from "zod";

export const serverIdSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,63}$/,
    "Use 1-64 lowercase letters, digits, or hyphens; start with a letter or digit",
  );

const serverUrlSchema = z.string().superRefine((value, context) => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    context.addIssue({ code: "custom", message: "Must be an absolute URL" });
    return;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    context.addIssue({ code: "custom", message: "Only HTTP(S) MCP endpoints are supported" });
    return;
  }
  if (url.username !== "" || url.password !== "") {
    context.addIssue({ code: "custom", message: "Credentials in URLs are not supported" });
    return;
  }
  if (url.hash !== "") {
    context.addIssue({ code: "custom", message: "URL fragments are not supported" });
    return;
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol === "http:" && !loopback) {
    context.addIssue({
      code: "custom",
      message: "Plain HTTP is allowed only for loopback MCP servers; use HTTPS for remote servers",
    });
  }
});

export const headerRecordSchema = z.record(
  z.string().trim().min(1, "Header name cannot be empty"),
  z.string(),
);

export const envRecordSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Environment variable name must be a valid identifier"),
  z.string(),
);

export const serverConfigSchema = z
  .object({
    id: serverIdSchema,
    url: serverUrlSchema.optional(),
    headers: headerRecordSchema.optional(),
    command: z.string().trim().min(1, "Command cannot be empty").optional(),
    args: z.array(z.string()).optional(),
    env: envRecordSchema.optional(),
    cwd: z.string().trim().min(1, "Working directory cannot be empty").optional(),
    description: z.string().trim().max(500).optional(),
    enabled: z.boolean().default(true),
  })
  .strict()
  .superRefine((server, context) => {
    const hasUrl = server.url !== undefined;
    const hasCommand = server.command !== undefined;
    if (hasUrl === hasCommand) {
      context.addIssue({
        code: "custom",
        message: "Specify either url (HTTP) or command (stdio), not both",
      });
      return;
    }
    if (hasUrl && (server.args !== undefined || server.env !== undefined || server.cwd !== undefined)) {
      context.addIssue({
        code: "custom",
        message: "args, env, and cwd are only supported for stdio (command) servers",
      });
    }
    if (hasCommand && server.headers !== undefined) {
      context.addIssue({
        code: "custom",
        message: "headers are only supported for HTTP (url) servers",
      });
    }
  });

export function isStdioServer(
  server: ServerConfig,
): server is ServerConfig & { command: string; url?: undefined } {
  return server.command !== undefined;
}

export function isHttpServer(
  server: ServerConfig,
): server is ServerConfig & { url: string; command?: undefined } {
  return server.url !== undefined;
}

export function serverTargetSummary(server: ServerConfig): string {
  if (server.url !== undefined) return server.url;
  const parts = [server.command ?? "", ...(server.args ?? [])].filter((part) => part !== "");
  return parts.join(" ");
}

export function isSameServerConfig(left: ServerConfig, right: ServerConfig): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export const serversSchema = z
  .array(serverConfigSchema)
  .max(50)
  .superRefine((servers, context) => {
    const seen = new Set<string>();
    for (const [index, server] of servers.entries()) {
      if (seen.has(server.id)) {
        context.addIssue({
          code: "custom",
          path: [index, "id"],
          message: `Duplicate server id ${server.id}`,
        });
      }
      seen.add(server.id);
    }
  });

export type ServerConfig = z.infer<typeof serverConfigSchema>;
export type ServerConfigInput = z.input<typeof serverConfigSchema>;

export function parseServers(value: string | ServerConfigInput[]): ServerConfig[] {
  let decoded: unknown = value;
  if (typeof value === "string") {
    if (value.trim() === "") return [];
    try {
      decoded = JSON.parse(value);
    } catch {
      throw new Error("Servers must be a JSON array");
    }
  }
  const result = serversSchema.safeParse(decoded);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "servers"}: ${issue.message}`)
      .join("; ");
    throw new Error(details);
  }
  return result.data;
}
