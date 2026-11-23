/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { spawn, execFileSync, execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	getMarkdownTheme,
	parseFrontmatter,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text, type Focusable, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import * as identityHelpers from "./identity.mjs";
import {
	heartbeatWorkerOwnerships,
	registerWorkerOwnership,
	unregisterWorkerOwnership,
	readWorkerOwnershipRegistry,
	refreshWorkerOwnership,
} from "./ownership-registry-v3.mjs";
import { reconcileLegacyGhosts, replaceOwnershipHeartbeat } from "./ghost-reconcile-v1.mjs";
import {
	assertBatchWithinLimit,
	assertSubagentSpawnAllowed,
	childSubagentEnvironment,
	collectDescendantTaskIds,
	allowedManagementTaskIds,
	parseRmuxTaskPanes,
	readSubagentSafetyConfig,
	shouldRunSubagentsAsync,
} from "./safety.mjs";
import { resolveDispatchConfig } from "./dispatch.mjs";
import { findRealSessionPathInRoot, resolveResumeTarget } from "./session-resume.mjs";
import { RecoveryController, probeRmuxTask, readTaskRecords, parseRecoveryResult, atomicRecoveryWrite, taskRecordPath } from "./recovery-v4.mjs";
import { prepareUpgrade, publishUpgradeManifest } from "./upgrade-handoff-v2.mjs";
import { selectListedTasks } from "./list-scope.mjs";
import { runRmuxSync } from "./rmux-sync-client-v3.mjs";
import { RmuxCommandScope } from "./rmux-command-v3.mjs";
import { currentRunSettled, lifecyclePolicy, MonitorScope } from "./lifecycle-v3.mjs";
import { registerWindowBinding, clearWindowBinding, isRmuxWindowId } from "./window-binding-v4.mjs";
import { workerPipelineCommand } from "./worker-pipeline-v3.mjs";
import { cleanupDeadWindow, cleanupDeadWindowResult } from "./dead-window-v5.mjs";
import { startReceiverKeeper } from "./receiver-keeper.mjs";
import { createWorkerExitGuard, parseWorkerExitGraceMs } from "./worker-exit-guard-v1.mjs";

// ── RMUX integration ──
const RMUX_SESSION_NAME = "pi-agents";
const CURRENT_WORKER_TASK_ID = process.env.PI_SUBAGENT_TASK_ID || "";
const GLOBAL_WORKER_EXIT_GUARD_KEY = "__pi_subagent_worker_exit_guard_v1__";
let rmuxAvailable: boolean | null = null;
let rmuxClient: any = null; // command adapter (lazy), no persistent socket

// Versioned, extension-owned one-shot CLI clients. getRmux never opens a
// persistent SDK control socket; cancellation kills only our CLI child group.
let commandScope = new RmuxCommandScope();
const monitors: MonitorScope = (globalThis as any).__pi_subagent_monitors_v3__ ||= new MonitorScope();
function checkRmuxAvailable(): boolean {
 if (rmuxAvailable !== null) return rmuxAvailable;
 try { rmuxAvailable = runRmuxSync(["-V"]).returnCode === 0; }
 catch { rmuxAvailable = false; }
 return rmuxAvailable;
}
async function getRmux(options: { signal?: AbortSignal } = {}): Promise<any | null> {
 if (options.signal?.aborted) throw new Error("RMUX command aborted");
 if (!checkRmuxAvailable()) return null;
 // Legacy callback closures route through the newest generation after reload.
 const scope = () => (globalThis as any).__pi_subagent_rmux_scope_v3__ || commandScope;
 if (!rmuxClient) rmuxClient = { cmd: (...args: string[]) => scope().run(args) };
 return options.signal ? { cmd: (...args: string[]) => scope().run(args, options) } : rmuxClient;
}
function installedLifecyclePolicy(): string {
 try {
  // CLI source and bundle entry points both live below the installed package.
  let dir = path.dirname(fs.realpathSync(process.argv[1] || ""));
  for (let i = 0; i < 5; i++, dir = path.dirname(dir)) {
   const file = path.join(dir, "package.json");
   if (!fs.existsSync(file)) continue;
   const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
   if (pkg.name === "@earendil-works/pi-coding-agent") return lifecyclePolicy(pkg.version);
  }
 } catch {}
 return "settled"; // unknown SDK/custom entry points fail closed
}

async function clearOwnWindowBinding(scope = commandScope): Promise<void> {
 const g = globalThis as any, binding = g.__pi_subagent_window_binding_v3__;
 if (!binding) return;
 try {
  if (await clearWindowBinding((...args: string[]) => scope.run(args), binding)) delete g.__pi_subagent_window_binding_v3__;
  else diagLog("window binding cleanup deferred");
 } catch (e) { diagLog(`window binding cleanup deferred: ${String(e)}`); }
}

// Strip ANSI escape codes from terminal output
function stripAnsi(s: string): string {
	return s.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "").replace(/\x1B\\]/g, "");
}

function getAgentLogDir(): string {
	// 和 pi session 放一起，用户容易发现
	return path.join(getAgentDir(), "agent-logs");
}

function getAgentLogPath(taskId: string): string {
	return path.join(getAgentLogDir(), `${taskId}.jsonl`);
}

function readFilePrefix(filePath: string, maxBytes = 64 * 1024): string {
	const fd = fs.openSync(filePath, "r");
	try {
		const stat = fs.fstatSync(fd);
		const size = Math.min(stat.size, maxBytes);
		const buffer = Buffer.alloc(size);
		fs.readSync(fd, buffer, 0, size, 0);
		return buffer.toString("utf8");
	} finally {
		fs.closeSync(fd);
	}
}

function readTaskLogPrefix(taskId: string): string {
	try { return readFilePrefix(getAgentLogPath(taskId)); }
	catch { return ""; }
}

function appendTaskMetadata(
	logPath: string,
	taskId: string,
	agent: string,
	task: string,
	cwd: string,
): void {
	try {
		fs.appendFileSync(
			logPath,
			JSON.stringify({
				type: "pi_subagent_task",
                lifecyclePolicy: installedLifecyclePolicy(),
				taskId,
				agent,
				task,
				cwd,
				timestamp: new Date().toISOString(),
			}) + "\n",
		);
	} catch {}
}

// Shared registry used by external notifier scripts. Registry operations are
// serialized with an inter-process lock and committed with fsync+rename so
// concurrent main sessions cannot lose each other's worker ownership records.
function getWorkerRegistryPath(): string {
	return path.join(process.env.PI_AGENT_NOTIFY_DIR || "/tmp/pi-agent-notify", ".active-workers.json");
}

interface RmuxTaskPane {
	taskId: string;
	windowName: string;
	dead: boolean;
}

function listRmuxTaskPanes(): RmuxTaskPane[] {
	const panes: RmuxTaskPane[] = [];
	try {
		const result = runRmuxSync(["list-panes", "-a", "-F", "#{session_name}|#{window_name}|#{pane_dead}"]);
        if (result.returnCode === 0) panes.push(...parseRmuxTaskPanes(result.stdout, RMUX_SESSION_NAME));
	} catch {}
	return panes;
}

function discoverLiveTaskIdsFast(): string[] {
	const ids = new Set(listRmuxTaskPanes().filter((pane) => !pane.dead).map((pane) => pane.taskId));
	try {
		// Fallback children replace their process title with this exact prefix.
		// Do not scan arbitrary argv text: delegated prompts may mention task IDs.
		const processes = String(execFileSync("ps", ["-axo", "command="], {
			stdio: ["ignore", "pipe", "ignore"], timeout: 3000,
		}));
		for (const line of processes.split("\n")) {
			const match = /^pi-subagent-(task-[a-z0-9]+-[a-z0-9]+)\b/i.exec(line.trim());
			if (match) ids.add(match[1]);
		}
	} catch {}
	return [...ids];
}

function workerLogIsSettled(taskId: string): boolean {
	try {
		const file = getAgentLogPath(taskId);
		const stat = fs.statSync(file);
		const size = Math.min(stat.size, 65536);
		const fd = fs.openSync(file, "r");
		const buf = Buffer.alloc(size);
		try { fs.readSync(fd, buf, 0, size, Math.max(0, stat.size - size)); }
		finally { fs.closeSync(fd); }
		const lines = buf.toString("utf8").split(/\r?\n/).filter(Boolean);
		for (let i = lines.length - 1; i >= 0; i--) {
			try { const type = JSON.parse(lines[i])?.type; if (["agent_start", "agent_end", "agent_settled", "auto_retry_start"].includes(type)) return type === "agent_settled"; }
			catch { /* skip a partial line at the tail boundary */ }
		}
	} catch { /* log may not exist yet */ }
	return false;
}

const OWNERSHIP_MAP_KEY = "__pi_subagent_worker_ownerships__";
function workerOwnerships(): Map<string, string> {
	const g = globalThis as any;
	if (!g[OWNERSHIP_MAP_KEY]) g[OWNERSHIP_MAP_KEY] = new Map<string, string>();
	return g[OWNERSHIP_MAP_KEY];
}

// During /reload, Node may retain a cached identity module from an older
// extension generation. Keep the control channel available even when the new
// workerItemKeys export has not appeared in that cache yet.
function resolveWorkerItemKeys(taskId: string, taskText?: string): string[] {
	if (typeof (identityHelpers as any).workerItemKeys === "function") {
		return (identityHelpers as any).workerItemKeys(taskId, taskText);
	}
	const extract = typeof (identityHelpers as any).extractItemKeys === "function"
		? (identityHelpers as any).extractItemKeys
		: typeof (identityHelpers as any).extractItemIds === "function"
			? (identityHelpers as any).extractItemIds
			: () => [];
	return [...new Set([`worker:${taskId}`, ...extract(taskText)])];
}

function registerWorker(taskId: string, cwd: string, taskText?: string): void {
	// Receiver-owned reservations must never be rewritten as parent-owned on /reload.
	const existing = readWorkerOwnershipRegistry(getWorkerRegistryPath()).workers[taskId];
	if (existing?.ownershipMode === "receiver") return;
	const ownerships = workerOwnerships();
	if (workerLogIsSettled(taskId)) {
		unregisterWorker(taskId);
		return;
	}
	const itemKeys = resolveWorkerItemKeys(taskId, taskText);
	const ownerToken = ownerships.get(taskId) || crypto.randomUUID();
	registerWorkerOwnership(getWorkerRegistryPath(), {
		taskId,
		ownerPid: process.pid,
		ownerToken,
		cwd: path.resolve(cwd),
		itemKeys,
		startedAt: new Date().toISOString(),
	}, {
		isSettled: workerLogIsSettled,
		ledgerDir: path.join(getAgentDir(), "durable-tasks"),
		maxActiveWorkers: readSubagentSafetyConfig().maxActive,
		externalActiveTaskIds: discoverLiveTaskIdsFast(),
	});
	ownerships.set(taskId, ownerToken);
}

function restoreWorkerRegistration(taskId: string): void {
	const ownerToken = workerOwnerships().get(taskId);
	if (!ownerToken) {
		console.warn(`[subagent] reload kept ${taskId} unchanged: no in-memory ownership token; inspect before preparing a handoff`);
		return;
	}
	const restored = refreshWorkerOwnership(getWorkerRegistryPath(), taskId, process.pid, ownerToken, { isSettled: workerLogIsSettled, ledgerDir: path.join(getAgentDir(), "durable-tasks") });
	if (!restored) console.warn(`[subagent] reload kept ${taskId} unchanged: ownership reservation is missing; explicit recovery is required`);
}

function unregisterWorker(taskId: string): void {
	const ownerships = workerOwnerships();
	const ownerToken = ownerships.get(taskId);
	try {
		unregisterWorkerOwnership(getWorkerRegistryPath(), taskId, ownerToken, { isSettled: workerLogIsSettled, ledgerDir: path.join(getAgentDir(), "durable-tasks") });
	} finally {
		ownerships.delete(taskId);
	}
}

let ghostReconciliation: Promise<string[]> | null = null;
async function reconcileLocallyHeldGhosts(parentId = currentSessionId, parentPath = currentSessionFile): Promise<string[]> {
    if (ghostReconciliation) return ghostReconciliation;
    const work = reconcileLegacyGhosts({
        ownerships: workerOwnerships(), tasks: asyncTasks, ownerPid: process.pid,
        parentSessionId: parentId, parentSessionPath: parentPath,
        ledgerDir: path.join(getAgentDir(), "durable-tasks"),
        notifyDir: path.dirname(getWorkerRegistryPath()), registryPath: getWorkerRegistryPath(),
        isCurrent: () => currentSessionId === parentId && currentSessionFile === parentPath,
        probeRmux: async () => {
            const rmux = await getRmux();
            return rmux ? rmux.cmd("list-panes", "-a", "-F", "#{session_name}:#{window_name}.#{pane_index}|#{pane_dead}") : { returnCode: 1 };
        },
        probeProcesses: async () => {
            try { return { returnCode: 0, stdout: String(execFileSync("ps", ["-axo", "pid=,command="], { stdio: ["ignore", "pipe", "ignore"], timeout: 3000 })) }; }
            catch { return { returnCode: 1 }; }
        },
        retireMemory: retireTaskMemory,
        onError: (error: any, taskId: string) => diagLog(`ghost reconciliation deferred ${taskId}: ${String(error)}`),
    });
    ghostReconciliation = work;
    try { return await work; } finally { if (ghostReconciliation === work) ghostReconciliation = null; }
}
function ensureWorkerOwnershipHeartbeat(): void {
    replaceOwnershipHeartbeat(globalThis as any, async () => {
        const parentId = currentSessionId, parentPath = currentSessionFile;
        try {
            await reconcileLocallyHeldGhosts(parentId, parentPath);
            if (parentId !== currentSessionId || parentPath !== currentSessionFile) return;
            const ownerships = workerOwnerships();
            if (ownerships.size) heartbeatWorkerOwnerships(getWorkerRegistryPath(), ownerships, {
                // No global pruning/log scans on this locally owned heartbeat.
                skipPrune: true, ledgerDir: path.join(getAgentDir(), "durable-tasks"),
            });
        } catch (error) { diagLog(`worker registry heartbeat deferred: ${String(error)}`); }
    });
}

// Keep a small, domain-neutral closeout reminder visible in every task prompt.
// Domain rules belong to the nearest project's layered worker instructions and
// the repository guide, not in this reusable extension package.
const WORKER_PERSISTENCE_REMINDER = `

[WORKER CLOSEOUT]
Before acting and again before completion/interruption, reread the nearest repository-local worker instructions (especially .pi/agents/_worker.md) and the guides they reference. Follow their artifact/experience persistence rules, persist deliverables outside /tmp, and report every changed file. If there is no new verified experience, say so explicitly; do not invent one.

[WORKER TERMINATION GATE]
After any submission or platform-status notification, re-query the authoritative item status before waiting. If submission is accepted (submitted/pending_claim/in_review, with no active repair), immediately persist checkpoint + verified experience, give the final summary, and EXIT this worker. Do not keep the model alive merely because a review watcher remains; watchers are separate processes. Continue only when the item is actually in repair or there is an explicit unresolved action.
For an unresolved action that depends on an external state change, do not exit and do not block a foreground tool with sleep/polling. Start one bounded external watcher with the current PI_SUBAGENT_TASK_ID and exact item, verify its PID/marker, call arm_notification_wait, then finish the current turn; agent-notify keeps this process alive at agent_end and resumes this same session on the directed event. Never reuse a task ID from an old watcher.
`;

function workerTaskText(agentName: string, task: string): string {
	return agentName === "_worker" ? `${task}${WORKER_PERSISTENCE_REMINDER}` : task;
}

function fallbackWorkerAgent(cwd?: string): AgentConfig {
	// This path is used by resume callers that pass agents=[]. Re-discover first
	// so a project's _worker overlay is still applied to the generic worker.
	if (cwd) {
		const projectWorker = discoverAgents(cwd, "both").agents.find((a) => a.name === "_worker");
		if (projectWorker) return projectWorker;
	}
	const filePath = path.join(getAgentDir(), "agents", "_worker.md");
	try {
		const raw = fs.readFileSync(filePath, "utf-8");
		const parsed = parseFrontmatter<Record<string, string>>(raw);
		if (parsed.frontmatter.name === "_worker" && parsed.frontmatter.description) {
			return {
				name: "_worker", description: parsed.frontmatter.description,
				tools: parsed.frontmatter.tools?.split(",").map((x) => x.trim()).filter(Boolean),
				model: parsed.frontmatter.model, systemPrompt: parsed.body,
				source: "user", filePath,
			};
		}
	} catch {}
	return {
		name: "_worker", description: "Generic worker with full capabilities",
		systemPrompt: `You are a general-purpose coding/research agent. Complete the task thoroughly.\n${WORKER_PERSISTENCE_REMINDER}`,
		source: "user", filePath,
	};
}

function makeRmuxWindowName(agentName: string, taskId: string): string {
	const safe = agentName.replace(/[^a-zA-Z0-9_-]/g, "_");
	const suffix = `-${taskId}`;
	return `${safe.slice(0, Math.max(0, 60 - suffix.length))}${suffix}`;
}

// 从 NDJSON 事件流提取最后一条「非空」的 assistant 文本消息。
// 之前只取最后一条 message_end 的文本：若最后一条是纯 toolCall/空消息（常见），
// 真实总结会被丢弃，且 finalText 为空导致完成通知被跳过（主 agent 收不到通知）。
function extractAssistantFinalText(raw: string): string {
	let last = "";
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const event = JSON.parse(line);
			if (event.type === "message_end" && event.message?.role === "assistant") {
				const parts = event.message.content || [];
				const text = parts.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n").trim();
				if (text) last = text;
			}
		} catch {}
	}
	return last;
}

// 检测最后一次 assistant message_end 是否 stopReason=error（turn 被模型/provider 错误打断）。
// 这类崩溃不会留下文本输出，但主 agent 应知道是「中断」而不是「正常完成」。
function extractStopReason(raw: string): string | undefined {
	let last: string | undefined;
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const event = JSON.parse(line);
			if (event.type === "message_end" && event.message?.role === "assistant") {
				if (event.message.stopReason) last = event.message.stopReason;
			}
		} catch {}
	}
	return last;
}

function hasTerminalAgentEvent(raw: string): boolean {
 return currentRunSettled(raw, installedLifecyclePolicy());
}

function extractErrorMessage(raw: string): string | undefined {
	let last: string | undefined;
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const event = JSON.parse(line);
			if (event.type === "message_end" && event.message?.role === "assistant") {
				if (event.message.errorMessage) last = String(event.message.errorMessage);
			}
		} catch {}
	}
	return last;
}

const MAX_PARALLEL_TASKS = 15;
const MAX_CHAIN_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;
const PER_TASK_OUTPUT_CAP = 50 * 1024;
const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };

