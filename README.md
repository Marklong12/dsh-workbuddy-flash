# dsh-workbuddy-flash

DeepSeek Harness（DSH）插件：在本机启动一个 **OpenAI 兼容的反向代理**，把 WorkBuddy / CodeBuddy 订阅里的 **DeepSeek-V4.1-Flash**（`deepseek-v4.1-flash`）API 暴露成标准的 `/v1/chat/completions` 服务，供 DSH 自身、Codex、OpenAI SDK 或其他客户端直接调用。

> 非官方项目，与腾讯 / WorkBuddy / CodeBuddy / DeepSeek 无关。仅用于调用你本人已登录、已合法订阅的账号；请勿用于绕过计费、共享账号或对外提供服务。

## 工作原理

```
  OpenAI 兼容客户端（DSH / Codex / SDK / curl）
                │  POST /v1/chat/completions  (Bearer <本地 apiKey>)
                ▼
  ┌──────────────────────── 本插件（DSH 进程内）────────────────────────┐
  │  HTTP 代理 127.0.0.1:8787                                          │
  │   ├─ 校验本地 apiKey                                               │
  │   ├─ 模型别名解析  deepseek-flash → deepseek-v4.1-flash             │
  │   ├─ 读取 ~/.local/share/.../CodeBuddyExtension/.../auth/*.info    │
  │   │    （过期则在内存中刷新 accessToken，不写回磁盘）                │
  │   └─ 组装官方客户端身份头，始终以流式请求上游                        │
  └────────────────────────────────────────────────────────────────────┘
                │  POST {endpoint}/v2/chat/completions   (Bearer <accessToken>)
                ▼
  WorkBuddy / CodeBuddy 上游
   ├─ 国内 CLI   https://copilot.tencent.com
   ├─ 国内桌面   https://www.workbuddy.cn
   ├─ 国际 CLI   https://www.codebuddy.ai
   └─ 国际桌面   https://www.workbuddy.ai
```

- 上游协议本身与 OpenAI Chat Completions 基本一致（SSE 流式、`content` / `reasoning_content` / `tool_calls` / `usage` 增量），本插件做的是鉴权、身份头、别名映射与流式/非流式适配。
- 为了稳定，**发往上游的请求总是 `stream: true`**；客户端要非流式时在本地把 SSE 聚合成一个 `chat.completion` 返回。这一点与主流 WorkBuddy 反代实现一致。

## 功能

- `GET /v1/models`、`POST /v1/chat/completions`（流式 + 非流式、工具调用、推理内容 `reasoning_content`）
- 自动发现 WorkBuddy 桌面端 / CodeBuddy CLI 的登录凭证；支持 `config.accessToken` 或 `WORKBUDDY_ACCESS_TOKEN` 环境变量
- accessToken 过期时用 refreshToken 在内存中自动刷新（不修改客户端登录文件）
- 下游 API Key 校验（Bearer / `x-api-key`）、CORS 可选、仅默认监听 `127.0.0.1`
- 零运行时依赖；作为 DSH bundle 插件随 `dsh web` 启动，随插件卸载自动关闭
- 也可脱离 DSH 独立运行（便于调试）：`node lib/standalone.js config.json`

## 前置条件

- Node.js `>= 22.19`（DSH 0.4 的要求）
- DSH `>= 0.3.0-0 < 0.5.0-0`（已在 `0.4.0-rc.2` 实测加载）
- 本机已登录 WorkBuddy 桌面端或 CodeBuddy CLI，凭证文件存在（见下文「凭据」）

## 安装

### 方式一：本地目录链接（开发 / 自用）

```bash
git clone https://github.com/Marklong12/dsh-workbuddy-flash.git
cd dsh-workbuddy-flash
dsh plugin --profile web add link:/绝对路径/dsh-workbuddy-flash
# 或 github 源（仓库公开后）：
# dsh plugin --profile web add "github:Marklong12/dsh-workbuddy-flash#main"
```

安装后重启 DSH，终端会出现：

```
[dsh-workbuddy-flash] v0.1.0 listening on http://127.0.0.1:8787 (OpenAI-compatible: http://127.0.0.1:8787/v1, model: deepseek-v4.1-flash)
```

验证组合树：

```bash
dsh web --dump-config | grep -A2 'workbuddy-flash-proxy'
```

### 方式二：手动挂载（不装进 profile）

在任意 `cordis.yml` / `--patch` 文件里加：

```yaml
- insert:
    - id: workbuddy-flash-proxy
      name: '/绝对路径/dsh-workbuddy-flash/lib/index.js'
```

## 配置

在 profile 的 `cordis.patch.yml`（如 `~/.dsh/profiles/web/cordis.patch.yml`）里按行 id 覆盖配置。**注意 patch 的 `config` 是整行替换**，没写的字段会回到默认值：

```yaml
- id: workbuddy-flash-proxy
  name: dsh-workbuddy-flash
  config:
    port: 8787
    apiKey: sk-local-change-me   # 下游客户端必须携带这个 key
    model: deepseek-v4.1-flash
```

