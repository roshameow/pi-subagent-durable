import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

const isNode = executable => /^node(?:js|-[\d.]+)?(?:\.exe)?$/i.test(path.basename(executable));
const isRuntime = executable => isNode(executable) || /^bun(?:\.exe)?$/i.test(path.basename(executable));
const isFile = filename => { try { return statSync(filename).isFile(); } catch { return false; } };

// Helpers are JavaScript programs, not Pi invocations. Standalone Pi's
// process.execPath is the Pi binary, so using it here can start another agent.
export function getNodeExecutable(runtime = process) {
  const explicit = runtime.env.PI_NODE_EXECUTABLE?.trim();
  const command = explicit || (isNode(runtime.execPath) ? runtime.execPath : "node");
  if (path.isAbsolute(command)) return command;
  if (command.includes(path.sep)) return path.resolve(command);
  // Resolve in the current process, not in a detached RMUX server's older PATH.
  for (const dir of (runtime.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.resolve(dir, command);
    try { if (isFile(candidate)) { accessSync(candidate, constants.X_OK); return candidate; } } catch {}
  }
  return command;
}

export function getPiInvocation(args, runtime = process) {
  const executable = runtime.execPath;
  if (!isRuntime(executable)) return { command: executable, args };
  const entry = runtime.argv[1];
  if (entry && !entry.startsWith("/$bunfs/") && isFile(entry)) {
    return { command: executable, args: [path.resolve(entry), ...args] };
  }
  return { command: "pi", args };
}
