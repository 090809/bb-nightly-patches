export interface ThreadLinkNode {
  id: string;
  parentThreadId: string | null;
  lifecycleOwnerThreadId: string | null;
}

/**
 * Given a set of directly-busy thread IDs and a map of thread parent/owner links,
 * returns every thread ID that should be treated as busy (agent-side work in progress):
 * the active threads themselves plus all of their ancestors via `parentThreadId`
 * and `lifecycleOwnerThreadId`.
 */
export function computeBusyThreadIds(
  directlyBusyIds: Iterable<string>,
  linksById: ReadonlyMap<string, ThreadLinkNode>,
): Set<string> {
  const busy = new Set<string>();
  const queue: string[] = [];

  for (const id of directlyBusyIds) {
    if (!busy.has(id)) {
      busy.add(id);
      queue.push(id);
    }
  }

  while (queue.length > 0) {
    const currentId = queue.pop()!;
    const node = linksById.get(currentId);
    if (!node) continue;

    if (node.parentThreadId && !busy.has(node.parentThreadId)) {
      busy.add(node.parentThreadId);
      queue.push(node.parentThreadId);
    }
    if (node.lifecycleOwnerThreadId && !busy.has(node.lifecycleOwnerThreadId)) {
      busy.add(node.lifecycleOwnerThreadId);
      queue.push(node.lifecycleOwnerThreadId);
    }
  }

  return busy;
}

export function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}
