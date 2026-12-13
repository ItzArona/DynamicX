import { useEffect, useRef, useState } from "react";
import type { Project, RuntimeRun } from "./types";
import {
  cancelRuntimeRun,
  inspectRuntimeRun,
  mergeRuntimePage,
  nextRuntimeCursor,
  runtimeTerminal,
  startRuntimeRun,
} from "./rehearsal-api";

export function useRehearsal(project: Project | null) {
  const [run, setRun] = useState<RuntimeRun | null>(null);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [polling, setPolling] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const activeRun = useRef<RuntimeRun | null>(null);
  const startPending = useRef(false);
  const cancelPending = useRef(false);
  const cursor = useRef({ afterSequence: 0, logOffset: 0 });

  useEffect(() => {
    generation.current++;
    activeRun.current = null;
    startPending.current = false;
    cancelPending.current = false;
    cursor.current = { afterSequence: 0, logOffset: 0 };
    setRun(null);
    setStarting(false);
    setCancelling(false);
    setPolling(false);
    setError("");
    return () => {
      generation.current++;
      const owned = activeRun.current;
      if (owned && !runtimeTerminal(owned.executionStatus)) {
        void cancelRuntimeRun(owned.projectId, owned.runId).catch(() => {});
      }
    };
  }, [project?.id]);

  const runId = run?.runId;
  useEffect(() => {
    const initial = activeRun.current;
    if (!initial || !runId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const requestGeneration = generation.current;
    const poll = async () => {
      setPolling(true);
      try {
        const page = await inspectRuntimeRun(
          initial.projectId,
          runId,
          cursor.current
        );
        if (
          stopped ||
          generation.current !== requestGeneration ||
          activeRun.current?.runId !== runId
        )
          return;
        // A stop response can finish the job while this earlier poll is in flight.
        if (
          runtimeTerminal(activeRun.current.executionStatus) &&
          !runtimeTerminal(page.executionStatus)
        )
          return;
        cursor.current = nextRuntimeCursor(cursor.current, page);
        const merged = mergeRuntimePage(activeRun.current, page);
        activeRun.current = merged;
        setRun(merged);
        const finished = runtimeTerminal(page.executionStatus);
        if (finished) {
          cancelPending.current = false;
          setCancelling(false);
        }
        if (finished && !page.hasMore && !page.logs.hasMore) {
          setPolling(false);
          return;
        }
        timer = setTimeout(
          () => void poll(),
          page.hasMore || page.logs.hasMore ? 50 : 500
        );
      } catch (cause) {
        if (stopped || generation.current !== requestGeneration) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setPolling(false);
      }
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [runId, retry]);

  const start = async () => {
    if (
      !project ||
      startPending.current ||
      (activeRun.current && !runtimeTerminal(activeRun.current.executionStatus))
    )
      return;
    startPending.current = true;
    const requestGeneration = ++generation.current;
    activeRun.current = null;
    setRun(null);
    setPolling(false);
    setStarting(true);
    setError("");
    try {
      const next = await startRuntimeRun(project);
      // A late start response still owns a real server, even after a project switch.
      if (generation.current !== requestGeneration) {
        if (!runtimeTerminal(next.executionStatus)) {
          void cancelRuntimeRun(next.projectId, next.runId).catch(() => {});
        }
        return;
      }
      cursor.current = nextRuntimeCursor(
        { afterSequence: 0, logOffset: 0 },
        next
      );
      const merged = mergeRuntimePage(null, next);
      activeRun.current = merged;
      setRun(merged);
    } catch (cause) {
      if (generation.current === requestGeneration)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (generation.current === requestGeneration) {
        startPending.current = false;
        setStarting(false);
      }
    }
  };

  const cancel = async () => {
    const owned = activeRun.current;
    if (
      !owned ||
      cancelPending.current ||
      runtimeTerminal(owned.executionStatus)
    )
      return;
    cancelPending.current = true;
    const requestGeneration = generation.current;
    setCancelling(true);
    setError("");
    try {
      const result = await cancelRuntimeRun(owned.projectId, owned.runId);
      if (generation.current !== requestGeneration) return;
      const current = activeRun.current;
      if (current?.runId === result.runId) {
        // A completed poll must not be rewound by an older cancellation response.
        const updated = runtimeTerminal(current.executionStatus)
          ? current
          : {
              ...current,
              executionStatus: result.executionStatus,
              status: result.status,
              error: result.error,
            };
        activeRun.current = updated;
        setRun(updated);
        const pending = !runtimeTerminal(updated.executionStatus);
        cancelPending.current = pending;
        setCancelling(pending);
      }
      setRetry((value) => value + 1);
    } catch (cause) {
      if (generation.current === requestGeneration) {
        setError(cause instanceof Error ? cause.message : String(cause));
        cancelPending.current = false;
        setCancelling(false);
      }
    }
  };

  const current = run?.projectId === project?.id ? run : null;
  const active = Boolean(current && !runtimeTerminal(current.executionStatus));
  return {
    run: current,
    starting,
    cancelling,
    polling,
    error,
    active,
    // Only animate the matching revision while the server is actually running.
    playing:
      current?.executionStatus === "running" &&
      !cancelling &&
      !error &&
      current.sourceRevision === project?.updatedAt,
    toggle: () => (active ? cancel() : start()),
    retry: () => {
      setError("");
      setRetry((value) => value + 1);
    },
  };
}

export type RehearsalController = ReturnType<typeof useRehearsal>;
