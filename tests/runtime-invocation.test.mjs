import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { getNodeExecutable, getPiInvocation } from "../extensions/runtime-invocation.mjs";
import { runRmuxSync } from "../extensions/rmux-sync-client-v3.mjs";
import { workerPipelineCommand } from "../extensions/worker-pipeline-v3.mjs";

const quote = s => `'${s.replace(/'/g, "'\\''")}'`;
const args = ["--mode", "json", "@prompt with spaces.md"];
const filter = fileURLToPath(new URL("../runtime/jsonl-filter.cjs", import.meta.url));

test("Node-backed and standalone Pi launch exactly one worker with correct args, through RMUX-style pipe or direct spawn", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-argv-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fakePi = path.join(root, "standalone-pi");
  const cli = path.join(root, "entry file.cjs");
  const main = `process.stdout.write(JSON.stringify({type:'fixture', argv:process.argv.slice(2)})+'\\n');`;
  fs.writeFileSync(cli, main);
  fs.writeFileSync(fakePi, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`, { mode: 0o700 });
  for (const [exe, entry] of [[process.execPath, cli], [fakePi, cli], [fakePi, "/$bunfs/root/pi"]]) {
    const runtime = { execPath: exe, argv: [exe, entry], env: { PI_NODE_EXECUTABLE: process.execPath } };
    const { command, args: workerArgs } = getPiInvocation(args, runtime);
    const direct = JSON.parse(execFileSync(command, workerArgs, { encoding: "utf8" }));
    assert.deepEqual(direct, { type: "fixture", argv: args });
    const node = getNodeExecutable(runtime);
    assert.equal(node, process.execPath);
    const pipeline = workerPipelineCommand([command, ...workerArgs].map(quote).join(" "), [node, filter, path.join(root, "log"), path.join(root, "mirror"), root, "fixture-parent"].map(quote).join(" "));
    const out = execFileSync("/bin/sh", ["-c", pipeline], { cwd: root, encoding: "utf8" }).trim().split("\n").map(JSON.parse);
    assert.deepEqual(out, [direct, { type: "pi_subagent_exit", exitCode: 0 }]);
  }
  assert.deepEqual(getPiInvocation(args, { execPath: process.execPath, argv: [process.execPath] }), { command: "pi", args });
});

test("standalone HTTP-free RMUX probe never invokes Pi for a Node helper", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rmux-probe-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const badPi = path.join(dir, "pi");
  const marker = path.join(dir, "recursive-start");
  fs.writeFileSync(badPi, `#!/bin/sh\ntouch ${quote(marker)}\nexit 99\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, "rmux"), '#!/bin/sh\n[ "$1" = "-N" ] && [ "$2" = "-V" ] || exit 8\nprintf "fixture\\n"\n', { mode: 0o700 });
  const namedNode = path.join(dir, "node");
  fs.symlinkSync(process.execPath, namedNode);
  assert.equal(getNodeExecutable({ execPath: badPi, env: { PATH: dir } }), namedNode);
  const module = new URL("../extensions/rmux-sync-client-v3.mjs", import.meta.url).href;
  const code = `import { runRmuxSync } from ${JSON.stringify(module)}; Object.defineProperty(process,'execPath',{value:${JSON.stringify(badPi)}}); console.log(JSON.stringify(runRmuxSync(['-V'])));`;
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  delete env.PI_NODE_EXECUTABLE;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8", timeout: 6000 });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { returnCode: 0, stdout: 'fixture\n', stderr: "" });
  assert.ok(!fs.existsSync(marker));
});
