# Changelog / 更新日志

[English README](README.md) | [中文 README](README.zh-CN.md)

## Unreleased / 未发布

### Changed / 变更

- **Parallel background default:** omitted `async` now dispatches parallel workers in the background and immediately returns task IDs. Explicit `async: false` retains synchronous waiting; single/auto and sequential chains are unchanged. The call site normalizes omission so reloading an older cached safety module still uses the new default.
  **并行默认后台：** 省略 `async` 不再阻塞主会话，派遣后立即返回 task ID；显式 `async: false` 保留同步等待，single/auto 与顺序 chain 不变。调用处补默认值，兼容 `/reload` 后仍缓存旧 safety 模块的进程。

### Added / 新增

- **Parent cold-restart recovery:** `/agent:prepare-upgrade` persists exact parent/child canonical-session relationships and a ready handoff manifest; `session_start` and `/agent:recover` reacquire prepared asynchronous RMUX tasks, restore monitoring and collect offline completions without restarting workers. Plain-spawn, synchronous and chain runs are not eligible.
  **主代理冷重启恢复：** `/agent:prepare-upgrade` 持久化精确的主/子 canonical 会话关系和 ready 交接 manifest；`session_start` 与 `/agent:recover` 接管已准备的异步 RMUX 任务、恢复监控并收集离线完成结果，不重启 worker。普通 spawn、同步和 chain 运行不支持交接。

- **Controller fencing:** a locked, durable controller-lease registry binds each task to its original parent session, authenticates controller PID/token, and increments fencing generations on takeover. Stale controllers cannot mutate managed state; foreign sessions and competing live controllers are refused.
  **Controller fencing：** 加锁、持久化的 controller-lease 注册表将任务绑定到原主会话，验证 controller PID/token，并在接管时递增 fencing generation。过期 controller 无权修改受管状态；其他会话及竞争中的活跃 controller 会被拒绝。

- **Receiver-owned handoff and heartbeat keeper:** verified worker receivers retain the original ownership token/keys after parent exit. A bounded detached keeper mirrors fresh receiver heartbeats for legacy notify readers (default/maximum 24 hours), with a fresh PID/nonce handshake per preparation and retirement when superseded or authority is lost. Worker taskId/runId/nonce and existing watcher/wait leases remain unchanged; original lease deadlines are not extended.
  **Receiver ownership 交接与心跳 keeper：** 已验证的 worker receiver 在主代理退出后保留原 ownership token/keys。有界、脱离父进程的 keeper 为旧 notify 读取方镜像新鲜 receiver 心跳（默认/最大 24 小时）；每次准备重新握手 PID/nonce，被取代或权限状态丢失时退出。Worker taskId/runId/nonce 和既有 watcher/wait lease 不变，原 lease 截止时间不延期。

- **Legacy bootstrap and main-notify identity import:** `scripts/prepare-upgrade.mjs --session …` prepares an idle old main externally without loading/reloading Pi or signaling workers. It automatically resolves the exact live main-notify identity and corroborates available canonical runtime evidence, preserves the main's runId/nonce in durable identity state with a 24-hour offline bound, and refuses conflicting identities.
  **旧 main bootstrap 与主 notify 身份导入：** `scripts/prepare-upgrade.mjs --session …` 从外部为处于空闲状态的旧 main 准备交接，不加载/reload Pi，也不向 worker 发信号。自动解析精确、存活的主 notify 身份，并交叉核验可用的 canonical runtime；脚本将主 runId/nonce 原样保存到持久化身份状态，设置 24 小时离线边界，并拒绝冲突身份。

