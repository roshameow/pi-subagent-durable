import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { isRmuxWindowId } from "./window-binding-v4.mjs";

// A task title is not a PID. Pin the identity BEFORE removing the window and
// reject replacements, ambiguous snapshots and other users' workers. Darwin
// pads process.title with spaces; -ww prevents a truncated argv matching it.
export function workerSnapshot(taskId, pinned, run = execFileSync) {
  const stdout = run("/bin/ps", ["-ww", "-axo", "uid=,pid=,ppid=,stat=,lstart=,args="], {
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, encoding: "utf8",
    timeout: 2000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
  });
  let sawSelf = false, worker;
  const title = `pi-subagent-${taskId}`;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4})\s+(.*)$/.exec(line);
    if (!row) throw new Error("unrecognized ps snapshot");
    const [, uid, id, parent, state, timestamp, args] = row;
    const pid = Number(id);
    if (pid === process.pid) sawSelf = true;
    if (state.startsWith("Z")) continue; // exited, awaiting reap
    if (args.trim() !== title) {
      if (pid === pinned?.pid) throw new Error("worker PID changed identity");
      continue;
    }
    const started = Date.parse(`${timestamp} UTC`);
    if (worker || pid < 2 || pid === process.pid || Number(uid) !== process.getuid() || !Number.isFinite(started))
      throw new Error("ambiguous or unsafe worker identity");
    if (pinned && (pid !== pinned.pid || started !== pinned.started)) throw new Error("worker replaced");
    worker = { pid, started, ppid: Number(parent) };
  }
  if (!sawSelf) throw new Error("incomplete ps snapshot");
  return worker;
}

// Reject mismatched selectors, duplicate targets, renamed windows and split
// panes. A failed query never proves that the original window disappeared.
export function matchWindow(query, target, windowId) {
  if (query.returnCode !== 0 || typeof query.stdout !== "string") throw new Error("RMUX query failed");
  let hit;
  for (const line of query.stdout.split("\n").filter(Boolean)) {
    const parts = line.split("|");
    const [name, id] = parts;
    if (parts.length !== 2 || !/^.+:.+\.\d+$/.test(name) || !isRmuxWindowId(id)) throw new Error("invalid RMUX snapshot");
    if (name.replace(/\.\d+$/, "") !== target.slice(0, -2) && id !== windowId) continue;
    if (hit || name !== target || (windowId && windowId !== id)) throw new Error("ambiguous or replaced window");
    hit = id;
  }
  return hit;
}

// Run in the controller: an exiting Node worker can block in JoinThread and
// cannot run its own timeout. Neither signal delivery nor kill-window is exit.
async function terminate(alive, send, wait) {
  for (const [signal, ms] of [["SIGTERM", 1500], ["SIGKILL", 1000]]) {
    if (!alive()) return;
    send(signal);
    await wait(ms);
  }
  if (alive()) throw new Error("worker exit unconfirmed after SIGKILL");
}

export async function stopChild(child, wait = delay) {
  if (!Number.isInteger(child?.pid) || child.pid < 2 || child.pid === process.pid || typeof child.kill !== "function")
    throw new Error("unsafe child handle");
  await terminate(() => child.exitCode === null && child.signalCode == null, signal => child.kill(signal), wait);
}

export async function stopRmuxWorker({ taskId, target, startTime, windowId, allowOrphan, orphanOnly,
  command, guard, snapshot = workerSnapshot, signal = process.kill, wait = delay }) {
  if (!/^task-[a-z0-9]+-[a-z0-9]+$/i.test(taskId) || !target?.endsWith(`-${taskId}.0`))
    throw new Error("unsafe task target");
  const query = async id => matchWindow(await command("list-panes", "-a", "-F",
    "#{session_name}:#{window_name}.#{pane_index}|#{window_id}"), target, id);
  const hit = await query(windowId);
  const pinned = snapshot(taskId);
  if (!pinned || !Number.isFinite(startTime) || Math.abs(pinned.started - startTime) > 30000)
    throw new Error("no unique worker matching launch time");
  if (hit) {
    if (orphanOnly) throw new Error("unexpected live window for orphan");
    let pending;
    guard(() => { pending = command("kill-window", "-t", hit); });
    if ((await pending).returnCode !== 0 || await query(hit)) throw new Error("window removal unconfirmed");
    await wait(250); // allow normal HUP teardown before escalating
  } else if (!allowOrphan || !isRmuxWindowId(windowId) || pinned.ppid !== 1) {
    throw new Error("unverified orphan");
  }
  const alive = () => {
    const worker = snapshot(taskId, pinned);
    if (worker && worker.ppid !== 1 && worker.ppid !== pinned.ppid) throw new Error("worker parent changed");
    return Boolean(worker);
  };
  await terminate(alive, sig => guard(() => {
    // Recheck under the controller fence, immediately before each signal.
    if (!alive()) return;
    try { signal(pinned.pid, sig); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }), wait);
}
