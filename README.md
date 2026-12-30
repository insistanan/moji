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

## 对话附件

在输入框添加单文件、文件夹或压缩包。默认限制：单文件 256 MiB，文件夹或归档 1 GiB、5,000 个文件，累计展开 2 GiB、最多两层归档，单条消息 25 份资料，单个 PDF 2,500 页。对应环境变量依次为 MOJI_FILE_MIB、MOJI_BUNDLE_MIB、MOJI_FILES、MOJI_EXPANDED_MIB、MOJI_ATTACHMENTS、MOJI_PDF_PAGES。配置变更后重启服务并刷新页面。

发送、主动上传预览、收藏或撤回草稿备份时上传原件，分块大小 4 MiB。保留当前页面和草稿即可重试续传。服务器负责建立索引，已完成部分可先阅读。预览图按需生成。扫描件需支持图片的模型；Office 不运行宏或重算公式，单个内部 XML 最大 48 MiB。超过 24 MiB 的 HTML / Markdown 按源文本分块。选择目录前移除私密内容及指向外部的链接；浏览器可能无法识别链接。目录上传跳过点号开头的项目、node_modules、__MACOSX，不持续访问原目录。压缩包原件会完整保存。

支持 ZIP、7Z、RAR、TAR、GZ、XZ、BZ2 和常见组合格式。分卷请一次选齐；文件夹和多卷原件以 ZIP 下载。加密归档在发送前填写密码，不进模型请求或持久化密码；解出的内容按普通附件存储，不提供静态加密。7-Zip 为独立程序，许可证见 7zip-bin-full 各平台目录的 License.txt，源代码见 https://www.7-zip.org/ 和 https://github.com/ip7z/7zip 。运行服务的账号应限制权限，容器仅挂载 data，不挂载原件目录。请为索引、缓存、上传中间文件预留额外磁盘空间。

附件保存在 data/documents，备份须连同 data 下全部数据库一起复制。只有主动收藏才会在素材库独立保留；分支继承分叉点之前的附件。撤回切换可读路径，不等于物理删除；归档也不删除。没有对话树或素材引用的快照在保留期后由定时任务回收。普通 HTML 导出不包含原件和访问凭证。

## 远程设备访问（可选）

同一实例共用全部历史、附件、渠道和设置，**只供同一位用户或完全互信的设备使用**。不互信的用户必须使用独立进程、独立数据卷、不同访问域名和独立的访问控制。不要直接对外发布容器端口，也不要开放开发服务器。

1. 生产环境在宿主机使用带用户认证的 HTTPS 反向代理，保护整站（包括 API、事件流、静态资源）。后端仍只发布到本机回环。非容器部署固定 PORT，Docker 保留下面的端口映射，仅挂载 data。
2. 在服务环境变量或 Compose 旁的 .env 中同时设置 MOJI_ORIGIN（如 https://chat.example.org，无末尾斜杠）和 MOJI_PROXY_SECRET（32–128 个随机字母、数字、下划线或短横线，建议 32 字节安全随机数转十六进制）。不要提交密钥或把它发给浏览器。启用后只接受代理请求，取消两项才恢复本机直连。
3. 代理完成身份验证后，保留外部 Host（含非默认端口）与浏览器 Origin，**覆盖**请求头 X-Moji-Proxy 为相同的密钥。它只验证代理，不代替用户登录。上游指向 http://127.0.0.1:9882 或实际映射端口，关闭 SSE 缓冲，允许至少 16 MiB 请求并设置适当的长连接超时。只通过配置的 HTTPS 地址访问。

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