- **Side-by-side launcher:** `scripts/pi-safe-upgrade.sh` validates the ready manifest, installs an exact Pi version under a separate version directory and resumes the recorded canonical parent/cwd. Read-only `--dry-run` prints commands. It rejects live original/duplicate mains or receivers, still-live late tasks omitted from preparation, and incomplete/mismatched existing installs, without replacing global Pi or restarting workers.
  **版本侧装 launcher：** `scripts/pi-safe-upgrade.sh` 验证 ready manifest，将精确 Pi 版本安装到独立版本目录，并按记录的 canonical 主会话/cwd 恢复。只读 `--dry-run` 打印命令。它拒绝仍存活的原/重复 main 或 receiver、准备后遗漏的活跃任务及不完整/版本不符的已有安装，不替换全局 Pi，也不重启 worker。

- **Bilingual documentation:** complete English and Simplified Chinese READMEs document installation, tools/commands, upgrade/bootstrap steps, shared state directories, identity requirements, lease boundaries and verification limits.
  **双语文档：** 完整英文和简体中文 README 说明安装、工具/命令、升级/bootstrap 步骤、共享状态目录、身份要求、lease 边界及验证限制。

### RMUX window-ID protocol correction / RMUX 窗口 ID 协议修正

- RMUX 0.9.1 uses `@digits` window IDs, `%digits` pane IDs and `$digits` session IDs. Fresh `dead-window-v5.mjs` / `window-binding-v4.mjs` and all runtime launch/binding/stop ID gates accept only `@` windows, rejecting `$` session selectors. Earlier v3/v4 modules remain unchanged for cached legacy consumers. Correct actual-format fixtures cover missing-launch-ID parking without inferred adoption; activation remains deferred.
  RMUX 0.9.1 使用 `@数字` window ID、`%数字` pane ID、`$数字` session ID。新版本化清理/绑定模块及 runtime 启动捕获、绑定、stop 门禁只接受 `@` 窗口，拒绝 `$` session selector。旧 v3/v4 模块保持不变；实际格式 fixture 验证历史缺失 ID 仍可安全 parked，不推断领用身份，暂不激活。

### Maintenance cleanup fix / 维护清理修复

Activation is deferred; verified with isolated fixtures, not a live-deployment claim.
暂不激活；已通过隔离 fixture 验证，不代表 live 部署。

- **Cache-safe v4 entry points:** new `recovery-v4.mjs` and `dead-window-v4.mjs` avoid old native ESM namespaces during later activation. Permanent `missing_launch_identity` requires an authoritative exact all-dead snapshot; missing launch IDs are never inferred.
  **缓存安全的 v4 入口：** 新 `recovery-v4.mjs`、`dead-window-v4.mjs` 为后续激活避开旧原生 ESM namespace。永久 `missing_launch_identity` 仅来自权威、精确、全 dead 快照，绝不推断缺失 launch ID。

- **Durable manual parking:** for that permanent failure, only `status: completed` + result + durable `deliveredAt` + `retirementState: retired` may save `cleanupState: blocked_manual` with its reason before releasing the maintenance lease. Preserve result/session/log/pane; cold startup reports parked, not cleaned, without reacquiring released parked leases. Failed saves/releases remain safely retryable; transient cleanup retries back off in memory from 30 to 300 seconds, without unchanged saves.
  **持久化人工停放：** 对该永久失败，仅 `status: completed` + result + 已持久化 `deliveredAt` + `retirementState: retired` 可先保存 `cleanupState: blocked_manual` 及原因，再释放 maintenance lease。保留结果/会话/日志/pane；冷启动报告 parked 而非 cleaned，不重获已释放的 parked lease。保存/释放失败可安全重试；暂时性清理失败在内存中按 30 至 300 秒退避，不保存未变记录。

- **Explicit fenced GC retry:** `/agent:gc` and `subagent_gc` retry matching current-parent parked tasks; dry-run stays read-only. Require independently, correctly restored identity or authoritative absence proof, never identity inference or forced signals. Active workers/waits, ACK barriers and registry lock/fsync guarantees remain unchanged.
  **显式 fenced GC 重试：** `/agent:gc` 与 `subagent_gc` 重试当前主会话匹配的 parked 任务，dry-run 仍只读。须身份已独立、正确恢复或有权威不存在证据，不推断身份、不强制发信号。活跃 worker/wait、ACK 屏障及 registry 锁/fsync 保证不变。

