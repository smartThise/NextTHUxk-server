# NextTHUxk Server

NextTHUxk 的独立选课工作台。前端同步浏览器扩展 2.4.0 和 PR #55 的志愿修复，包含在线搜索、课余量、已选与候补、暂存草稿、差量提交和 AI 排课。浏览器扩展的更新入口替换为 Server 的版本与源码页。

Server 模式由运行 Node 的机器访问校园服务。希望教务流量从自己设备发出时，可以在本机运行 Server。部署到 PaaS 后，校园流量走 PaaS 出口。

## 本地启动

```sh
npm ci --ignore-scripts
npm start
```

使用 Node.js 22.18 或更高版本。浏览器访问 `http://127.0.0.1:3456`。`/health` 检查程序存活，`/source` 显示前后端源码下载地址、提交号和 SHA-256。`npm test` 使用匿名模拟校园响应验证登录、二次认证、请求边界、选课请求及源码一致性。

## 版本与审计

`public/workbench/origin.json` 记录同步的插件提交。更新时在本机运行 `npm run sync:plugin -- /path/to/NextTHUxk <commit>`。同步脚本复用插件的业务脚本和样式，只替换宿主、存储、课程请求入口和更新入口。

每次启动生成可下载的源码包和逐文件校验清单。归档只包含构建需要的代码、静态资源、测试与依赖锁文件。对部署方的额外信任可以通过对照公开提交、自行构建和核验部署记录来降低。

浏览器用校园认证返回的公钥加密密码，Server 接收密文，密码明文留在浏览器的登录流程中。浏览器的 Cookie 仅保存随机会话标识。登录中的会话有效期为 10 分钟，已完成的会话有效期为 8 小时。认证与教务的请求目标受固定白名单限制，验证码由用户主动提交。

## 0 元托管

### Cloudflare Workers 主站

[主站](https://thuxk.pages.dev/) 通过 Pages Functions 的 `NEXTTHUXK` Service Binding 接入 Worker。连接后仍使用 `thuxk.pages.dev` 访问页面、认证接口与源码。入口代码在 `pages/_worker.js`。

先运行 `npm ci` 和 `npm run build`。Worker 配置在 `wrangler.jsonc`，使用 Workers 免费档和 SQLite Durable Objects。将 32 字节随机值做 Base64 编码，保存为 Worker secret `CAMPUS_STATE_KEY`，将 `PUBLIC_ORIGIN` 设为 Pages 站点的 HTTPS 地址，再部署 Worker。会话存储使用 AES-GCM 加密，实例重启后可以恢复未过期的会话。超过有效期的会话会在后台清除。

### Render 备用站

[备用站](https://nextthuxk-server.onrender.com/) 使用独立会话。`render.yaml` 声明 Free Web Service，默认使用 Render 给出的 HTTPS 地址。Node 进程休眠或重启后需要重新登录。可以用 `PUBLIC_ORIGIN` 覆盖地址，用 `STORAGE_SCOPE_KEY` 保持浏览器中暂存和草稿的账号分区稳定。

### 其他 Node.js 托管

现有版本可以在支持 Node.js 22.18 以上的免费托管上运行。使用单实例，设置 `PUBLIC_ORIGIN` 为实际访问的 HTTPS 网址，并在平台支持时把 `/health` 设为存活检查。可通过环境变量设置并保留 `STORAGE_SCOPE_KEY`，便于同一部署继续读取浏览器中的暂存和草稿。如果部署环境没有 `.git`，`SOURCE_REVISION` 可以标记部署提交。

### 不绑卡的个人部署

[alwaysdata Free](https://www.alwaysdata.com/en/offers/) 面向个人用途，提供免费 `alwaysdata.net` 地址、256 MB 内存和 1 GB 空间。上传或拉取仓库，选用 [Node.js 24](https://help.alwaysdata.com/en/docs/web-hosting/languages/nodejs/configuration/)，在仓库目录运行 `npm ci --ignore-scripts`，然后用 `HOST` 和 `PORT` 指定面板为该站点分配的监听地址和端口，启动命令为 `npm start`。设置 [Idle time 为 `0`](https://help.alwaysdata.com/en/docs/web-hosting/sites/misc/) 可停用闲置停机。平台维护期间进程仍可能重启，免卡账号可能启用 [受限模式](https://help.alwaysdata.com/en/docs/admin-billing/profile/restricted-mode/)。

### 接受验卡的免费容器

[Northflank Developer Sandbox](https://northflank.com/pricing) 的免费配额包含常驻服务，开通需要验证付款方式。留在 Sandbox 计划内，用仓库的 Dockerfile 建立一个 [Combined Service](https://northflank.com/docs/v1/application/getting-started/build-and-deploy-your-code)，将 `3456` 设为 [公开 HTTP 端口](https://northflank.com/docs/v1/application/network/configure-ports)，用平台分配的 HTTPS 地址设置 `PUBLIC_ORIGIN`。

以上是官方计划和配置说明。部署前先实测校园网、手机网络访问站点的速度，以及托管平台到清华认证入口的连通性。Server 模式运行在托管端时，教务请求走平台出口。本地直发需要让执行端运行在用户设备上。

## License

MIT。浏览器加密组件的许可证随源码包一起提供。
