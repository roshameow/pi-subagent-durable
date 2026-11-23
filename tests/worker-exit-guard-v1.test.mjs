import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_WORKER_EXIT_GRACE_MS,
  createWorkerExitGuard,
  describeActiveHandles,
  parseWorkerExitGraceMs,
} from "../extensions/worker-exit-guard-v1.mjs";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "durable-exit-guard-v1-")));
const guardUrl = pathToFileURL(path.resolve("extensions/worker-exit-guard-v1.mjs")).href;
const printModeUrl = new URL("./modes/print-mode.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href;
const piPkgEntryUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
const activeChildren = [];

function spawnModule(code, envOverrides = {}, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...envOverrides },
    });
    activeChildren.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    const watchdog = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Subprocess timed out after ${timeoutMs}ms\nstdout=${stdout}\nstderr=${stderr}`));
    }, timeoutMs);
    child.once("error", (err) => {
      clearTimeout(watchdog);
      reject(err);
    });
    child.once("close", (code, signal) => {
      clearTimeout(watchdog);
      resolve({ code, signal, stdout, stderr, elapsedMs: Date.now() - started });
    });
  });
}

try {
  // 1. parseWorkerExitGraceMs unit checks
  assert.equal(parseWorkerExitGraceMs({}), DEFAULT_WORKER_EXIT_GRACE_MS);
  assert.equal(parseWorkerExitGraceMs({ PI_SUBAGENT_WORKER_EXIT_GRACE_MS: "   " }), DEFAULT_WORKER_EXIT_GRACE_MS);
  assert.equal(parseWorkerExitGraceMs({ PI_SUBAGENT_WORKER_EXIT_GRACE_MS: "250" }), 250);
  assert.equal(parseWorkerExitGraceMs({ PI_SUBAGENT_WORKER_EXIT_GRACE_MS: "250.9" }), 250);
  for (const off of ["0", "off", "OFF", "disabled", "false", " false "]) {
    assert.equal(parseWorkerExitGraceMs({ PI_SUBAGENT_WORKER_EXIT_GRACE_MS: off }), 0, `expected ${off} to disable`);
  }
  for (const bad of ["-5", "abc", "5", "9999999", "NaN", "Infinity"]) {
    assert.equal(parseWorkerExitGraceMs({ PI_SUBAGENT_WORKER_EXIT_GRACE_MS: bad }), DEFAULT_WORKER_EXIT_GRACE_MS, `expected ${bad} to fallback`);
  }

  // 2. createWorkerExitGuard unit checks
  {
    const noTask = createWorkerExitGuard({ taskId: "", graceMs: 20, exit: () => { throw new Error("must not exit"); } });
    assert.equal(noTask.arm("quit"), false);
    assert.equal(noTask.isArmed(), false);

    const blankTask = createWorkerExitGuard({ taskId: "   ", graceMs: 20, exit: () => { throw new Error("must not exit"); } });
    assert.equal(blankTask.arm("quit"), false);

    const disabledGuard = createWorkerExitGuard({ taskId: "task-unit-1", graceMs: 0, exit: () => { throw new Error("must not exit"); } });
    assert.equal(disabledGuard.arm("quit"), false);

    const reasonGuard = createWorkerExitGuard({ taskId: "task-unit-1", graceMs: 20, exit: () => { throw new Error("must not exit"); } });
    for (const r of ["reload", "new", "resume", "fork", undefined, ""]) {
      assert.equal(reasonGuard.arm(r), false, `reason=${String(r)} must not arm`);
    }

    // Cancel prevents exit
    let exitedCode = null;
    const cancelGuard = createWorkerExitGuard({
      taskId: "task-unit-cancel",
      graceMs: 30,
      exit: (code) => { exitedCode = code; },
    });
    assert.equal(cancelGuard.arm("quit"), true);
    assert.equal(cancelGuard.isArmed(), true);
    cancelGuard.cancel();
    assert.equal(cancelGuard.isArmed(), false);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(exitedCode, null);
    assert.equal(cancelGuard.hasTriggered(), false);

    // Waits for stdout drain when pending, then exits immediately on drain
    let drainCb = null;
    let drainedRemoved = false;
    let drainExited = null;
    const drainGuard = createWorkerExitGuard({
      taskId: "task-unit-drain",
      graceMs: 15,
      drainGraceMs: 400,
      isStdoutPending: () => true,
      onStdoutDrain: (cb) => {
        drainCb = cb;
        return () => { drainedRemoved = true; };
      },
      exit: (code) => { drainExited = code; },
      getExitCode: () => 3,
    });
    assert.equal(drainGuard.arm("quit"), true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(drainGuard.hasTriggered(), true);
    assert.equal(drainExited, null, "must wait for pending drain before exit");
    assert.equal(typeof drainCb, "function");
    drainCb();
    assert.equal(drainExited, 3);
    assert.equal(drainedRemoved, true);

    // Falls back to drainGraceMs when stdout never drains
    let fallbackExited = null;
    const fallbackGuard = createWorkerExitGuard({
      taskId: "task-unit-drain-fallback",
      graceMs: 15,
      drainGraceMs: 40,
      isStdoutPending: () => true,
      onStdoutDrain: () => () => {},
      exit: (code) => { fallbackExited = code; },
      getExitCode: () => 5,
    });
    assert.equal(fallbackGuard.arm("quit"), true);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(fallbackExited, 5);
  }

  assert.ok(Array.isArray(describeActiveHandles(process)));

  // 3. Natural exit subprocess test: graceMs=10_000 (.unref()) must NOT delay exit
  {
    const res = await spawnModule(`
      import { createWorkerExitGuard } from ${JSON.stringify(guardUrl)};
      const g = createWorkerExitGuard({
        taskId: "task-natural-exit",
        graceMs: 10000,
        onTrigger: () => { console.error("UNEXPECTED_TRIGGER"); },
      });
      g.arm("quit");
      console.log("natural-done");
    `, {}, 2500);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /natural-done/);
    assert.ok(!res.stderr.includes("UNEXPECTED_TRIGGER"), "natural exit must not fire guard");
    assert.ok(res.elapsedMs < 2000, `natural exit took too long: ${res.elapsedMs}ms`);
  }

  // 4. Real undici half-open WebSocket.close() + real runPrintMode() reproduction
  {
    const blackholeServer = net.createServer((sock) => {
      sock.once("data", (buf) => {
        const match = /Sec-WebSocket-Key:\s*(\S+)/i.exec(buf.toString());
        if (!match) return;
        const accept = crypto
          .createHash("sha1")
          .update(`${match[1]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest("base64");
        sock.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        // Never send a WebSocket Close frame back: mimics blackholed proxy/idle socket.
        sock.on("data", () => {});
      });
    });
    blackholeServer.unref();
    await new Promise((r) => blackholeServer.listen(0, "127.0.0.1", r));
    const port = blackholeServer.address().port;

    const triggerLog = path.join(root, "ws-trigger.json");
    const res = await spawnModule(
      `
        import { createRequire } from "node:module";
        import { fileURLToPath } from "node:url";
        import fs from "node:fs";
        import { createWorkerExitGuard, parseWorkerExitGraceMs } from ${JSON.stringify(guardUrl)};
        import { runPrintMode } from ${JSON.stringify(printModeUrl)};

        const req = createRequire(fileURLToPath(${JSON.stringify(piPkgEntryUrl)}));
        const undici = req("undici");
        const ws = new undici.WebSocket(${JSON.stringify(`ws://127.0.0.1:${port}/`)});
        await new Promise((resolve, reject) => {
          ws.addEventListener("open", resolve, { once: true });
          ws.addEventListener("error", (e) => reject(new Error(String(e?.message || e))), { once: true });
        });
        ws.close(1000, "idle_timeout");

        let listener;
        const session = {
          bindExtensions: async () => {},
          subscribe: (cb) => { listener = cb; return () => {}; },
          sessionManager: { getHeader: () => null },
          agent: { subscribe: () => () => {} },
          prompt: async () => { listener?.({ type: "agent_settled", aborted: false }); },
        };
        const host = {
          session,
          setRebindSession() {},
          dispose: async () => {
            const guard = createWorkerExitGuard({
              taskId: process.env.PI_SUBAGENT_TASK_ID || "",
              graceMs: parseWorkerExitGraceMs(),
              onTrigger: (info) => fs.writeFileSync(${JSON.stringify(triggerLog)}, JSON.stringify(info)),
            });
            guard.arm("quit");
          },
        };
        await runPrintMode(host, { mode: "json", initialMessage: "hi" });
      `,
      {
        PI_SUBAGENT_TASK_ID: "task-wsleak-aaaa",
        PI_SUBAGENT_WORKER_EXIT_GRACE_MS: "200",
      },
      3000,
    );
    blackholeServer.close();
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /"type":"agent_settled"/);
    const trig = JSON.parse(fs.readFileSync(triggerLog, "utf8"));
    assert.equal(trig.taskId, "task-wsleak-aaaa");
    assert.equal(trig.exitCode, 0);
    assert.ok(
      trig.activeHandles.some((h) => h.startsWith("Socket:")),
      `expected leaked Socket in activeHandles, got: ${JSON.stringify(trig.activeHandles)}`,
    );
  }

  // 5. Non-zero process.exitCode preservation when guard forces exit
  {
    const res = await spawnModule(
      `
        import { createWorkerExitGuard, parseWorkerExitGraceMs } from ${JSON.stringify(guardUrl)};
        const refTimer = setInterval(() => {}, 10000);
        void refTimer;
        process.exitCode = 7;
        const guard = createWorkerExitGuard({
          taskId: process.env.PI_SUBAGENT_TASK_ID || "",
          graceMs: parseWorkerExitGraceMs(),
        });
        guard.arm("quit");
      `,
      {
        PI_SUBAGENT_TASK_ID: "task-exit7-aaaa",
        PI_SUBAGENT_WORKER_EXIT_GRACE_MS: "80",
      },
      3000,
    );
    assert.equal(res.code, 7, `expected exitCode 7, got ${res.code}: ${res.stderr}`);
  }

  // 6. Bundled extensions/index.ts integration test in isolated temp dir
  {
    const extRoot = path.join(root, "ext-bundle");
    const extLogs = path.join(extRoot, "agent-logs");
    const extNotify = path.join(extRoot, "notify");
    fs.mkdirSync(extLogs, { recursive: true });
    fs.mkdirSync(extNotify, { recursive: true });
    const peers = {
      "@earendil-works/pi-ai": "export const StringEnum = () => ({});",
      "@earendil-works/pi-coding-agent": `export const CONFIG_DIR_NAME='.pi';export const getAgentDir=()=>${JSON.stringify(extRoot)};export const getMarkdownTheme=()=>({});export const parseFrontmatter=()=>({frontmatter:{},body:''});export const withFileMutationQueue=async(_p,f)=>f();`,
      "@earendil-works/pi-tui": "export class Container{};export class Markdown{};export class Spacer{};export class Text{constructor(text){this.text=text}};export const matchesKey=()=>false;",
      "typebox": "const f=()=>({});export const Type=new Proxy({},{get:()=>f});",
      "node:child_process": `export const spawn=()=>{throw Error('real spawn forbidden')};export const execSync=()=>'';export const execFileSync=()=>'';`,
    };
    const mockPaths = new Map();
    let idx = 0;
    for (const [name, content] of Object.entries(peers)) {
      const p = path.join(extRoot, `mock-${idx++}.mjs`);
      fs.writeFileSync(p, content);
      mockPaths.set(name, p);
    }
    const replacePeers = (text) => {
      for (const [name, mock] of mockPaths) text = text.replaceAll(JSON.stringify(name), JSON.stringify(mock));
      return text;
    };
    const mockAgents = path.join(extRoot, "agents.ts");
    fs.writeFileSync(mockAgents, replacePeers(fs.readFileSync("extensions/agents.ts", "utf8")));
    let src = fs.readFileSync("extensions/index.ts", "utf8").replace(
      /async function getRmux\([\s\S]*?\n}\nfunction installedLifecyclePolicy/,
      "async function getRmux() { return null; }\nfunction installedLifecyclePolicy",
    );
    src = replacePeers(src).replace(
      /"\.\/([^"\n]+)"/g,
      (_m, name) => JSON.stringify(name === "agents.ts" ? mockAgents : path.resolve("extensions", name)),
    );
    const entryTs = path.join(extRoot, "index.ts");
    const bundledMjs = path.join(extRoot, "bundle.mjs");
    fs.writeFileSync(entryTs, src);
    execFileSync("npx", ["--no-install", "esbuild", entryTs, "--bundle", "--platform=node", "--format=esm", `--outfile=${bundledMjs}`], {
      stdio: "pipe",
    });

    const parentSessionPath = path.join(extRoot, "session.jsonl");
    fs.writeFileSync(parentSessionPath, JSON.stringify({ type: "session", id: "worker-sess-1", cwd: extRoot }) + "\n");

    const res = await spawnModule(
      `
        import { pathToFileURL } from "node:url";
        const ext = await import(pathToFileURL(${JSON.stringify(bundledMjs)}).href);
        const handlers = new Map();
        const pi = {
          on(name, fn) {
            if (!handlers.has(name)) handlers.set(name, []);
            handlers.get(name).push(fn);
          },
          registerTool() {},
          registerCommand() {},
          registerShortcut() {},
          getActiveTools: () => [],
          setActiveTools() {},
          appendEntry() {},
          sendUserMessage() {},
        };
        const ctx = {
          cwd: ${JSON.stringify(extRoot)},
          isIdle: () => true,
          model: { id: "fixture", provider: "fixture", contextWindow: 128000 },
          sessionManager: {
            getSessionId: () => "worker-sess-1",
            getSessionFile: () => ${JSON.stringify(parentSessionPath)},
            getEntries: () => [],
            getBranch: () => [],
          },
          ui: { setStatus() {}, setWidget() {}, theme: { fg: (_c, s) => s }, notify() {} },
        };
        ext.default(pi);
        const emit = async (name, ev) => {
          for (const fn of handlers.get(name) || []) await fn(ev, ctx);
        };
        // Keep event loop alive with a ref'd interval (simulating leaked handle).
        const leak = setInterval(() => {}, 10000);
        void leak;
        await emit("session_start", { type: "session_start", reason: "startup" });
        await emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
        await new Promise((r) => setTimeout(r, 350));
        console.log("reload-stayed-alive");
        await emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
      `,
      {
        PI_SUBAGENT_TASK_ID: "task-extguard-bbbb",
        PI_SUBAGENT_WORKER_EXIT_GRACE_MS: "200",
        PI_AGENT_NOTIFY_DIR: extNotify,
      },
      3000,
    );
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /reload-stayed-alive/);
    const diag = fs.readFileSync(path.join(extLogs, "extension-diag.log"), "utf8");
    assert.match(
      diag,
      /worker exit guard forced exit task=task-extguard-bbbb code=0 after=200ms handles=\[[^\]]*\]/,
      `unexpected diag log:\n${diag}`,
    );
  }

  console.log("OK: worker-exit-guard-v1 handles env parsing, cancellation, stdout drain, undici WebSocket close leak, non-zero exitCode, and bundled shutdown gating");
} finally {
  for (const child of activeChildren) {
    if (child.exitCode === null) {
      try { child.kill("SIGKILL"); } catch {}
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
}