// ── jsonl 日志处理：message_update 瘦身为增量（防全量快照膨胀），并生成 session 镜像 ──
// 根因：pi --mode json 会把 session.subscribe 收到的每条 message_update（携带全量累积
// thinking + toolCall arguments）原样落盘；40586 条 message_update ≈ 99% 的日志体积。
// 处理：message_update 只保留 { message.role, assistantMessageEvent }（增量 delta），
// 保住 /agent-live 的实时文本流，同时体积从每条约 8KB 降到 ~100B。
// 另外把 message_end 实时转换为 pi session 格式（sessions 目录），`pi --export` 可直接导出对话 HTML。
const JSONL_FILTER_SCRIPT = String.raw`
const fs = require("fs");
const crypto = require("crypto");
const outPath = process.argv[2];       // 过滤后的事件流（agent-logs）
const sessionPath = process.argv[3];   // session 格式镜像（可 pi --export）
const cwd = process.argv[4] || ".";
const parentId = process.argv[5] || ""; // 父会话 id（widget 归属用）
let parentWritten = false;
let pending = "";
let lastParentId = null;
let lastEntryId = null;
let sawSession = false;
let sessionId = "";
const genId = () => "m_" + crypto.randomBytes(6).toString("hex");
// 体积控制（agent-logs 只服务 /agent-live 实时文本 + message_end 完成检测/usage，
// 其余都是重复数据）:
//   message_update: 只留 text_delta + *_start/_end 骨架，丢 thinking/toolcall 增量流（体积大头）
//   agent_end: 丢 messages 全量快照
//   turn_end: 丢 message + toolResults
//   tool_execution_end/update: 截断 result/args/partialResult
function truncateStr(s, max) {
  if (typeof s !== "string" || s.length <= max) return s;
  return s.slice(0, max) + "…[truncated]";
}
function truncateVal(v, max) {
  if (v === undefined || v === null) return v;
  if (typeof v === "string") return truncateStr(v, max);
  if (typeof v === "object") {
    const json = JSON.stringify(v);
    if (json.length <= max) return v;
    return { __truncated__: true, size: json.length, preview: truncateStr(json, max) };
  }
  return v;
}
function slimAe(ae) {
  if (!ae) return undefined;
  const t = ae.type;
  const keepDelta = t === "text_delta";
  const keepSkeleton = /_(start|end)$/.test(t || "");
  if (!keepDelta && !keepSkeleton) return undefined;   // 丢弃整条（thinking/toolcall 增量）
  const slim = { type: t, contentIndex: ae.contentIndex };
  if (keepDelta && ae.delta !== undefined) slim.delta = ae.delta;
  return slim;
}
// 实时处理：每收到完整一行就立即处理写入，不攒 buffer（否则要等 pi 退出 stdin EOF 才 flush）
function handleLine(line) {
  if (!line.trim()) return;
  let ev = null;
  try { ev = JSON.parse(line); } catch {}
  if (!ev || typeof ev !== "object") { process.stdout.write(line + "\n"); return; }
  // 1) 事件流日志：只保留消费方需要的事件，其余瘦身/丢弃
  let out = null;
  if (ev.type === "message_update") {
    const ae = slimAe(ev.assistantMessageEvent || {});
    if (ae) out = JSON.stringify({ type: "message_update", message: { role: ev.message && ev.message.role }, assistantMessageEvent: ae });
    // ae 为 null → 整条丢弃
  } else if (ev.type === "turn_end") {
    out = JSON.stringify({ type: "turn_end" });
  } else if (ev.type === "agent_end") {
    const slim = { type: "agent_end" };
    if (ev.willRetry !== undefined) slim.willRetry = ev.willRetry;
    out = JSON.stringify(slim);
  } else if (ev.type === "tool_execution_end") {
    out = JSON.stringify({ type: "tool_execution_end", toolCallId: ev.toolCallId, toolName: ev.toolName, result: truncateVal(ev.result, 2048), isError: ev.isError });
  } else if (ev.type === "tool_execution_update") {
    out = JSON.stringify({ type: "tool_execution_update", toolCallId: ev.toolCallId, toolName: ev.toolName, args: truncateVal(ev.args, 1024), partialResult: truncateVal(ev.partialResult, 1024) });
  } else if (ev.type === "message_start" && ev.message && ev.message.role === "toolResult") {
    const content = ev.message.content;
    if (Array.isArray(content)) {
      for (const item of content) {
        if (item && typeof item.text === "string" && item.text.length > 8192) item.text = item.text.slice(0, 8192) + "…[truncated]";
      }
    }
    out = JSON.stringify(ev);
  } else {
    out = line;
  }
  if (out) process.stdout.write(out + "\n");
  // 2) session 镜像：只收 session 头 + message_end（含完整最终态）
  if (ev.type === "session") {
    sawSession = true;
    sessionId = ev.id || genId();
    const header = { type: "session", version: 3, id: sessionId, timestamp: ev.timestamp || new Date().toISOString(), cwd: ev.cwd || cwd };
    fs.appendFileSync(sessionPath, JSON.stringify(header) + "\n");
    // 把父会话 id 写进 agent-log（widget 按父会话归属任务）
    if (parentId && !parentWritten) {
      parentWritten = true;
      process.stdout.write(JSON.stringify({ type: "pi_subagent_parent", parentId }) + "\n");
    }
    lastParentId = null; lastEntryId = null;
  }
  else if (ev.type === "message_end") {
    const m = ev.message || {};
    const entry = {
      type: "message",
      id: genId(),
      parentId: lastEntryId,   // 线性链：user → assistant → toolResult → assistant ...
      timestamp: m.timestamp || ev.timestamp || new Date().toISOString(),
      message: m,
    };
    fs.appendFileSync(sessionPath, JSON.stringify(entry) + "\n");
    lastEntryId = entry.id;
  }
}
process.stdin.on("data", d => {
  pending += d.toString("utf8");
  let nl;
  while ((nl = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, nl);
    pending = pending.slice(nl + 1);
    handleLine(line);
  }
});
process.stdin.on("end", () => {
  if (pending.trim()) handleLine(pending);
  pending = "";
});
`;

function getJsonlFilterPath(): string {
	return path.join(os.tmpdir(), "pi-subagent-jsonl-filter.cjs");
}

function ensureJsonlFilterScript(): void {
	const p = getJsonlFilterPath();
	try {
		if (fs.existsSync(p)) {
			const cur = fs.readFileSync(p, "utf-8");
			if (cur === JSONL_FILTER_SCRIPT) return;
		}
		fs.writeFileSync(p, JSONL_FILTER_SCRIPT, { encoding: "utf-8", mode: 0o600 });
	} catch {}
}

// subagent 的 session 镜像文件路径（放在 sessions 目录，pi --export 可直接导出）
function getSubagentSessionPath(taskId: string, cwd: string): string {
	const sessionsDir = path.join(getAgentDir(), "sessions");
	// 仿照 pi 的 cwd 编码规则：/Users/a/b -> --Users-a-b--
	const encoded = "--" + cwd.replace(/^\/+/, "").replace(/\//g, "-") + "--";
	const dir = path.join(sessionsDir, encoded);
	try { fs.mkdirSync(dir, { recursive: true }); } catch {}
	const ts = new Date().toISOString().replace(/[:.]/g, "-");
	return path.join(dir, `${ts}_subagent-${taskId}.jsonl`);
}

// 在进程内过滤一行 JSONL（fallback spawn 路径用）：返回 null 表示应丢弃
// 若传入 sessionPath，同时把 message_end 实时追加为 pi session 格式（供 pi --export）
let _sessionState: { file: string; lastId: string | null; id: string } | null = null;
function genSessionEntryId(): string {
	return "m_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}
function truncateVal(v: any, max: number): any {
	if (v === undefined || v === null) return v;
	if (typeof v === "string") return v.length <= max ? v : v.slice(0, max) + "…[truncated]";
	if (typeof v === "object") {
		const json = JSON.stringify(v);
		if (json.length <= max) return v;
		return { __truncated__: true, size: json.length, preview: json.slice(0, max) + "…[truncated]" };
	}
	return v;
}

function filterJsonlLine(line: string, sessionPath?: string, cwd?: string): string | null {
	if (!line.trim()) return line;
	let ev: any = null;
	try { ev = JSON.parse(line); } catch {}
	if (!ev || typeof ev !== "object") return line;
	// 体积控制（与 JSONL_FILTER_SCRIPT 一致）：只保留消费方需要的事件，其余瘦身/丢弃
	let out: string | null = null;
	if (ev.type === "message_update") {
		const ae = ev.assistantMessageEvent || {};
		const t = ae.type;
		const keepDelta = t === "text_delta";
		const keepSkeleton = /_(start|end)$/.test(t || "");
		if (keepDelta || keepSkeleton) {
			const slimAe: Record<string, any> = { type: t, contentIndex: ae.contentIndex };
			if (keepDelta && ae.delta !== undefined) slimAe.delta = ae.delta;
			out = JSON.stringify({ type: "message_update", message: { role: ev.message && ev.message.role }, assistantMessageEvent: slimAe });
		}
		// 否则整条丢弃（thinking/toolcall 增量流）
	} else if (ev.type === "turn_end") {
		out = JSON.stringify({ type: "turn_end" });
	} else if (ev.type === "agent_end") {
		const slim: Record<string, any> = { type: "agent_end" };
		if (ev.willRetry !== undefined) slim.willRetry = ev.willRetry;
		out = JSON.stringify(slim);
	} else if (ev.type === "tool_execution_end") {
		out = JSON.stringify({ type: "tool_execution_end", toolCallId: ev.toolCallId, toolName: ev.toolName, result: truncateVal(ev.result, 2048), isError: ev.isError });
	} else if (ev.type === "tool_execution_update") {
		out = JSON.stringify({ type: "tool_execution_update", toolCallId: ev.toolCallId, toolName: ev.toolName, args: truncateVal(ev.args, 1024), partialResult: truncateVal(ev.partialResult, 1024) });
	} else if (ev.type === "message_start" && ev.message && ev.message.role === "toolResult") {
		const content = ev.message.content;
		if (Array.isArray(content)) {
			for (const item of content) {
				if (item && typeof item.text === "string" && item.text.length > 8192) item.text = item.text.slice(0, 8192) + "…[truncated]";
			}
		}
		out = JSON.stringify(ev);
	} else {
		out = line;
	}
	if (!out) return null;
	// session 镜像：只收 session 头 + message_end（含完整最终态）
	if (sessionPath) {
		try {
			if (ev.type === "session") {
				_sessionState = { file: sessionPath, lastId: null, id: ev.id || genSessionEntryId() };
				const header = {
					type: "session", version: 3, id: _sessionState.id,
					timestamp: ev.timestamp || new Date().toISOString(),
					cwd: ev.cwd || cwd || ".",
				};
				fs.appendFileSync(sessionPath, JSON.stringify(header) + "\n");
				// 父会话 marker(fallback 路径;rmux 路径由 filter 脚本写)
				if (currentSessionId && !fbParentWritten) {
					fbParentWritten = true;
					return JSON.stringify({ type: "pi_subagent_parent", parentId: currentSessionId }) + "\n" + line;
				}
			} else if (ev.type === "message_end") {
				if (!_sessionState) {
					_sessionState = { file: sessionPath, lastId: null, id: genSessionEntryId() };
					const header = {
						type: "session", version: 3, id: _sessionState.id,
						timestamp: new Date().toISOString(), cwd: cwd || ".",
					};
					fs.appendFileSync(sessionPath, JSON.stringify(header) + "\n");
				}
				const m = ev.message || {};
				const entry = {
					type: "message",
					id: genSessionEntryId(),
					parentId: _sessionState.lastId, // 线性链
					timestamp: m.timestamp || ev.timestamp || new Date().toISOString(),
					message: m,
				};
				fs.appendFileSync(sessionPath, JSON.stringify(entry) + "\n");
				_sessionState.lastId = entry.id;
			}
		} catch {}
	}
	return out;
}


function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			let text = themeFg("accent", filePath);
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain" | "auto";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function isFailedResult(result: SingleResult): boolean {
	return result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
}

function getResultOutput(result: SingleResult): string {
	if (isFailedResult(result)) {
		return result.errorMessage || result.stderr || getFinalOutput(result.messages) || "(no output)";
	}
	return getFinalOutput(result.messages) || "(no output)";
}

function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

// 请求的 agent 属于项目级但当前 scope("user")没加载?提示模型用
// agentScope="both" 让项目 agents 可见(项目 agents 是仓库控制的)。
function projectAgentsHint(requested: string[], cwd: string, agents: AgentConfig[]): string {
	try {
		const all = discoverAgents(cwd, "both").agents;
		const inProject = requested.filter((n) => n && all.some((a) => a.name === n && a.source === "project"));
		if (inProject.length > 0) {
			return ` "${inProject.join('", "')}" 是项目级 agent —— 传 agentScope="both" 才能使用。`;
		}
	} catch {}
	return "";
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
	contextWindow?: number;
}

function dispatchDefaultsFromContext(ctx: any): DispatchDefaults {
	const contextWindow = Number(ctx?.model?.contextWindow);
	return {
		model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
		thinkingLevel: ctx.thinkingLevel,
		contextWindow: Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : undefined,
	};
}

function appendInheritedContextExtension(args: string[], contextWindow?: number): void {
	if (!contextWindow) return;
	const extensionPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "context-inherit.ts");
	if (fs.existsSync(extensionPath)) args.push("--extension", extensionPath);
}

function inheritedContextEnv(contextWindow?: number): Record<string, string> {
	return contextWindow ? { PI_SUBAGENT_CONTEXT_WINDOW: String(contextWindow) } : {};
}

function subagentChildEnv(taskId: string, contextWindow?: number): Record<string, string> {
	return childSubagentEnvironment(taskId, {
		...inheritedContextEnv(contextWindow),
		...(currentSessionId ? { PI_SUBAGENT_PARENT_SESSION_ID: currentSessionId } : {}),
		...(currentSessionFile ? { PI_SUBAGENT_PARENT_SESSION_FILE: currentSessionFile } : {}),
		...(process.env.PI_SUBAGENT_TASK_ID ? { PI_SUBAGENT_PARENT_TASK_ID: process.env.PI_SUBAGENT_TASK_ID } : {}),
	});
}

function shellEnvAssignments(
	env: Record<string, string>,
	quote: (value: string) => string,
): string {
	return Object.entries(env).map(([key, value]) => `${key}=${quote(value)}`).join(" ");
}

