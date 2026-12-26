import type {
  Attachment, Conversation, DeliveryPayload, EngineId, IncomingMessage, Json, LogicalInput, ModelInfo,
  NormalizedIngress, OutboxItem, PendingRequest, PreparedInput, ProactiveInitiator,
  ProactiveItem, ProactiveKind, ProactiveOccurrence, ProactiveOccurrenceOutcome, ProactiveSchedule,
  ProactiveStatus, RequestAnswer, RequestPayload, Run, RunIdentity, RuntimeCommand, RuntimeEvent,
  Scope, Session, TerminalRunStatus,
} from "./domain.js";

export interface SessionStore {
  conversation(scope: Scope): Conversation | null;
  create(scope: Scope, options: { agentId: string; workspace: string; model: string; engine?: EngineId; now?: number }): Session;
  current(scope: Scope): Session | null;
  get(scope: Scope, sessionId: string): Session | null;
  list(scope: Scope): Session[];
  activate(scope: Scope, sessionId: string, now?: number): boolean;
  setProviderSessionId(scope: Scope, sessionId: string, providerSessionId: string): boolean;
  requestModel(scope: Scope, sessionId: string, model: string, now?: number): boolean;
  applyModel(scope: Scope, sessionId: string, expectedModel: string, now?: number): boolean;
  clearPendingModel(scope: Scope, sessionId: string, expectedModel: string): boolean;
  delete(scope: Scope, sessionId: string): SessionDeletion | null;
}
export interface SessionDeletion {
  sessionId: string;
  providerSessionId: string | null;
  artifacts: Attachment[];
}
export interface AdmissionOptions {
  sessionId: string;
  reserveRun?: boolean;
  albumDelayMs?: number;
  now?: number;
}
export interface Admission {
  accepted: boolean;
  disposition: "accepted" | "duplicate" | "late-album";
  input: LogicalInput | null;
  run: Run | null;
}
export interface InboxStore {
  admit(message: IncomingMessage, options: AdmissionOptions): Admission;
  recordControl(ingress: NormalizedIngress): boolean;
  recordIgnored(botId: string, updateId: number, now?: number): boolean;
  acknowledge(botId: string, updateId: number): number;
  offset(botId: string): number;
  get(scope: Scope, inputId: string): LogicalInput | null;
  queued(scope?: Scope): LogicalInput[];
  reserve(scope: Scope, inputId: string, now?: number): Run | null;
  attachToRun(identity: RunIdentity, inputId: string, now?: number): LogicalInput | null;
  cancelQueued(scope: Scope, sessionId: string, now?: number): number;
}
export interface RunStore {
  active(scope: Scope): Run | null;
  get(scope: Scope, runId: string): Run | null;
  isLive(identity: RunIdentity): boolean;
  markRunning(identity: RunIdentity, now?: number): boolean;
  markWaiting(identity: RunIdentity, now?: number): boolean;
  cancel(identity: RunIdentity, now?: number): boolean;
  finish(identity: RunIdentity, status: TerminalRunStatus, now?: number): boolean;
  complete(identity: RunIdentity, deliveries: RunDelivery[], now?: number): OutboxItem[] | null;
}
export type RunDelivery = Pick<EnqueueDelivery, "dedupKey" | "payload" | "attachmentIds" | "replyToMessageId">;
export interface RequestStore {
  create(identity: RunIdentity, payload: RequestPayload, options: { expiresAt: number; id?: string; now?: number }): PendingRequest;
  get(scope: Scope, requestId: string): PendingRequest | null;
  pending(scope: Scope): PendingRequest[];
  setPrompt(scope: Scope, requestId: string, messageId: number): boolean;
  saveDraft(identity: RunIdentity, requestId: string, draft: Record<string, string[]>, now?: number): boolean;
  claim(identity: RunIdentity, requestId: string, answer: RequestAnswer, now?: number): PendingRequest | null;
  resolve(identity: RunIdentity, requestId: string, now?: number): boolean;
  cancel(scope: Scope, requestId: string): boolean;
  invalidateRun(identity: RunIdentity): number;
  expire(now?: number): number;
}
export interface EnqueueDelivery {
  scope: Scope;
  sessionId: string;
  runId?: string;
  dedupKey: string;
  payload: DeliveryPayload;
  attachmentIds?: string[];
  replyToMessageId?: number;
  now?: number;
}
export interface DeliveryOutcome {
  status: "sent" | "failed" | "uncertain";
  remoteMessageIds?: number[];
  retryAfter?: number;
  errorCode?: string;
}
export interface OutboxStore {
  enqueue(delivery: EnqueueDelivery): OutboxItem;
  get(scope: Scope, id: string): OutboxItem | null;
  list(scope: Scope): OutboxItem[];
  claim(options?: { now?: number; maxAttempts?: number; botId?: string }): OutboxItem | null;
  settle(id: string, attempt: number, outcome: DeliveryOutcome, now?: number): boolean;
  retry(scope: Scope, id: string, options?: { allowUncertain?: boolean; now?: number }): boolean;
  discard(scope: Scope, id: string, now?: number): boolean;
  pinnedAttachmentIds(): string[];
}
export interface AttachmentStore {
  add(attachment: Omit<Attachment, "id" | "createdAt" | "expiresAt"> & { id?: string; createdAt?: number; expiresAt?: number | null }): Attachment;
  get(scope: Scope, id: string): Attachment | null;
  list(scope: Scope, sessionId: string): Attachment[];
  pin(scope: Scope, id: string, pinId: string): boolean;
  unpin(pinId: string): number;
  expired(now?: number): Attachment[];
  removeExpired(id: string, now?: number): Attachment | null;
}
export interface ProactivityStore {
  create(scope: Scope, options: {
    agentId: string;
    kind: ProactiveKind;
    schedule: ProactiveSchedule;
    purpose: string;
    initiator: ProactiveInitiator;
    nextDueAt: number | null;
    now?: number;
  }): ProactiveItem;
  get(scope: Scope, id: string): ProactiveItem | null;
  listForScope(scope: Scope): ProactiveItem[];
  listDue(now: number): ProactiveItem[];
  countActive(scope: Scope): number;
  setStatus(scope: Scope, id: string, status: ProactiveStatus, now?: number): boolean;
  reschedule(scope: Scope, id: string, nextDueAt: number | null, now?: number): boolean;
  isAgentPaused(scope: Scope): boolean;
  setAgentPaused(scope: Scope, paused: boolean, now?: number): boolean;
  recordOccurrence(itemId: string, dueAt: number, late: boolean, now?: number): ProactiveOccurrence;
  settleOccurrence(id: string, outcome: ProactiveOccurrenceOutcome, now?: number): boolean;
  syntheticId(occurrenceId: string): number;
}
/** A module's scheduled job (`ModuleContext.schedule`); the store is scoped by `moduleId`. */
export interface ModuleJobRecord { moduleId: string; key: string; dueAt: number; payload: Json }
export interface ModuleJobStore {
  /** Idempotent per (module, key): the same key replaces the job. */
  put(moduleId: string, key: string, dueAt: number, payload: Json, now?: number): void;
  cancel(moduleId: string, key: string): boolean;
  list(moduleId: string): ModuleJobRecord[];
  /** Removes and returns the module's jobs due at `now` in one transaction, so a job is handed out at most once. */
  takeDue(moduleId: string, now: number): ModuleJobRecord[];
}
/** A module's conversation with one agent (spec 005 FR-027); `chatId` is its synthetic, negative scope id. */
export interface ModuleConversationRecord {
  moduleId: string; key: string; agentId: string; sessionId: string; engine: EngineId; model: string; workspace: string;
  providerSessionId: string | null; chatId: number; turns: number; createdAt: number; updatedAt: number;
}
export interface ModuleConversationStore {
  get(moduleId: string, key: string, agentId: string): ModuleConversationRecord | null;
  /** The conversation whose synthetic chat id this is; null for any other id. */
  byChatId(chatId: number): ModuleConversationRecord | null;
  /** The existing conversation, or a new one with these settings; only `setModel` changes an existing one's model. */
  ensure(moduleId: string, key: string, options: { agentId: string; engine: EngineId; model: string; workspace: string },
    now?: number): ModuleConversationRecord;
  setProviderSessionId(sessionId: string, providerSessionId: string): boolean;
  /** The model of the conversation's next turns (spec 005 FR-033); the engine never changes. */
  setModel(sessionId: string, model: string, now?: number): boolean;
  /** Counts one completed turn. */
  turned(sessionId: string, now?: number): void;
  /**
   * Moves a conversation to another workspace; its provider session belongs to the old one, so the next turn starts a
   * fresh one there.
   */
  moveWorkspace(sessionId: string, workspace: string, now?: number): boolean;
}
export interface Recovery {
  interruptedRuns: Run[];
  invalidatedRequests: number;
  uncertainDeliveries: number;
  queuedInputs: LogicalInput[];
}
export interface StateStore {
  sessions: SessionStore;
  inbox: InboxStore;
  runs: RunStore;
  requests: RequestStore;
  outbox: OutboxStore;
  attachments: AttachmentStore;
  proactivity: ProactivityStore;
  moduleJobs: ModuleJobStore;
  moduleConversations: ModuleConversationStore;
  recover(now?: number): Recovery;
  cleanup(options: { before: number; now?: number }): { inputs: number; requests: number; outbox: number };
  backup(destination: string): Promise<void>;
  close(): void;
  /** Runs `fn` inside a single durable transaction spanning any of the sub-stores above. */
  atomic<T>(fn: () => T): T;
}

