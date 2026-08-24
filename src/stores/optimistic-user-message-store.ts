import { create } from "zustand";

export type PendingUserMessageStatus = "uploading" | "sending" | "error";

/**
 * How long a pending message is allowed to stay in "sending" state before we
 * give up and flip it to "error" with a retry link. This guards against the
 * "server crashed / websocket dropped after our send resolved, echo never
 * arrives" scenario where the message would otherwise hang forever.
 *
 * Exported so tests can override it via vi.fakeTimers without hard-coding the
 * value.
 */
export const PENDING_MESSAGE_TIMEOUT_MS = 150_000;

export interface PendingUserMessage {
  id: string;
  /**
   * The conversation this pending message belongs to. The chat UI filters the
   * global queue by the active conversation id so messages enqueued in one
   * conversation never leak into another when the user switches.
   */
  conversationId: string;
  /** User-visible bubble text (what the user typed; no file annotations). */
  text: string;
  /**
   * The exact string sent to the server (may include the appended
   * "Files uploaded: …" prompt when attachments are present). Used as the
   * primary key when matching against the echoed `UserMessageEvent`.
   */
  content: string;
  status: PendingUserMessageStatus;
  /**
   * Number of attachments uploaded so far / total attachments. Only set while
   * `status === "uploading"`. When `total === 1` there is no partial signal
   * to report (the single upload either hasn't started or has finished), so
   * the UI treats that case as indeterminate rather than showing a
   * misleading 0%-then-100% jump.
   */
  uploadProgress?: { completed: number; total: number };
  imageUrls: string[];
  fileUrls: string[];
  timestamp: string;
  errorMessage?: string;
}

interface OptimisticUserMessageState {
  pendingMessages: PendingUserMessage[];
}

export interface EnqueuePendingMessagePayload {
  conversationId: string;
  /** User-visible text for the bubble. */
  text: string;
  /**
   * The exact string sent to the server. Defaults to `text` for call sites
   * that don't transform the content (e.g. git-control-bar, task-card).
   */
  content?: string;
  /**
   * Initial status for the message. Defaults to `"sending"`. Pass
   * `"uploading"` when attachments need to be transferred before the
   * WebSocket message is dispatched.
   */
  status?: PendingUserMessageStatus;
  /**
   * Initial upload progress. Pass `{ completed: 0, total: fileCount }`
   * alongside `status: "uploading"` so a multi-file upload shows numeric
   * progress (e.g. "0/3") from the very first render instead of a flash of
   * the indeterminate state before the first file resolves.
   */
  uploadProgress?: { completed: number; total: number };
  imageUrls?: string[];
  fileUrls?: string[];
  timestamp?: string;
}

interface OptimisticUserMessageActions {
  /**
   * Append a new user message to the queue with status "sending".
   * Returns the locally-generated id for later updates. Schedules a
   * `PENDING_MESSAGE_TIMEOUT_MS` watchdog that flips the entry to "error" if
   * it's still in "sending" state when the timer fires.
   */
  enqueuePendingMessage: (payload: EnqueuePendingMessagePayload) => string;
  /** Mark a pending message as failed (the API rejected it or the upload failed). */
  markPendingMessageError: (id: string, errorMessage?: string) => void;
  /** Mark a pending message as sending again (used when retrying). */
  markPendingMessageSending: (id: string) => void;
  /** Drop a pending message from the queue (e.g., after success/cancellation). */
  removePendingMessage: (id: string) => void;
  /**
   * Update the upload progress on an `"uploading"` message.
   */
  updatePendingMessageUploadProgress: (
    id: string,
    uploadProgress: { completed: number; total: number },
  ) => void;
  /**
   * Transition a message from `"uploading"` to `"sending"` once the upload
   * finishes, baking in the final `content`/`fileUrls` (which may include the
   * appended "Files uploaded: …" block that isn't known until upload
   * completes). Arms the send watchdog, mirroring what `enqueuePendingMessage`
   * does for messages that start out in `"sending"`.
   */
  markPendingMessageUploaded: (
    id: string,
    updates: { content: string; fileUrls: string[] },
  ) => void;
  /**
   * Remove the pending message that matches the given echoed `content` in
   * the given conversation. Matching is done by exact content equality on
   * messages still in "sending" state; if no match exists we fall back to
   * removing the oldest "sending" entry in that conversation so that an echo
   * with a slightly munged body (e.g. trailing-whitespace stripped by the
   * server) still clears its bubble. Scoping by `conversationId` ensures a
   * stale ack for one conversation never pops a pending entry belonging to
   * another.
   */
  consumeMatchingPendingMessage: (
    conversationId: string,
    content: string,
  ) => PendingUserMessage | null;
  /** Wipe all queued messages (e.g., when changing conversations). */
  clearPendingMessages: () => void;
  /**
   * Move pending entries from a provisional task URL (`task-{uuid}`) to the
   * real conversation id once cloud provisioning finishes.
   */
  reassignPendingMessages: (
    fromConversationId: string,
    toConversationId: string,
  ) => void;
}

