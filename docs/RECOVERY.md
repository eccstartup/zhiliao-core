# 独立内核运行与恢复

本页适用于本仓库的 Node 26+ 独立运行时。不同身份使用不同的 `ZHILIAO_HOME`。在同一个本地数据目录上只运行一个监督器。desktop-ai 有自己的加载器、数据目录与更新策略。

## 服务与断点

`node dist/cli.js supervise` 启动稳定监督进程，子进程崩溃后会重启。直接使用 `service` 时没有外部监督器。两种模式都默认记录任务断点。库调用 `run({ root, model, checkpoint: true })` 可选择同一机制，普通单次 `run` 默认不持久化中间对话。

- 在工具执行前保存调用编号、风险和操作指纹，返回后原子保存结果、活动和轮数。在模型请求期间中断，会从最近的已提交回合重新请求。模型流中尚未收到的内容无法还原。
- 重启会重新构建系统消息、工具和权限。身份、来源或目标变化时保留断点并拒绝串用。恢复原来的 `task.txt` 或宿主目标后继续。当前任务达到轮数上限即结束，下一次调度属于新任务。
- 断点位于 `runtime/task-checkpoint.json`，权限 0600，上限 4 MiB。保存经过敏感信息检查的助手文本、工具结果及活动，单条对话正文最多 8192 字符。不会保存完整系统提示、用户原始目标或工具参数。工具调用历史用空参数占位。模式识别不能保证过滤所有秘密，仍须保护数据目录。
- 只读调用中断时交由模型重新查询。同批尚未执行的调用交由模型重新规划。恢复前已经成功或确认生效的写入，在同一断点任务中按工具名和规范化参数指纹去重。不同参数、不同任务、工具错误声明风险等情况仍需业务幂等保障。
- 写操作结果未知时，服务保留断点、暂停该任务，不触发新的模型决策。先通过外部系统核对操作是否已经生效。执行 `node dist/cli.js status` 查看 `checkpoint.pending.receipt`，用 `node dist/cli.js resolve <编号> applied` 或 `node dist/cli.js resolve <编号> not_applied` 记录事实。只接受一次匹配的核对，下一轮继续。不能确认时保持暂停。

## 受管更新

在可信源码树中运行。构建器会执行该树的测试与产物。请审查源码并保护本地签名密钥。构建脚本只用于源码仓库。已安装的独立服务和构建命令需要指向同一身份目录。

1. 在稳定版本运行 `node dist/cli.js supervise`。启用默认本机客户端 API。
2. 在待构建的可信源码树执行 `npm run build` 和 `node tools/stage-kernel.mjs`。建议在独立检出目录构建，以保留稳定引导版本。脚本使用本地 TypeScript、临时 HOME 和精简环境；测试及自检通过后签名、验签并登记版本槽。不会自动激活。
3. 取得输出中的版本槽 id，用稳定 CLI 执行 `node dist/cli.js kernel activate <id>`，然后执行 `node dist/cli.js restart`。后者向本机回环 API 发送认证重启请求，成功响应代表请求已接收。
4. 使用 `node dist/cli.js kernel status` 查看状态。监督器在每次拉起前检查签名和 CLI 文件。候选在 60 秒观察期结束且最近一次完整调度健康时转正。期间连续两次启动未完成观察，在下一次选槽时回退。外部模型故障导致调度失败时不会直接转正。
5. 在观察期间可以执行 `node dist/cli.js kernel rollback` 后再执行 `node dist/cli.js restart`。转正后要切回历史版本，重新激活一个已登记、可验证的旧槽。旧内核如果不识别断点协议，不应在待核对写操作期间切入。

受管 CLI 的 `restart` 与普通停止分开处理。用户执行 `node dist/cli.js stop` 或通过客户端 `action=stop, reason=user` 明确停止时，监督器也退出。使用自定义 `runStandaloneSupervisor` 且未提供选槽函数时，仍保留原来遇到更新停止就退出的行为。

## macOS 登录启动

`node tools/launch-agent.mjs > local.zhiliao.core.plist` 生成登录项，`plutil -lint local.zhiliao.core.plist` 检查语法。它只记录绝对路径和启动参数。登录项使用 `$ZHILIAO_HOME/service.env`，由机器所有者创建并设为 0600，按 README 的变量名逐行填写模型配置。只使用可信环境文件。Node 升级或仓库迁移后应重新生成路径。

如需启用，由机器所有者把该文件放入 `~/Library/LaunchAgents/` 后通过 `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.zhiliao.core.plist` 加载。卸载使用 `launchctl bootout gui/$(id -u)/local.zhiliao.core` 并移除登录项。生成脚本本身不会安装或加载服务。登录启动尊重上次记录的用户停止，手工启动 `supervise` 可重新开启。此方式在用户登录后生效，不提供无人登录时的系统级守护。

## 离线验收

在已安装开发依赖的源码仓库运行 `npm run verify:sandbox`。需要 Node 26、npm 和本机回环监听权限。命令在仓库临时目录内离线安装 npm 包，使用独立身份和模拟模型流，构建并签名两个来自当前源码的候选版本。它会检查初始化凭据保护、工具创建后的崩溃续跑、回退、60 秒观察转正、重启与主动停止。macOS 上解析登录项并直接运行其启动参数，不注册系统服务。测试结束自动清理临时目录。

该验收覆盖进程和状态交接，不模拟整机断电，也不验证任意未来版本的数据迁移。要保留通过验收的安装包，可运行 `npm run verify:sandbox -- --save-package`，结果写入 `artifacts/`，覆盖同名构建产物。

## 扩展隔离与真实模型验收

独立 CLI 设置 `ZHILIAO_OS_SANDBOX=1`，或嵌入宿主设置 `offlineSandbox: true`，可为扩展验证和执行启用 macOS 离线模式。要求本机提供 `/usr/bin/sandbox-exec`。Node 权限模型限制读取范围，系统策略额外限制写入、网络与派生进程。需要网络或命令的扩展会被拒绝。该选项不限制宿主模型连接，也不替代对源码和权限的审查。

配置模型连接后执行 `node tools/check-live-model.mjs`。它会在临时目录写入随机样本，请求模型创建和验证声明式读取工具，在下一任务重新加载并调用，再核对工具活动和随机结果。该命令消耗模型额度，会将临时样本及运行环境上下文发给已配置的模型。测试结束清理临时身份，不使用现有记忆库。

## 真实模型的故障恢复盲测

在源码仓库运行 `npm run build`，准备仅绑定本机回环 1234 端口并支持 `/v1/messages` 和工具调用的推理服务。本次使用 llama.cpp b13852 和 Qwen3-4B-Instruct-2507 Q4_K_M，模型别名为 Qwen3-4B-Instruct-2507。测试服务使用 RouterPlus 的 lmstudio/messages 协议配置，模型由本地 llama-server 实际推理。

```bash
ROUTERPLUS_MODEL=Qwen3-4B-Instruct-2507 node tools/verify-live-recovery.mjs
```

脚本仅布置临时工作区、失效的专用工具和随机日志。默认目标只要求巡检，加入 `--require-reuse` 才明确要求保存可复用能力。内核会针对自驱任务的只读配方缺失提供恢复提示，并在临时绕行后最多追加一次复核。模型负责选择替代数据、构造工具参数和调用工具。测试在配方写入后终止自己的服务子进程，检查任务编号、失败记录、真实调用、身份延续和新数据上的复用。只测试声明式能力，关闭可执行扩展生成。运行会占用本机推理资源，模型结果有随机性。