### Fixed / 修复

- **Verified targeted stop and reload:** the controller now checks worker exit after RMUX window removal, escalates only against the same identified process, and refuses to resume on uncertainty. The original parent can retry a verified orphan even if an older version recorded `stopped`. Local spawn no longer treats signal delivery as exit.
  **定向停止和重载核验：** 关闭 RMUX 窗口后由控制器确认进程退出，只对复验一致的 worker 升级终止信号；无法确认时拒绝重载。原主会话可定向回收旧版误记为 `stopped` 的孤儿进程。普通 spawn 也不再将信号送达视为进程退出。

- **Bounded post-`quit` worker exit guard:** durable worker processes (`PI_SUBAGENT_TASK_ID`) now arm an `.unref()`'d exit guard (`worker-exit-guard-v1.mjs`) in `session_shutdown` when `reason === "quit"` (default 15s, configurable via `PI_SUBAGENT_WORKER_EXIT_GRACE_MS` or disabled with `0`/`off`). Normal workers still drain naturally without delay, while workers stranded after `agent_settled` by leaked ref'd handles (such as `undici` half-open `CLOSING` WebSocket sockets after `WebSocket idle timeout`) wait for pending stdout drain and then exit cleanly with diagnostics rather than staying stuck until `subagent_reload`.
  **有界的 worker `quit` 后退出保护：** durable worker 进程（`PI_SUBAGENT_TASK_ID`）在 `session_shutdown`（`reason === "quit"`）后挂上带 `.unref()` 的退出守卫（`worker-exit-guard-v1.mjs`，默认 15s，可用 `PI_SUBAGENT_WORKER_EXIT_GRACE_MS` 调整或设为 `0`/`off` 关闭）。正常 worker 仍零延迟自然退出；若因泄漏的 ref 句柄（例如 `WebSocket idle timeout` 后 `undici` 半开 `CLOSING` socket）在 `agent_settled` 后卡住事件循环，会在等待 stdout drain 后记录诊断并正常退出，不再卡到必须 `subagent_reload`。

- **Stopped ghosts after hot reload:** versioned terminal/registry reconciliation requires matching canonical parent/token, fresh successful pane/process absence and no fresh receiver/active wait before unregistering a locally held legacy task. Replaces old ownership heartbeat closures; blocks legacy terminal revival while retaining identity-based receiver pruning/renewal, preserves ambiguous/foreign/live tasks and pending delivery receipts, and retries confirmed-stop registry cleanup without signals or history deletion. Prior successful unregister with failed global cleanup is recognized as `already_absent` under the registry lock, using the same safety gates and no metadata/other-row writes. Added main-PID ghost, conservative-preservation, timer replacement and partial-cleanup regressions; the isolated runner now also executes the full check in private state.
  **热 reload 后的 stopped ghost：** 版本化终态/registry 对账仅在 canonical 父会话与 token 匹配、新鲜成功快照确认 pane/worker 不存在且无新鲜 receiver/有效 wait 时退役本地 legacy 跟踪；替换旧 ownership 心跳闭包，阻止 legacy 终态 reservation 复活，并保留 receiver identity-based pruning/续期。保留 unknown/其他归属/live worker 与待确认回执；成功 stop 的 registry 清理失败可保守重试，不发信号、不删历史。先前 unregister 成功但全局收尾失败时，在 registry 锁内按相同门禁确认 `already_absent`，不改 metadata/其他 row。新增 main PID ghost、保守保留、timer 替换和部分清理失败回归；隔离 runner 在私有状态执行完整 check。

