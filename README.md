# gin-guard

`gin-guard` 是一个**纯反向代理**形态的 Web API 加密与反自动化网关：透明接入任意现有站点，无需修改上游业务代码，即可完成页面 SDK 自动注入、`412` 挑战与环境核验、业务 JS 字节码编译、模块化反自动化检测（**构建期代码注入**），以及基于时间的全 `POST` API 加密传输。

## 核心特性

- **纯反向代理接入**：业务页面与后端 API 继续使用原生 `fetch`、`XMLHttpRequest`、`navigator.sendBeacon` 和标准 HTTP 参数，代理层统一解密并转发。
- **全 POST 动态密钥传输**：所有同源 `/api/*` 请求（`GET`/`HEAD`/`POST`/`PUT`/`PATCH`/`DELETE`）统一转换为 `POST /api/<RSA-OAEP-256 时间密钥包>`，真实方法、路径、查询串、请求体与响应均使用 `dir` + `A256GCM` JWE 封装，配合原子 `SetNX` 防重放。
- **412 挑战与会话配对**：首次导航下发 `HttpOnly` 的 `GuardO` 与随机层数的字节码挑战页（`412`），浏览器完成环境核验并生成 `GuardP` 后重载放行。同一已验证会话保留最近 16 个有效 `GuardP`（并将当前携带的 `GuardP` 刷新保活），兼容查看页面源代码、刷新、多标签页与后退。
- **按会话随机化**：SDK 加密地址绑定当前 `GuardO`。每个会话随机排列七个同步检查槽位，跳过配置关闭的模块。Worker、启动钩子和依赖其他结果的检查保持原有顺序。后台预编译时随机改变模块排列、语法压缩选项、标识符和字符串池包装方式。每份 SDK 只从池中领取一次。
- **页面协议 v4**：页面帧首字节和会话记录的 `version` 均为 `4`，旧会话需要重新挑战。部署时同步更新 Go 网关、Node Worker 和前端源码。SDK 与加密 meta 一起插入，在字符集和 CSP 声明之后、首个 base 或业务脚本之前，按会话选择标题或普通 meta 前后的可用位置。仅有一个安全位置时使用该位置。
- **GuardP 派生**：每次导航生成新的 32 字节随机种子。会话方案指定 4～8 轮 SHA-256、SHA-384 或 SHA-512，每轮随机排列种子两半与上一轮摘要（首轮使用固定协议标识），最后取前 32 字节。Redis 或 SQLite 的页面记录保存方案和凭据摘要，挑战期为 5 分钟，核验通过后为 8 小时，正常整页导航续期。浏览器可以读取方案，服务端仍以 O/P 配对和配置的环境核验为准。
- **保留原始资源路径与上游缓存**：HTML 中仅中间件注入的 SDK 使用 `/~` 加密别名，上游原本的 `<script>`、`<link>`、`<img>` 等保持原始路径；静态资源及经编译的上游 JS 透传上游的 `Cache-Control`、`Expires`、`Vary`、`ETag`、`Last-Modified`、`If-None-Match`、`If-Modified-Since` 与 `304 Not Modified`。
- **模块化 JS 检测（代码注入控制）**：11 个前端检测模块在 `data/config.yml` 的 `checks` 下独立开关（除 `cdp_port` 默认 `false` 外其余默认开启）。关闭的模块在构建期直接不 `import`、不写入打包产物，而非运行时布尔判断。
- **业务 JS 保护**：内置基于字节码虚拟机的编译器（默认 `vmp`，可选 `standard` / `strong` / `layered`），并支持随机嵌套层数与可选源码反射模式。
- **可切换存储后端**：支持 `sqlite`（零依赖纯 Go，适合本地开发测试）与 `redis`（适合生产与多实例部署）。

## 目录结构

```text
gin-guard/
├── cmd/
│   └── proxy/              # 反向代理入口与端到端测试
├── guard/                  # Go 核心网关包（加解密、路由别名、HTML 注入、会话风控、存储）
├── internal/
│   ├── echo/               # 演示上游服务及内嵌静态资源（static/）
│   ├── run/                # YAML 配置加载校验、资源生命周期与 HTTP/HTTPS 启动
│   ├── testbrowser/        # 浏览器测试夹具
│   └── testredis/          # 隔离测试用临时 Redis 启动器
├── web/
│   ├── build.mjs           # 按启用模块生成虚拟注册表并打包 SDK 的构建器
│   ├── client.js           # 浏览器 SDK 主入口（fetch/XHR/sendBeacon 加密接管）
│   ├── page.js             # 页面引导、412 挑战解释器与加密环境核验
│   ├── checks/             # 11 个独立检测模块 + 公共工具与 Worker 运行器
│   └── test/               # 前端单测、集成测试与 Playwright Chrome 测试
├── compiler/
│   ├── worker.mjs          # 常驻 Node 编译/混淆 Worker（支持按需打包 guard.js）
│   ├── worker.test.mjs     # Worker 单元测试
│   └── vmp/                # JS 字节码编译器与运行时
├── data/
│   └── config.yml          # 代理主配置文件（SQLite 文件与日志由 .gitignore 忽略）
├── package.json
├── go.mod
└── README.md
```