改动该文件后 DSH 会热重载插件（实测无需手动重启）。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `host` | `127.0.0.1` | 监听地址。绑到非回环地址时请务必设置 `apiKey` |
| `port` | `8787` | 监听端口；`0` 表示随机端口（实际端口写入日志） |
| `apiKey` | 空 | 下游鉴权 key（`Authorization: Bearer ...` 或 `x-api-key`）。为空则本机免鉴权 |
| `model` | `deepseek-v4.1-flash` | `/v1/models` 主模型；请求未带 `model` 时使用 |
| `modelAliases` | `deepseek-flash` 等见下 | 客户端模型名 → 上游模型 id |
| `extraModels` | `[]` | 额外在 `/v1/models` 暴露的模型 id（原样透传上游） |
| `upstreamEndpoint` | 空 | 强制上游地址；为空则按凭证域名自动选择（调试/测试用） |
| `accessToken` | 空 | 静态 accessToken；优先于凭证文件。也可用环境变量 `WORKBUDDY_ACCESS_TOKEN` |
| `refreshToken` | 空 | 静态 refreshToken（配合 `accessToken`，支持过期刷新）；或 `WORKBUDDY_REFRESH_TOKEN` |
| `domain` | 空 | 静态凭证的域名，如 `www.workbuddy.cn`；或 `WORKBUDDY_DOMAIN` |
| `credentialFile` | 空 | 指定 `.info` 文件或目录；为空则自动扫描平台默认 auth 目录 |
| `credentialDirs` | `[]` | 额外扫描的凭证目录 |
| `accountUid` | 空 | 多账号时指定使用哪个 uid；或 `WORKBUDDY_UID` |
| `autoRefresh` | `true` | accessToken 快过期/已过期时在内存中刷新 |
| `refreshMarginMs` | `120000` | 提前多久刷新 |
| `requestTimeoutMs` | `600000` | 上游请求超时（长上下文/推理模型建议保持较大） |
| `maxBodyBytes` | `52428800` | 请求体上限（50MB，图片/长上下文场景） |
| `cors` | 空 | 允许的跨域来源，如 `*` 或 `http://localhost:3000`；为空不下发 CORS 头 |
| `verbose` | `false` | 打印每个代理请求的耗时与状态 |
| `client.cliVersion` | `2.191.1` | 上游身份头 `User-Agent` / `X-IDE-Version` 的 CLI 版本 |
| `client.workbuddyVersion` | `5.13.1` | 桌面端（WorkBuddy profile）身份头版本 |

默认模型别名：

```json
{
  "deepseek-flash": "deepseek-v4.1-flash",
  "deepseek-flash-latest": "deepseek-v4.1-flash",
  "flash": "deepseek-v4.1-flash",
  "deepseek-v4.1-flash-sg": "deepseek-v4.1-flash"
}
```

## 凭据

按以下优先级解析：

1. 配置 `accessToken` 或环境变量 `WORKBUDDY_ACCESS_TOKEN`
2. `credentialFile` / `credentialDirs` 指定目录下的 `*.info`
3. 平台默认目录（WorkBuddy 桌面端与 CodeBuddy CLI 共用）：

| 平台 | 路径 |
| --- | --- |
| Linux | `~/.local/share/CodeBuddyExtension/Data/Public/auth`（遵循 `XDG_DATA_HOME`） |
| macOS | `~/Library/Application Support/CodeBuddyExtension/Data/Public/auth` |
| Windows | `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth` |

`.info` 文件形如：

```json
{
  "account": { "uid": "10001", "type": "personal", "enterpriseId": "" },
  "auth": {
    "accessToken": "eyJ...",
    "refreshToken": "...",
    "domain": "www.workbuddy.cn",
    "expiresAt": 1790000000000
  }
}
```

行为说明：

- 文件变化（mtime/size）会自动重新读取，桌面端刷新后的新 token 立即生效。
- 过期时调用 `{endpoint}/v2/plugin/auth/token/refresh`（`X-Refresh-Token`、`X-Auth-Refresh-Source: plugin`），新 token 只保存在进程内存；**不会写回 `.info`**，避免破坏桌面端登录态。
- 没有任何可用凭证时，`/v1/chat/completions` 返回 `503`，错误码 `workbuddy_credential_missing`，并给出实际扫描的路径。

## 客户端接入

### curl

```bash
# 流式
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-local-change-me" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-flash",
    "stream": true,
    "messages": [{"role": "user", "content": "用一句话介绍你自己"}]
  }'

# 非流式
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-local-change-me" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"你好"}]}'
```

### 让 DSH 自己使用这个模型

把代理注册成 DSH 的 OpenAI 兼容 provider（完整示例见 [`examples/dsh-settings.yaml`](examples/dsh-settings.yaml)）：

```yaml
# ~/.dsh/settings.yaml
llm-pi-ai:
  providers:
    workbuddy:
      apiKeyEnv: WORKBUDDY_PROXY_KEY
      api: openai-completions
      baseURL: http://127.0.0.1:8787/v1
      models:
        - id: deepseek-v4.1-flash
        - id: deepseek-flash

agent-default-model:
  provider: workbuddy
  model: deepseek-v4.1-flash
```

