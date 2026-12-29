# 为宿主接入参考资料

两个示例都使用真实模型，调用可能产生费用。它们用两次提问演示参考资料何时进入对话。

1. 在第一问前随请求提交 `db:v1`，询问项目使用的数据库。
2. 首轮完成后把 `deploy:v1` 追加到收件箱。此时资料已入箱，模型不会自行启动。
3. 发送第二问，查看 `activeBranch`。部署资料应排在第一问的回答之后、第二问之前。若模型使用工具，分支中还会有配对的调用和结果。

## 进程内示例

把 [runReferenceExample](in-process.ts) 导入宿主，传入配置好适配器或凭证的 `InMemoryModelEntry`。示例使用内存仓储，返回活动分支，退出时关闭内核、释放监听器并取消在途任务。下例中的 `model` 由宿主提供。

```ts
import { runReferenceExample } from '#examples/memory/in-process.ts';

const branch = await runReferenceExample(model);
console.log(branch.map((message) => message.reference?.key ?? message.role));
```

接入现有内核时，把 `createRecallExtension(host).extension` 放进 `extensions`，用已获准存档的资料替换演示数据。

- `acceptsSession` 按可信绑定排除未授权会话与子代理。
- `recall` 改为调用外部检索服务，移除示例用来模拟晚到结果的等待逻辑。采用当前分支的有效锚点追加。
- `reportFailure` 交给宿主记录和安排重试，避免记录资料正文。需要补回进程离线时漏掉的输入时，按游标读取持久消息事件。

## Python HTTP/SSE 示例

使用 Python 3.10+ 标准库。先启动独立服务，为这个示例准备可用的模型目录条目。若服务启用鉴权，请在 Python 进程环境中提供 `AGENT_API_TOKEN`。在仓库根目录用 PowerShell 执行，按实际地址和模型键修改。

```powershell
$env:AGENT_URL = 'http://127.0.0.1:3000'
$env:AGENT_MODEL_KEY = 'main'
python examples/memory/http_sse.py
```

[http_sse.py](http_sse.py) 会新建会话并在服务端保留历史。它用首轮的 `triggerMessageId` 作为锚点。第二次订阅带上 `Last-Event-ID`，补发截断时分页读取 `/api/events`。

连接异常时示例抛出错误。实际宿主应保存会话 ID、运行 ID 和消费游标，重连后继续跟踪原运行，避免重复启动。

## 模型主动检索与写入

[remote_tools.py](remote_tools.py) 提供独立的远程工具示例。在 `examples/memory/` 中导入 `serve_tools(api, host_id, registration_key, authorize)`，在独立工作进程调用。`api` 使用 `http_sse.Agent`。独立服务已装配远程工具，自建内核需启用 `remoteTools` 和编目并挂载工具宿主路由。

1. 首次注册前用 `secrets.token_hex(32)` 生成并安全保存注册密钥，重连时复用密钥和声明。注册用 API 凭证，执行通道用专属令牌。
2. `authorize(session_id, tool_name)` 按可信绑定校验权限，拒绝时抛错。返回的外部服务提供 `search(query)` 和 `write(text, idempotency_key=...)`，只返回允许模型读取的文本。
3. `memory_write` 默认请求审批并禁止会话放行。独立服务默认 `ask` 模式只读，写入需切到允许写入的模式。`auto_allow` 会跳过普通审批，须逐次确认时配置强制审批。
4. 领取成功后再执行。重连按 `host_snapshot` 核对已领取调用，结果未知时先核账。示例串行处理短调用，长任务另设可取消的执行器并监听 `tool_cancelled`。下线时注销工具并结清在途调用。

## 后台写回与维护

[write-back.ts](write-back.ts) 提供 `syncCompletedInputs` 与 `InputSink`。宿主实现游标存储、授权筛选和幂等写入。在扩展 `setup` 中订阅 `run_finished`，向后台队列投递会话 ID。进程启动或恢复时也调度一次同步。

同一会话串行消费，只写回成功运行中当前分支的用户文本。参考资料、工具回显、思考块和附件都排除。写入成功后推进游标，失败时保留旧游标并安排重试。切分支、删除会话或退出时中止旧任务。

纠错、删除、合并与过期清理由外部系统完成，内容变更后换版本键。卸载订阅和注销工具后，已入箱资料仍按原规则处理。已提交的内容按留存与撤回规则处理。