## 环境要求

- Go 1.25+
- Node.js 20+（本机验证环境为 Node.js 24）
- SQLite 模式无需额外服务；Redis 模式需要 Redis 6+

## 快速开始

### 1. 安装依赖

```sh
npm ci
go mod download
```

代理启动时会自动通过常驻 Node Worker 按 `data/config.yml` 中的 `checks` 动态构建并混淆 `guard.js`。如需单独生成本地调试产物 `public/guard.js`，可执行：

```sh
npm run build
```

### 2. 配置上游并启动代理

在 [data/config.yml](data/config.yml) 中将 `upstream` 指向目标上游服务（默认 `http://127.0.0.1:9000`），然后启动反向代理（默认监听 `127.0.0.1:8080`，默认使用 SQLite `data/guard.db`）：

```sh
go run ./cmd/proxy
# 或指定自定义配置文件
go run ./cmd/proxy -config /path/to/config.yml
```

通过浏览器打开 `http://127.0.0.1:8080/`，在开发者工具网络面板中可以看到：

- 首次访问返回 `412` 并下发挑战脚本，核验通过写入 `GuardP` 后自动重载为 `200`。
- 页面向同源 `/api/*` 发起的请求在网络面板中均表现为 `POST /api/<基于时间的加密密钥>`，查询串为空，请求体与响应体均为 `application/jose`。
- 直接访问未加密的 `/api/*` 路径会返回 `405`。

## 配置说明（`data/config.yml`）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `addr` | `"127.0.0.1:8080"` | 反向代理监听地址 |
| `upstream` | `"http://127.0.0.1:9000"` | 目标上游地址（协议 + 主机 + 可选端口） |
| `store_type` | `"sqlite"` | 存储后端：`"sqlite"` 或 `"redis"` |
| `sqlite_path` | `"data/guard.db"` | SQLite 数据库路径（自动创建父目录） |
| `redis_url` | `"redis://127.0.0.1:6379/0"` | Redis 连接串（多实例需共用同一库） |
| `js_ttl` | `"60s"` | 会话 SDK 绑定、浏览器缓存及业务 JS 缓存时长（至少 `1s`） |
| `sdk_pool_size` | `16` | 每实例的 SDK 库存上限，允许 1～512 |
| `sdk_workers` | `1` | 后台 SDK 编译进程数，允许 1～8，不能超过库存上限 |
| `proxy_js` | `true` | 是否改写/编译上游 HTML 内联脚本与外链 JS（SRI 校验站点可设为 `false`） |
| `js_require_cookie` | `true` | 透传/代理上游 JS 请求时是否要求携带已验证的 `GuardO`/`GuardP` Cookie（未通过时返回 `412`） |
| `js_obfuscation` | `"vmp"` | 业务 JS 保护模式：`vmp`、`standard`、`strong`、`layered` |
| `vmp_depth` | `"random"` | VMP 嵌套层数：`"random"`（5~10 层）或 `1`~`10` 的整数 |
| `vmp_reflection` | `"off"` | VMP 源码反射：`"off"`（不下发原文）或 `"source"` |
| `navigator_check` | `"strict"` | 风控模式：`strict` / `antitamper` / `log` / `off` |
| `risk_threshold` | `50` | 触发 `403` 拦截的风险分阈值 |
| `guard_key_file` | `""` | RSA 私钥 PEM 文件（至少 2048 位）；留空启动时临时生成 |
| `tls_cert_file` / `tls_key_file` | `""` | HTTPS 证书链与私钥路径，启用时须同时填写 |

### 风控模式（`navigator_check`）

- `strict`（默认）：篡改/Hook、补环境、跨上下文不一致、自动化框架特征与软信号叠加达到 `risk_threshold` 即返回 `403`。
- `antitamper`：仅拦截篡改/Hook/补环境/跨上下文不一致与蜜罐触发；自动化特征仅记录日志（适合与自动化回归测试配合）。
- `log`：仅记录命中项与风险分，不拦截请求。
- `off`：关闭环境核验与风险分检查。

### 前端检测模块（`checks`）

除 `cdp_port` 默认 `false` 外，其余模块默认 `true`。设为 `false` 后，[web/build.mjs](web/build.mjs) 会在构建期通过虚拟注册表剔除该模块的 `import` 与对应代码（关闭 `navigator` 和 `fingerprint` 时连 Blob Worker 代码都不会打入）：