async function runSingleAgent(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
	assertSubagentSpawnAllowed();
	assertNotUpgradePrepared();
	let agent = agents.find((a) => a.name === agentName);
	// _worker: 通用 worker，不依赖预注册 agent（与 runAsyncSingleAgent 保持一致）
	if (!agent && agentName === "_worker") {
		agent = fallbackWorkerAgent(cwd ?? defaultCwd);
	}

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
		};
	}

	// 与 runAsyncSingleAgent 一致:写 agent-log(首行 session 事件)——
	// desktop 靠 agent-logs/task-*.jsonl 首行 id 认领 subagent;
	// 缺了它 chain/single 子代理会被 desktop 当成普通 term 任务。
	const taskId = generateTaskId();
	registerWorker(taskId, cwd ?? defaultCwd, task);
	const logPath = path.join(getAgentLogDir(), `${taskId}.jsonl`);
	try {
		fs.mkdirSync(getAgentLogDir(), { recursive: true });
		const sessionId = crypto.randomUUID();
		fs.writeFileSync(
			logPath,
			JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: cwd ?? defaultCwd }) + "\n",
			{ encoding: "utf-8", mode: 0o600 },
		);
	} catch {}
	appendTaskMetadata(logPath, taskId, agentName, task, cwd ?? defaultCwd);
	appendTaskLineage(logPath);
	fs.appendFileSync(logPath, JSON.stringify({ type: "pi_subagent_launch", mode: "sync" }) + "\n");

	const args: string[] = ["--mode", "json", "-p"];
	const dispatch = resolveDispatchConfig(agent.model, dispatchDefaults);
	if (dispatch.model) args.push("--model", dispatch.model);
	if (dispatch.thinkingLevel) args.push("--thinking", dispatch.thinkingLevel);
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));
	appendInheritedContextExtension(args, dispatch.contextWindow);

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;
	let tmpTaskDir: string | null = null;

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model: dispatch.model,
		step,
	};

	const emitUpdate = () => {
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		// SECURITY/ROBUSTNESS (2026-09-28): never put the task text into argv. argv is visible
		// via `ps`, so any `pkill -f` / `pgrep -f <string taken from a task text>` matches the
		// worker process and SIGTERMs it (real incident: `pkill -f prod_retry.py` killed every
		// worker whose task text mentioned `.../prod_retry.py`, in the same second).
		const taskFile = await writePromptToTempFile(`${agent.name}-task`, `Task: ${workerTaskText(agentName, task)}`);
		tmpTaskDir = taskFile.dir;
		args.push("--append-system-prompt", taskFile.filePath);
		args.push("Proceed with the task described in the appended instructions.");
		let wasAborted = false;

		// 从 JSON 事件流提取消息(rmux 路径读 filter 日志,spawn 路径读 stdout)
		const processLine = (line: string) => {
			if (!line.trim()) return;
			let event: any;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}

			if (event.type === "message_end" && event.message) {
				const msg = event.message as Message;
				currentResult.messages.push(msg);

				if (msg.role === "assistant") {
					currentResult.usage.turns++;
					const usage = msg.usage;
					if (usage) {
						currentResult.usage.input += usage.input || 0;
						currentResult.usage.output += usage.output || 0;
						currentResult.usage.cacheRead += usage.cacheRead || 0;
						currentResult.usage.cacheWrite += usage.cacheWrite || 0;
						currentResult.usage.cost += usage.cost?.total || 0;
						currentResult.usage.contextTokens = usage.totalTokens || 0;
					}
					if (!currentResult.model && msg.model) currentResult.model = msg.model;
					if (msg.stopReason) currentResult.stopReason = msg.stopReason;
					if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
				}
				emitUpdate();
			}

			if (event.type === "tool_result_end" && event.message) {
				currentResult.messages.push(event.message as Message);
				emitUpdate();
			}
		};

		const rmux = await getRmux({ signal });
		let exitCode: number;
		if (rmux) {
			// ── RMUX 路径:子代理跑在 pi-agents pane(可 attach),同步等待完成 ──
			const winName = makeRmuxWindowName(agentName, taskId);
			const rmuxTarget = `${RMUX_SESSION_NAME}:${winName}.0`;
			await rmux.cmd("new-session", "-d", "-s", RMUX_SESSION_NAME, "-n", "base").catch(() => {});
			ensureJsonlFilterScript();
			const filterExe = process.execPath;
			const filterScript = getJsonlFilterPath();
			const sessionPath = getSubagentSessionPath(taskId, cwd ?? defaultCwd);
			try { fs.writeFileSync(sessionPath, "", { encoding: "utf-8", mode: 0o600 }); } catch {}
			const shellQ = (s: string) => s.match(/^[a-zA-Z0-9_./-]+$/) ? s : `'${s.replace(/'/g, "'\\''")}'`;
			const piCommand = [process.execPath, process.argv[1]!, ...args].map(shellQ).join(" ");
			const workdir = cwd ?? defaultCwd;
			// Inject task identity + bounded nesting depth. Explicitly export these
			// values because the long-lived rmux daemon may not share this process's env.
			const childEnv = subagentChildEnv(taskId, dispatch.contextWindow);
			const childExports = shellEnvAssignments(childEnv, shellQ);
			const r = await rmux.cmd("new-window", "-d", "-t", RMUX_SESSION_NAME, "-n", winName,
				`export ${childExports} && cd ${shellQ(workdir)} && ${workerPipelineCommand(piCommand, `${shellQ(filterExe)} ${shellQ(filterScript)} ${shellQ(logPath)} ${shellQ(sessionPath)} ${shellQ(workdir)} ${shellQ(currentSessionId)} >> ${shellQ(logPath)}`)}`);
			if (r.returnCode !== 0) {
				currentResult.stderr = `rmux new-window failed: ${String(r.stderr || r.stdout).slice(0, 300)}`;
				exitCode = 1;
			} else {
				exitCode = await new Promise<number>((resolve) => {
					const timer = setInterval(async () => {
						let isDead = false;
						// Keep the command result in the callback scope: it is needed after
						// the try/catch when deciding whether a retained dead window exists.
						// A block-scoped `const panes` here previously caused every completed
						// synchronous rmux worker to crash the parent with ReferenceError.
						let panes: any | null = null;
						try {
							panes = await rmux.cmd("list-panes", "-t", rmuxTarget);
							isDead = panes.returnCode === 0 && (panes.stdout?.includes("(dead)") ?? false);
                        } catch { /* unknown, not completion */ }
						if (isDead) {
							clearInterval(timer);
							if (panes?.returnCode === 0) {
								try { await cleanupDeadWindow((...args: string[]) => rmux.cmd(...args), { taskId, rmuxTarget }); } catch {}
							}
							// 读 filter 写入的 agent-log,重建 messages(供 {previous} 传递)
							try {
								const raw = fs.readFileSync(logPath, "utf-8");
                                for (const line of raw.split("\n")) processLine(line);
                                const parsed = parseRecoveryResult(raw, taskId, 0, installedLifecyclePolicy());
                                resolve(parsed.exitCode);
                                monitors.retire(taskId);
                            } catch { monitors.retire(taskId); resolve(1); }
						}
                    }, 2000);
                    const cancel = () => { clearInterval(timer); signal?.removeEventListener("abort", cancel); resolve(1); };
                    monitors.add(taskId, cancel);
                    signal?.addEventListener("abort", cancel, { once: true });
                    if (signal?.aborted) cancel();
				});
			}
		} else {
			// ── 非 rmux 路径:spawn + stdio(保持原逻辑)──
			exitCode = await new Promise<number>((resolve) => {
			const invocation = getPiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: cwd ?? defaultCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, ...subagentChildEnv(taskId, dispatch.contextWindow) },
			});
			let buffer = "";

			proc.stdout.on("data", (data) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) {
					if (line.trim()) {
						try { fs.appendFileSync(logPath, line + "\n"); } catch {}
					}
					processLine(line);
				}
			});

			proc.stderr.on("data", (data) => {
				currentResult.stderr += data.toString();
			});

			proc.on("close", (code) => {
				if (buffer.trim()) {
					try { fs.appendFileSync(logPath, buffer + "\n"); } catch {}
					processLine(buffer);
				}
				try {
					fs.appendFileSync(
						logPath,
						JSON.stringify({ type: "pi_subagent_exit", taskId, exitCode: code ?? 1, timestamp: new Date().toISOString() }) + "\n",
					);
				} catch {}
                try { resolve(parseRecoveryResult(fs.readFileSync(logPath, "utf8"), taskId, code ?? 1, installedLifecyclePolicy()).exitCode); }
                catch { resolve(1); }
                monitors.retire(taskId);
			});

			proc.on("error", () => {
				resolve(1);
			});

            let escalation: ReturnType<typeof setTimeout> | undefined;
            const killProc = () => {
                wasAborted = true;
                proc.kill("SIGTERM");
                escalation = setTimeout(() => { if (proc.exitCode === null) proc.kill("SIGKILL"); }, 5000);
                escalation.unref?.();
            };
            monitors.add(taskId, () => {
                clearTimeout(escalation); signal?.removeEventListener("abort", killProc);
                proc.unref(); (proc.stdout as any)?.unref?.(); (proc.stderr as any)?.unref?.(); resolve(1);
            });
            if (signal?.aborted) killProc();
            else signal?.addEventListener("abort", killProc, { once: true });
		});
		}

		currentResult.exitCode = exitCode;
		if (wasAborted) throw new Error("Subagent was aborted");
		return currentResult;
    } finally {
        monitors.retire(taskId);
		unregisterWorker(taskId);
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
		if (tmpTaskDir)
			try {
				fs.rmSync(tmpTaskDir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
	}
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "both" (user + project-local agents). Pass "user" to restrict to user-level agents only.',
	default: "both",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode). Omit to auto-use a generic worker." })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode / auto mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, {
		description: `Array of {agent, task} for parallel execution (max ${MAX_PARALLEL_TASKS})`,
		maxItems: MAX_PARALLEL_TASKS,
	})),
	chain: Type.Optional(Type.Array(ChainItem, {
		description: `Array of {agent, task} for sequential execution (max ${MAX_CHAIN_TASKS})`,
		maxItems: MAX_CHAIN_TASKS,
	})),
	async: Type.Optional(Type.Boolean({
		description: "Parallel tasks run in background by default and return taskIds. Set async: false explicitly to wait for all workers. Single/auto always run in background; chain remains sequential and ignores this flag. Default: true",
		default: true,
	})),
	taskId: Type.Optional(Type.String({ description: "Check status of a previously submitted async task" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: false.", default: false }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

// ── 全局跟踪异步任务 ──
let taskCounter = 0;
let sessionUI: any = null;
let currentSessionId = ""; // 本 pi 会话的 id, session_start 时从 sessionManager 取
let currentSessionFile = ""; // 标准 parentSession 路径/持久 lineage 使用
let fbParentWritten = false; // fallback spawn 路径的父会话 marker 已写

function generateTaskId(): string {
	const ts = Date.now().toString(36);
	const rand = Math.random().toString(36).slice(2, 6);
	return `task-${ts}-${rand}`;
}

function appendTaskLineage(logPath: string): void {
	try {
		fs.appendFileSync(logPath, JSON.stringify({
			type: "pi_subagent_parent",
			parentId: currentSessionId || undefined,
			parentTaskId: process.env.PI_SUBAGENT_TASK_ID || undefined,
			parentSessionPath: currentSessionFile || undefined,
			depth: readSubagentSafetyConfig().depth + 1,
			timestamp: new Date().toISOString(),
		}) + "\n");
	} catch {}
}
interface AsyncTaskEntry {
	agent: string;
	task: string;
	proc: any;
	startTime: number;
	useRmux: boolean;
	rmuxTarget?: string;     // session:window.pane
	rmuxAttachCmd?: string;  // user-facing attach command
	cwd?: string;            // 任务工作目录（客户端各自发现 MCP 配置 / sessions 定位）
	sessionId?: string;      // 子 agent 自己的 pi 会话 id（重连 --session 用）
	parentSessionId?: string; // 派生它的父 pi 会话 id（任务树/当前会话过滤用）
	parentTaskId?: string;    // 若父本身是 worker，记录其 task id
	recoveryManaged?: boolean; // fenced recovery controller owns completion monitoring
	intentionalKill?: boolean; // 主 agent 主动 kill（reload/stop），完成回调不再发通知
	usage?: TaskUsage;       // token/成本/上下文统计（从 agent-logs 增量聚合）
	statsOffset?: number;    // agent-logs 已解析字节偏移
}
// asyncTasks 放在 globalThis 持久引用上：/reload 会重建模块（clearExtensionCache + 重新 import），
// 若用模块级 const，reload 前后的闭包会持有各自的 Map，导致任务状态分裂（TUI 交替显示）。
const GLOBAL_TASKS_KEY = "__pi_subagent_async_tasks__";
function getAsyncTasks(): Map<string, AsyncTaskEntry> {
	const g = globalThis as any;
	if (!g[GLOBAL_TASKS_KEY]) g[GLOBAL_TASKS_KEY] = new Map<string, AsyncTaskEntry>();
	return g[GLOBAL_TASKS_KEY] as Map<string, AsyncTaskEntry>;
}
const asyncTasks = getAsyncTasks();
let upgradeController: RecoveryController | null = null;
function recoveryManagedTaskIds(): Set<string> {
	const g = globalThis as any;
	return g.__pi_subagent_recovery_managed__ ||= new Set<string>();
}
function assertNotUpgradePrepared() {
	if ((globalThis as any).__pi_subagent_upgrade_prepared__ === currentSessionId && currentSessionId)
		throw new Error("Upgrade handoff prepared: restart the parent before dispatching more tasks.");
}
const GLOBAL_COMPLETION_SENDER_KEY = "__pi_subagent_completion_sender__";

function sendCompletionToCurrentSession(fallbackPi: any, body: string, parentSessionId?: string): void {
	const sender = (globalThis as any)[GLOBAL_COMPLETION_SENDER_KEY];
	if (typeof sender === "function") sender(body, parentSessionId);
	else if (!parentSessionId || parentSessionId === currentSessionId) fallbackPi.sendUserMessage(body, { deliverAs: "steer" });
}

// 诊断:记录扩展加载 + rmux 可用性(帮助排查"新 pi 看不到 subagent")
function diagLog(msg: string) {
	try {
		fs.appendFileSync(path.join(getAgentLogDir(), "extension-diag.log"), `[${new Date().toISOString()}] pid=${process.pid} ${msg}\n`);
	} catch {}
}
try {
	diagLog("loaded; RMUX discovery deferred to session/tool use");
} catch {}

// Runtime identity is independent of worker/controller authority. Always read
// the active SDK session, never the reload-surviving widget globals.
function activeSessionIdentity(ctx: ExtensionContext) {
	const sessionId = ctx.sessionManager.getSessionId() || "";
	const file = ctx.sessionManager.getSessionFile() || "";
	return { sessionId, sessionPath: file && fs.existsSync(file) ? fs.realpathSync(file) : file };
}

function writeRuntimeRegistration(
	ctx: ExtensionContext,
	startedAt: number,
	transport: { tty: string; panePid: number | null } = { tty: "", panePid: null },
): boolean {
	let temp = "";
	try {
		const identity = activeSessionIdentity(ctx);
		if (!identity.sessionPath) return false; // ephemeral SDK session
		const dir = path.join(getAgentDir(), "runtime");
		fs.mkdirSync(dir, { recursive: true });
		const slot = path.join(dir, `${process.pid}.jsonl`);
		temp = `${slot}.${crypto.randomUUID()}.tmp`;
		const fd = fs.openSync(temp, "wx", 0o600);
		try {
			fs.writeFileSync(fd, JSON.stringify({
				type: "pi_runtime", pid: process.pid, ...identity,
				cwd: ctx.cwd || "", startedAt, ...transport,
			}) + "\n", "utf8");
			fs.fsyncSync(fd);
		} finally { fs.closeSync(fd); }
		fs.renameSync(temp, slot);
		return true;
	} catch (error) {
		const message = `runtime reg ERR ${String(error)}`;
		diagLog(message);
		console.warn(`[subagent] ${message}`);
		return false;
	} finally {
		if (temp) {
			try { fs.unlinkSync(temp); }
			catch (error: any) {
				if (error.code !== "ENOENT") {
					diagLog(`runtime tmp cleanup ERR ${String(error)}`);
					console.warn("[subagent] runtime tmp cleanup failed:", error);
				}
			}
		}
	}
}

// ── subagent 管理辅助：主 agent 可直接 kill / 重连运行中的子 agent ──

// 从 agent-logs 首行 session 事件解析 pi 会话 id（--session 重连用）
function getTaskSessionId(taskId: string): string | null {
	try {
		const raw = readTaskLogPrefix(taskId);
		for (const l of raw.split("\n")) {
			if (!l.trim()) continue;
			const ev = JSON.parse(l);
			if (ev.type === "session" && ev.id) return ev.id;
		}
	} catch {}
	return null;
}

function getTaskMetadata(taskId: string): { agent?: string; task?: string; cwd?: string } | null {
	try {
		const raw = readTaskLogPrefix(taskId);
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			const event = JSON.parse(line);
			if (event.type === "pi_subagent_task") {
				return { agent: event.agent, task: event.task, cwd: event.cwd };
			}
		}
	} catch {}
	return null;
}

function findTaskIdBySessionId(sessionId: string): string | null {
	try {
		for (const file of fs.readdirSync(getAgentLogDir())) {
			if (!file.startsWith("task-") || !file.endsWith(".jsonl")) continue;
			const taskId = file.slice(0, -6);
			if (getTaskSessionId(taskId) === sessionId) return taskId;
		}
	} catch {}
	return null;
}

// 任务所属的父会话 id:优先 agent-log 里的 pi_subagent_parent marker
//(spawn 时由 filter 脚本写入);老任务 fallback 到 agent-log 首行 session id
function getTaskParentSessionId(taskId: string): string | null {
	try {
		const raw = readTaskLogPrefix(taskId);
		for (const l of raw.split("\n")) {
			if (!l.trim()) continue;
			const ev = JSON.parse(l);
			if (ev.type === "pi_subagent_parent" && ev.parentId) return ev.parentId;
		}
	} catch {}
	return getTaskSessionId(taskId);
}

function retireTaskMemory(taskId: string): void {
 try { monitors.retire(taskId); } catch (error) { diagLog(`monitor retirement deferred ${taskId}: ${String(error)}`); }
 workerOwnerships().delete(taskId); asyncTasks.delete(taskId);
 (globalThis as any).__pi_subagent_legacy_callbacks__?.delete(taskId);
 recoveryManagedTaskIds().delete(taskId); _extCache = null;
}

// 主动 kill 一个运行中的任务（rmux 窗口或 spawn 进程），并标记 intentionalKill
// 使该任务随后的完成回调只清理、不通知主会话
// 注意：entry 可能来自本进程 asyncTasks（自己 spawn 的），也可能来自
// discoverExternalTasks（父 pi 已死/其他 pi spawn 的孤儿），两种都要能杀。
async function killTask(taskId: string, knownEntry?: AsyncTaskEntry): Promise<boolean> {
	if (CURRENT_WORKER_TASK_ID && taskId === CURRENT_WORKER_TASK_ID) {
		diagLog(`REFUSED self-kill task=${taskId}`);
		return false;
	}
	const entry = knownEntry || asyncTasks.get(taskId) || discoverExternalTasks(true).get(taskId);
	if (!entry) return false;
	const durable = readTaskRecords(path.join(getAgentDir(), "durable-tasks"), entry.parentSessionId).find((r: any) => r.taskId === taskId);
	if (durable && (durable.parentSessionId !== currentSessionId || !upgradeController)) return false;
	if (durable) { try { upgradeController!.fence(taskId); } catch { return false; } }
    const previousIntent = entry.intentionalKill;
    const fence = () => { if (durable) upgradeController!.fence(taskId); };
    const guard = (operation: () => any) => durable ? upgradeController!.guarded(taskId, operation) : operation();
    let killed = false, stoppedPersisted = false;
    try {
        if (entry.useRmux && entry.rmuxTarget) {
            const rmux = await getRmux(); if (!rmux) return false;
            const query = await rmux.cmd("list-panes", "-a", "-F", "#{session_name}:#{window_name}.#{pane_index}|#{window_id}");
            fence();
            if (query.returnCode !== 0) return false;
            const parts = String(query.stdout || "").split("\n").map(line => line.split("|"));
            const hits = parts.filter(row => row[0] === entry.rmuxTarget);
            const hit = hits.length === 1 ? hits[0] : undefined;
            if (!hit || hit.length !== 2 || !isRmuxWindowId(hit[1]) || (durable?.rmuxWindowId && durable.rmuxWindowId !== hit[1])) return false;
            // Exact task suffix, stable window ID; never broad pkill/task text.
            if (!entry.rmuxTarget.replace(/\.\d+$/, "").endsWith(taskId)) return false;
            entry.intentionalKill = true;
            let operation: Promise<any>;
            guard(() => { operation = rmux.cmd("kill-window", "-t", hit[1]); });
            const result = await operation!;
            fence(); killed = result.returnCode === 0;
        } else if (entry.proc?.pid && entry.proc.pid !== process.pid) {
            entry.intentionalKill = true;
            killed = guard(() => entry.proc.kill("SIGTERM")) === true;
        }
        if (!killed) { entry.intentionalKill = previousIntent; return false; }
        // A confirmed kill gets a durable stopped obligation BEFORE registry
        // cleanup. If that write/cleanup fails, keep local credentials and retry
        // conservatively through ghost reconciliation; never manufacture a result.
        if (durable) guard(() => {
            durable.status = "stopped";
            atomicRecoveryWrite(taskRecordPath(path.join(getAgentDir(), "durable-tasks"), taskId), durable);
            stoppedPersisted = true;
        });
        // Cleanup only AFTER confirmed successful kill, under the same fence.
        guard(() => {
            const token = durable?.ownershipToken || workerOwnerships().get(taskId);
            if (token) unregisterWorkerOwnership(getWorkerRegistryPath(), taskId, token);
        });
        if (durable) upgradeController!.stopTask(taskId);
        retireTaskMemory(taskId);
        diagLog(`kill ok ${taskId}`);
        return true;
    } catch (error) {
        if (!killed) entry.intentionalKill = previousIntent;
        diagLog(`kill refused/failed ${taskId}: ${String(error)}`);
        if (killed && stoppedPersisted) {
            // Don't discard the ownership-map/task entry: it is the authenticated
            // retry obligation, not proof of liveness. Stop result monitoring only.
            try { upgradeController?.stopTask(taskId); } catch (e) { diagLog(`stop retirement pending ${taskId}: ${String(e)}`); }
            try { monitors.retire(taskId); } catch (e) { diagLog(`stop monitor retirement pending ${taskId}: ${String(e)}`); }
            return true;
        }
        return false;
    }
}

function signalFallbackProcesses(taskIds?: Set<string>): number {
	let signaled = 0;
	try {
		const processes = String(execFileSync("ps", ["-axo", "pid=,command="], {
			stdio: ["ignore", "pipe", "ignore"], timeout: 3000,
		}));
		for (const line of processes.split("\n")) {
			const match = /^\s*(\d+)\s+pi-subagent-(task-[a-z0-9]+-[a-z0-9]+)\b/i.exec(line);
			if (!match || (taskIds && taskIds.size > 0 && !taskIds.has(match[2]))) continue;
			const pid = Number(match[1]);
			if (!Number.isInteger(pid) || pid < 2 || pid === process.pid) continue;
			try { process.kill(pid, "SIGTERM"); signaled++; } catch {}
		}
	} catch {}
	return signaled;
}

async function cleanupDeadRmuxWindows(dryRun = false): Promise<{ found: number; removed: number }> {
 const panes = listRmuxTaskPanes();
 const durableRecords = readTaskRecords(path.join(getAgentDir(), "durable-tasks"));
 const deadWindows = [...new Set(panes.map(p => p.windowName))].filter(name => panes.filter(p => p.windowName === name).every(p => p.dead));
 const candidates = new Map(deadWindows.map(windowName => [panes.find(p => p.windowName === windowName)!.taskId, windowName]));
 // Include current-parent parked tasks even when their retained window has since
 // vanished. The fenced cleanup query, NOT this discovery snapshot, proves
 // absence. Live/mixed discovery rows remain ineligible. No identity repair.
 for (const record of durableRecords) {
  if (record.cleanupState !== "blocked_manual" || record.parentSessionId !== currentSessionId) continue;
  const matching = panes.filter(p => p.taskId === record.taskId);
  if (matching.every(p => p.dead)) candidates.set(record.taskId, matching[0]?.windowName || "");
 }
 if (dryRun || candidates.size === 0) return { found: candidates.size, removed: 0 };
 // One controller tick owns manual retry at a time; do not race parked claims.
 const results = await mapWithConcurrencyLimit([...candidates], 1, async ([taskId, windowName]) => {
  const durable = durableRecords.find((r: any) => r.taskId === taskId);
  try {
   if (durable?.cleanupState === "blocked_manual") {
    if (durable.parentSessionId !== currentSessionId || !upgradeController) return false;
    return await upgradeController.retryCleanup(taskId);
   }
   const rmux = await getRmux(); if (!rmux) return false;
   const record = durable || { taskId, rmuxTarget: `${RMUX_SESSION_NAME}:${windowName}.0` };
   const fence = () => { if (durable) { if (durable.parentSessionId !== currentSessionId || !upgradeController) throw new Error("foreign/uncontrolled GC task"); upgradeController.fence(taskId); } };
   return await cleanupDeadWindow((...args: string[]) => rmux.cmd(...args), record, fence,
    (op: () => any) => durable ? upgradeController!.guarded(taskId, op) : op());
  } catch { return false; }
 });
 _extCache = null;
 return { found: candidates.size, removed: results.filter(Boolean).length };
}

async function emergencyStopAll(running: { taskId: string; entry: AsyncTaskEntry }[]): Promise<string> {
	const taskIds = new Set(running.map(({ taskId }) => taskId));
	for (const taskId of taskIds) {
		const local = asyncTasks.get(taskId);
		if (local) local.intentionalKill = true;
	}

	let rmuxStopped = false;
	// Always try the shared session in emergency mode. Discovery itself may be
	// degraded during a process storm, so an empty/stale task list must not make
	// the emergency brake a no-op.
	{
		try {
			const rmux = await getRmux();
			if (rmux) {
				const result = await rmux.cmd("kill-session", "-t", RMUX_SESSION_NAME);
				rmuxStopped = result.returnCode === 0;
			}
		} catch { rmuxClient = null; rmuxAvailable = null; }
		if (!rmuxStopped) {
			try {
				const killed = await commandScope.run(["kill-session", "-t", RMUX_SESSION_NAME]);
                rmuxStopped = killed.returnCode === 0;
			} catch { /* session may already be gone */ }
		}
	}

	let fallbackSignals = signalFallbackProcesses(taskIds);
	for (const { taskId, entry } of running) {
		if (!entry.useRmux) {
			const local = asyncTasks.get(taskId);
			if (local?.proc && local.proc.exitCode === null && !local.proc.killed) {
				try { local.proc.kill("SIGTERM"); fallbackSignals++; } catch {}
			}
		}
		try { unregisterWorker(taskId); } catch {}
	}
	_extCache = null;
	return `Emergency stop issued for ${running.length} tracked task(s)` +
		`${rmuxStopped ? "; rmux session terminated" : ""}` +
		`${fallbackSignals ? `; ${fallbackSignals} fallback process(es) signaled` : ""}.`;
}

// ── 从文件系统发现运行中的任务 ──
// subagent_list / 实时 UI 只遍历当前 pi 进程内存里的 asyncTasks,看不到其他 pi
// 进程 spawn 的子代理。这里扫描 agent-logs,进程存活(ps)或 rmux 窗口存在即视为
// running,合并进列表(带 3s 缓存,避免高频轮询时反复 execSync)。
let _extCache: { at: number; map: Map<string, AsyncTaskEntry> } | null = null;
function discoverExternalTasks(force = false): Map<string, AsyncTaskEntry> {
	const now = Date.now();
	// 15s cache for UI polling. Stop/list safety paths may force a fresh scan so
	// a newly-created task can never hide behind stale discovery state.
	if (!force && _extCache && now - _extCache.at < 15000) return _extCache.map;
	const out = new Map<string, AsyncTaskEntry>();
	const dir = getAgentLogDir();
	let names: string[] = [];
	try { names = fs.readdirSync(dir); } catch { return out; }
	// Only pane_dead=0 is alive. Old code treated every retained window as
	// running, so hundreds of completed dead panes appeared as active orphans.
	const liveRmuxTasks = new Map(
		listRmuxTaskPanes()
			.filter((pane) => !pane.dead)
			.map((pane) => [pane.taskId, pane.windowName]),
	);
	// 非 rmux 路径:进程存活
	let psOut = "";
	try { psOut = String(execSync("ps -axo command", { stdio: ["ignore", "pipe", "ignore"], timeout: 3000 })); } catch {}
	for (const name of names) {
		if (!name.startsWith("task-") || !name.endsWith(".jsonl")) continue;
		// 保留 task- 前缀:genTaskId() 生成的 taskId 就是带前缀的,
		// getAgentLogPath/asyncTasks 的 key 都按带前缀约定
		const taskId = name.slice(0, -6);
		if (asyncTasks.has(taskId)) continue; // 当前进程 spawn 的,内存里有
		// 存活判断提前到读文件之前:112 个 task 日志累计 121MB,
		// 每轮全量 readFileSync 是 CPU 大头(实测单次 496ms/pi/3s)。
		// 只有活着的任务才需要读文件(通常 0-3 个)。
		const winName = liveRmuxTasks.get(taskId);
		const alive = winName ? true : psOut.includes(`pi-subagent-${taskId}`);
		if (!alive) continue;
		const logPath = path.join(dir, name);
		let raw = "";
		try { raw = readFilePrefix(logPath); } catch { continue; }
		const lines = raw.split("\n").filter(Boolean);
		if (!lines.length) continue;
		// 结束检测:最后一行是终态事件则跳过
		let lastType = "";
		try { lastType = (JSON.parse(lines[lines.length - 1]).type || "") as string; } catch {}
		// A terminal model turn does not establish process death (notification waits may remain live).
		let agent = "unknown";
		let task = "";
		let cwd = "";
		let childSessionId = "";
		let parentSessionId = "";
		let parentTaskId = "";
		for (const line of lines.slice(0, 80)) {
			try {
				const event = JSON.parse(line);
				if (event.type === "pi_subagent_task") {
					agent = String(event.agent || agent);
					task = String(event.task || task);
					cwd = String(event.cwd || cwd);
				} else if (event.type === "session" && !childSessionId) {
					childSessionId = String(event.id || "");
					cwd ||= String(event.cwd || "");
				} else if (event.type === "pi_subagent_parent") {
					parentSessionId = String(event.parentId || parentSessionId);
					parentTaskId = String(event.parentTaskId || parentTaskId);
				} else if (!task && (event.type === "message_start" || event.type === "message_end") && event.message?.role === "user") {
					task = typeof event.message.content?.[0]?.text === "string" ? event.message.content[0].text : "";
				}
			} catch { /* partial prefix line */ }
		}
		if (agent === "unknown" && winName) {
			const match = /^([\w-]+)-task-/.exec(winName);
			if (match) agent = match[1];
		}
		let startTime = now;
		try { startTime = fs.statSync(logPath).mtimeMs; } catch {}
		out.set(taskId, {
			agent,
			task: task.slice(0, 300),
			startTime,
			useRmux: !!winName,
			rmuxTarget: winName ? `pi-agents:${winName}.0` : undefined,
			rmuxAttachCmd: "rmux attach -t pi-agents",
			cwd: cwd || undefined,
			sessionId: childSessionId || getTaskSessionId(taskId) || undefined,
			parentSessionId: parentSessionId || getTaskParentSessionId(taskId) || undefined,
			parentTaskId: parentTaskId || undefined,
			proc: { killed: false, exitCode: null },
		});
	}
	_extCache = { at: now, map: out };
	diagLog(`discover: found=${out.size} [${[...out.keys()].join(",")}]`);
	return out;
}


// ── 子代理 widget:合并内存 + 文件系统发现的任务,供事件驱动和周期刷新共用 ──
function renderSubagentWidget(u: any) {
	if (!u) return;
	const now = Date.now();
	const lines: string[] = [];
	let running = 0, done = 0;
	// 只显示与当前会话相关的任务:本进程 spawn 的(内存) + 其他进程里
	// 父会话 id == 当前会话的外部任务。原来把全进程任务列表合并进来,
	// 导致每个 pi 会话的 terminal 都显示同样的 widget,而不是只在父会话。
	const all = new Map([...asyncTasks].filter(([, e]) => e.parentSessionId === currentSessionId));
	for (const [id, e] of discoverExternalTasks()) {
		if (!all.has(id) && e.parentSessionId === currentSessionId) all.set(id, e);
	}
	for (const [id, t] of all) {
		const alive = t.useRmux ? Boolean(t.rmuxTarget) : (t.proc && !t.proc.killed && t.proc.exitCode === null);
		if (!alive) { done++; continue; }
		running++;
		const summary = (t.task || "").length > 70 ? t.task.slice(0, 70) + "…" : t.task;
		const elapsed = Math.round((now - t.startTime) / 1000);
		lines.push(`  ⏳ [${id}] ${t.agent}: ${summary} (${elapsed}s)${fmtUsageShort(t.usage)}`);
	}
	const status = `⚡ Agents: ${running} running, ${done} done`;
	if (running > 0 || done > 0) u.setWidget("z_subagent_tasks", [status, ...lines]);
	else u.setWidget("z_subagent_tasks", []);
}
// 按 taskId / agent / sessionId 模糊匹配运行中的任务（不传参数 = 全部）
function findRunningTasks(
	opts: { taskId?: string; agent?: string; sessionId?: string },
	force = false,
): { taskId: string; entry: AsyncTaskEntry }[] {
	const q = (opts.taskId || "").toLowerCase();
	const a = (opts.agent || "").toLowerCase();
	const s = (opts.sessionId || "").toLowerCase();
	const out: { taskId: string; entry: AsyncTaskEntry }[] = [];
	const all = new Map(asyncTasks);
	for (const [id, e] of discoverExternalTasks(force)) {
		if (!all.has(id)) all.set(id, e);
	}
	for (const [id, entry] of all) {
		const alive = entry.useRmux ? Boolean(entry.rmuxTarget) : (entry.proc && !entry.proc.killed && entry.proc.exitCode === null);
		if (!alive) continue;
		if (!q && !a && !s) { out.push({ taskId: id, entry }); continue; }
		const mId = q && id.toLowerCase().includes(q);
		const mAgent = a && entry.agent.toLowerCase().includes(a);
		const mSess = s && `${entry.sessionId || ""} ${entry.parentSessionId || ""}`.toLowerCase().includes(s);
		if (mId || mAgent || mSess) out.push({ taskId: id, entry });
	}
	return out;
}

function formatRunningTasks(list: { taskId: string; entry: AsyncTaskEntry }[]): string {
	if (list.length === 0) return "(none)";
	return list.map(({ taskId, entry }) => {
		const sess = entry.sessionId ? ` session=${entry.sessionId}` : "";
		const parent = entry.parentTaskId
			? ` parentTask=${entry.parentTaskId}`
			: entry.parentSessionId ? ` parentSession=${entry.parentSessionId}` : " parent=unknown";
		return `- ${taskId} agent=${entry.agent}${sess}${parent} task="${entry.task.slice(0, 80)}"`;
	}).join("\n");
}

interface TaskRelation {
	sessionId?: string;
	parentSessionId?: string;
	parentTaskId?: string;
	parentSessionPath?: string;
	agent?: string;
}

function discoverTaskRelations(): Map<string, TaskRelation> {
	const relations = new Map<string, TaskRelation>();
	let files: string[] = [];
	try { files = fs.readdirSync(getAgentLogDir()); } catch { return relations; }
	for (const file of files) {
		if (!file.startsWith("task-") || !file.endsWith(".jsonl")) continue;
		const taskId = file.slice(0, -6);
		const relation: TaskRelation = {};
		let raw = "";
		try { raw = readFilePrefix(path.join(getAgentLogDir(), file)); } catch { continue; }
		for (const line of raw.split("\n").slice(0, 80)) {
			if (!line.trim()) continue;
			try {
				const event = JSON.parse(line);
				if (event.type === "session" && !relation.sessionId) relation.sessionId = String(event.id || "") || undefined;
				else if (event.type === "pi_subagent_parent") {
					relation.parentSessionId = String(event.parentId || "") || relation.parentSessionId;
					relation.parentTaskId = String(event.parentTaskId || "") || relation.parentTaskId;
					relation.parentSessionPath = String(event.parentSessionPath || "") || relation.parentSessionPath;
				} else if (event.type === "pi_subagent_task") relation.agent = String(event.agent || "") || undefined;
			} catch { /* partial prefix line */ }
		}
		relations.set(taskId, relation);
	}
	return relations;
}

function managementScopeForCurrentWorker(): Set<string> | null {
	if (!CURRENT_WORKER_TASK_ID) return null;
	const relations = discoverTaskRelations();
	for (const { taskId, entry } of findRunningTasks({}, true)) {
		const current = relations.get(taskId) || {};
		relations.set(taskId, {
			...current,
			sessionId: current.sessionId || entry.sessionId,
			parentSessionId: current.parentSessionId || entry.parentSessionId,
			parentTaskId: current.parentTaskId || entry.parentTaskId,
		});
	}
	return allowedManagementTaskIds(CURRENT_WORKER_TASK_ID, relations);
}

function restrictManagementTargets(
	targets: { taskId: string; entry: AsyncTaskEntry }[],
): { allowed: { taskId: string; entry: AsyncTaskEntry }[]; blocked: string[] } {
	const scope = managementScopeForCurrentWorker();
	if (scope === null) return { allowed: targets, blocked: [] };
	return {
		allowed: targets.filter(({ taskId }) => scope.has(taskId)),
		blocked: targets.filter(({ taskId }) => !scope.has(taskId)).map(({ taskId }) => taskId),
	};
}

function resolveRecursiveStopTargets(opts: {
	taskId?: string;
	agent?: string;
	sessionId?: string;
}): { taskId: string; entry: AsyncTaskEntry }[] {
	const allRunning = findRunningTasks({}, true);
	if (!opts.taskId && !opts.agent && !opts.sessionId) return allRunning;

	const direct = findRunningTasks(opts, true);
	const rootIds = new Set(direct.map(({ taskId }) => taskId));
	const relations = discoverTaskRelations();
	const taskQuery = (opts.taskId || "").toLowerCase();
	const agentQuery = (opts.agent || "").toLowerCase();
	const sessionQuery = (opts.sessionId || "").toLowerCase();
	for (const [taskId, relation] of relations) {
		if (taskQuery && taskId.toLowerCase().includes(taskQuery)) rootIds.add(taskId);
		if (agentQuery && (relation.agent || "").toLowerCase().includes(agentQuery)) rootIds.add(taskId);
		if (sessionQuery && `${relation.sessionId || ""} ${relation.parentSessionId || ""}`.toLowerCase().includes(sessionQuery)) rootIds.add(taskId);
	}
	const selected = collectDescendantTaskIds(rootIds, relations);
	return allRunning.filter(({ taskId }) => selected.has(taskId));
}

// 按会话 id 找**真实**(非 subagent-task-* 镜像)的 session 文件路径。
// pi --session <id> 会把 id 解析到先扫到的同 id 文件——镜像头 id 相同,
// 可能被选中导致 getSessionFile 返回镜像路径(reload 后 desktop 归属断裂)。
function findRealSessionPath(sessionId: string): string | null {
	return findRealSessionPathInRoot(path.join(getAgentDir(), "sessions"), sessionId);
}

// 根据 sessionId 找到真实 session 文件，读取其 cwd（重连暂停/已结束的会话时用）
function readSessionInfo(sessionId: string): { cwd?: string } | null {
	try {
		const sessionsRoot = path.join(getAgentDir(), "sessions");
		for (const dirName of fs.readdirSync(sessionsRoot)) {
			const dir = path.join(sessionsRoot, dirName);
			let files: string[] = [];
			try { files = fs.readdirSync(dir); } catch { continue; }
			const hit = files.find((f) => f.includes(sessionId) && !f.includes("subagent-task"));
			if (!hit) continue;
			const raw = fs.readFileSync(path.join(dir, hit), "utf-8");
			const first = raw.split("\n").find((l) => l.trim());
			if (!first) return {};
			const ev = JSON.parse(first);
			return { cwd: ev.cwd };
		}
	} catch {}
	return null;
}

// 按子串在 agent-logs 目录里找 taskId（重连暂停任务时用）
function findTaskIdBySubstring(q: string): string | null {
	try {
		const dir = getAgentLogDir();
		const hit = fs.readdirSync(dir).find((f) => f.includes(q));
		return hit ? hit.replace(/\.jsonl$/, "") : null;
	} catch { return null; }
}

// ── usage / 成本统计（数据来自 pi 原生 message_end.usage，含 cost；窗口来自有效模型配置）──

export interface TaskUsage {
	input: number; output: number; cacheRead: number; cacheWrite: number;
	reasoning: number; totalTokens: number; cost: number; turns: number;
	contextTokens: number;  // 最新一 turn 的上下文占用（cacheRead + input）
	contextWindow?: number; // 模型上下文窗口（/1000.0k 那个）
}

let _ctxWindowCache: Record<string, number> | null = null;
// 读取原始 models-store 后，再叠加 models.json 的 modelOverrides。
// models-store 是供应商原始元数据；models.json 才是 pi 的有效用户配置。
// 只读 models-store 会把 openai-codex 的 1M override 错显示成 272K。
function getModelContextWindow(model: string): number | undefined {
	if (!model) return undefined;
	try {
		if (!_ctxWindowCache) {
			_ctxWindowCache = {};
			const storePath = path.join(getAgentDir(), "models-store.json");
			const store = JSON.parse(fs.readFileSync(storePath, "utf-8"));
			for (const [provider, config] of Object.entries(store)) {
				for (const m of ((config as any)?.models) || []) {
					if (m?.id && m?.contextWindow) {
						_ctxWindowCache[m.id] = m.contextWindow;
						_ctxWindowCache[`${provider}/${m.id}`] = m.contextWindow;
					}
				}
			}

			// Apply effective user overrides, including provider/model-specific keys.
			const configPath = path.join(getAgentDir(), "models.json");
			const modelsConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
			const providerConfigs = modelsConfig.providers ?? modelsConfig;
			for (const [provider, config] of Object.entries(providerConfigs)) {
				for (const [id, override] of Object.entries((config as any)?.modelOverrides || {})) {
					const window = (override as any)?.contextWindow;
					if (typeof window === "number" && window > 0) {
						_ctxWindowCache[id] = window;
						_ctxWindowCache[`${provider}/${id}`] = window;
					}
				}
			}
		}
		const direct = _ctxWindowCache[model];
		if (direct !== undefined) return direct;
		// 容忍 provider/model 前缀
		const bare = model.split("/").pop()!;
		return _ctxWindowCache[bare];
	} catch { return undefined; }
}

// 增量解析 agent-logs：只读新增字节，聚合 message_end(assistant).usage
function accumulateTaskUsage(taskId: string, entry: AsyncTaskEntry): void {
	const logPath = getAgentLogPath(taskId);
	try {
		const size = fs.statSync(logPath).size;
		const offset = entry.statsOffset || 0;
		if (size <= offset) return;
		const buf = Buffer.alloc(size - offset);
		const fd = fs.openSync(logPath, "r");
		try { fs.readSync(fd, buf, 0, buf.length, offset); } finally { fs.closeSync(fd); }
		entry.statsOffset = size;
		const u = (entry.usage = entry.usage || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: 0, turns: 0, contextTokens: 0 });
		for (const line of buf.toString("utf-8").split("\n")) {
			if (!line.includes("\"message_end\"")) continue;
			let ev: any;
			try { ev = JSON.parse(line); } catch { continue; }
			if (ev.type !== "message_end") continue;
			const m = ev.message || {};
			if (m.role !== "assistant") continue;
			const w = m.usage;
			if (!w) continue;
			u.input += w.input || 0;
			u.output += w.output || 0;
			u.cacheRead += w.cacheRead || 0;
			u.cacheWrite += w.cacheWrite || 0;
			u.reasoning += w.reasoning || 0;
			u.totalTokens += w.totalTokens || 0;
			u.cost += w.cost?.total || 0;
			u.turns++;
			u.contextTokens = (w.cacheRead || 0) + (w.input || 0);
			// Re-resolve on every message: reload/config changes must update existing task rows too.
			const resolvedWindow = getModelContextWindow(m.model);
			if (resolvedWindow !== undefined) u.contextWindow = resolvedWindow;
		}
	} catch {}
}

function fmtCompact(n: number): string {
	if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, "") + "m";
	if (n >= 1_000) return (n / 1_000).toFixed(1).replace(/\.0$/, "") + "k";
	return String(Math.round(n || 0));
}

