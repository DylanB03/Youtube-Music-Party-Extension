import { useCallback, useEffect, useRef, useState } from "react";
import type { ExtensionRequest } from "@ytm-party/shared";
import { browser } from "../../src/browser";
import { sendExtensionRequest } from "../../src/extension-messaging";
import type { SessionView } from "../../src/session-types";

const initialView: SessionView = {
  roomId: null,
  participantId: null,
  displayName: null,
  localSyncStatus: "not_joined",
  state: null,
};

export type PartyFeedback = {
  id: number;
  kind: "error" | "success";
  message: string;
};

export type PartyAction = (
  actionName: string,
  request: ExtensionRequest,
  successMessage?: string,
) => Promise<boolean>;

export function usePartySession() {
  const [view, setView] = useState<SessionView>(initialView);
  const [pendingActions, setPendingActions] = useState<Set<string>>(
    () => new Set(),
  );
  const [feedback, setFeedback] = useState<PartyFeedback | null>(null);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const feedbackSeq = useRef(0);
  const leaveGeneration = useRef(0);

  const reportFeedback = useCallback(
    (next: { kind: "error" | "success"; message: string }) => {
      feedbackSeq.current += 1;
      setFeedback({ id: feedbackSeq.current, ...next });
    },
    [],
  );

  useEffect(() => {
    void refresh();
    const listener = (message: { type?: string; state?: SessionView }) => {
      if (message.type !== "party.stateChanged" || !message.state) return;
      setView(message.state);
      if (!message.state.lastError) setDismissedError(null);
    };
    browser.runtime.onMessage.addListener(listener);
    return () => {
      browser.runtime.onMessage.removeListener(listener);
    };
  }, []);

  async function refresh(): Promise<void> {
    try {
      const response = await sendExtensionRequest<SessionView>({
        type: "party.getState",
      });
      if (response.ok) {
        setView(response.data);
      } else {
        reportFeedback({ kind: "error", message: response.error });
      }
    } catch {
      reportFeedback({
        kind: "error",
        message: "The extension service worker is unavailable. Reopen the panel.",
      });
    }
  }

  async function act(
    actionName: string,
    request: ExtensionRequest,
    successMessage?: string,
  ): Promise<boolean> {
    const isEmergencyLeave = request.type === "party.leave";
    if (!isEmergencyLeave && pendingActions.has(actionName)) return false;

    if (isEmergencyLeave) {
      leaveGeneration.current += 1;
    }
    const generation = leaveGeneration.current;

    setPendingActions((prev) => {
      const next = new Set(prev);
      next.add(actionName);
      return next;
    });
    if (feedback?.kind === "error") setFeedback(null);

    try {
      const response = await sendExtensionRequest<SessionView>(request);
      if (generation !== leaveGeneration.current) return false;
      if (!response.ok) {
        reportFeedback({ kind: "error", message: response.error });
        return false;
      }

      setView(response.data);
      setDismissedError(null);
      if (successMessage) {
        reportFeedback({ kind: "success", message: successMessage });
      }
      return true;
    } catch {
      if (generation !== leaveGeneration.current) return false;
      reportFeedback({
        kind: "error",
        message: "The action could not reach the extension service worker.",
      });
      return false;
    } finally {
      setPendingActions((prev) => {
        if (!prev.has(actionName)) return prev;
        const next = new Set(prev);
        next.delete(actionName);
        return next;
      });
    }
  }

  function clearFeedback(): void {
    setFeedback(null);
  }

  function dismissSessionError(): void {
    if (view.lastError) setDismissedError(view.lastError);
  }

  const visibleSessionError =
    view.lastError && view.lastError !== dismissedError ? view.lastError : null;

  return {
    view,
    pendingActions,
    isPending: (actionName: string) => pendingActions.has(actionName),
    feedback,
    visibleSessionError,
    act,
    clearFeedback,
    dismissSessionError,
    reportFeedback,
  };
}
