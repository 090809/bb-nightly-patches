import {
  experimental_getRelativeHostPath,
  experimental_isHostPathWithin,
  experimental_normalizeHostPath,
  experimental_resolveHostPath,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { minimatch } from "minimatch";
import type { WorkspaceAdapter, WorkspaceGrepInput } from "./types.js";

const MAX_FILES = 2_000;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;
const MAX_PATTERN_CHARS = 512;
const MAX_GREP_MATCHES = 100;
const MAX_MATCH_LINE_CHARS = 2_000;
const DEFAULT_EXCLUDE_NAMES = [
  "node_modules",
  ".git",
  "dist",
  "build",
  ".turbo",
  ".next",
  "coverage",
];
const encoder = new TextEncoder();

type Sdk = BbPluginApi["sdk"];
type FileResult = Awaited<ReturnType<Sdk["files"]["read"]>>;

export interface WorkspaceGrepMatch {
  readonly path: string;
  readonly lineNumber: number;
  readonly column: number;
  readonly line: string;
  readonly lineTruncated: boolean;
}

export interface WorkspaceGrepResult {
  readonly matches: WorkspaceGrepMatch[];
  readonly skipped: Array<{ readonly path: string; readonly reason: string }>;
  readonly filesScanned: number;
  readonly truncated: boolean;
}

class WorkspaceFileError extends Error {
  constructor(readonly reason: "binary" | "oversized", message: string) {
    super(message);
  }
}

function validatePattern(pattern: string, operation: string): void {
  if (pattern.length === 0 || pattern.length > MAX_PATTERN_CHARS || pattern.includes("\0")) {
    throw new Error(`${operation} pattern must contain 1 to ${MAX_PATTERN_CHARS} characters and no NUL.`);
  }
}

function matchesGlob(path: string, pattern: string, rootPath: string): boolean {
  return minimatch(path, pattern, {
    dot: true,
    nocase: /^(?:[A-Za-z]:[\\/]|[\\/]{2})/u.test(rootPath),
    platform: "linux",
  });
}

function literalGlobDirectory(pattern: string): string {
  const wildcardIndex = pattern.search(/[*?\[\]{}()]/u);
  const literal = wildcardIndex === -1 ? pattern : pattern.slice(0, wildcardIndex);
  const separatorIndex = literal.lastIndexOf("/");
  return separatorIndex === -1 ? "" : literal.slice(0, separatorIndex);
}

function literalGlobQuery(pattern: string): string | undefined {
  const normalized = pattern.replace(/\/+$/u, "");
  const lastSlash = normalized.lastIndexOf("/");
  const tail = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
  if (tail.length === 0 || /[*?\[\]{}()]/u.test(tail)) return undefined;
  return tail;
}

export async function createWorkspaceAdapter(
  sdk: Sdk,
  context: { readonly threadId: string; readonly projectId: string },
  signal: AbortSignal,
): Promise<WorkspaceAdapter> {
  const thread = await sdk.threads.get({ threadId: context.threadId, signal });
  if (thread.projectId !== context.projectId) {
    throw new Error("Tool context project does not match the thread's project.");
  }
  if (thread.environmentId === null) {
    throw new Error(`Thread ${context.threadId} has no workspace environment.`);
  }
  const environment = await sdk.environments.get({ environmentId: thread.environmentId, signal });
  if (environment.projectId !== context.projectId) {
    throw new Error("Tool context project does not match the workspace environment's project.");
  }
  if (environment.path === null) {
    throw new Error(`Environment ${environment.id} has no workspace path.`);
  }
  const rootPath = experimental_normalizeHostPath(environment.path);
  if (rootPath === null) {
    throw new Error(`Environment ${environment.id} has an invalid absolute workspace path.`);
  }
  const hostId = environment.hostId;
  let totalBytes = 0;

  const resolvePath = (path: string, basePath = rootPath) => {
    const absolutePath = experimental_resolveHostPath({ rootPath: basePath, path });
    if (
      absolutePath === null ||
      !experimental_isHostPathWithin({ rootPath, candidatePath: absolutePath }) ||
      !experimental_isHostPathWithin({ rootPath: basePath, candidatePath: absolutePath })
    ) {
      throw new Error(`Workspace path escapes or is invalid: ${path}`);
    }
    const relativePath = experimental_getRelativeHostPath({ rootPath, candidatePath: absolutePath });
    if (relativePath === null) throw new Error(`Workspace path escapes root: ${path}`);
    return { absolutePath, relativePath };
  };

  const listFiles = async (
    path?: string,
    query?: string,
  ): Promise<{ files: string[]; truncated: boolean }> => {
    signal.throwIfAborted();
    const directory = path === undefined
      ? { absolutePath: rootPath, relativePath: "" }
      : resolvePath(path);
    const listing = await sdk.files.listPaths({
      hostId,
      path: directory.absolutePath,
      includeFiles: true,
      includeDirectories: false,
      includeHidden: true,
      excludeNames: DEFAULT_EXCLUDE_NAMES,
      limit: MAX_FILES,
      ...(query !== undefined ? { query } : {}),
      signal,
    });
    const files = listing.paths
      .filter((entry) => entry.kind === "file")
      .map((entry) => {
        const absolute = experimental_resolveHostPath({
          rootPath: directory.absolutePath,
          path: entry.path,
        });
        if (absolute === null || !experimental_isHostPathWithin({ rootPath, candidatePath: absolute })) {
          throw new Error(`Workspace listing returned an escaping path: ${entry.path}`);
        }
        const relative = experimental_getRelativeHostPath({ rootPath, candidatePath: absolute });
        if (relative === null) throw new Error(`Workspace listing returned an invalid path: ${entry.path}`);
        return relative;
      })
      .sort();
    return { files, truncated: listing.truncated };
  };

  const list = async (
    path?: string,
  ): Promise<Array<{ path: string; kind: "file" | "directory" }>> => {
    signal.throwIfAborted();
    const directory = path === undefined
      ? { absolutePath: rootPath, relativePath: "" }
      : resolvePath(path);
    const listing = await sdk.files.listPaths({
      hostId,
      path: directory.absolutePath,
      includeFiles: true,
      includeDirectories: true,
      includeHidden: true,
      excludeNames: DEFAULT_EXCLUDE_NAMES,
      limit: MAX_FILES,
      signal,
    });
    const prefix = directory.relativePath === "" ? "" : `${directory.relativePath}/`;
    const entries = new Map<string, "file" | "directory">();
    for (const entry of listing.paths) {
      const absolute = experimental_resolveHostPath({
        rootPath: directory.absolutePath,
        path: entry.path,
      });
      if (absolute === null || !experimental_isHostPathWithin({ rootPath, candidatePath: absolute })) {
        continue;
      }
      const relative = experimental_getRelativeHostPath({ rootPath, candidatePath: absolute });
      if (relative === null || relative === directory.relativePath) continue;
      if (prefix !== "" && !relative.startsWith(prefix)) continue;
      const remainder = relative.slice(prefix.length);
      const slashIndex = remainder.indexOf("/");
      if (slashIndex === -1) {
        entries.set(relative, entry.kind);
      } else {
        const childDir = `${prefix}${remainder.slice(0, slashIndex)}`;
        if (!entries.has(childDir)) entries.set(childDir, "directory");
      }
    }
    return [...entries.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([entryPath, kind]) => ({ path: entryPath, kind }));
  };

  const readText = async (path: string): Promise<{ content: string; relativePath: string }> => {
    signal.throwIfAborted();
    const resolved = resolvePath(path);
    const file: FileResult = await sdk.files.read({
      hostId,
      path: resolved.absolutePath,
      rootPath,
      signal,
    });
    if (file.contentEncoding !== "utf8" || file.content.includes("\0")) {
      throw new WorkspaceFileError("binary", `Workspace file ${resolved.relativePath} is binary and was excluded.`);
    }
    const contentBytes = Math.max(file.sizeBytes, encoder.encode(file.content).length);
    if (contentBytes > MAX_FILE_BYTES) {
      throw new WorkspaceFileError(
        "oversized",
        `Workspace file ${resolved.relativePath} is ${contentBytes} bytes; the per-file limit is ${MAX_FILE_BYTES}.`,
      );
    }
    if (totalBytes + contentBytes > MAX_TOTAL_BYTES) {
      throw new Error(`Workspace reads exceeded the ${MAX_TOTAL_BYTES}-byte total budget for this bb_run_code call.`);
    }
    totalBytes += contentBytes;
    return { content: file.content, relativePath: resolved.relativePath };
  };

  const readMany = async (paths: string[]) => {
    const documents: Array<{ path: string; content: string }> = [];
    let next = 0;
    const workers = Array.from({ length: Math.min(4, paths.length) }, async () => {
      while (next < paths.length) {
        const index = next;
        next += 1;
        const path = paths[index]!;
        const file = await readText(path);
        documents[index] = { path: file.relativePath, content: file.content };
      }
    });
    await Promise.all(workers);
    return documents;
  };

  return {
    read: async (path) => (await readText(path)).content,
    readMany,
    list,
    async glob(pattern) {
      validatePattern(pattern, "workspace.glob");
      const directory = literalGlobDirectory(pattern);
      const query = literalGlobQuery(pattern);
      const { files } = await listFiles(directory === "" ? undefined : directory, query);
      try {
        return files.filter((path) => matchesGlob(path, pattern, rootPath));
      } catch (error) {
        throw new Error(`Invalid workspace.glob pattern: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    async grep(input: WorkspaceGrepInput): Promise<WorkspaceGrepResult> {
      validatePattern(input.pattern, "workspace.grep");
      const include = input.include;
      if (include !== undefined) validatePattern(include, "workspace.grep include");
      let expression: RegExp;
      try {
        expression = new RegExp(input.pattern, "u");
      } catch (error) {
        throw new Error(`Invalid workspace.grep regular expression: ${error instanceof Error ? error.message : String(error)}`);
      }
      const query = include === undefined ? undefined : literalGlobQuery(include);
      const listed = await listFiles(input.path, query);
      const files = include === undefined
        ? listed.files
        : listed.files.filter((path) => matchesGlob(path, include, rootPath));
      const matches: WorkspaceGrepMatch[] = [];
      const skipped: Array<{ path: string; reason: string }> = [];
      let filesScanned = 0;
      let truncated = listed.truncated;
      for (const path of files) {
        signal.throwIfAborted();
        filesScanned += 1;
        let file: { content: string; relativePath: string };
        try {
          file = await readText(path);
        } catch (error) {
          if (error instanceof WorkspaceFileError) {
            skipped.push({ path, reason: error.message });
            continue;
          }
          if (error instanceof Error && error.message.includes("total budget")) {
            truncated = true;
            return { matches, skipped, filesScanned, truncated };
          }
          throw error;
        }
        const lines = file.content.split(/\r?\n/u);
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index]!;
          expression.lastIndex = 0;
          const match = expression.exec(line);
          if (match === null) continue;
          if (matches.length >= MAX_GREP_MATCHES) {
            truncated = true;
            return { matches, skipped, filesScanned, truncated };
          }
          matches.push({
            path: file.relativePath,
            lineNumber: index + 1,
            column: match.index + 1,
            line: line.slice(0, MAX_MATCH_LINE_CHARS),
            lineTruncated: line.length > MAX_MATCH_LINE_CHARS,
          });
        }
      }
      return { matches, skipped, filesScanned, truncated };
    },
  };
}
