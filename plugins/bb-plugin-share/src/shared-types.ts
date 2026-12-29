export interface ShareOptions {
  showTools: boolean;
  showThinking: boolean;
  maskLocalPaths: boolean;
  showAttachments: boolean;
  includeSubthreads: boolean;
  allowWrite?: boolean;
  titleOverride: string | null;
  expiresAt: number | null;
}

export interface ShareRecord extends ShareOptions {
  allowWrite: boolean;
  token: string;
  threadId: string;
  createdAt: number;
  revokedAt: number | null;
}

export interface PublicSharePolicy {
  token: string;
  showTools: boolean;
  showThinking: boolean;
  maskLocalPaths: boolean;
  showAttachments: boolean;
  includeSubthreads: boolean;
  allowWrite: boolean;
  createdAt: number;
  expiresAt: number | null;
}

export interface PublicThreadMeta {
  id: string;
  parentThreadId: string | null;
  title: string;
  status: string;
  runtimeStatus: string | null;
  model: string | null;
  providerId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PublicSubthreadNode {
  id: string;
  parentThreadId: string | null;
  title: string;
  status: string;
  runtimeStatus: string | null;
  model: string | null;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  hidden: boolean;
  workflowRunId?: string | null;
  workflowPhase?: string | null;
}

export interface PublicWorkflowPhase {
  title: string;
  detail: string | null;
}

export interface PublicWorkflowCall {
  id: string;
  callIndex: number;
  title: string;
  phase: string | null;
  status: string;
  model: string | null;
  childThreadId: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
}

export interface PublicWorkflowRun {
  id: string;
  name: string;
  description: string | null;
  status: string;
  phase: string | null;
  phases: PublicWorkflowPhase[];
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
  calls: PublicWorkflowCall[];
}

export interface ViewerAttachmentSummary {
  imageUrls: string[];
  fileNames: Array<{ name: string; sizeBytes: number | null }>;
}

export interface ViewerConversationRow {
  kind: "conversation";
  id: string;
  turnId: string | null;
  sourceSeqStart: number;
  sourceSeqEnd: number;
  startedAt: number;
  createdAt: number;
  role: "user" | "assistant";
  messageSeq: number;
  text: string;
  attachments: ViewerAttachmentSummary | null;
  systemMessageKind?: string;
}

export interface ViewerSystemRow {
  kind: "system";
  id: string;
  turnId: string | null;
  sourceSeqStart: number;
  sourceSeqEnd: number;
  startedAt: number;
  createdAt: number;
  systemKind: string;
  operationKind?: string;
  title: string;
  detail: string | null;
  status: string;
  completedAt: number | null;
}

export interface ViewerTurnRow {
  kind: "turn";
  id: string;
  turnId: string;
  sourceSeqStart: number;
  sourceSeqEnd: number;
  startedAt: number;
  createdAt: number;
  status: string;
  summaryCount: number;
  completedAt: number | null;
  children: ViewerTimelineRow[] | null;
}

export interface ViewerFileChange {
  path: string;
  kind: string;
  diff: string | null;
  additions?: number;
  deletions?: number;
}

export interface ViewerWorkRow {
  kind: "work";
  id: string;
  turnId: string | null;
  sourceSeqStart: number;
  sourceSeqEnd: number;
  startedAt: number;
  createdAt: number;
  status: string;
  workKind: string;
  completedAt: number | null;
  title?: string;
  command?: string;
  description?: string | null;
  cwd?: string | null;
  output?: string;
  exitCode?: number | null;
  toolName?: string;
  toolArgs?: Record<string, unknown> | null;
  path?: string | null;
  query?: string | null;
  queries?: string[];
  url?: string | null;
  prompt?: string | null;
  change?: ViewerFileChange | null;
  stdout?: string | null;
  stderr?: string | null;
  steps?: Array<{ step: string; status: string }>;
  explanation?: string | null;
  questions?: Array<{
    id?: string;
    header?: string;
    question: string;
    options?: Array<{ label: string; description?: string }>;
  }>;
  answers?: Record<string, unknown> | null;
  subagentType?: string | null;
  childRef?: string | null;
  childRows?: ViewerTimelineRow[] | null;
  workflowName?: string | null;
  summary?: string | null;
  error?: string | null;
  presentation?: {
    title?: string;
    subtitle?: string | null;
    badge?: string | null;
    detail?: string | null;
  };
}

export type ViewerTimelineRow =
  | ViewerConversationRow
  | ViewerSystemRow
  | ViewerTurnRow
  | ViewerWorkRow;

export interface ViewerPaginationCursor {
  anchorSeq: number;
  anchorId: string;
}

export interface ViewerActiveThinking {
  text: string | null;
  startedAt: number | null;
}

export interface ViewerTimelinePayload {
  tag: string;
  maxSeq: number;
  rows: ViewerTimelineRow[];
  olderCursor: ViewerPaginationCursor | null;
  activeThinking: ViewerActiveThinking | null;
}

export interface SharedThreadPayload {
  share: PublicSharePolicy;
  rootThreadId: string;
  thread: PublicThreadMeta;
  subthreads: PublicSubthreadNode[];
  workflows: Record<string, PublicWorkflowRun>;
  timeline: ViewerTimelinePayload;
}

export interface SharedTurnSummaryPayload {
  rows: ViewerTimelineRow[];
  olderCursor: string | null;
}

export type ViewerWsMessage =
  | {
      type: "snapshot";
      share: PublicSharePolicy;
      rootThreadId: string;
      thread: PublicThreadMeta;
      subthreads: PublicSubthreadNode[];
      workflows: Record<string, PublicWorkflowRun>;
      timeline: ViewerTimelinePayload;
    }
  | { type: "revoked"; reason: string }
  | { type: "error"; message: string }
  | { type: "pong" };
