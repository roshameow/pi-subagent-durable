import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { stopChild, stopRmuxWorker, workerSnapshot } from "../extensions/worker-stop-v1.mjs";

const taskId = "task-stop-abcd", target = `pi-agents:example-${taskId}.0`;
const windowId = "@31", startTime = Date.parse("2026-12-10T10:23:30Z");
const pid = 987654, uid = process.getuid();
const row = (id, title, user = uid, second = 30) =>
  `${user} ${id} 1 S Thu Dec 10 10:23:${second} 2026    ${title}   \n`;
const self = row(process.pid, "node test");
const title = `pi-subagent-${taskId}`, worker = row(pid, title);
const read = (rows, pinned) => workerSnapshot(taskId, pinned, () => self + rows);
const pinned = read(worker);
assert.deepEqual(pinned, { pid, ppid: 1, started: startTime });
assert.equal(read(row(pid, `sh -c echo ${title}`) + row(123, title + "-suffix")), undefined);
for (const invalid of [worker + worker, row(process.pid, title), row(1, title), row(pid, title, uid + 1), "broken"])
  assert.throws(() => read(invalid));
for (const changed of [row(pid, title, uid, 31), row(pid + 1, title), row(pid, "different")])
  assert.throws(() => read(changed, pinned));
assert.throws(() => workerSnapshot(taskId, undefined, () => ""), /incomplete/);
assert.throws(() => workerSnapshot(taskId, undefined, () => { throw Error("ps failed"); }), /ps failed/);

function fixture() {
  const calls = [], signals = [];
  let present = true, alive = true, fenced = false;
  const options = {
    taskId, target, windowId, startTime, allowOrphan: true,
    guard(op) { fenced = true; try { return op(); } finally { fenced = false; } },
    async command(cmd, ...args) {
      calls.push(cmd);
      if (cmd === "kill-window") {
        assert.ok(fenced); assert.deepEqual(args, ["-t", windowId]); present = false;
        return { returnCode: 0 };
      }
      return { returnCode: 0, stdout: present ? `${target}|${windowId}` : "" };
    },
    snapshot: () => alive ? pinned : undefined,
    signal(id, sig) { assert.ok(fenced); assert.equal(id, pid); signals.push(sig); },
    wait: async () => {},
  };
  return { calls, signals, options, disappear: () => { alive = false; }, orphan: () => { present = false; } };
}
for (const [exitAt, expected] of [[250, []], [1500, ["SIGTERM"]], [1000, ["SIGTERM", "SIGKILL"]]]) {
  const f = fixture();
  await stopRmuxWorker({ ...f.options, wait: async ms => { if (ms === exitAt) f.disappear(); } });
  assert.deepEqual(f.signals, expected);
  assert.deepEqual(f.calls, ["list-panes", "kill-window", "list-panes"]);
}
{
  const f = fixture();
  await assert.rejects(stopRmuxWorker(f.options), /exit unconfirmed/);
  assert.deepEqual(f.signals, ["SIGTERM", "SIGKILL"]);
}
for (const overrides of [
  { command: async () => ({ returnCode: 1 }) }, { startTime: startTime + 60000 },
  { allowOrphan: false }, { windowId: undefined }, { snapshot: () => ({ ...pinned, ppid: 22 }) },
  { snapshot: () => undefined }, { guard: () => { throw Error("lease lost"); } },
]) {
  const f = fixture(); f.orphan();
  await assert.rejects(stopRmuxWorker({ ...f.options, ...overrides }));
  assert.deepEqual(f.signals, []); assert.ok(!f.calls.includes("kill-window"));
}
{
  const f = fixture(); f.orphan();
  await assert.rejects(stopRmuxWorker({ ...f.options, snapshot: (_, identity) =>
    read(f.signals.length ? row(pid, title, uid, 31) : worker, identity) }), /worker replaced/);
  assert.deepEqual(f.signals, ["SIGTERM"], "never escalate against a recycled PID");
}
{
  const f = fixture();
  await assert.rejects(stopRmuxWorker({ ...f.options, command: async () => ({ returnCode: 0, stdout: `${target}|${windowId}` }) }), /removal unconfirmed/);
  assert.deepEqual(f.signals, []);
}
{
  const sent = [];
  const child = { pid, exitCode: null, signalCode: null, kill(sig) { this.killed = true; sent.push(sig); } };
  await assert.rejects(stopChild(child, async () => {}), /exit unconfirmed/);
  assert.deepEqual(sent, ["SIGTERM", "SIGKILL"], "child.killed only means a signal was sent");
}

// Exercise real ps and OS exit, with a private child and an in-memory RMUX
// adapter. The test can never signal a PID other than its own child.
const liveId = `task-test-${randomUUID().slice(0, 8)}`;
const liveTarget = `pi-agents:test-${liveId}.0`;
const child = spawn(process.execPath, ["-e", `process.title='pi-subagent-${liveId}';
  process.on('SIGTERM',()=>{}); setInterval(()=>{},1000); console.log('ready');`]);
const exit = once(child, "exit");
try {
  await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
  const identity = workerSnapshot(liveId);
  assert.equal(identity?.pid, child.pid);
  let visible = true;
  await stopRmuxWorker({ taskId: liveId, target: liveTarget, windowId, startTime: Date.now(),
    guard: op => op(), command: async cmd => {
      if (cmd === "kill-window") visible = false;
      return { returnCode: 0, stdout: visible ? `${liveTarget}|${windowId}` : "" };
    },
    signal: (id, sig) => { assert.equal(id, child.pid); child.kill(sig); },
    wait: ms => ms === 1000 ? Promise.race([exit, delay(2000, null, { ref: false })]) : delay(10),
  });
  assert.deepEqual(await exit, [null, "SIGKILL"]);
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await exit;
}
console.log("OK: verified RMUX stop, orphan retry, identity/lease fences, failed escalation and real TERM-resistant child");