- **Completion/exit lifecycle:** recovery-v3 persists independent `cleanup_pending` and retirement state after reliable outbox writes, removes only revalidated all-dead exact windows, and retries cleanup even after delivery ACK. Targeted stop symmetrically retires registry/task/monitor/cache only after a successful fenced kill. RMUX one-shot commands now own cancellable, bounded child groups/pipes; shutdown scopes dispose referenced legacy timers while reload transfers monitoring without stopping workers. Current-run settlement is required on modern/unknown hosts, with explicit pre-0.99 compatibility and independent worker exit markers. Window attribution uses exact owner-token compare-and-clear. Both launch paths no longer force adapter-specific MCP CLI config flags. Added isolated natural-exit/cancellation, cleanup-recovery, stop, parser and binding tests; no user configuration migration or deployment is automatic. The existing canonical-session/lease/outbox architecture is retained, without an official `@earendil-works/pi-durable` dependency or a new durable daemon.
  **完成/退出生命周期：** 独立持久化清理与退役待办，ACK 后仍可恢复清理；只删精确复验的全 dead 窗口，成功 fenced stop 对称收尾。命令私有进程组可取消、pipe/timer 有界清理；reload 转交监控不停 worker。现代 host 要求当前 run settled，旧版显式兼容；退出码独立保留，绑定仅 compare-and-clear 本人 token，启动路径不再强绑 adapter 配置参数。新增隔离进程退出与回归测试，不自动部署或改用户配置。保留既有 canonical-session/lease/outbox 架构，不引入官方 `@earendil-works/pi-durable` 依赖或新 durable daemon。

- **Controller-expiry/TUI recovery loop:** an expired authenticated controller now acquires a new fenced epoch only if PID/parent/token/generation remain unchanged; a takeover quarantines local automatic polling instead of repeatedly retrying or stealing authority. Heartbeats are independent of slow probes; bounded single-slot probes cannot starve other leases or accumulate requests. Background errors are logged once and shown as status, never repeated console output over the TUI. Reload imports the versioned recovery implementation to replace an old cached timer without restarting workers.
  **Controller 到期与 TUI 恢复死循环：** 已认证 controller 到期时，仅在 PID/parent/token/generation 未变的情况下取得新的 fencing epoch；被接管则隔离本地自动轮询，不重复重试或夺权。心跳独立于慢探测，有界、单槽探测不会饿死其他租约或堆积请求。后台错误只记录一次并显示状态，不再反复向 TUI 控制台输出刷屏。Reload 使用版本化 recovery 实现，替换旧缓存定时器而不重启 worker。

- **Authenticated reload refresh:** preserve an existing worker's original domain keys, token, PID and cwd instead of re-deriving item ownership from a resume/steering prompt. An incidental number in batch context can no longer rebind a worker to a different occupied item. Restore refuses wrong credentials or missing reservations; one refusal does not abort parent runtime registration.
  **经验证的 reload 刷新：** 保留已有 worker 原 domain keys、token、PID 和 cwd，不从恢复/追加指令重新派生事项所有权。批次上下文中的其他数字不再把 worker 重绑到另一已占用事项。错误凭据或缺失 reservation 仍拒绝恢复；单个拒绝不再中断主 runtime 登记。

- **Native ESM cache compatibility:** versioned registry/handoff implementations are imported directly by new runtime code and the external bootstrap. Canonical entry points remain compatibility re-exports for fresh consumers. This avoids old `.mjs` namespaces lacking new functions after Pi factory reload; rewriting a loaded canonical file alone cannot update its Node namespace.
  **原生 ESM 缓存兼容：** 新 runtime 和外部 bootstrap 直接导入带版本的 registry/handoff 实现；原入口为新消费者保留兼容 re-export。避免 Pi factory reload 后旧 `.mjs` namespace 缺少新增函数；只改写已加载原文件无法更新 Node namespace。