并在启动 DSH 的环境里 `export WORKBUDDY_PROXY_KEY=sk-local-change-me`（与插件 `apiKey` 一致）。

### 其他客户端

任何支持 OpenAI Chat Completions 的客户端，填 `Base URL = http://127.0.0.1:8787/v1`，API Key 填插件 `apiKey`，模型填 `deepseek-v4.1-flash` 或 `deepseek-flash` 即可。

## 接口

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/` | 否 | 插件名、版本、支持的端点 |
| GET | `/health` | 否 | 运行状态与凭证可用性（配置了 `apiKey` 时不返回 uid） |
| GET | `/v1/models` | 是 | OpenAI `list` 模型列表（主模型 + 别名 + `extraModels`） |
| POST | `/v1/chat/completions` | 是 | OpenAI Chat Completions；支持 `stream`、`tools`、多模态内容原样透传 |

未实现（会返回 404）：`/v1/messages`（Anthropic）、`/v1/responses`、`/v1/completions`、embeddings 等。请求体除 `developer` 角色被改写为 `system`、`stream`/`stream_options.include_usage` 被强制设置外，其余字段（`tools`、`tool_choice`、`temperature`、`max_tokens`、图片内容块等）原样透传给上游。

错误格式：

- 代理自身错误：OpenAI 风格 `{"error":{"message","type","code"}}`
- 上游返回 OpenAI 风格错误体：原状态码 + 原错误体透传
- 上游返回非 OpenAI 错误体：原状态码 + 包装成 `{"error":{"type":"upstream_error","code":"upstream_error","message":"WorkBuddy upstream returned HTTP ..."}}`

## 安全与合规

- 默认只监听 `127.0.0.1`；需要局域网/远程访问时请自己加 TLS 反向代理，并设置 `apiKey` 与 `cors`，不要直接暴露明文 HTTP。
- 插件只读取你本机的 WorkBuddy / CodeBuddy 登录凭证，不会上传、打印或写入任何 token；日志只包含请求路径、模型名和耗时。
- 使用非官方反代接口可能在你账号的订阅协议或服务条款之外，请自行评估风险；上游接口/客户端版本变化也可能导致失效。版本头可通过 `client.cliVersion` / `client.workbuddyVersion` 跟进。
- 不要用多账号轮换、绕过限流等方式滥用服务。

## 开发与测试

```bash
npm test                      # 12 个离线用例：mock 上游、流式/非流式、工具调用、刷新、错误透传
node lib/standalone.js        # 不启动 DSH，直接在本机 8787 跑代理（默认读环境变量/本机凭证）
```

测试覆盖：

- `/v1/models`、下游鉴权
- 上游请求头（`Authorization`、`X-Domain`、`X-User-Id`、`X-IDE-Type`、`User-Agent`、`X-Conversation-ID`）与请求体（别名、`stream:true`、`developer`→`system`）
- SSE 行缓冲（跨 chunk 切分、CRLF）、别名回写、`[DONE]`
- 非流式聚合（`content`、`reasoning_content`、`tool_calls`、`usage`）
- 过期 token 自动刷新且只刷一次、缺失凭证 503、上游 429/401 透传、非法请求体 400

真实 DSH 加载验证（本仓库开发时在 `0.4.0-rc.2` 实测）：

```bash
DSH_HOME=/tmp/dshhome dsh plugin --profile web add link:$PWD
DSH_HOME=/tmp/dshhome dsh web --dump-config | grep -A2 workbuddy-flash-proxy
DSH_HOME=/tmp/dshhome dsh web   # 另开终端: curl http://127.0.0.1:8787/health
```

## 排查

| 现象 | 处理 |
| --- | --- |
| 启动日志 `listen EADDRINUSE` | 端口被占用（或旧 DSH 实例还在），改 `port` 或结束旧进程 |
| `503 workbuddy_credential_missing` | 先用 WorkBuddy 桌面端 / CodeBuddy CLI 登录；或配置 `accessToken`；或检查 `/health` 里扫描的路径 |
| 上游 `401` | accessToken 失效且无法刷新：重新登录 WorkBuddy，让凭证文件更新 |
| 上游 `403` / 模型不可用 | 账号订阅不含该模型，或上游校验客户端版本；尝试把 `client.*` 调到最新版本 |
| 请求一直不返回 | 推理模型思考时间较长；检查 `requestTimeoutMs`，并确认无法直连时需自行配置系统代理（DSH 会把环境代理应用到 `fetch`） |

## 已知限制

- 只代理 OpenAI Chat Completions 协议；不含 Anthropic `/v1/messages` 与 OpenAI Responses API。
- 非流式响应由本机聚合，首字节时间等于完整生成时间；推理内容以 `reasoning_content` 字段返回。
- 刷新 token 不写回 `.info`；如果上游刷新会轮换 refreshToken，桌面端与插件可能各自刷新一次，以桌面端文件更新为准（文件变化后插件自动重读）。
- 流式响应中若上游中途出错，代理会追加一条 `data: {"error":...}` 事件后结束连接。

## License

[MIT](LICENSE)