export interface RuntimeSessionOptions {
  session: Session;
  onEvent: (event: RuntimeEvent) => void;
}
/** `resumed: false`: the engine started without the session's earlier turns (not kept or lost); absent means it has them. */
export interface OpenedSession { providerSessionId: string; resumed?: boolean }
export interface AgentRuntime {
  open(options: RuntimeSessionOptions): Promise<OpenedSession>;
  execute(command: RuntimeCommand): Promise<void>;
  setModel(scope: Scope, sessionId: string, model: string): Promise<void>;
  models(scope: Scope, sessionId: string): Promise<ModelInfo[]>;
  disconnect(scope: Scope, sessionId: string): Promise<void>;
  deleteSession(scope: Scope, sessionId: string, providerSessionId: string, engine?: EngineId): Promise<void>;
  shutdown(): Promise<void>;
  /** Whether new input may join an active turn; absent means supported. Unsupported input stays queued. */
  supportsSteering?(session: Session): boolean;
}
export interface MediaPreparation {
  prepare(input: LogicalInput, identity: RunIdentity, signal: AbortSignal): Promise<PreparedInput>;
  transcribe(attachment: IncomingMessage["attachments"][number], scope: Scope, signal: AbortSignal): Promise<string>;
  exportFile(identity: RunIdentity, path: string, signal: AbortSignal): Promise<Attachment>;
  cleanup(): Promise<void>;
  releaseRun?(identity: RunIdentity): void;
  removeArtifacts?(artifacts: Attachment[]): Promise<void>;
}
export interface DeliveryTransport {
  deliver(item: OutboxItem, signal?: AbortSignal): Promise<DeliveryOutcome>;
  preview(identity: RunIdentity, text: string): Promise<void>;
  acknowledgeCallback(botId: string, callbackId: string, text?: string): Promise<void>;
  invalidatePreview?(identity: RunIdentity): Promise<void>;
  /** Removes one message from a bound chat right away (e.g. a pasted login code); false when Telegram refused. */
  deleteMessage?(scope: Scope, messageId: number): Promise<boolean>;
}
export interface IngressHandler {
  handle(ingress: NormalizedIngress): Promise<void>;
}
export interface DiagnosticSink {
  record(code: string, metadata?: Record<string, Exclude<Json, object>>): void;
}
