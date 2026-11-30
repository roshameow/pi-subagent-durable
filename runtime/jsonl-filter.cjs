// Slim Pi worker JSONL and write the session mirror. Run with Node, never Pi.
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
