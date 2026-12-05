# Swagger API MCP Server

[![License](https://img.shields.io/github/license/NekoTarou/swagger-api-mcp-server.svg)](https://github.com/NekoTarou/swagger-api-mcp-server/blob/main/LICENSE)
[![Build & Test](https://github.com/NekoTarou/swagger-api-mcp-server/actions/workflows/publish.yml/badge.svg)](https://github.com/NekoTarou/swagger-api-mcp-server/actions/workflows/publish.yml)
[![npm version](https://img.shields.io/npm/v/swagger-api-mcp-server.svg)](https://www.npmjs.com/package/swagger-api-mcp-server)
[![npm downloads](https://img.shields.io/npm/dm/swagger-api-mcp-server.svg)](https://www.npmjs.com/package/swagger-api-mcp-server)
[![Node.js Version](https://img.shields.io/node/v/swagger-api-mcp-server.svg)](https://nodejs.org)
[![MCP Badge](https://lobehub.com/badge/mcp/nekotarou-swagger-api-mcp-server?style=plastic)](https://lobehub.com/mcp/nekotarou-swagger-api-mcp-server)

[English](./README.md) | [中文](./README_zh.md)

一个 MCP (Model Context Protocol) 服务器，用于解析 **Swagger 2.0** 和 **OpenAPI 3.x** 规范，通过 MCP 工具暴露 API 结构。采用本地文件缓存架构，相比内联返回方式可节省 85-95% 的 token 消耗。

## 特性

- **Swagger 2.0 & OpenAPI 3.x** — 完整的双格式支持
- **智能缓存** — 规范只解析一次，存储为本地 JSON 文件；工具仅返回简短摘要 + 文件路径（约 200 字符 vs 5-20KB）
- **11 个 MCP 工具** — 加载、浏览、搜索、调用 API，并支持动态管理认证
- **3 个 MCP 提示词** — 引导式工作流，用于探索、搜索和集成 API
- **3 个 MCP 资源** — 直接访问缓存的 API 信息、端点和 Schema
- **两种传输模式** — stdio（用于 CLI/IDE 集成）和 HTTP（用于多会话 Web 使用）
- **两阶段 API 调用** — 执行前预览请求内容
- **零外部解析器** — 自定义 `$ref` 解析器，支持循环引用保护

## 前置要求

- **Node.js >= 24**

## 快速开始

### 从 npm 安装

```bash
npm install -g swagger-api-mcp-server
```

### 或克隆构建

```bash
git clone https://github.com/NekoTarou/swagger-api-mcp-server.git
cd swagger-api-mcp-server
npm install
npm run build
```

### 运行

```bash
# stdio 模式（默认）— 用于 Claude Desktop 等 MCP 客户端
npm start

# 启动时自动加载规范
SWAGGER_URL=https://petstore.swagger.io/v2/swagger.json npm start

# HTTP 模式，为每个客户端配置 Bearer Token 和允许加载的规范 URL
MCP_HTTP_CLIENTS='{"developer":"replace-with-a-random-token"}' \
  MCP_ALLOWED_SPEC_URLS=https://docs.example.com/openapi.json npm run start:http
```

HTTP 客户端连接 `/mcp`，每次请求都要携带 `Authorization: Bearer <token>`。
为每个客户端生成独立的高熵 Token，跨主机部署时通过反向代理提供 HTTPS。
`/health` 公开返回基础存活信息，工具发现和会话诊断需要客户端凭据。

规范下载和 API 调用分别配置逗号分隔的 URL 前缀。规则匹配协议、主机、端口和
完整路径段，例如 `https://inventory.internal/v1` 允许访问该服务的 `/v1`
及其子路径。HTTP 模式分别以 `SWAGGER_URL` 和 `API_BASE_URL` 作为缺省规则。
如果某类请求既没有配置列表也没有缺省规则，该类请求没有允许的目标。
部署时应使用受控 DNS，并在网络出口限制服务可访问的地址。出站请求直连且禁用重定向。
HTTP 工具只允许有限的标准请求头，包括 Authorization、Cookie 和 X-API-Key。

## MCP 客户端配置

### Claude Desktop

在 Claude Desktop 配置文件（`claude_desktop_config.json`）中添加：

```json
{
  "mcpServers": {
    "swagger-api": {
      "command": "npx",
      "args": ["-y", "swagger-api-mcp-server"],
      "env": {
        "SWAGGER_URL": "https://petstore.swagger.io/v2/swagger.json"
      }
    }
  }
}
```

### Cursor / VS Code

在 MCP 设置中添加：

```json
{
  "mcpServers": {
    "swagger-api": {
      "command": "npx",
      "args": ["-y", "swagger-api-mcp-server"],
      "env": {
        "SWAGGER_URL": "https://your-api.example.com/openapi.json"
      }
    }
  }
}
```

## 工具列表

| 工具                   | 说明                                            |
| ---------------------- | ----------------------------------------------- |
| `swagger_load_spec`    | 从 URL 加载 Swagger/OpenAPI 规范，解析并缓存    |
| `swagger_update_cache` | 重新获取规范并重建缓存                          |
| `swagger_get_info`     | 获取 API 元信息（标题、版本、服务器、认证方案） |
| `swagger_list_tags`    | 列出所有标签及对应端点数量                      |
| `swagger_list_paths`   | 列出端点，支持过滤（标签、方法、关键词）和分页  |
| `swagger_get_endpoint` | 获取端点摘要、本地文件路径或完整详情     |
| `swagger_list_schemas` | 列出 Schema 定义，支持过滤和分页                |
| `swagger_get_schema`   | 获取 Schema 摘要、本地文件路径或完整定义 |
| `swagger_search`       | 按关键词搜索端点和 Schema                       |
| `swagger_call_api`     | 预览请求，按调用模式和审批结果执行                  |
| `swagger_set_auth`     | 运行时动态设置或清除 Authorization 请求头       |

### 调用业务 API

`MCP_CALL_MODE` 默认是 `documentation`，只允许读取文档。设为
`readonly` 可调用 GET、HEAD、OPTIONS，设为 `readwrite` 后也可调用
POST、PUT、PATCH、DELETE。HTTP 模式要求方法和路径出现在当前会话的规范中，
并对最终 URL 检查 API 白名单。

先调用 `swagger_call_api` 获取预览，再在 60 秒内提交相同请求，同时带上
`confirmed: true` 和返回的 `confirmation_id`。确认 ID 绑定当前会话，
使用一次即失效，新的预览会替换旧确认。写操作还要求客户端支持 MCP 表单
审批，并把表单展示给用户。审批内容会遮盖凭据字段。写操作应使用能强制真人
确认的客户端。

`swagger_set_auth` 将 Token 绑定到所选 API 基础 URL，也可通过 `base_url`
显式指定。凭据保存在当前会话。stdio 可以通过 `API_AUTH_TOKEN` 和
`API_AUTH_TARGET` 或 `API_BASE_URL` 注入初始凭据，共享 HTTP 服务按会话设置
上游凭据。

## 提示词（Prompts）

| 提示词                   | 参数             | 说明                                         |
| ------------------------ | ---------------- | -------------------------------------------- |
| `swagger_explore_api`    | `url`            | 引导式工作流：加载并全面浏览一个 API 规范    |
| `swagger_find_endpoint`  | `keyword`        | 按关键词搜索端点并查看完整详情               |
| `swagger_integrate_api`  | `url`, `task`    | 根据任务描述找到合适端点并执行 API 调用      |

## 资源（Resources）

| 资源             | URI                       | 说明                                      |
| ---------------- | ------------------------- | ----------------------------------------- |
| `api-info`       | `swagger://api/info`      | API 基本信息（标题、版本、服务器、认证）  |
| `api-endpoints`  | `swagger://api/endpoints` | 所有 API 端点索引                         |
| `api-schemas`    | `swagger://api/schemas`   | 所有 Schema/模型定义索引                  |

## 缓存架构

stdio 在 `.swagger-cache/snapshots/` 下保存不可变快照，并通过原子更新
`meta.json` 切换当前快照。文档内容相同时复用已有快照。旧版平铺缓存
仍可读取，下一次成功加载会创建新快照。stdio 保留旧快照，以便读取先前
返回的文件路径。HTTP 为每个会话使用私有临时快照，关闭会话时清理。

`swagger_get_endpoint` 和 `swagger_get_schema` 支持 `output: "summary"`、
`"file"` 或 `"full"`。stdio 默认保留摘要加本地路径，HTTP 默认直接返回
JSON，详情较大时可请求摘要。stdio 使用 `"file"` 可只返回本地路径。

## 环境变量

| 变量                 | 默认值           | 说明                                                                  |
| -------------------- | ---------------- | --------------------------------------------------------------------- |
| `SWAGGER_URL`        | _(空)_           | 启动时自动加载的规范 URL                                              |
| `TRANSPORT`          | `stdio`          | 传输模式：`stdio` 或 `http`                                           |
| `MCP_PORT`           | `3000`           | HTTP 服务器端口                                                       |
| `MCP_HOST`           | `0.0.0.0`        | HTTP 服务器主机                                                       |
| `API_BASE_URL`       | _(空)_           | 覆盖 API 调用的基础 URL                                               |
| `API_AUTH_TOKEN` | _(空)_ | stdio 的初始上游 Authorization 值 |
| `API_AUTH_TARGET` | `API_BASE_URL` | 可接收 stdio 环境凭据的 API 基础 URL |
| `MCP_HTTP_CLIENTS` | _(HTTP 必填)_ | 客户端标识到独立 Bearer Token 的 JSON 映射 |
| `MCP_ALLOWED_SPEC_URLS` | `SWAGGER_URL`（HTTP） | 逗号分隔的规范 URL 前缀 |
| `MCP_ALLOWED_API_URLS` | `API_BASE_URL`（HTTP） | 逗号分隔的 API URL 前缀 |
| `MCP_CALL_MODE` | `documentation` | `documentation`、`readonly` 或 `readwrite` |
| `CACHE_DIR`          | `.swagger-cache` | stdio 持久缓存目录                                                    |
| `SESSION_TIMEOUT_MS` | `1800000`        | HTTP 会话超时时间（30 分钟）                                          |
| `MAX_SESSIONS`       | `100`            | 最大并发 HTTP 会话数                                                  |

## 开发

```bash
npm run dev            # 开发模式，自动重载（tsx watch）
npm test               # 运行测试
npm run build          # TypeScript 编译 → dist/
npm run clean          # 清除 dist/
```

## 许可证

[MIT](./LICENSE)
