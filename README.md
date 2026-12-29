# 墨叽

本地对话与 HTML 导出工具。使用 Node.js 24+，在项目根目录运行（Windows PowerShell）：

```powershell
npm ci
npm run dev
```

打开 `http://127.0.0.1:3210`，在设置中连接对话模型。可用 `$env:PORT` 修改端口。生产模式先运行 `npm run build` 生成 `web/dist`，再运行 `npm start`。

## 代码入口

- `web/src/main.tsx` 挂载 React，`App.tsx` 协调当前对话、导航与弹窗。`home/` 负责首页水墨风景与交互；`chat/` 管理输入、权限、撤回与实时快照；`reading/` 渲染回答、来源和内容库；`export/` 分别负责内容截取、文档构造和预览。`settings/` 管理连接和偏好，`ui/` 放跨功能复用的界面元素。
- `web/src/api.ts` 集中访问 HTTP 与 SSE。`styles/index.css` 决定样式加载顺序；导出的独立文档单独内联 `pictureLayout.css` 和 `exportDocument.css`。
- `shared/requests.ts` 定义请求校验和推导类型；`shared/contracts.ts` 定义公开数据与 SSE 事件。修改接口时同步更新服务端路由和前端调用，密钥不属于公开配置。
- `server/main.ts` 负责启动与关闭。`http/` 处理 HTTP、错误和 SSE 连接；`chat/` 处理会话操作、列表索引、消息投影与本地状态；`agent.ts` 对接 `a-base-agent/` 内核，`providers/` 处理外部服务协议。

## 维护

`npm run format` 格式化应用源码，`npm run format:check` 只检查格式，`npm run typecheck` 执行 TypeScript 类型检查。`a-base-agent/` 使用自己的工程配置。

`data/` 包含对话数据库、图片及明文密钥文件 `connections.json`，不要提交或分享。备份时先停止服务，再复制整个目录。
