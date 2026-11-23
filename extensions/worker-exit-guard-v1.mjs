export const DEFAULT_WORKER_EXIT_GRACE_MS = 15_000;
export const MIN_WORKER_EXIT_GRACE_MS = 10;
export const MAX_WORKER_EXIT_GRACE_MS = 600_000;

const DISABLE_VALUES = new Set(["0", "off", "disabled", "false"]);

/**
 * Parse the post-shutdown exit grace window from env. Returning 0 disables the
 * guard; invalid values fall back to DEFAULT_WORKER_EXIT_GRACE_MS.
 */
export function parseWorkerExitGraceMs(env = process.env) {
  const raw = env?.PI_SUBAGENT_WORKER_EXIT_GRACE_MS;
  if (raw === undefined || String(raw).trim() === "") {
    return DEFAULT_WORKER_EXIT_GRACE_MS;
  }
  const trimmed = String(raw).trim();
  if (DISABLE_VALUES.has(trimmed.toLowerCase())) {
    return 0;
  }
  const parsed = Number(trimmed);
  if (Number.isFinite(parsed) && parsed >= MIN_WORKER_EXIT_GRACE_MS && parsed <= MAX_WORKER_EXIT_GRACE_MS) {
    return Math.floor(parsed);
  }
  return DEFAULT_WORKER_EXIT_GRACE_MS;
}

/**
 * Summarize currently referenced libuv/Node handles for diagnostics when a
 * worker fails to drain naturally after session_shutdown.
 */
export function describeActiveHandles(proc = process) {
  try {
    const handles = typeof proc?._getActiveHandles === "function" ? proc._getActiveHandles() : [];
    const counts = new Map();
    for (const handle of handles) {
      const name = handle?.constructor?.name || typeof handle;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    return [...counts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, count]) => `${name}:${count}`);
  } catch {
    return [];
  }
}

/**
 * Bound post-quit worker exit without delaying natural event-loop drain.
 * Only arms for durable workers whose session_shutdown reason is "quit".
 */
export function createWorkerExitGuard(options = {}) {
  const {
    taskId = "",
    graceMs = parseWorkerExitGraceMs(),
    proc = process,
    exit = (code) => process.exit(code),
    getExitCode = () => (typeof process.exitCode === "number" ? process.exitCode : 0),
    isStdoutPending = () => Boolean(process.stdout && !process.stdout.destroyed && process.stdout.writableLength > 0),
    onStdoutDrain = (cb) => {
      if (typeof process.stdout?.once !== "function") return () => {};
      process.stdout.once("drain", cb);
      return () => {
        if (typeof process.stdout?.off === "function") process.stdout.off("drain", cb);
        else process.stdout?.removeListener?.("drain", cb);
      };
    },
    onTrigger,
  } = options;

  const effectiveGrace = Number.isFinite(graceMs) && graceMs > 0 ? graceMs : DEFAULT_WORKER_EXIT_GRACE_MS;
  const drainGraceMs = options.drainGraceMs ?? Math.min(1000, Math.max(50, Math.floor(effectiveGrace / 2)));

  let timer = null;
  let drainTimer = null;
  let removeDrain = null;
  let armed = false;
  let triggered = false;

  const clearTimersAndDrain = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    if (removeDrain) {
      try { removeDrain(); } catch {}
      removeDrain = null;
    }
  };

  const cancel = () => {
    clearTimersAndDrain();
    armed = false;
  };

  const arm = (reason) => {
    if (typeof taskId !== "string" || taskId.trim() === "") return false;
    if (reason !== "quit") return false;
    if (!Number.isFinite(graceMs) || graceMs <= 0) return false;

    cancel();
    armed = true;
    timer = setTimeout(() => {
      timer = null;
      armed = false;
      triggered = true;

      const exitCode = getExitCode();
      const activeHandles = describeActiveHandles(proc);
      try {
        onTrigger?.({ taskId, graceMs, exitCode, activeHandles });
      } catch {}

      let exited = false;
      const doExit = () => {
        if (exited) return;
        exited = true;
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        if (removeDrain) {
          try { removeDrain(); } catch {}
          removeDrain = null;
        }
        exit(exitCode);
      };

      if (isStdoutPending()) {
        removeDrain = onStdoutDrain(doExit);
        drainTimer = setTimeout(doExit, drainGraceMs);
        drainTimer.unref?.();
      } else {
        doExit();
      }
    }, graceMs);
    // Never keep the event loop alive on its own: natural teardown exits immediately.
    timer.unref?.();
    return true;
  };

  return {
    arm,
    cancel,
    isArmed: () => armed,
    hasTriggered: () => triggered,
  };
}
