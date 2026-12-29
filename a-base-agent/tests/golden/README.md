# 离线评测用法

这里保存配额降级、循环止损和压缩的合成轨迹。`npm run test:replay` 单独运行回放，`npm run test:seed` 也包含这组用例。录制与重跑示例见 [replay.test.ts](../agent/replay.test.ts)。

## 选择轨迹

- **成功的主模型调用**可以使用完整的会话 JSONL。[replayModel(dir, id)](../replay.ts) 根据 `done` 和已提交的助手消息恢复内容块顺序。网络分片与时间间隔不会复现。
- **压缩或流内错误**需要专门录制。创建一个 `recordModel(dir, id)`，用它的 `wrap(adapter)` 分别包装主备模型，串行运行后等待 `flush()`。录制中断或上游直接抛异常会导致录制失败。录制器只保存响应，提交前仍须清除工具参数和回复中的敏感信息。

## 重跑与判定

按协议注入同一回放对象的 `adapter(protocol)`，只注册隔离的测试工具。用 `assertConsumed()` 检查调用次数和终止事件，再用 `evaluate(events, expectations)` 判断本次运行的事件。

步数按 `turn_started` 计，token 按所有 `model_call_finished` 的用量合计，缺报时预算断言失败。禁调断言可发现模型尝试调用被禁工具，实际执行权限仍由宿主控制。
