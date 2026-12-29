# 墨叽

本地单用户 AI 对话与 HTML 导出工具。首次打开后，在设置中连接对话模型。服务默认使用 `http://127.0.0.1:9882`，不提供多用户登录，请勿直接暴露到公网。

## 免安装便携版

从 [Releases](https://github.com/insistanan/moji/releases) 下载与系统及 CPU 匹配的 `Moji-*` 压缩包，不是 GitHub 自动附带的 Source code。完整解压到可写目录，不需要另装 Node.js。

| 平台 | 架构 | 启动方式 |
| --- | --- | --- |
| Windows | x64 | 双击 `Moji.cmd` |
| macOS | Apple Silicon (arm64)、Intel (x64) | 双击 `Moji.command` |
| Linux | x64、arm64（glibc） | 进入解压目录执行 `./moji` |

启动后自动打开浏览器，保留终端窗口，按 `Ctrl+C` 退出。再次启动同目录的便携版会打开已有服务。没有桌面环境时可设置 `MOJI_OPEN=0`。未设置 `PORT` 时从 9882 依次尝试至 9897，再由系统分配；指定 `PORT` 则严格使用该端口。以终端显示的地址为准。

对话、图片和渠道配置放在启动器旁的 `data/`，与启动时终端所在目录无关。更新前停止程序并备份 `data/`，再替换 `app/` 和启动脚本。归档、清单进度、固定卡片及部分偏好仍在浏览器本地存储，浏览器、主机名或端口变化后不会自动同步。

## Docker Compose

下载 Release 附带的 `compose.yaml`，在同一目录创建 `data/`。Release 中的文件固定镜像版本；仓库中的文件默认使用 `ghcr.io/insistanan/moji:latest`。

```powershell
# Windows PowerShell + Docker Desktop
New-Item -ItemType Directory -Force data
docker compose up -d
```

```sh
# Linux / macOS，使用普通用户运行
mkdir -p data
MOJI_UID=$(id -u) MOJI_GID=$(id -g) docker compose up -d
```

容器固定监听 9882，只发布到宿主机回环地址。端口映射由 Docker 在应用启动前建立，不会自动换端口。若宿主机端口已占用，在 `compose.yaml` 旁的 `.env` 写入 `MOJI_PORT=9883` 后重新启动，访问 `http://127.0.0.1:9883`。容器默认 UID/GID 为 `1000:1000`，可将 `MOJI_UID` 和 `MOJI_GID` 一并写入 `.env`，确保 `./data` 对该用户可写。不要让多个进程或容器同时使用同一份数据。

本地构建镜像可执行 `docker build -t moji:local .`，将 `MOJI_IMAGE=moji:local` 写入 `.env` 后使用同一份 Compose 文件。首次公开分发前在 GitHub Packages 确认镜像可见性；私有镜像需要先登录 GHCR。

## 源码与构建

使用官方 Node.js 24 LTS，在项目根目录运行（Windows PowerShell）：

```powershell
npm.cmd ci
npm.cmd run dev
```

- `npm run build`：Vite 构建 `web/dist`，esbuild 将服务端和底座打包到 `server/dist/main.mjs`。随后使用 `npm start`，数据在项目的 `data/`。
- `npm run package`：在当前系统构建便携包到 `release/`，包含当前 Node 运行时及相应架构的生产依赖。需要 npm、系统 tar 和可用的依赖下载源。`MOJI_VERSION` 控制文件名中的版本，默认 `local`。
- `docker build -t moji:local .`：多阶段构建，仅复制运行所需文件，不复制本地 `data/`。

## 发布

提交所有发布文件后，推送分支并推送新版本 Tag，例如：

```powershell
git push -u origin main
git tag -a v1.0.0 -m '墨叽 v1.0.0'
git push origin v1.0.0
```

`.github/workflows/release.yml` 仅使用 Windows 和 Ubuntu runner。Ubuntu x64 在生成 Linux 包的同时复用前后端产物，下载同版本的 macOS Node.js 运行时并核对官方 SHA-256 清单，按目标架构安装原生依赖，分别生成 Apple Silicon 和 Intel 包。也可在 Linux 上运行 `MOJI_INCLUDE_MACOS=1 npm run package`。此流程不在 macOS 上运行应用，不包含桌面代码签名或公证。

便携包构建完成后，工作流推送 `linux/amd64` 和 `linux/arm64` 镜像到 GHCR，最后创建带 `compose.yaml` 和 `SHA256SUMS.txt` 的 Release。`v1.0.0-rc.1` 等预发布 Tag 不会覆盖 `latest`。

在仓库 **Settings → Actions → General** 确认允许使用 `actions/*` 和 `docker/*`。默认 Workflow permissions 可保持只读，工作流只对镜像任务申请 `packages: write`，对 Release 任务申请 `contents: write`。查看某次运行的任务日志，在 **Set up job → GITHUB_TOKEN Permissions** 核对该任务的实际权限。

## 代码入口

- `web/src/main.tsx` 挂载 React，`App.tsx` 协调当前对话、导航与弹窗。`home/` 负责首页水墨风景与交互；`chat/` 管理输入、权限、撤回与实时快照；`reading/` 渲染回答、来源和内容库；`export/` 分别负责内容截取、文档构造和预览。`settings/` 管理连接和偏好，`ui/` 放跨功能复用的界面元素。
- `web/src/api.ts` 集中访问 HTTP 与 SSE。`styles/index.css` 决定样式加载顺序；导出的独立文档单独内联 `pictureLayout.css` 和 `exportDocument.css`。
- `shared/requests.ts` 定义请求校验和推导类型；`shared/contracts.ts` 定义公开数据与 SSE 事件。修改接口时同步更新服务端路由和前端调用，密钥不属于公开配置。
- `server/main.ts` 负责启动与关闭。`http/` 处理 HTTP、错误和 SSE 连接；`chat/` 处理会话操作、列表索引、消息投影与本地状态；`agent.ts` 对接 `a-base-agent/` 内核，`providers/` 处理外部服务协议。

## 维护

`npm run format` 格式化应用源码，`npm run format:check` 只检查格式，`npm run typecheck` 执行 TypeScript 类型检查。`a-base-agent/` 使用自己的工程配置。

`data/` 包含对话数据库、图片及明文密钥文件 `connections.json`，不要提交或分享。备份时先停止服务，再复制整个目录。