type OptimisticUserMessageStore = OptimisticUserMessageState &
  OptimisticUserMessageActions;

const initialState: OptimisticUserMessageState = {
  pendingMessages: [],
};

// Use a timestamp + random suffix instead of a module-level counter so ids
// stay unique across test resets and don't accumulate state between runs.
// `crypto.randomUUID` would be ideal but isn't available in older test
// environments, so a base36 random suffix is a safe lowest-common-denominator.
const generatePendingId = (): string =>
  `pending-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export const useOptimisticUserMessageStore = create<OptimisticUserMessageStore>(
  (set, get) => {
    // Watchdog: if the server echo never lands (WS dropped, server crashed,
    // network partition), flip this entry to "error" so the user gets a
    // retry link instead of a permanently-pinned "Sending…" bubble.
    const armSendWatchdog = (id: string) => {
      setTimeout(() => {
        const current = get().pendingMessages.find((m) => m.id === id);
        if (current?.status === "sending") {
          get().markPendingMessageError(id, "Send timed out");
        }
      }, PENDING_MESSAGE_TIMEOUT_MS);
    };

    return {
      ...initialState,

      enqueuePendingMessage: (payload) => {
        const id = generatePendingId();
        const initialStatus = payload.status ?? "sending";
        const message: PendingUserMessage = {
          id,
          conversationId: payload.conversationId,
          text: payload.text,
          content: payload.content ?? payload.text,
          status: initialStatus,
          uploadProgress: payload.uploadProgress,
          imageUrls: payload.imageUrls ?? [],
          fileUrls: payload.fileUrls ?? [],
          timestamp: payload.timestamp ?? new Date().toISOString(),
        };
        set((state) => ({
          pendingMessages: [...state.pendingMessages, message],
        }));

        // Watchdog: if the server echo never lands (WS dropped, server crashed,
        // network partition), flip this entry to "error" so the user gets a
        // retry link instead of a permanently-pinned "Sending…" bubble. For
        // messages that start out "uploading" the watchdog is deferred until
        // `markPendingMessageUploaded` transitions them to "sending" — an
        // upload can legitimately take longer than the send timeout.
        if (initialStatus === "sending") {
          armSendWatchdog(id);
        }

        return id;
      },

      markPendingMessageError: (id, errorMessage) =>
        set((state) => ({
          pendingMessages: state.pendingMessages.map((message) =>
            message.id === id
              ? { ...message, status: "error", errorMessage }
              : message,
          ),
        })),

      markPendingMessageSending: (id) =>
        set((state) => ({
          pendingMessages: state.pendingMessages.map((message) =>
            message.id === id
              ? { ...message, status: "sending", errorMessage: undefined }
              : message,
          ),
        })),

      removePendingMessage: (id) =>
        set((state) => ({
          pendingMessages: state.pendingMessages.filter(
            (message) => message.id !== id,
          ),
        })),

      updatePendingMessageUploadProgress: (id, uploadProgress) =>
        set((state) => ({
          pendingMessages: state.pendingMessages.map((message) =>
            message.id === id ? { ...message, uploadProgress } : message,
          ),
        })),

      markPendingMessageUploaded: (id, updates) => {
        set((state) => ({
          pendingMessages: state.pendingMessages.map((message) =>
            message.id === id
              ? {
                  ...message,
                  content: updates.content,
                  fileUrls: updates.fileUrls,
                  status: "sending",
                  uploadProgress: undefined,
                }
              : message,
          ),
        }));
        armSendWatchdog(id);
      },

      consumeMatchingPendingMessage: (conversationId, content) => {
        // Single atomic `set` so the find + filter can't observe an interleaved
        // mutation from another action. We prefer an exact content match (this
        // is what makes out-of-order echoes safe: an echo of "world" will pop
        // the "world" bubble, not the older "hello" one). If no exact match
        // exists — e.g. the server slightly munged the body — fall back to the
        // oldest "sending" entry in this conversation so the user doesn't end
        // up with a permanently-stuck bubble in the happy-path single-message
        // case.
        let consumed: PendingUserMessage | null = null;
        set((state) => {
          const sending = state.pendingMessages
            .map((m, i) => ({ m, i }))
            .filter(
              ({ m }) =>
                m.status === "sending" && m.conversationId === conversationId,
            );
          if (sending.length === 0) return state;
          const exact = sending.find(({ m }) => m.content === content);
          const target = exact ?? sending[0];
          consumed = target.m;
          return {
            pendingMessages: [
              ...state.pendingMessages.slice(0, target.i),
              ...state.pendingMessages.slice(target.i + 1),
            ],
          };
        });
        return consumed;
      },

      clearPendingMessages: () => set(() => ({ ...initialState })),

      reassignPendingMessages: (fromConversationId, toConversationId) =>
        set((state) => ({
          pendingMessages: state.pendingMessages.map((message) =>
            message.conversationId === fromConversationId
              ? { ...message, conversationId: toConversationId }
              : message,
          ),
        })),
    };
  },
);