// 短格式：` 11%/1000.0k`（与主 agent footer 风格一致；无窗口信息时退回 ` ctx=110k`）
function fmtUsageShort(u?: TaskUsage): string {
	if (!u || u.turns === 0) return "";
	return u.contextWindow
		? ` ${((u.contextTokens / u.contextWindow) * 100).toFixed(1)}%/${fmtCompact(u.contextWindow)}`
		: ` ctx=${fmtCompact(u.contextTokens)}`;
}

export default function (pi: ExtensionAPI) {
	// Pre-upgrade callbacks cannot be rewritten. Remember their parent binding
	// before cleanup removes their Map entry; body-only legacy calls are routed
	// conservatively and are never steered into an unrelated /new session.
	const g = globalThis as any;
	const legacyCallbacks: Map<string, AsyncTaskEntry> = g.__pi_subagent_legacy_callbacks__ ||= new Map();
	for (const [id, entry] of asyncTasks) if (!entry.recoveryManaged) legacyCallbacks.set(id, entry);
	// pi.appendEntry 签名是 (customType: string, data?: T)。之前传单个对象当
	// customType,生成畸形条目(customType=对象、data=undefined),TUI 渲染
	// entry_appended 时抛错 → "appendEntry failed"。改传 ("agent", {key,value})
	// 并重试一次;仍失败则把错误细节写 diag,结果本身已在 agent-log 不丢。
	const persistResultEntry = (entry: { key: string; value: unknown }) => {
		try {
			pi.appendEntry("agent", entry);
			return;
		} catch (e: any) {
			diagLog(`appendEntry ERR ${String(e instanceof Error ? e.message : e).slice(0, 200)}`);
		}
		try {
			pi.appendEntry("agent", entry);
		} catch (e: any) {
			diagLog(`appendEntry retry ERR ${String(e instanceof Error ? e.message : e).slice(0, 200)}`);
		}
	};


	const ledgerDir = () => path.join(getAgentDir(), "durable-tasks");
	const notifyDir = () => path.dirname(getWorkerRegistryPath());
	const controllerRegistryPath = () => path.join(ledgerDir(), ".controllers.json");
	const createUpgradeController = (ctx: any) => {
		const reportedRecoveryErrors = new Set<string>();
		const parentId = ctx.sessionManager.getSessionId();
		const rawParentPath = ctx.sessionManager.getSessionFile();
		const parentPath = fs.existsSync(rawParentPath) ? fs.realpathSync(rawParentPath) : rawParentPath;
		const entries = () => ctx.sessionManager.getEntries();
		const queued = new Map<string, number>();
		const acknowledged = (id: string) => entries().some((e: any) => {
			if (e.type === "custom" && e.customType === "agent-delivery" && e.data?.resultId === id) return true;
			if (e.type !== "message" || e.message?.role !== "user") return false;
			const content = e.message.content;
			const text = typeof content === "string" ? content : (content || []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
			return text.startsWith(`[subagent resultId=${id}]`);
		});
		return new RecoveryController({ ledgerDir: ledgerDir(), controllerRegistryPath: controllerRegistryPath(),
			parentSessionId: parentId, parentSessionPath: parentPath,
			probe: async (record: any, options: { signal?: AbortSignal }) => { const rmux = await getRmux(options); return rmux ? probeRmuxTask((...args: string[]) => rmux.cmd(...args), record) : { state: "unknown", reason: "RMUX unavailable" }; },
            cleanup: async (record: any, fence: () => void, guard: any) => {
                const rmux = await getRmux(); if (!rmux) throw new Error("RMUX unavailable for cleanup");
                return cleanupDeadWindowResult((...args: string[]) => rmux.cmd(...args), record, fence, guard, () => guard(() => atomicRecoveryWrite(taskRecordPath(ledgerDir(), record.taskId), record)));
            },
			isAcknowledged: acknowledged,
			skipExistingCallback: (record: any) => { const entry = asyncTasks.get(record.taskId); return Boolean(entry && !entry.recoveryManaged); },
			deliver: async (record: any, fence: () => void, guard: (operation: () => void) => void) => {
				if (currentSessionId !== parentId || currentSessionFile !== parentPath) throw new Error("parent session changed; delivery deferred");
				fence();
				const result = record.result;
				const queuedAt = queued.get(result.resultId);
				if (queuedAt !== undefined && (!ctx.isIdle() || Date.now() - queuedAt < 30000)) return false;
				if (!entries().some((e: any) => e.type === "custom" && e.customType === "agent" && e.data?.value?.resultId === result.resultId))
					guard(() => pi.appendEntry("agent", { key: `agent:${record.agent}:${record.taskId}`, value: { ...result, agent: record.agent, task: record.task } }));
				fence();
				guard(() => pi.sendUserMessage(`[subagent resultId=${result.resultId}] Agent "${record.agent}" (${record.taskId}) ${result.interrupted ? "任务中断" : "已完成"}:\n${(result.output || result.summary).slice(0, 4000)}`, { deliverAs: "steer" }));
				queued.set(result.resultId, Date.now());
				return false; // next tick confirms the actual user message was persisted
			},
			acknowledge: (record: any, fence: () => void, guard: (operation: () => void) => void) => {
				fence();
				guard(() => pi.appendEntry("agent-delivery", { resultId: record.result.resultId, taskId: record.taskId, parentSessionId: parentId }));
			},
			onLive: (record: any) => {
				recoveryManagedTaskIds().add(record.taskId);
				if (record.ownershipToken) workerOwnerships().set(record.taskId, record.ownershipToken);
				const old = asyncTasks.get(record.taskId);
				if (!old) asyncTasks.set(record.taskId, { agent: record.agent, task: record.task, cwd: record.cwd,
					parentSessionId: parentId, sessionId: record.sessionId, parentTaskId: record.parentTaskId,
					startTime: record.startTime || Date.now(), useRmux: true, rmuxTarget: record.rmuxTarget,
					proc: { killed: false, exitCode: null }, recoveryManaged: true });
				else old.recoveryManaged = true;
				const entry = asyncTasks.get(record.taskId)!; accumulateTaskUsage(record.taskId, entry);
				renderSubagentWidget(ctx.ui);
			},
			onCompleted: async (record: any, fence: () => void, guard: (operation: () => void) => void) => {
				fence();
				if (record.ownershipToken) guard(() => unregisterWorkerOwnership(getWorkerRegistryPath(), record.taskId, record.ownershipToken));
                retireTaskMemory(record.taskId);
				renderSubagentWidget(ctx.ui);
			},
			onError: (error: any, record?: any) => {
				const message = String(error?.message || error);
				const fingerprint = `${record?.taskId || "controller"}:${error?.code || message}`;
				if (reportedRecoveryErrors.has(fingerprint)) return;
				reportedRecoveryErrors.add(fingerprint);
				// Background faults must never bypass TUI rendering every poll.
				// Persist diagnostics and one status indication, not console spam
				// or agent messages that provoke more recovery/model activity.
				diagLog(`recovery ${fingerprint}: ${message}`);
				if (currentSessionId === parentId) ctx.ui?.setStatus?.("subagent-recovery", `Recovery paused: ${record?.taskId || "controller"}; /agent:recover to reconcile`);
			},
		});
	};
	pi.registerCommand("agent:recover", { description: "Reconcile durable RMUX tasks for this exact parent session (no worker restart)",
		handler: async (_args, ctx) => {
			if (CURRENT_WORKER_TASK_ID || !upgradeController) { ctx.ui.notify("Recovery is available only in a persistent main session.", "error"); return; }
			try { const report = await upgradeController.recover(); ctx.ui.notify(report.join("\n") || "No pending durable tasks for this parent session.", "info"); }
			catch (e: any) { ctx.ui.notify(`Recovery failed: ${e.message}`, "error"); }
		} });
	pi.registerCommand("agent:prepare-upgrade", { description: "Persist RMUX handoff and receiver ownership, then print canonical restart command; never kill workers",
		handler: async (_args, ctx) => {
			if (CURRENT_WORKER_TASK_ID || !upgradeController) { ctx.ui.notify("Prepare requires a persistent main session.", "error"); return; }
			if (!ctx.isIdle()) { ctx.ui.notify("Prepare refused: main session is busy (sync/chain work must finish first).", "error"); return; }
			const unsafe = [...asyncTasks].filter(([, e]) => e.parentSessionId === currentSessionId && !e.useRmux);
			if (unsafe.length) { ctx.ui.notify(`Prepare refused: live spawn tasks ${unsafe.map(([id]) => id).join(", ")}`, "error"); return; }
			try {
				const rmux = await getRmux(); if (!rmux) throw new Error("RMUX is unavailable");
				const output = await prepareUpgrade({ ledgerDir: ledgerDir(), registryPath: getWorkerRegistryPath(),
					parentSessionId: currentSessionId, parentSessionPath: currentSessionFile, cwd: ctx.cwd,
					logDir: getAgentLogDir(), sessionsRoot: path.join(getAgentDir(), "sessions"), notifyDir: notifyDir(), expectedOwnerPid: process.pid, controllerRegistryPath: controllerRegistryPath(), requiredTaskIds: [...asyncTasks].filter(([, e]) => e.parentSessionId === currentSessionId).map(([id]) => id), authorizeTask: (record: any) => { const entry = asyncTasks.get(record.taskId); return entry && !entry.recoveryManaged ? upgradeController!.retainCallback({ ...record, parentSessionPath: currentSessionFile }) : upgradeController!.claim({ ...record, parentSessionPath: currentSessionFile }); },
					probe: async (record: any) => {
						const query = await rmux.cmd("list-panes", "-a", "-F", "#{session_name}|#{window_name}|#{pane_dead}");
						if (query.returnCode !== 0 || String(query.stdout || "").trim().split("\n").filter(Boolean).some(line => !/^.+\|.+\|[01]$/.test(line))) return { state: "unknown" };
						const hit = parseRmuxTaskPanes(query.stdout, RMUX_SESSION_NAME).find((p: any) => p.taskId === record.taskId);
						if (hit) return { state: hit.dead ? "dead" : "live", rmuxTarget: `${RMUX_SESSION_NAME}:${hit.windowName}.0` };
						try {
							const ps = String(execFileSync("ps", ["-axo", "command="], { timeout: 3000 }));
							return ps.split("\n").some(line => line.trim().startsWith(`pi-subagent-${record.taskId}`)) ? { state: "live" } : { state: "dead" };
						} catch { return { state: "unknown" }; }
					} });
				const keeper = output.records.length ? await startReceiverKeeper({ ledgerDir: ledgerDir(), registryPath: getWorkerRegistryPath() }) : null;
				for (const record of output.records) {
					const entry = asyncTasks.get(record.taskId);
					if (entry && !entry.recoveryManaged) { legacyCallbacks.set(record.taskId, entry); upgradeController.retainCallback(record); continue; }
					upgradeController.track(record); recoveryManagedTaskIds().add(record.taskId); if (entry) entry.recoveryManaged = true;
				}
				publishUpgradeManifest(output, keeper);
				(globalThis as any).__pi_subagent_upgrade_prepared__ = currentSessionId;
				pi.appendEntry("agent-upgrade-handoff", { parentSessionId: currentSessionId, taskIds: output.records.map((r: any) => r.taskId), preparedAt: Date.now(), keeper });
				ctx.ui.notify(`Prepared ${output.records.length} RMUX task(s); workers were NOT restarted. Exit only the parent, then run:\n${output.command}${keeper ? `\nLegacy receiver keeper PID=${keeper.pid}, bound until ${new Date(keeper.expiresAt).toISOString()}` : ""}`, "info");
			} catch (e: any) { ctx.ui.notify(`Prepare refused: ${e.message}. Do not exit until handoff succeeds.`, "error"); }
		} });

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to a subagent with an isolated context window.",
			"",
			"USE SUBAGENT WHEN:",
			"1. Parallel independent tasks — e.g., edit multiple unrelated files simultaneously, each in its own context",
			"2. Deep research — lots of searching/reading without bloating the main conversation",
			"3. Isolated experiments — try things on a separate branch/directory, no side effects on main workspace",
			"4. Decomposition — break a large task into subtasks and run them concurrently",
			"",
			"Modes:",
			'- single: { agent: "scout", task: "..." } — named agent, or omit agent for a generic worker',
			'- parallel: { tasks: [...] } — background by default; async: false explicitly waits (up to 15 tasks; sync uses 4 slots)',
			'- chain: { chain: [...] } — sequential steps, use {previous} for prior output',
			"Safety: one nested generation is allowed by default; machine-wide active workers are capped at 15.",
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const agentScope: AgentScope = params.agentScope ?? "both";
			const dispatchDefaults = dispatchDefaultsFromContext(ctx);
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			// 项目级 agent 默认不弹确认(用户自己仓库的 agent,信任);
			// 需要恢复确认时设 PI_SUBAGENT_CONFIRM_PROJECT=1。
			const confirmProjectAgents =
				(params.confirmProjectAgents ?? false) ||
				process.env.PI_SUBAGENT_CONFIRM_PROJECT === "1";

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const hasAuto = Boolean(!params.agent && params.task && !hasChain && !hasTasks);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle) + Number(hasAuto);

			const makeDetails =
				(mode: "single" | "parallel" | "chain" | "auto") =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					results,
				});

			// ── 检查 async task 状态 ──
			if (params.taskId) {
				const entry = asyncTasks.get(params.taskId);
				if (!entry) return {
					content: [{ type: "text", text: `Task "${params.taskId}" not found or already completed.` }],
					details: makeDetails("single")([]),
				};
				let alive = false;
				let extraLine = "";
				if (entry.useRmux) {
					// RMUX 方式：检查 pane
					try {
						const rmux = await getRmux();
						if (rmux && entry.rmuxTarget) {
							const p = await rmux.cmd("list-panes", "-t", entry.rmuxTarget);
							alive = p.returnCode === 0 && !(p.stdout?.includes("(dead)") ?? false);
							extraLine = `\n  Attach: ${entry.rmuxAttachCmd}`;
						}
					} catch {}
				} else {
					alive = !entry.proc.killed && entry.proc.exitCode === null;
				}
				return {
					content: [{ type: "text", text: (alive
						? `Task "${params.taskId}" (${entry.agent}) is still running (started ${Math.round((Date.now() - entry.startTime) / 1000)}s ago).`
						: `Task "${params.taskId}" (${entry.agent}) has completed.`) + extraLine,
					}],
					details: makeDetails("single")(alive
						? [{ agent: entry.agent, agentSource: "user", task: entry.task, exitCode: -1, messages: [], stderr: "", usage: ZERO_USAGE }]
						: [{ agent: entry.agent, agentSource: "user", task: entry.task, exitCode: 0, messages: [], stderr: "", usage: ZERO_USAGE }]
					),
				};
			}

			if (params.tasks) assertBatchWithinLimit("parallel", params.tasks.length, MAX_PARALLEL_TASKS);
			if (params.chain) assertBatchWithinLimit("chain", params.chain.length, MAX_CHAIN_TASKS);

			if (modeCount !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single")([]),
				};
			}

			// ── single 模式（默认异步后台执行）──
			if (hasSingle) {
				assertSubagentSpawnAllowed();
				const agentName = params.agent!;
				// _worker 是动态构造的通用 worker（runAsyncSingleAgent 内支持），不在预注册列表里，需放行
				if (agentName !== "_worker" && !agents.find((a) => a.name === agentName)) {
					const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
					const hint = projectAgentsHint([agentName], ctx.cwd, agents);
					return { content: [{ type: "text", text: `Unknown agent: "${agentName}". Available: ${available}.${hint}` }], details: makeDetails("single")([]) };
				}
				const taskId = await runAsyncSingleAgent(ctx.cwd, dispatchDefaults, agents, agentName, params.task!, ctx.ui);
				const entry = asyncTasks.get(taskId);
				const rmuxLine = entry?.useRmux && entry?.rmuxAttachCmd
					? `\nAttach: ${entry.rmuxAttachCmd}`
					: "";
				const statusMsg = `⏳ Agent "${agentName}" submitted (${taskId}) — will notify on completion.${rmuxLine}`;
				if (sessionUI) sessionUI.notify(statusMsg, "info");
				return {
					content: [{ type: "text", text: statusMsg }],
					details: makeDetails("single")([{ agent: agentName, agentSource: "user", task: params.task!, exitCode: -1, messages: [], stderr: "", usage: ZERO_USAGE }]),
				};
			}

			// ── auto 模式（不指定 agent，自动用通用 worker）──
			if (hasAuto) {
				assertSubagentSpawnAllowed();
				const taskId = await runAsyncSingleAgent(ctx.cwd, dispatchDefaults, agents, "_worker", params.task!, ctx.ui);
				const entry = asyncTasks.get(taskId);
				const rmuxLine = entry?.useRmux && entry?.rmuxAttachCmd
					? `\nAttach: ${entry.rmuxAttachCmd}`
					: "";
				const statusMsg = `⏳ Task submitted (${taskId}) — will notify on completion.${rmuxLine}`;
				if (sessionUI) sessionUI.notify(statusMsg, "info");
				return {
					content: [{ type: "text", text: statusMsg }],
					details: makeDetails("auto")([{ agent: "_worker", agentSource: "user", task: params.task!, exitCode: -1, messages: [], stderr: "", usage: ZERO_USAGE }]),
				};
			}

			if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents && ctx.hasUI) {
				const requestedAgentNames = new Set<string>();
				if (params.chain) for (const step of params.chain) requestedAgentNames.add(step.agent);
				if (params.tasks) for (const t of params.tasks) requestedAgentNames.add(t.agent);
				if (params.agent) requestedAgentNames.add(params.agent);

				const projectAgentsRequested = Array.from(requestedAgentNames)
					.map((name) => agents.find((a) => a.name === name))
					.filter((a): a is AgentConfig => a?.source === "project");

				if (projectAgentsRequested.length > 0) {
					const names = projectAgentsRequested.map((a) => a.name).join(", ");
					const dir = discovery.projectAgentsDir ?? "(unknown)";
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok)
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
				}
			}

			if (params.chain && params.chain.length > 0) {
				assertSubagentSpawnAllowed();
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const result = await runSingleAgent(
						ctx.cwd,
						dispatchDefaults,
						agents,
						step.agent,
						taskWithContext,
						step.cwd,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
					);
					results.push(result);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = getResultOutput(result);
						return {
							content: [{ type: "text", text: `Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}` }],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					previousOutput = getFinalOutput(result.messages);
				}
				return {
					content: [{ type: "text", text: getFinalOutput(results[results.length - 1].messages) || "(no output)" }],
					details: makeDetails("chain")(results),
				};
			}

			// ── parallel 模式（默认后台；仅显式 async=false 才同步等待）──
			if (params.tasks && params.tasks.length > 0 && shouldRunSubagentsAsync(params.async ?? true)) {
				assertSubagentSpawnAllowed();
				// 先校验所有 agent（与 single 模式一致）：无效 agent 直接报错，
				// 不要假装提交（之前 runAsyncSingleAgent 返回空串时仍报
				// “N task(s) submitted: scout ()”，worker 根本没启动）。
				const unknown = params.tasks
					.map((t) => t.agent)
					.filter((a) => a && a !== "_worker" && !agents.some((x) => x.name === a));
				if (unknown.length > 0) {
					const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
					const hint = projectAgentsHint(unknown, ctx.cwd, agents);
					return {
						content: [{ type: "text", text: `Unknown agent: "${unknown.join('", "')}". Available: ${available}.${hint}` }],
						details: makeDetails("parallel")(params.tasks.map(() => ({ agent: "", agentSource: "user" as const, task: "", exitCode: -1, messages: [], stderr: "", usage: ZERO_USAGE }))),
					};
				}
				const ids: string[] = [];
				const failures: string[] = [];
				for (const t of params.tasks) {
					try {
						const taskId = await runAsyncSingleAgent(ctx.cwd, dispatchDefaults, agents, t.agent, t.task, ctx.ui);
						if (taskId) ids.push(`${t.agent} (${taskId})`);
						else failures.push(`"${t.agent}" (not found)`);
					} catch (error) {
						failures.push(`"${t.agent}" (${String((error as any)?.message || error)})`);
						// A global-cap failure will repeat for every remaining item. Stop
						// attempting admission, but report all task IDs already submitted.
						break;
					}
				}
				const text =
					failures.length === 0
						? `${ids.length} task(s) submitted: ${ids.join(", ")}. You will be notified when done.`
						: `${ids.length} task(s) submitted${ids.length ? ": " + ids.join(", ") : ""}; ${failures.length} failed to start (${failures.join(", ")}).`;
				if (sessionUI) sessionUI.notify(`⏳ 提交了 ${ids.length} 个后台任务`, "info");
				return {
					content: [{ type: "text", text }],
					details: makeDetails("parallel")(params.tasks.map(() => ({ agent: "", agentSource: "user" as const, task: "", exitCode: -1, messages: [], stderr: "", usage: ZERO_USAGE }))),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				assertSubagentSpawnAllowed();

				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(params.tasks.length);

				// Initialize placeholder results
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						agentSource: "unknown",
						task: params.tasks[i].task,
						exitCode: -1, // -1 = still running
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdate) {
						const running = allResults.filter((r) => r.exitCode === -1).length;
						const done = allResults.filter((r) => r.exitCode !== -1).length;
						onUpdate({
							content: [
								{ type: "text", text: `Parallel: ${done}/${allResults.length} done, ${running} running...` },
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (t, index) => {
					let result: SingleResult;
					try {
						result = await runSingleAgent(
							ctx.cwd,
							dispatchDefaults,
							agents,
							t.agent,
							t.task,
							t.cwd,
							undefined,
							signal,
							// Per-task update callback
							(partial) => {
								if (partial.details?.results[0]) {
									allResults[index] = partial.details.results[0];
									emitParallelUpdate();
								}
							},
							makeDetails("parallel"),
						);
					} catch (error) {
						result = {
							agent: t.agent,
							agentSource: "unknown",
							task: t.task,
							exitCode: 1,
							messages: [],
							stderr: String((error as any)?.message || error),
							usage: { ...ZERO_USAGE },
						};
					}
					allResults[index] = result;
					emitParallelUpdate();
					return result;
				});

				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const summaries = results.map((r) => {
					const output = truncateParallelOutput(getResultOutput(r));
					const status = isFailedResult(r)
						? `failed${r.stopReason && r.stopReason !== "end" ? ` (${r.stopReason})` : ""}`
						: "completed";
					return `### [${r.agent}] ${status}\n\n${output}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
				};
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single")([]),
			};
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = args.agentScope ?? "both";
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const isAuto = !args.agent && args.task;
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				(isAuto ? theme.fg("warning", "auto ") : theme.fg("accent", agentName)) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			if ((details.mode === "single" || details.mode === "auto") && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isError && r.stopReason) header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]) => {
				const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
				for (const r of results) {
					total.input += r.usage.input;
					total.output += r.usage.output;
					total.cacheRead += r.usage.cacheRead;
					total.cacheWrite += r.usage.cacheWrite;
					total.cost += r.usage.cost;
					total.turns += r.usage.turns;
				}
				return total;
			};

			if (details.mode === "chain") {
				const successCount = details.results.filter((r) => r.exitCode === 0).length;
				const icon = successCount === details.results.length ? theme.fg("success", "✓") : theme.fg("error", "✗");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage, r.model);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((r) => r.exitCode === -1).length;
				const successCount = details.results.filter((r) => r.exitCode !== -1 && !isFailedResult(r)).length;
				const failCount = details.results.filter((r) => r.exitCode !== -1 && isFailedResult(r)).length;
				const isRunning = running > 0;
				const icon = isRunning
					? theme.fg("warning", "⏳")
					: failCount > 0
						? theme.fg("warning", "◐")
						: theme.fg("success", "✓");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded && !isRunning) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = isFailedResult(r) ? theme.fg("error", "✗") : theme.fg("success", "✓");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const taskUsage = formatUsageStats(r.usage, r.model);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon =
						r.exitCode === -1
							? theme.fg("warning", "⏳")
							: isFailedResult(r)
								? theme.fg("error", "✗")
								: theme.fg("success", "✓");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0)
						text += `\n${theme.fg("muted", r.exitCode === -1 ? "(running...)" : "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	});

	// ── async 模式：后台执行单个 agent ──
	// 优先使用 RMUX pane（持久化 + 可见），fallback 到 spawn
	const runAsyncSingleAgent = async (
		cwd: string,
		dispatchDefaults: DispatchDefaults,
		agents: AgentConfig[],
		agentName: string,
		taskText: string,
		ui?: any,  // ExtensionUIContext from execute ctx
		resumeSessionId?: string,  // 若提供，则用 --session <id> 重连既有会话而非新建
		registryTaskText?: string,  // reload 时保留原始任务文本，避免续作提示中的讨论ID污染 item gate
	): Promise<string> => {
		const dispatchParentSessionId = currentSessionId;
		assertSubagentSpawnAllowed();
		assertNotUpgradePrepared();
		let agent = agents.find((a) => a.name === agentName);
		// _worker: 通用 worker，不依赖预注册 agent
		if (!agent && agentName === "_worker") {
			agent = fallbackWorkerAgent(cwd);
		}
		if (!agent) return "";

		const taskId = generateTaskId();
		// Registry identity must come from the original task on resume, not the
		// continuation prompt (which may mention discussion IDs or other items).
		registerWorker(taskId, cwd, registryTaskText ?? taskText);

		// 构建 pi 参数
		const piArgs: string[] = ["--mode", "json", "-p"];
		if (resumeSessionId) piArgs.push("--session", resumeSessionId);
		const dispatch = resolveDispatchConfig(agent.model, dispatchDefaults);
		if (dispatch.model) piArgs.push("--model", dispatch.model);
		if (dispatch.thinkingLevel) piArgs.push("--thinking", dispatch.thinkingLevel);
		if (agent.tools && agent.tools.length > 0) piArgs.push("--tools", agent.tools.join(","));
		appendInheritedContextExtension(piArgs, dispatch.contextWindow);
		let tmpPromptPath: string | null = null;
		if (!resumeSessionId && agent.systemPrompt.trim()) {
			tmpPromptPath = path.join(os.tmpdir(), `pi-${taskId}.md`);
			fs.writeFileSync(tmpPromptPath, agent.systemPrompt, { encoding: "utf-8", mode: 0o600 });
			piArgs.push("--append-system-prompt", tmpPromptPath);
		}
		// SECURITY/ROBUSTNESS (2026-09-28): keep the task text out of argv (same reason as the
		// fallback spawn path above — `pkill -f` / `pgrep -f` must never match a live worker).
		const tmpTaskPath = path.join(os.tmpdir(), `pi-worker-task-${taskId}.md`);
		fs.writeFileSync(tmpTaskPath, `Task: ${workerTaskText(agentName, taskText)}`, { encoding: "utf-8", mode: 0o600 });
		piArgs.push("--append-system-prompt", tmpTaskPath);
		piArgs.push("Proceed with the task described in the appended instructions.");

		// 输出日志文件（给 /agent-live 看）
		const logPath = path.join(getAgentLogDir(), `${taskId}.jsonl`);
		try {
			fs.mkdirSync(getAgentLogDir(), { recursive: true });
			fs.writeFileSync(logPath, "", { encoding: "utf-8", mode: 0o600 });
		} catch {}
		appendTaskMetadata(logPath, taskId, agentName, taskText, cwd);
		appendTaskLineage(logPath);

		// shell 安全地拼接参数，处理空格和引号
		const shellQuote = (s: string) => s.match(/^[a-zA-Z0-9_./-]+$/) ? s : `'${s.replace(/'/g, "'\\''")}'`;
		const piCommand = [process.execPath, process.argv[1]!, ...piArgs].map(shellQuote).join(" ");

		// ── 尝试 RMUX 方式 ──
		const rmux = await getRmux();
		if (rmux) {
			try {
				const winName = makeRmuxWindowName(agentName, taskId);
				const rmuxTarget = `${RMUX_SESSION_NAME}:${winName}.0`;
				const attachCmd = `rmux attach -t ${RMUX_SESSION_NAME}`;

				// 确保 session 存在
				await rmux.cmd("new-session", "-d", "-s", RMUX_SESSION_NAME, "-n", "base").catch(() => {});

				// 创建新 window 运行 agent；jsonl 落盘前过滤 message_update（防日志膨胀）
				// 同时生成 session 格式镜像（sessions 目录），供 pi --export 导出对话 HTML
				ensureJsonlFilterScript();
				const filterExe = process.execPath;
				const filterScript = getJsonlFilterPath();
				const sessionPath = getSubagentSessionPath(taskId, cwd);
				try { fs.writeFileSync(sessionPath, "", { encoding: "utf-8", mode: 0o600 }); } catch {}
				const childEnv = subagentChildEnv(taskId, dispatch.contextWindow);
				const childExports = shellEnvAssignments(childEnv, shellQuote);
				const r = await rmux.cmd("new-window", "-d", "-t", RMUX_SESSION_NAME, "-n", winName,
					`export ${childExports} && cd ${shellQuote(cwd)} && ${workerPipelineCommand(piCommand, `${shellQuote(filterExe)} ${shellQuote(filterScript)} ${shellQuote(logPath)} ${shellQuote(sessionPath)} ${shellQuote(cwd)} ${shellQuote(currentSessionId)} >> ${shellQuote(logPath)}`)}`);

                if (r.returnCode === 0) {
                    // Capture the identity of the window we just launched.
                    // Never infer a replaced window's identity during cleanup.
                    let launchedWindowId: string | undefined;
                    try {
                        const identity = await rmux.cmd("display-message", "-p", "-t", rmuxTarget, "#{window_id}");
                        const id = String(identity.stdout || "").trim();
                        if (identity.returnCode === 0 && isRmuxWindowId(id)) launchedWindowId = id;
                    } catch { /* Keep worker running; cleanup will fail closed. */ }
					fs.appendFileSync(logPath, JSON.stringify({ type: "pi_subagent_launch", mode: "async-rmux", rmuxTarget }) + "\n");
					// 用 dummy proc 占位（checkRmux 时会替换为真正的进程检查）
					const dummyProc = { killed: false, exitCode: null, kill: () => {} } as any;
					asyncTasks.set(taskId, {
						agent: agentName, task: taskText, proc: dummyProc, startTime: Date.now(),
						useRmux: true, rmuxTarget, rmuxAttachCmd: attachCmd,
						cwd, sessionId: resumeSessionId || undefined,
						parentSessionId: currentSessionId || undefined,
						parentTaskId: process.env.PI_SUBAGENT_TASK_ID || undefined,
					});

					const cleanup = () => {
						unregisterWorker(taskId);
                        retireTaskMemory(taskId);
						if (tmpPromptPath) { try { fs.unlinkSync(tmpPromptPath); } catch {} }
					};

					const updateWidget = () => {
						renderSubagentWidget(ui || sessionUI);
					};

					// 监控完成：轮询 pane 状态（returnCode 为 0 表示窗口/ pane 还活着，非 0 表示已消失=完成）
					const pollInterval = setInterval(async () => {
						if (recoveryManagedTaskIds().has(taskId)) { clearInterval(pollInterval); return; }
						try {
							const panes = await rmux.cmd("list-panes", "-t", rmuxTarget);
							const isDead = panes.returnCode === 0 && (panes.stdout?.includes("(dead)") ?? false);
							if (isDead) {
								clearInterval(pollInterval);
								if (panes.returnCode === 0) {
									try { await cleanupDeadWindow((...args: string[]) => rmux.cmd(...args), { taskId, rmuxTarget }); } catch {}
								}
								handleCompletion();
								return;
							}
							// 增量解析新增日志，聚合 usage/成本（不再全量读文件）
							const self = asyncTasks.get(taskId);
							if (self) accumulateTaskUsage(taskId, self);
							updateWidget();
                        } catch { /* failed query is unknown; keep monitoring */ }
					}, 2000);

                    pollInterval.unref?.();
                    monitors.add(taskId, () => clearInterval(pollInterval));
					const handleCompletion = () => {
							if (recoveryManagedTaskIds().has(taskId)) return;
						// 主 agent 主动 kill（reload/stop）：只清理，不解析结果、不通知主会话
						if (asyncTasks.get(taskId)?.intentionalKill) {
							cleanup();
							updateWidget();
							return;
						}
						// cleanup 前先取 usage（cleanup 会删除 asyncTasks 条目）
						const usage = asyncTasks.get(taskId)?.usage;
						// 从日志读取完整输出并解析 NDJSON
						let rawOutput = "";
						try { rawOutput = fs.readFileSync(logPath, "utf-8"); } catch {}
						const finalText = extractAssistantFinalText(rawOutput);
						const stopReason = extractStopReason(rawOutput);
						const errorMessage = extractErrorMessage(rawOutput);
						const interruptedWithoutTerminal = !hasTerminalAgentEvent(rawOutput) || stopReason === "error" || stopReason === "aborted";

						cleanup();
						updateWidget();
						try {
							const resultKey = `agent:${agentName}:${taskId}`;
							const summary = stopReason === "error"
								? `interrupted (${stopReason}): ${(errorMessage || finalText || "model/provider error, no text output").slice(0, 500)}`
								: interruptedWithoutTerminal
									? `interrupted before agent_end: ${(finalText || "process exited during a tool call").slice(0, 500)}`
									: finalText
										? finalText.slice(0, 500)
										: "(no output)";
							persistResultEntry({
								key: resultKey,
								value: { agent: agentName, task: taskText, exitCode: interruptedWithoutTerminal ? 1 : 0, output: finalText, summary, usage: usage ? { totalTokens: usage.totalTokens, cost: usage.cost, contextTokens: usage.contextTokens, contextWindow: usage.contextWindow } : undefined, timestamp: Date.now() },
							});
						} catch (e) { console.warn("[subagent] appendEntry failed:", e); }
						try {
							const usageLine = usage && usage.turns > 0
								? (usage.contextWindow ? ` [ctx ${((usage.contextTokens / usage.contextWindow) * 100).toFixed(1)}%/${fmtCompact(usage.contextWindow)}]` : ` [ctx ${fmtCompact(usage.contextTokens)}]`)
								: "";
							const body = stopReason === "error"
								? `Agent "${agentName}" (${taskId}) 任务中断${usageLine}：${(errorMessage || "model/provider error").slice(0, 1200)}\n可用 subagent_reload 恢复；恢复时会继承当前主会话模型。`
								: interruptedWithoutTerminal
									? `Agent "${agentName}" (${taskId}) 异常中断${usageLine}：进程在 agent_end/agent_settled 前退出${finalText ? `；最后文本：${finalText.slice(0, 1000)}` : "，可能死于未完成的工具调用"}。会话仍可恢复。`
									: finalText
										? `Agent "${agentName}" 结果${usageLine}:\n${finalText.slice(0, 4000)}`
										: `Agent "${agentName}" (${taskId}) 已完成${usageLine}，但无文本输出。可用 /agent-results 查看。`;
							sendCompletionToCurrentSession(pi, body, dispatchParentSessionId);
						} catch (e) { console.warn("[subagent] completion notify failed:", e); }
					};

					if (upgradeController && currentSessionFile) {
						const entry = asyncTasks.get(taskId)!;
						const reservation = readWorkerOwnershipRegistry(getWorkerRegistryPath()).workers[taskId];
						try {
							upgradeController.track({ taskId, parentSessionId: currentSessionId, parentSessionPath: currentSessionFile,
								agent: agentName, task: taskText, cwd, mode: "async-rmux", rmuxTarget, logPath,
                                rmuxWindowId: launchedWindowId, requireRmuxIdentity: true,
                                lifecyclePolicy: installedLifecyclePolicy(),
								startTime: entry.startTime, ownershipToken: reservation?.ownerToken, itemKeys: reservation?.itemKeys });
							recoveryManagedTaskIds().add(taskId); entry.recoveryManaged = true;
						} catch (e) { console.warn("[subagent] task ledger failed; upgrade prepare required:", e); }
					}
					updateWidget();

					return taskId;
				}
			} catch (e) {
				console.warn("[subagent] RMUX run failed, falling back to spawn:", e);
			}
		}

		// ── fallback: spawn 方式 ──
		fs.appendFileSync(logPath, JSON.stringify({ type: "pi_subagent_launch", mode: "async-spawn" }) + "\n");
		const proc = spawn(process.execPath, [process.argv[1]!, ...piArgs], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...subagentChildEnv(taskId, dispatch.contextWindow) },
		});
		const fbSessionPath = getSubagentSessionPath(taskId, cwd);
		try { fs.writeFileSync(fbSessionPath, "", { encoding: "utf-8", mode: 0o600 }); } catch {}

		asyncTasks.set(taskId, {
			agent: agentName, task: taskText, proc, startTime: Date.now(),
			useRmux: false,
			cwd, sessionId: resumeSessionId || undefined,
			parentSessionId: currentSessionId || undefined,
			parentTaskId: process.env.PI_SUBAGENT_TASK_ID || undefined,
		});

		let rawStdout = "";
		let stderr = "";
		let pendingLine = "";
		proc.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });

		const cleanupFallback = () => {
			unregisterWorker(taskId);
            retireTaskMemory(taskId);
			if (tmpPromptPath) { try { fs.unlinkSync(tmpPromptPath); } catch {} }
		};

		// jsonl 落盘前过滤 message_update（防日志膨胀）；处理跨 chunk 的行边界
		const appendFilteredLog = (chunk: string) => {
			pendingLine += chunk;
			let nl: number;
			while ((nl = pendingLine.indexOf("\n")) >= 0) {
				const line = pendingLine.slice(0, nl);
				pendingLine = pendingLine.slice(nl + 1);
				const kept = filterJsonlLine(line, fbSessionPath, cwd);
				if (kept !== null) { try { fs.appendFileSync(logPath, kept + "\n"); } catch {} }
			}
		};

		proc.stdout.on("data", (d: Buffer) => {
			rawStdout += d.toString();
			appendFilteredLog(d.toString());
		});

		proc.on("close", () => {
			if (pendingLine.trim()) {
				const kept = filterJsonlLine(pendingLine, fbSessionPath, cwd);
				if (kept !== null) { try { fs.appendFileSync(logPath, kept + "\n"); } catch {} }
			}
			pendingLine = "";
		});

		const updateWidget = () => {
			renderSubagentWidget(ui || sessionUI);
		};

		proc.on("close", (code: number | null) => {
			// 主 agent 主动 kill（reload/stop）：只清理，不解析结果、不通知主会话
			if (asyncTasks.get(taskId)?.intentionalKill) {
				cleanupFallback();
				updateWidget();
				return;
			}
			// cleanup 前先取 usage（cleanup 会删除 asyncTasks 条目）
			const usage = asyncTasks.get(taskId)?.usage;
			const finalText = extractAssistantFinalText(rawStdout);
			const stopReason = extractStopReason(rawStdout);
			const errorMessage = extractErrorMessage(rawStdout);
			const interruptedWithoutTerminal = !hasTerminalAgentEvent(rawStdout) || stopReason === "error" || stopReason === "aborted";
			cleanupFallback();
			updateWidget();
			try {
				const resultKey = `agent:${agentName}:${taskId}`;
				const summary = stopReason === "error"
					? `interrupted (${stopReason}): ${(errorMessage || finalText || "model/provider error, no text output").slice(0, 500)}`
					: interruptedWithoutTerminal
						? `interrupted before agent_end: ${(finalText || stderr || "process exited during a tool call").slice(0, 500)}`
						: code === 0
							? (finalText || "(no output)").slice(0, 500)
							: `failed (exit: ${code}): ${stderr.slice(0, 200)}`;
				persistResultEntry({
					key: resultKey,
					value: { agent: agentName, task: taskText, exitCode: interruptedWithoutTerminal && code === 0 ? 1 : code, output: finalText || stderr, summary, usage: usage ? { totalTokens: usage.totalTokens, cost: usage.cost, contextTokens: usage.contextTokens, contextWindow: usage.contextWindow } : undefined, timestamp: Date.now() },
				});
			} catch (e) { console.warn("[subagent] appendEntry failed:", e); }
			if (code === 0) {
				try {
					const usageLine = usage && usage.turns > 0
						? (usage.contextWindow ? ` [ctx ${((usage.contextTokens / usage.contextWindow) * 100).toFixed(1)}%/${fmtCompact(usage.contextWindow)}]` : ` [ctx ${fmtCompact(usage.contextTokens)}]`)
						: "";
					const body = stopReason === "error"
						? `Agent "${agentName}" (${taskId}) 任务中断${usageLine}：${(errorMessage || "model/provider error").slice(0, 1200)}\n可用 subagent_reload 恢复；恢复时会继承当前主会话模型。`
						: interruptedWithoutTerminal
							? `Agent "${agentName}" (${taskId}) 异常中断${usageLine}：进程在 agent_end/agent_settled 前退出${finalText ? `；最后文本：${finalText.slice(0, 1000)}` : "，可能死于未完成的工具调用"}。会话仍可恢复。`
							: finalText
								? `Agent "${agentName}" 结果${usageLine}:\n${finalText.slice(0, 4000)}`
								: `Agent "${agentName}" (${taskId}) 已完成${usageLine}，但无文本输出。可用 /agent-results 查看。`;
					sendCompletionToCurrentSession(pi, body, dispatchParentSessionId);
				} catch (e) { console.warn("[subagent] completion notify failed:", e); }
			}
		});

		proc.on("error", () => { cleanupFallback(); updateWidget(); });

		const interval = setInterval(() => {
			if (!asyncTasks.has(taskId)) { clearInterval(interval); return; }
			const self = asyncTasks.get(taskId);
			if (self) accumulateTaskUsage(taskId, self);
			updateWidget();
		}, 2000);

		updateWidget();

		// 不要按固定时长清理：长任务可能正常运行数小时，提前删除会使
		// registry 失效并把后续定向通知投递到主 session。仅在进程已结束但
		// close 事件异常丢失时兜底清理，活跃进程永不被这个 timer 删除。
		const orphanCleanup = setTimeout(() => {
			if (!asyncTasks.has(taskId)) return;
			if (proc.exitCode !== null || proc.killed) cleanupFallback();
			else console.warn(`[subagent] task ${taskId} still active after 60s; retaining it`);
		}, 60000);
        interval.unref?.();
        (orphanCleanup as any).unref?.();
        monitors.add(taskId, () => {
            clearInterval(interval); clearTimeout(orphanCleanup);
            // Detach only: do not terminate a live fallback worker on shutdown.
            proc.unref(); (proc.stdout as any)?.unref?.(); (proc.stderr as any)?.unref?.();
        });

		return taskId;
	};

	// 重连一个运行中的任务：kill 后用 --session 恢复上下文，重新加载工具/扩展/MCP
	const reloadTask = async (
		taskId: string,
		prompt: string,
		ui: any,
		dispatchDefaults: DispatchDefaults,
	): Promise<string> => {
		const entry = asyncTasks.get(taskId) || discoverExternalTasks().get(taskId);
		if (!entry) return `- ${taskId}: task not found`;
		// resume 的必须是任务**自己**的会话:agent-log 里第一个 session 事件
		// 才是子代理 pi 的会话。entry.sessionId 是 spawn 时的
		// `resumeSessionId || currentSessionId` —— 新任务它就是父会话,
		// 拿它去 resume 会让子代理 append 到父会话的 jsonl(双写损坏,
		// 实测:reload blog-writer 把父会话 019fe98d 重启了)。
		const sessionId = getTaskSessionId(taskId);
		if (!sessionId) return `- ${taskId} (${entry.agent}): task session not in agent-logs yet, retry later`;
		if (!(await killTask(taskId))) return `- ${taskId} (${entry.agent}): kill failed, session not resumed to avoid double-running`;
		// killTask already retires recovery-managed state symmetrically.
		// resume 用**真实会话文件路径**而非 id:pi --session <id> 会把 id 解析到
		// subagent-task-* 镜像(头 id 相同),导致 getSessionFile 返回镜像、
		// 注册表/@pi_session 指向镜像 —— desktop 去重后真实会话拿不到
		// rmux 归属,显示成 interrupted(实测 msqynf* → msqyudp* 的 reload)。
		const realSessionPath = findRealSessionPath(sessionId);
		const resumeTarget = realSessionPath || sessionId;
		// 重新发现原 agent 配置（可能已更新），找不到则退回 _worker（恢复全部工具）
		const cwd = entry.cwd || process.cwd();
		const agents = discoverAgents(cwd, "both").agents;
		const agentName = agents.some((x) => x.name === entry.agent) ? entry.agent : "_worker";
		const newTaskId = await runAsyncSingleAgent(
			cwd, dispatchDefaults, agents, agentName, prompt, ui, resumeTarget, entry.task
		);
		return newTaskId
			? `- ${taskId} (${entry.agent}) killed → resumed session ${sessionId.slice(0, 8)}… as ${newTaskId}`
			: `- ${taskId} (${entry.agent}): resume failed`;
	};

	// 直接重连一个已暂停/已结束的 session（无需 kill，因为没在跑）
	const resumeSession = async (
		sessionId: string,
		prompt: string,
		ui: any,
		dispatchDefaults: DispatchDefaults,
		preferredCwd?: string,
		preferredAgent?: string,
	): Promise<string> => {
		const sourceTaskId = findTaskIdBySessionId(sessionId);
		const metadata = sourceTaskId ? getTaskMetadata(sourceTaskId) : null;
		const info = readSessionInfo(sessionId);
		const cwd = preferredCwd || metadata?.cwd || info?.cwd || process.cwd();
		const agents = discoverAgents(cwd, "both").agents;
		const requestedAgent = preferredAgent || metadata?.agent || "_worker";
		const agentName = agents.some((agent) => agent.name === requestedAgent)
			? requestedAgent
			: "_worker";
		// A bare id is ambiguous because task mirrors carry the same child
		// session id. Resume the verified canonical non-mirror file instead.
		const resumeTarget = resolveResumeTarget(path.join(getAgentDir(), "sessions"), sessionId);
		return runAsyncSingleAgent(
			cwd,
			dispatchDefaults,
			agents,
			agentName,
			prompt,
			ui,
			resumeTarget,
			metadata?.task,
		);
	};

	// ── /agent-results 命令：查看最近完成的 agent 结果 ──
	pi.registerCommand("agent-results", {
		description: "Show recent subagent task results",
		handler: async (_args, ctx) => {
			const branch = ctx.sessionManager.getBranch();
			let count = 0;
			let output = "Recent agent results:\n";
			for (let i = branch.length - 1; i >= 0 && count < 5; i--) {
				const entry = branch[i];
				if (entry.type === "custom" && entry.customType === "agent" && (entry.data as any)?.key?.startsWith("agent:")) {
					const v = (entry.data as any).value;
					output += `\n/${v.agent} (${v.exitCode === 0 ? "✓" : "✗"}): ${v.summary}`;
					count++;
				}
			}
			ctx.ui.notify(output || "No results yet.", "info");
		},
	});

	// ── 打开 agent 选择/实时视图（由 /agent-live 和 Ctrl+A 调用）──
	const openAgentView = async (ctx: any) => {
		if (ctx.mode !== "tui") {
			ctx.ui.notify("Agent view requires TUI mode", "error");
			return;
		}
		await ctx.ui.custom((_tui, theme, _keybindings, done) => {
		class AgentView implements Focusable {
			focused = false;
			private selectedIdx = 0;
			private refreshTimer: any = null;
			private statusText = new Text("", 0, 0);
			private listText = new Text("", 0, 0);
			private outputText = new Text("", 0, 0);
			private footerText = new Text(theme.fg("dim", "↑↓ select  Enter view  Esc close"), 0, 0);
			private container = new Container();

			constructor() {
				this.container.addChild(this.statusText);
				this.container.addChild(new Spacer(1));
				this.container.addChild(this.listText);
				this.container.addChild(new Spacer(1));
				this.container.addChild(this.outputText);
				this.container.addChild(new Spacer(1));
				this.container.addChild(this.footerText);
				this.refresh();
				this.refreshTimer = setInterval(() => this.refresh(), 2000);
                const monitorKey = `view:${crypto.randomUUID()}`;
                monitors.add(monitorKey, () => clearInterval(this.refreshTimer));
                this.container.dispose = () => monitors.retire(monitorKey);
			}

			private runningTasks() {
				const all = new Map(asyncTasks);
				for (const [id, e] of discoverExternalTasks()) {
					if (!all.has(id)) all.set(id, e);
				}
				return Array.from(all.entries()).filter(([_, t]) => !t.proc.killed && t.proc.exitCode === null);
			}

			private refresh() {
				const running = this.runningTasks();
				const now = Date.now();
				if (this.selectedIdx >= running.length) this.selectedIdx = running.length - 1;
				if (this.selectedIdx < 0) this.selectedIdx = 0;

				this.statusText.text = theme.fg("accent", `Subagents: ${running.length} running`);

				if (running.length === 0) {
					this.listText.text = theme.fg("dim", "(no running agents)");
					this.outputText.text = "";
					if (this.focused) (_tui as any)?.requestRender?.();
					return;
				}

				// agent 列表，选中项用 > 标记
				const listLines = running.map(([id, t], i) => {
					const elapsed = Math.round((now - t.startTime) / 1000);
					const prefix = i === this.selectedIdx ? theme.fg("success", ">") : " ";
					const name = i === this.selectedIdx ? theme.bold(t.agent) : t.agent;
					const rmuxTag = t.useRmux ? theme.fg("dim", " [rmux]") : "";
					return `  ${prefix} ${name}${rmuxTag}  [${id}]  ${t.task.slice(0, 60)} (${elapsed}s)${fmtUsageShort(t.usage)}`;
				}).join("\n");
				this.listText.text = listLines;

				// 选中项的实时输出
				const [selId, selTask] = running[this.selectedIdx];
				const logPath = path.join(getAgentLogDir(), `${selId}.jsonl`);
				let raw = "";
				try { raw = fs.readFileSync(logPath, "utf-8"); } catch {}
				let output = "";
				for (const line of raw.split("\n")) {
					if (!line.trim()) continue;
					try {
						const ev = JSON.parse(line);
						if (ev.type === "message_update" && ev.assistantMessageEvent?.type === "text_delta") {
							output += ev.assistantMessageEvent.delta;
						}
					} catch {}
				}
				this.outputText.text = output ? `├─ ${selTask.agent} output:\n${output.slice(0, 500)}` : "";
				if (selTask.useRmux && selTask.rmuxAttachCmd && !output) {
					this.outputText.text = theme.fg("dim", `Attach: ${selTask.rmuxAttachCmd}`);
				}

				if (this.focused) (_tui as any)?.requestRender?.();
			}

			handleInput(data: string): void {
				const running = this.runningTasks();
				if (matchesKey(data, "escape") || matchesKey(data, "q")) {
					clearInterval(this.refreshTimer);
					done(undefined);
					return;
				}
				if (matchesKey(data, "up") && this.selectedIdx > 0) {
					this.selectedIdx--;
					this.refresh();
					return;
				}
				if (matchesKey(data, "down") && this.selectedIdx < running.length - 1) {
					this.selectedIdx++;
					this.refresh();
					return;
				}
				if (matchesKey(data, "return") && running.length > 0) {
					clearInterval(this.refreshTimer);
					done({ taskId: running[this.selectedIdx][0] });
					return;
				}
			}

			get height(): number { return 0; }
			render(w: number): string[] { return this.container.render(w); }
		}

		return new AgentView();
		}, { overlay: false });
	};

	// ── /agent-live 命令 ──
	pi.registerCommand("agent-live", {
		description: "View running subagents (↑↓ select, Enter view, Esc close)",
		handler: async (_args, ctx) => { await openAgentView(ctx); },
	});

	// ── Alt+A 快捷键 ──
	pi.registerShortcut("alt+a", {
		description: "Open subagent live view",
		handler: async (ctx) => { await openAgentView(ctx); },
	});

	// ── subagent 管理工具：让主 agent（LLM）可以直接 kill / 重连运行中的子 agent ──

	// 列出运行中的 subagent（taskId / agent / sessionId ），供主 agent 匹配
	pi.registerTool({
		name: "subagent_list",
		label: "Subagent List",
		description: "List running subagents belonging to the current main session and its task tree by default. Use scope=machine explicitly for machine-wide inspection from a main session. Worker callers see only descendants they are allowed to manage and cannot request machine scope. The current worker is never returned as its own subagent.",
		parameters: Type.Object({
			scope: Type.Optional(StringEnum(["session", "machine"], { description: "Visibility scope. Default: session (this main session's task tree). machine is explicit main-only inspection.", default: "session" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const identity = activeSessionIdentity(ctx);
			await reconcileLocallyHeldGhosts(identity.sessionId, identity.sessionPath);
			const discovered = findRunningTasks({}, true);
			const scope = params.scope ?? "session";
			const sessionId = ctx.sessionManager?.getSessionId?.() || "";
			const all = selectListedTasks(discovered, discoverTaskRelations(), { sessionId, workerTaskId: CURRENT_WORKER_TASK_ID, scope });
			const lines = all.map(({ taskId, entry }) => {
				const actualSessionId = getTaskSessionId(taskId);
				if (actualSessionId) entry.sessionId = actualSessionId;
				if (!entry.usage || !entry.usage.turns) accumulateTaskUsage(taskId, entry);
				const sess = entry.sessionId ? ` session=${entry.sessionId}` : "";
				const parent = entry.parentTaskId
					? ` parentTask=${entry.parentTaskId}`
					: entry.parentSessionId ? ` parentSession=${entry.parentSessionId}` : " parent=unknown";
				return `- ${taskId} agent=${entry.agent}${sess}${parent} rmux=${entry.useRmux ? "yes" : "no"}${fmtUsageShort(entry.usage)} task="${entry.task.slice(0, 100)}"`;
			});
			return {
				content: [{ type: "text", text: all.length
					? lines.join("\n")
					: CURRENT_WORKER_TASK_ID
						? `No running descendant subagents. Current worker ${CURRENT_WORKER_TASK_ID} cannot stop/reload itself.`
						: scope === "machine" ? "No running subagents on this machine." : "No running subagents belonging to the current session." }],
				details: { scope, sessionId, taskIds: all.map(({ taskId }) => taskId) },
			};
		},
	});

	pi.registerTool({
		name: "subagent_gc",
		label: "Subagent GC",
		description: "Find or remove completed rmux panes retained by durable subagents. Only pane_dead=1 windows are eligible; live workers are never touched.",
		parameters: Type.Object({
			dryRun: Type.Optional(Type.Boolean({ description: "Only count dead-window/parked cleanup candidates without changing them. Default: false.", default: false })),
		}),
		async execute(_toolCallId, params) {
			const result = await cleanupDeadRmuxWindows(params.dryRun ?? false);
			return { content: [{ type: "text", text: params.dryRun
				? `${result.found} dead-window/parked cleanup candidate(s) found; nothing changed.`
				: `${result.removed}/${result.found} dead-window/parked cleanup candidate(s) cleaned; live workers untouched.` }] };
		},
	});

	pi.registerCommand("agent:gc", {
		description: "Remove completed/dead durable subagent rmux panes without touching live workers",
		handler: async (_args, ctx) => {
			const result = await cleanupDeadRmuxWindows(false);
			ctx.ui.notify(`${result.removed}/${result.found} dead-window/parked cleanup candidate(s) cleaned; live workers untouched.`, "info");
		},
	});

	// kill + 重连运行中的 subagent（不丢上下文，重载工具/扩展/MCP）
	pi.registerTool({
		name: "subagent_reload",
		label: "Subagent Reload",
		description: [
			"Kill and reconnect a running subagent WITHOUT losing its context — or resume a paused/previous session directly.",
			"For a RUNNING subagent: it is killed, then resumed from its saved pi session (--session), so it keeps all memory/task state while picking up freshly loaded tools/extensions/MCP after restart.",
			"For a PAUSED/finished session (not running): just resume it directly (no kill needed).",
			"Use this after updating tools (MCP server, extensions, skills) so subagents get the new toolset, or to resume an interrupted subagent.",
			"",
			"Identify by ANY of:",
			"- taskId: task id or substring, e.g. 'task-abc123'",
			"- agent: agent name, e.g. 'scout'",
			"- sessionId: pi session id, e.g. '019f...'",
			"- If none given, ALL running subagents are reloaded.",
			"Run subagent_list first if unsure which subagent matches. Worker callers may reload descendants only; self/ancestor/sibling and selector-free reload are refused.",
		].join(" "),
		parameters: Type.Object({
			taskId: Type.Optional(Type.String({ description: "Task id or substring of a running subagent" })),
			agent: Type.Optional(Type.String({ description: "Agent name of the running subagent(s)" })),
			sessionId: Type.Optional(Type.String({ description: "Pi session id of the running subagent" })),
			prompt: Type.Optional(Type.String({ description: "Instructions after reconnect. Default: continue the previous task" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const dispatchDefaults = dispatchDefaultsFromContext(ctx);
			const defaultPrompt = "你被主 agent 重新连接了（工具/环境可能已更新）。请先简要总结当前进度，然后继续完成你之前的任务。";
			const prompt = (params.prompt || "").trim() || defaultPrompt;
			const hasSelector = Boolean(params.taskId || params.agent || params.sessionId);
			if (CURRENT_WORKER_TASK_ID && !hasSelector) {
				return { content: [{ type: "text", text: `REFUSED: worker ${CURRENT_WORKER_TASK_ID} cannot perform selector-free reload.` }] };
			}
			const requested = findRunningTasks({ taskId: params.taskId, agent: params.agent, sessionId: params.sessionId });
			const restricted = restrictManagementTargets(requested);
			if (CURRENT_WORKER_TASK_ID && restricted.blocked.length) {
				return { content: [{ type: "text", text: `REFUSED: worker ${CURRENT_WORKER_TASK_ID} may reload descendants only; blocked targets: ${restricted.blocked.join(", ")}.` }] };
			}
			const running = restricted.allowed;
			if (running.length === 0) {
				// Worker callers cannot resume arbitrary finished sessions: lineage may be
				// ambiguous and self-resume would terminate the caller mid-tool.
				if (CURRENT_WORKER_TASK_ID) {
					return { content: [{ type: "text", text: `No running descendant subagent matched. Current worker ${CURRENT_WORKER_TASK_ID} cannot reload itself, ancestors, siblings, or arbitrary finished sessions.` }] };
				}
				// 没有运行中的匹配：main session 尝试直接重连暂停/已结束的 session（不 kill）
				const sid = (params.sessionId || "").trim();
				const q = (params.taskId || "").trim();
				if (sid) {
					const newTaskId = await resumeSession(sid, prompt, ctx.ui, dispatchDefaults);
					return { content: [{ type: "text", text: newTaskId ? `Session ${sid.slice(0, 8)}… resumed as ${newTaskId}` : `Session ${sid} resume failed (not found?)` }] };
				}
				if (q) {
					const taskId = findTaskIdBySubstring(q);
					const sessionId = taskId ? getTaskSessionId(taskId) : null;
					if (sessionId) {
						const metadata = taskId ? getTaskMetadata(taskId) : null;
						const newTaskId = await resumeSession(
							sessionId, prompt, ctx.ui, dispatchDefaults, metadata?.cwd, metadata?.agent
						);
						return { content: [{ type: "text", text: newTaskId ? `Task "${taskId}" (session ${sessionId.slice(0, 8)}…) resumed as ${newTaskId}` : "Resume failed" }] };
					}
				}
				const all = findRunningTasks({});
				return {
					content: [{ type: "text", text: `No running subagent matched and nothing to resume. Running subagents:\n${formatRunningTasks(all)}` }],
				};
			}
			const results: string[] = [];
			for (const { taskId } of running) {
				results.push(await reloadTask(taskId, prompt, ctx.ui, dispatchDefaults));
			}
			return { content: [{ type: "text", text: results.join("\n") }] };
		},
	});

	// 只 kill 不重连（停掉跑偏/卡住的子 agent）
	pi.registerTool({
		name: "subagent_stop",
		label: "Subagent Stop",
		description: "Kill running subagents without resuming them. Main sessions may select any task or use selector-free machine-wide emergency stop. Worker callers may stop descendants only; self/ancestor/sibling and selector-free stop are refused. Session files are preserved.",
		parameters: Type.Object({
			taskId: Type.Optional(Type.String({ description: "Task id or substring" })),
			agent: Type.Optional(Type.String({ description: "Agent name" })),
			sessionId: Type.Optional(Type.String({ description: "Pi session id" })),
			recursive: Type.Optional(Type.Boolean({ description: "Also stop descendant tasks. Default: true.", default: true })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const hasSelector = Boolean(params.taskId || params.agent || params.sessionId);
			if (CURRENT_WORKER_TASK_ID && !hasSelector) {
				return { content: [{ type: "text", text: `REFUSED: worker ${CURRENT_WORKER_TASK_ID} cannot perform selector-free machine-wide stop.` }] };
			}
			const selector = { taskId: params.taskId, agent: params.agent, sessionId: params.sessionId };
			const requested = !hasSelector
				? findRunningTasks({}, true)
				: params.recursive === false
					? findRunningTasks(selector, true)
					: resolveRecursiveStopTargets(selector);
			const restricted = restrictManagementTargets(requested);
			if (CURRENT_WORKER_TASK_ID && restricted.blocked.length) {
				return { content: [{ type: "text", text: `REFUSED: worker ${CURRENT_WORKER_TASK_ID} may stop descendants only; blocked targets: ${restricted.blocked.join(", ")}.` }] };
			}
			const running = restricted.allowed;
			if (!hasSelector) {
				return { content: [{ type: "text", text: await emergencyStopAll(running) }] };
			}
			if (running.length === 0) {
				const all = findRunningTasks({}, true);
				const scope = managementScopeForCurrentWorker();
				const visible = scope === null ? all : all.filter(({ taskId }) => scope.has(taskId));
				return {
					content: [{ type: "text", text: CURRENT_WORKER_TASK_ID
						? `No running descendant subagent matched. Current worker ${CURRENT_WORKER_TASK_ID} cannot stop itself. Manageable descendants:\n${formatRunningTasks(visible)}`
						: `No running subagent matched. Running subagents:\n${formatRunningTasks(visible)}` }],
				};
			}
			const results = await mapWithConcurrencyLimit(running, MAX_CONCURRENCY, async ({ taskId, entry }) => {
				const ok = await killTask(taskId, entry);
				return `${ok ? "✓" : "✗"} ${taskId} (${entry.agent}) ${ok ? "killed" : "kill failed"}`;
			});
			void ctx;
			const shown = results.slice(0, 50);
			if (results.length > shown.length) shown.push(`… ${results.length - shown.length} additional result(s) omitted`);
			return { content: [{ type: "text", text: shown.join("\n") }] };
		},
	});

	pi.registerCommand("agent:stop-all", {
		description: "Emergency stop every running durable subagent immediately (main sessions only)",
		handler: async (_args, ctx) => {
			if (CURRENT_WORKER_TASK_ID) {
				ctx.ui.notify(`REFUSED: worker ${CURRENT_WORKER_TASK_ID} cannot issue machine-wide stop.`, "error");
				return;
			}
			const running = findRunningTasks({}, true);
			const message = await emergencyStopAll(running);
			ctx.ui.notify(message, "warning");
		},
	});

	// ── /agent:resume <session-id> [继续指令] 命令：重连既有 subagent 会话（显示在 widget）──
	pi.registerCommand("agent:resume", {
		description: "Resume a previous subagent session (shows in widget). Usage: /agent:resume <session-id> [continue instructions]",
		handler: async (args, ctx) => {
			const trimmed = (args || "").trim();
			const parts = trimmed.split(/\s+/);
			const sessionId = parts[0] || "";
			const continueTask = parts.slice(1).join(" ") || "继续你之前的任务";
			if (!sessionId) {
				ctx.ui.notify("Usage: /agent:resume <session-id> [continue instructions]", "error");
				return;
			}
			const taskId = await resumeSession(
				sessionId,
				continueTask,
				ctx.ui,
				dispatchDefaultsFromContext(ctx),
				ctx.cwd,
			);
			if (!taskId) {
				ctx.ui.notify(`Failed to resume session ${sessionId}`, "error");
				return;
			}
			const entry = asyncTasks.get(taskId);
			const rmuxLine = entry?.useRmux && entry?.rmuxAttachCmd
				? `\nAttach: ${entry.rmuxAttachCmd}`
				: "";
			ctx.ui.notify(`⏳ Resumed session ${sessionId} (${taskId}) — will notify on completion.${rmuxLine}`, "info");
		},
	});

	// ── /agents 命令 ──
	pi.registerCommand("agents", {
		description: "List available subagents",
		handler: async (args, ctx) => {
			const scope: AgentScope = args === "all" ? "both" : "both";
			const discovery = discoverAgents(ctx.cwd, scope);
			const lines = discovery.agents.map((a) =>
				`  /agent:${a.name}  ${a.description}${a.source === "project" ? " (project)" : ""}`
			);
			ctx.ui.notify(`${discovery.agents.length} agent(s) available:\n` + lines.join("\n"), "info");
		},
	});

	// ── /agent:<name> 命令 ──
	const userDir = path.join(getAgentDir(), "agents");
	if (fs.existsSync(userDir)) {
		try {
			for (const entry of fs.readdirSync(userDir, { withFileTypes: true })) {
				if (!entry.name.endsWith(".md") || (!entry.isFile() && !entry.isSymbolicLink())) continue;
				const { frontmatter, body } = parseFrontmatter<Record<string, string>>(fs.readFileSync(path.join(userDir, entry.name), "utf-8"));
				if (!frontmatter.name || !frontmatter.description) continue;
				const agentName = frontmatter.name;
				pi.registerCommand(`agent:${agentName}`, {
					description: frontmatter.description,
					handler: async (args, cmdCtx) => {
						await cmdCtx.ui.sendUserMessage(`用 ${agentName} ${args.trim() || "请执行任务"}`, { deliverAs: "steer" });
					},
				});
			}
		} catch { /* ignore */ }
	}

	// ── session_start: footer + UI 引用 + 周期刷新子代理 widget ──
	// /reload keeps the same SDK session and Pi PID: retain its runtime slot
	// across extension teardown. Quit/session replacement must discard it.
    pi.on("session_shutdown", async (event) => {
        // Close controller and cancel owned clients BEFORE awaiting any cleanup.
        // Otherwise it could publish results into a disposed context while a
        // window-option query is stalled.
        try { upgradeController?.close(); }
        catch (error) { diagLog(`controller close ERR ${String(error)}`); }
        finally { upgradeController = null; }
        commandScope.close(); rmuxClient = null;
        if (event?.reason === "reload") return; // transfer global legacy monitors
        for (const error of monitors.close()) diagLog(`monitor close ERR ${String(error)}`);
        const g = globalThis as any;
        clearInterval(g.__pi_subagent_worker_heartbeat_timer__); g.__pi_subagent_worker_heartbeat_timer__ = null;
        clearInterval(g.__pi_subagent_widget_timer__); g.__pi_subagent_widget_timer__ = null;
        g.__pi_subagent_widget_tick__ = null; g.__pi_subagent_ui__ = null; sessionUI = null;
        try { fs.unlinkSync(path.join(getAgentDir(), "runtime", `${process.pid}.jsonl`)); }
        catch (error: any) { if (error.code !== "ENOENT") diagLog(`runtime unregister ERR ${String(error)}`); }
        const cleanupScope = new RmuxCommandScope({ timeoutMs: 3000 });
        try { await clearOwnWindowBinding(cleanupScope); }
        catch (error) { diagLog(`window binding clear ERR ${String(error)}`); }
        finally {
            cleanupScope.close();
            if (CURRENT_WORKER_TASK_ID && event?.reason === "quit") {
                g[GLOBAL_WORKER_EXIT_GUARD_KEY]?.cancel?.();
                const guard = createWorkerExitGuard({
                    taskId: CURRENT_WORKER_TASK_ID,
                    graceMs: parseWorkerExitGraceMs(),
                    onTrigger: ({ taskId, graceMs, exitCode, activeHandles }) => {
                        diagLog(`worker exit guard forced exit task=${taskId} code=${exitCode} after=${graceMs}ms handles=[${activeHandles.join(",")}]`);
                    },
                });
                g[GLOBAL_WORKER_EXIT_GUARD_KEY] = guard;
                guard.arm(event.reason);
            }
        }
    });

    pi.on("session_start", async (event, ctx) => {
        (globalThis as any)[GLOBAL_WORKER_EXIT_GUARD_KEY]?.cancel?.();
        (globalThis as any)[GLOBAL_WORKER_EXIT_GUARD_KEY] = null;
        if (commandScope.closed) commandScope = new RmuxCommandScope();
        (globalThis as any).__pi_subagent_rmux_scope_v3__ = commandScope;
		const identity = activeSessionIdentity(ctx);
		currentSessionId = identity.sessionId;
		currentSessionFile = identity.sessionPath;
		const runtimeStartedAt = Date.now();
		// Publish accurate identity before any recovery/ownership helper can
		// await or fail. TTY/RMUX discovery only enriches this atomic base slot.
		writeRuntimeRegistration(ctx, runtimeStartedAt);
		const safety = readSubagentSafetyConfig();
		if (process.env.PI_SUBAGENT_TASK_ID) {
			try { process.title = `pi-subagent-${process.env.PI_SUBAGENT_TASK_ID}`.slice(0, 120); } catch {}
		}
		if (safety.depth >= safety.maxDepth) {
			const activeTools = pi.getActiveTools();
			if (activeTools.includes("subagent")) {
				pi.setActiveTools(activeTools.filter((name) => name !== "subagent"));
			}
		}
		ensureWorkerOwnershipHeartbeat();
		await reconcileLocallyHeldGhosts();
		sessionUI = ctx.ui;
		if (!CURRENT_WORKER_TASK_ID && currentSessionFile && currentSessionId) {
			try {
				const previous = upgradeController;
				upgradeController = null;
				previous?.close();
				upgradeController = createUpgradeController(ctx);
				await upgradeController.recover();
			} catch (e) {
				// Fail closed: never replace/steal worker or controller ownership
				// to make registration succeed. Runtime identity needs no lease.
				diagLog(`recovery ERR ${String(e)}`);
				console.warn("[subagent] recovery failed:", e);
			}
		}
		// Completion callbacks from a pre-/reload or pre-/new extension instance
		// survive with asyncTasks. Route them through the newest session API.
		(globalThis as any)[GLOBAL_COMPLETION_SENDER_KEY] = (body: string, originId?: string) => {
			if (!originId) {
				const agent = /^Agent "([^"]+)"/.exec(body)?.[1];
				const matches = [...legacyCallbacks].filter(([id, e]) => body.includes(id) || (agent && e.agent === agent));
				const parents = new Set(matches.map(([, e]) => e.parentSessionId).filter(Boolean));
				if (parents.size !== 1) { console.warn("[subagent] legacy completion has ambiguous parent; inspect its saved log or recover the original session"); return; }
				originId = [...parents][0];
				if (originId === currentSessionId && matches.length === 1) {
					const [taskId] = matches[0];
					try { if (upgradeController?.leases.has(taskId)) upgradeController.fence(taskId); }
					catch { console.warn("[subagent] legacy completion lost controller authority; saved log retained"); return; }
					body = `[subagent resultId=${taskId}:completion] ${body}`;
				}
			}
			if (originId !== currentSessionId) { console.warn(`[subagent] completion belongs to ${originId}; delivery to current ${currentSessionId} refused; saved log/ledger retained`); return; }
			pi.sendUserMessage(body, { deliverAs: "steer" });
		};
		// Same-process reload preserves the authenticated reservation and its
		// original domain keys. Resume/steering text may mention other items;
		// parsing it again here can falsely collide with a different live owner.
		for (const [id, entry] of asyncTasks) {
			if (entry.recoveryManaged || entry.parentSessionId !== currentSessionId) continue;
			try { restoreWorkerRegistration(id); }
			catch (error: any) {
				// A single conflicted task must not prevent this parent's runtime
				// registration and make the external bootstrap impossible.
				console.warn(`[subagent] reload ownership refresh refused for ${id}: ${error.message}; reservation unchanged`);
			}
		}
		// reload 安全:把会话状态存到 globalThis,新模块加载时恢复
		const g = globalThis as any;
		g.__pi_subagent_ui__ = ctx.ui;
		g.__pi_subagent_sid__ = currentSessionId;
		g.__pi_subagent_sfile__ = currentSessionFile;
		// 自注册(两通道):
		// 1. pid 注册表(私有槽,直连):每个 pi 写 ~/.pi/agent/runtime/<pid>.jsonl,
		//    桌面端按 pid/panePid 精确查表归属——无共享可变状态,终端 pi 也有
		//    条目(R1 多终端 pi 结构性解决)。
		// 2. @pi_session 窗口选项(共享槽,兜底):仅 tmux 内注册,旧版桌面端兼容。
		let panePid: number | null = null;
		let tty = "";
		try {
			const sessFile = currentSessionFile;
			let win = "";
			// 用本进程 tty 定位自己的 pane:`rmux display-message` 不带 -t 时在
			// rmux CLI 上下文里返回的是 daemon 的 current window——新建窗口用
			// -d(不切过去),竞态下它会落到“上次活跃窗口”,把 @pi_session 写进
			// 别人的窗口(实测:buggy reload 的子代理把 019fe98d 写进了
			// pi-quantnight:node)。tty 唯一对应一个 pane,无竞态;不在 tmux
			// 里(终端 pi)匹配不到 → win 为空 → 不注册。
			// 查找和 set-option 都可能撞上窗口创建竞态,整体重试。
			for (let i = 0; i < 3; i++) {
				try {
					tty = execSync(`ps -o tty= -p ${process.pid}`, { stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).toString().trim();
					const rmux = await getRmux();
                    if (!rmux) break;
                    const query = await rmux.cmd("list-panes", "-a", "-F", "#{pane_tty}|#{session_name}:#{window_name}|#{pane_pid}");
                    if (query.returnCode !== 0) throw new Error("RMUX pane binding discovery failed");
                    const panes = query.stdout;
					const hit = panes.split("\n").map((l) => l.trim()).filter(Boolean).find((l) => l.split("|")[0].replace(/^\/dev\//, "") === tty);
					if (hit) {
						const parts = hit.split("|");
						win = parts[1] ?? "";
						panePid = parseInt(parts[2], 10) || null;
					}
					if (win && sessFile) {
                        const binding = await rmux.cmd("display-message", "-p", "-t", win, "#{window_id}");
                        const windowId = String(binding.stdout || "").trim();
                        if (binding.returnCode === 0 && isRmuxWindowId(windowId)) {
                            const binding = { windowId, sessionPath: sessFile, ownerToken: crypto.randomUUID() };
                            await registerWindowBinding((...args: string[]) => rmux.cmd(...args), binding);
                            (globalThis as any).__pi_subagent_window_binding_v3__ = binding;
                        }
					}
					break;
				} catch (e: any) {
					if (i === 2) {
						diagLog(`reg ERR ${String(e).slice(0, 150)}`);
					} else {
						await new Promise((r) => setTimeout(r, 800));
					}
				}
			}
		} catch (e: any) {
			diagLog(`reg ERR ${String(e)}`);
		}
		// Same writer/identity source as the early slot; discovery failure never
		// erases the base identity, and a failed rename leaves it intact.
		writeRuntimeRegistration(ctx, runtimeStartedAt, { tty, panePid });
		const discovery = discoverAgents(ctx.cwd, "both");
		ctx.ui.setStatus("z_agents", ctx.ui.theme.fg("accent", `Agents: ${discovery.agents.length}`));
		// 4s 周期刷新:让新 pi 也能显示其他进程运行中的子代理(外部任务)
		if (!globalThis.__pi_subagent_widget_timer__) {
			// 定时器经 globalThis tick 间接调用:reload 后旧定时器仍存在
			//(全局防重),但会调用新模块的 tick -> 新 renderSubagentWidget
			globalThis.__pi_subagent_widget_timer__ = setInterval(() => {
				const tick = (globalThis as any).__pi_subagent_widget_tick__;
				if (tick) tick();
			}, 4000);
			(globalThis.__pi_subagent_widget_timer__ as any).unref?.();
		}
	});

	// reload 安全:模块(重)加载时恢复会话状态、重注册归属、更新 tick
	function initWidgetState() {
		const g = globalThis as any;
		if (g.__pi_subagent_ui__) sessionUI = g.__pi_subagent_ui__;
		if (g.__pi_subagent_sid__) currentSessionId = g.__pi_subagent_sid__;
		const sfile = g.__pi_subagent_sfile__ || "";
		if (sfile) currentSessionFile = sfile;

		g.__pi_subagent_widget_tick__ = () => { if (sessionUI) renderSubagentWidget(sessionUI); };
	}
	initWidgetState();
}
