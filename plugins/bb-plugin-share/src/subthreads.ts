import type { BbLoopbackClient } from "./bb-client.js";
import { sanitizeThreadMeta } from "./sanitize.js";
import type {
  PublicSubthreadNode,
  PublicWorkflowRun,
  ShareRecord,
} from "./shared-types.js";
import type { WorkflowsReader, WorkflowWorkerLink } from "./workflows-reader.js";

const MAX_SUBTHREADS = 100;

export interface ResolvedSubtree {
  allowedIds: Set<string>;
  nodes: PublicSubthreadNode[];
  workflows: Record<string, PublicWorkflowRun>;
  rootRaw: Record<string, unknown>;
}

function toSubthreadNode(
  raw: Record<string, unknown>,
  share: ShareRecord,
  isRoot: boolean,
  allowedIds: ReadonlySet<string>,
  workerLink?: WorkflowWorkerLink,
): PublicSubthreadNode {
  const effectiveShare = isRoot ? share : { ...share, titleOverride: null };
  const meta = sanitizeThreadMeta(raw, effectiveShare);
  const rawParent =
    typeof raw.parentThreadId === "string" && raw.parentThreadId.length > 0
      ? raw.parentThreadId
      : typeof raw.lifecycleOwnerThreadId === "string" &&
          raw.lifecycleOwnerThreadId.length > 0
        ? raw.lifecycleOwnerThreadId
        : workerLink?.originThreadId ?? null;

  const parentThreadId = isRoot
    ? null
    : rawParent !== null && allowedIds.has(rawParent)
      ? rawParent
      : share.threadId;

  return {
    id: meta.id,
    parentThreadId,
    title: meta.title,
    status: meta.status,
    runtimeStatus: meta.runtimeStatus,
    model: meta.model,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    archived: raw.archivedAt !== null && raw.archivedAt !== undefined,
    hidden: raw.visibility === "hidden",
    ...(workerLink
      ? {
          workflowRunId: workerLink.runId,
          workflowPhase: workerLink.phase,
        }
      : {}),
  };
}

export async function resolveShareSubtree(
  bbClient: BbLoopbackClient,
  share: ShareRecord,
  workflowsReader?: WorkflowsReader,
): Promise<ResolvedSubtree | null> {
  const rootRes = await bbClient.getThread(share.threadId);
  if (rootRes === null) return null;

  const allowedIds = new Set<string>([share.threadId]);
  const workflows: Record<string, PublicWorkflowRun> = {};

  if (!share.includeSubthreads) {
    if (workflowsReader) {
      const wfData = workflowsReader.readForOriginThreads(
        [share.threadId],
        share.maskLocalPaths,
      );
      for (const [id, run] of Object.entries(wfData.runs)) {
        workflows[id] = {
          ...run,
          calls: run.calls.map((c) => ({ ...c, childThreadId: null })),
        };
      }
    }
    return {
      allowedIds,
      nodes: [toSubthreadNode(rootRes.raw, share, true, allowedIds)],
      workflows,
      rootRaw: rootRes.raw,
    };
  }

  const orderedIds: string[] = [];
  const workerLinkByThread = new Map<string, WorkflowWorkerLink>();
  const checkedForDescendants = new Set<string>();
  const checkedForWorkflows = new Set<string>();
  const queue: string[] = [share.threadId];

  while (queue.length > 0 && orderedIds.length < MAX_SUBTHREADS) {
    const batch = queue.splice(0, 20);

    for (const id of batch) {
      if (!checkedForDescendants.has(id)) {
        checkedForDescendants.add(id);
        const descendants = await bbClient.getDescendantThreadIds(id);
        for (const descId of descendants) {
          if (descId !== share.threadId && !allowedIds.has(descId) && orderedIds.length < MAX_SUBTHREADS) {
            allowedIds.add(descId);
            orderedIds.push(descId);
            queue.push(descId);
          }
        }
      }
    }

    if (workflowsReader) {
      const wfBatch = batch.filter((id) => !checkedForWorkflows.has(id));
      for (const id of wfBatch) checkedForWorkflows.add(id);
      if (wfBatch.length > 0) {
        const wfData = workflowsReader.readForOriginThreads(
          wfBatch,
          share.maskLocalPaths,
        );
        for (const [runId, run] of Object.entries(wfData.runs)) {
          workflows[runId] = run;
        }
        for (const worker of wfData.workers) {
          if (!workerLinkByThread.has(worker.threadId)) {
            workerLinkByThread.set(worker.threadId, worker);
          }
          if (
            worker.threadId !== share.threadId &&
            !allowedIds.has(worker.threadId) &&
            orderedIds.length < MAX_SUBTHREADS
          ) {
            allowedIds.add(worker.threadId);
            orderedIds.push(worker.threadId);
            queue.push(worker.threadId);
          }
        }
      }
    }
  }

  const fetched = await Promise.all(
    orderedIds.map(async (id) => {
      try {
        return await bbClient.getThread(id);
      } catch {
        return null;
      }
    }),
  );

  const nodes: PublicSubthreadNode[] = [
    toSubthreadNode(rootRes.raw, share, true, allowedIds),
  ];

  for (const entry of fetched) {
    if (entry === null) continue;
    const id = typeof entry.raw.id === "string" ? entry.raw.id : "";
    nodes.push(
      toSubthreadNode(
        entry.raw,
        share,
        false,
        allowedIds,
        workerLinkByThread.get(id),
      ),
    );
  }

  return {
    allowedIds,
    nodes,
    workflows,
    rootRaw: rootRes.raw,
  };
}

export async function isThreadAllowedForShare(
  bbClient: BbLoopbackClient,
  share: ShareRecord,
  targetThreadId: string,
  workflowsReader?: WorkflowsReader,
): Promise<boolean> {
  if (targetThreadId === share.threadId) return true;
  if (!share.includeSubthreads) return false;
  const subtree = await resolveShareSubtree(bbClient, share, workflowsReader);
  return subtree !== null && subtree.allowedIds.has(targetThreadId);
}