- **Automatic main identity recovery:** register the active SDK identity atomically before task/controller recovery, preserve its slot during same-session reload, and remove it on quit/session replacement. The bootstrap automatically derives the main PID from exact live notify evidence and corroborates available runtime slots, including after a legacy failed reload lost its slot. No manual PID or session-specific repair is required; conflicts, stale/dead identity and multiple live claims remain refused. Legacy PID arguments are assertions only, never authority overrides.
  **自动恢复主身份：** 在任务/controller 恢复前原子登记 SDK 当前身份，同会话 reload 保留槽，退出/会话切换才删除。Bootstrap 自动依据精确、存活的 notify 身份解析主 PID，并交叉检查可用 runtime，兼容旧版失败 reload 已丢槽的情况。无需人工 PID 或逐会话修补；身份冲突、陈旧/死亡和多个活跃归属仍拒绝。旧 PID 参数仅作一致性断言，不能覆盖身份权限。

- **Session-isolated `subagent_list`:** default listing is limited to the calling main session's exact task tree, including known descendants and cold-recovered tasks. Same-cwd/process workers, foreign sessions and unknown lineage no longer leak into the default list. Read the current caller session on every invocation; explicit parent-task links prevent a reused worker session ID from bridging unrelated task trees. `scope: "machine"` is an explicit main-only opt-in; worker self/ancestor/sibling restrictions remain unchanged.
  **`subagent_list` 主会话隔离：** 默认仅显示调用它的主会话所属任务树，包括已知后代及冷恢复任务；相同 cwd/进程、其他会话和来源不明的 worker 不再混入默认列表。每次调用读取当前主 session；优先使用明确 parent task，防止复用 worker session ID 时串入其他任务树。主代理可显式设置 `scope: "machine"` 查看机器级任务，worker 的自身/祖先/兄弟管理限制不变。

- **Completion ACK and replay safety:** persist the outbox before publication and acknowledge only the tagged user message in the parent transcript (or its durable delivery marker), not a successful queueing call. Retry unacknowledged publication after 30 seconds while idle; use stable `resultId` for at-least-once delivery. Consumers still need deduplication and idempotent external actions.
  **完成 ACK 与重放安全：** 发布前持久化 outbox，仅以主会话 transcript 中带标签的 user message（或其持久化投递 marker）确认，不把成功入队当作确认。空闲时，未确认发布经过 30 秒后重试；用稳定 `resultId` 实现至少一次投递。消费端仍需去重并保证外部动作幂等。

- **Cross-session completion isolation and reload compatibility:** recovered delivery remains bound to the exact original parent; `/new` cannot receive another session's result. Existing legacy callback-owned tasks retain their callbacks and controller renewal rather than gaining a second monitor; ambiguous legacy origins are refused and receiver ownership is not downgraded by reload.
  **防跨会话串投与 reload 兼容：** 恢复投递始终绑定精确的原主会话，`/new` 不会接收其他会话的结果。已有 legacy 回调管理的任务保留回调，仅续期 controller，不增加第二套监控；来源不明确的 legacy 投递会被拒绝，reload 不会降级 receiver ownership。

- **Conservative recovery failures:** RMUX query errors remain `unknown`, not completed. Missing ownership is not forcibly recreated, live different tokens are not overwritten, failed preparation does not publish a ready authorization, and already-finished untracked history is not replayed as new work. Different parent sessions must be handed off separately.
  **保守处理恢复失败：** RMUX 查询错误保持 `unknown`，不误报完成；不强行重建缺失 ownership、不覆盖活跃的其他 token；准备失败不会发布 ready 授权，已完成但未跟踪的历史不会作为新任务重放。不同主会话须逐一交接。

### Tests / 测试

- Added isolated expiry/new-epoch, atomic takeover-race, quarantine-once, independent-heartbeat, hung-probe, safe-close and stale-class-cache regressions, plus an extension-host check that repeated errors produce one status and no console spam.
  新增隔离的到期/新 epoch、原子接管竞态、一次性隔离告警、独立心跳、挂起探测、安全关闭和旧 class 缓存回归，以及扩展 host 中重复错误只产生一个状态、不刷控制台的验证。