| 模块名 | 对应文件 | 检测内容 |
| --- | --- | --- |
| `navigator` | [web/checks/navigator.js](web/checks/navigator.js) | `webdriver` 描述符与 native code 反 Hook、原型篡改、只读性、iframe / Worker 一致性与 `plugins`/`mimeTypes` 摘要 |
| `automation` | [web/checks/automation.js](web/checks/automation.js) | Selenium/CDC、Playwright/CDP、PhantomJS、Nightmare、TestCafe、Katalon、CefSharp、Electron、pywebview、爬虫钩子与事件陷阱 |
| `emulation` | [web/checks/emulation.js](web/checks/emulation.js) | jsdom、RSVM、sdenv、ParseHub、ES6 `Event` 类与空桩函数特征 |
| `devtools` | [web/checks/devtools.js](web/checks/devtools.js) | 控制台 API、`console.log`/`table` 篡改与 `Error.stack` getter 陷阱 |
| `antihook` | [web/checks/antihook.js](web/checks/antihook.js) | `window`/`document` 只读性、`Function`/`apply`/`eval`/`createElement` 反 Hook 与 `Math.random` 常量检查 |
| `canvas` | [web/checks/canvas.js](web/checks/canvas.js) | Canvas API 原生形态、像素完整性校验与双画布抗噪点检测 |
| `fingerprint` | [web/checks/fingerprint.js](web/checks/fingerprint.js) | WebGL/时区 Worker 跨线程一致性、软件渲染检测与媒体编解码/`matchMedia`/`screen`/存储综合指纹 |
| `honeypot` | [web/checks/honeypot.js](web/checks/honeypot.js) | 离屏隐藏蜜罐 DOM（仅在 `200` 业务页面挂载） |
| `behavior` | [web/checks/behavior.js](web/checks/behavior.js) | `isTrusted` 交互事件统计与页面可见性变化计数 |
| `cdp_port` | [web/checks/cdp_port.js](web/checks/cdp_port.js) | 本机 CDP 远程调试端口探测（`127.0.0.1:9222/json`，默认 `false`，开启后仅在 `200` 业务页面执行） |
| `anti_debug` | [web/checks/anti_debug.js](web/checks/anti_debug.js) | 主动反调试（原生 `debugger` 定时与采集期断点及暂停耗时检测，不依赖 `eval`） |

修改 `checks` 后重启代理即可生效。也可以用 CLI 预览或输出自定义组合的 SDK：

```sh
node web/build.mjs --checks=navigator,antihook,cdp_port --outfile=public/guard.js
# 或直接读取指定配置文件
node web/build.mjs --config=data/config.yml --outfile=public/guard.js
```

### SDK 预编译池

启动时先生成两份（容量为 1 时生成一份），随后独立的 Node 进程并行补满库存。每次取出一份就释放一个编译空位，满池后暂停。编译失败按 1～30 秒退避重试。业务脚本有独立的编译队列。

首次请求 SDK 时分配版本。SQLite 或 Redis 按会话缓存完整脚本，`js_ttl` 到期后再次请求会领取新版本。取出的脚本永不放回池中。分配时通过 `SetNX` 对脚本摘要去重，保留至少 8 小时或一个 `js_ttl`，取较长者。多实例应共享 Redis 并保持检测配置一致。同一会话跨实例同时首取时，以先写入的版本为准，其余丢弃。

库存耗尽且没有命中会话缓存时，SDK 请求返回 `503` 和 `Retry-After: 1`，当前页面可能需要刷新。按突发期间预计新增的 SDK 领取数设置库存，按持续领取速率调整编译进程数。增大池只能容纳更多突发请求。估算内存时，除了库存和 Node 进程，还要计入存储后端在 `js_ttl` 内缓存的每份脚本。

## 测试与验证

```sh
# 1. 构建默认全量 SDK（可选）
npm run build

# 2. 运行全部 JS 单元测试（含按需代码注入测试、Worker 测试与 VMP 测试）
npm test

# 3. Go 静态检查与竞态检测测试（涵盖 SQLite / Redis 双后端）
go vet ./...
go test -race -count=1 ./...

# 4. 真实无头 Chrome 端到端测试（需要本机 Chrome 与 playwright-core）
npm run test:chrome
```

## 常用命令行工具

```sh
# 单独使用 VMP 编译一个 JS 文件（末尾数字为嵌套层数 1~10）
npm run vmp -- input.js output.vmp.js 5

# 使用本地 Test262 套件回归验证 VMP 语义
npm run test:test262 -- /path/to/test262
```

## 注意事项

- 代理默认监听 HTTP 仅适合本地验证；生产环境请同时配置 `tls_cert_file`、`tls_key_file` 与稳定的 `guard_key_file`（至少 2048 位 RSA PEM），并限制明文上游的网络访问。
- 加密传输上限：解密后的查询串不超过 `8192` 字节，POST 密文体不超过 `2 MiB`，单次业务响应不超过 `8 MiB`；不支持 SSE / 长连接或同步 XHR。
- 浏览器仍可通过调试工具看到最终解密的 DOM 与业务数据，前置混淆与检测仅提高分析与自动化成本，不能替代服务端鉴权与权限校验。
- 本地开发目录 `dev/`、`data/*.db*`、`public/guard.js` 与密钥文件均已在 `.gitignore` 中排除。