- Added a real JITI/native ESM warm-cache reproduction and versioned dependency recovery, reservation credential/key preservation checks, extension-host reload collisions, early/atomic runtime publication and shutdown lifecycle tests, and automatic identity resolution across same-cwd sessions, missing slots and conflicting live claims using disposable state.
  新增真实 JITI/原生 ESM 热缓存复现及版本化依赖恢复、reservation 凭据/key 保留、扩展 host reload 事项碰撞、提前/原子 runtime 登记与 shutdown 生命周期，以及同 cwd 多会话、缺失槽和冲突活跃归属的自动身份解析测试；全部使用临时状态。

- Added pure lineage tests and real extension-host list calls for same-cwd foreign workers, `/new`/caller-session switches, unknown ownership, descendants of settled parents, reused worker session IDs, explicit machine scope and worker scope refusal.
  新增纯任务关系测试和真实扩展 host 列表调用测试，覆盖同 cwd 的其他会话 worker、`/new`/调用 session 切换、未知归属、已结束父任务的后代、复用 worker session ID、显式机器级查看及 worker scope 拒绝。

- Added controller-lease, receiver-registry, recovery, extension-host, launcher and main-notify identity regression suites to `npm run check`: cold takeover and fencing, foreign/live controller refusal, offline outbox/ACK/retry, unchanged receiver identity/wait leases, bounded keeper handshakes, legacy bootstrap/reload, cross-session isolation, unknown liveness and read-only launcher validation.
  将 controller-lease、receiver-registry、recovery、extension-host、launcher、main-notify identity 回归测试加入 `npm run check`：覆盖冷接管与 fencing、其他/活跃 controller 拒绝、离线 outbox/ACK/重试、receiver 身份及 wait lease 不变、有界 keeper 握手、旧 main bootstrap/reload、跨会话隔离、未知存活状态及只读 launcher 验证。
- Tests use disposable state, isolated processes and mock host/RMUX adapters. Neither these tests nor the scripts certify every Pi/provider/RMUX/notify version combination or a live model-backed upgrade. See the README for a disposable-project validation workflow.
  测试使用可丢弃状态、隔离进程和 mock host/RMUX adapter。这些测试及脚本均不保证所有 Pi/provider/RMUX/notify 版本组合兼容，也不是带真实模型的升级认证。可丢弃项目验证流程见 README。

## Earlier changes / 既有变更

Selected references from the current Git history, not an inferred release schedule. No release versions or dates are assigned here.

以下依据当前 Git 历史选取，不推测发布计划，也不为它们编造版本号或发布日期。

- `2aab3ce` — Keep worker task text out of argv to prevent accidental `pkill`/`pgrep` self-kill. / 将 worker 任务文本移出 argv，避免 `pkill`/`pgrep` 意外匹配并终止自身。
- `1b623d0` — Keep the RMUX pane result in completion scope. / 保持 RMUX pane 查询结果在完成处理的作用域中可用。
- `758ffc5` — Document installation/recovery boundaries; add MIT license and regression CI. / 补充安装与恢复边界，添加 MIT 许可证和回归 CI。
- `552bf5d`, `c866055` — Fence worker self-management and bound/manage durable task trees. / 阻止 worker 自我停止，并限制和管理持久化任务树。
- `107f43a`, `4958e79` — Default worker control channels and hardened ownership registry. / 添加默认 worker 控制通道并加固 ownership 注册表。
- `562d5f7`, `23dcf02` — Resume from the real canonical session instead of an ambiguous ID or mirror. / 从真实 canonical 会话恢复，而不是使用有歧义的 ID 或镜像。
- `917a10f`, `af2afba`, `f7fa23a` — Inherit effective context/model settings and preserve worker identity across reloads. / 继承有效上下文/model 设置，并在 reload 后保留 worker 身份。
