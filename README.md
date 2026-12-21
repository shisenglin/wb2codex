# wb2codex

将 **WorkBuddy（Global / CN）** 和 **蚂蚁数科 MaaS** 的模型接入 **OpenAI Codex 桌面端** 的 Windows 本地桥接器。

A local Windows bridge that exposes WorkBuddy (Global/CN), Ant Digital MaaS, and optionally the official ChatGPT models as an OpenAI Responses API endpoint for OpenAI Codex Desktop.

> 本项目为非官方个人项目，与 WorkBuddy、腾讯、OpenAI、GitHub、蚂蚁数科均无关联。使用前请阅读并遵守相关服务的条款；使用风险由使用者自行承担。

---

## 目录

- [这是什么](#这是什么)
- [功能特性](#功能特性)
- [工作原理](#工作原理)
- [前置条件](#前置条件)
- [获取项目](#获取项目)
- [配置](#配置)
- [使用](#使用)
- [文件说明](#文件说明)
- [已知限制](#已知限制)
- [隐私与安全](#隐私与安全)
- [免责声明](#免责声明)
- [更新日志](#更新日志)
- [许可证](#许可证)
- [致谢](#致谢)

---

## 这是什么

wb2codex 在本机启动一个只监听 `127.0.0.1:8787` 的 HTTP 服务，把 OpenAI Responses API 请求翻译成上游的 Chat Completions 请求，并把多个来源的模型汇总到 Codex 桌面端的模型选择器里。

模型前缀含义：

| 前缀 | 来源 | 说明 |
|---|---|---|
| `g/<model>` | WorkBuddy Global | 需要 WorkBuddy Global 登录态 |
| `cn/<model>` | WorkBuddy CN | 需要 WorkBuddy CN 登录态 |
| `ant/<model>` | 蚂蚁数科 MaaS | 需要有效的 MaaS API Key |
| `o/<model>` | ChatGPT 官方 | 可选的官方模型透传，使用 `~/.codex/auth.json` |

示例：`cn/deepseek-v4.1-flash`、`g/qwen4-max`、`ant/glm-5.4`。

---

## 功能特性

- **单进程、零 npm 依赖**：`bridge.mjs` 只使用 Node.js 内置模块
- **多来源聚合**：`g/`、`cn/`、`ant/`、`o/` 四类模型统一列出
- **WorkBuddy 双区凭据**：自动读取本机 vault，401 时用 refresh token 续期
- **蚂蚁数科多 Key 账号池**：支持多个 Key，失败时自动切换
- **启动自动选 Key**：`start-bridge.ps1` 启动时会运行 `maas-key.ps1 bootstrap`
  - 剪贴板里如果有有效的 Ant Key，会自动导入并设为 active
  - 否则从账号池里验证并选一个可用 Key
- **自动刷新模型目录**：启动时生成本机 `wb-model-catalog.json`
- **双模式配置切换**：`switch-codex-config.ps1` 在“官方配置”和“桥接配置”之间原地切换
- **只绑定本机回环地址**：默认只监听 `127.0.0.1`，不对外暴露

---

## 工作原理

```text
Codex 桌面端
   │  POST /v1/responses  (OpenAI Responses API)
   ▼
http://127.0.0.1:8787/v1/responses
   │
   ├─ g/*   → www.workbuddy.ai             (WorkBuddy Global)
   ├─ cn/*  → copilot.tencent.com          (WorkBuddy CN)
   ├─ ant/* → maas-api.antdigital.com/v1   (蚂蚁数科 MaaS)
   └─ o/*   → chatgpt.com/backend-api/codex (Codex 官方登录态透传)
```

桥接器负责：

1. 解析模型前缀并选择上游
2. 把 Responses API 请求翻译成上游 Chat Completions 请求
3. 把上游的流式响应翻译回 Responses API 事件
4. 记录模型目录到 `wb-model-catalog.json`，供 Codex 桌面端读取

---

## 前置条件

- **Windows 10/11**
- **Node.js**：建议 22 或 24（本项目在 Node.js 24.21.0 上验证）
- **OpenAI Codex 桌面端**：已安装并可正常启动
- **WorkBuddy 登录态**：
  - 需要一个 vault 目录，里面包含 `global/` 和 `cn/` 两个子目录
  - 每个子目录至少有一个 `.json` 文件，内容至少包含 `auth.accessToken`
  - 建议同时包含 `auth.refreshToken` 和 `auth.domain`
  - 默认读取 `%DSH_HOME%\workbuddy-vault` 或 `%USERPROFILE%\.dsh\workbuddy-vault`
  - 如果你使用 DeepSeek Harness（DSH）并已登录 WorkBuddy，这个目录通常已经存在
  - 可用环境变量 `WB2CODEX_VAULT` 指向其他目录
  - **注意：当前版本启动时会同时读取 `global` 和 `cn`，两者都需要存在**
- **可选：蚂蚁数科 MaaS API Key**（使用 `ant/` 模型时需要）
- **可选：HTTP 代理**（使用 `o/` 官方模型透传且网络需要代理时）
- **不需要** 执行 `npm install`

---

## 获取项目

1. 在 GitHub 页面下载 ZIP 并解压，或使用 `git clone`
2. 打开 PowerShell，确认 Node.js 可用：

```powershell
node --version
```

---

## 配置

### 环境变量

| 变量 | 说明 | 默认值 |
|---|---|---|
| `WB2CODEX_PORT` | 本地监听端口 | `8787` |
| `WB2CODEX_VAULT` | WorkBuddy vault 目录 | `%DSH_HOME%\workbuddy-vault` 或 `%USERPROFILE%\.dsh\workbuddy-vault` |
| `WB2CODEX_AUTH` | ChatGPT 官方登录文件 | `%USERPROFILE%\.codex\auth.json` |
| `WB2CODEX_OFFICIAL_PROXY` | 官方模型透传使用的 HTTP 代理 | 空（直连） |
| `WB2CODEX_MAAS_ACCOUNTS` | 蚂蚁数科账号池文件 | 脚本目录下 `maas-accounts.json` |
| `WB2CODEX_DSH_CREDENTIALS` | DSH 凭据文件（用于读取 `MASS_API_KEY`） | `%DSH_HOME%\.credentials.yaml` 或 `%USERPROFILE%\.dsh\.credentials.yaml` |
| `WB2CODEX_CATALOG` | 模型目录输出路径 | 与 `WB2CODEX_AUTH` 同目录的 `wb-model-catalog.json` |
| `WB2CODEX_MODEL` | 未显式传入模型时的兜底 | 空 |
| `WB2CODEX_CN_BASE` | WorkBuddy CN 网关地址覆盖 | `https://copilot.tencent.com` |
| `WB2CODEX_MAAS_BASE` | 蚂蚁数科 MaaS 地址覆盖 | `https://maas-api.antdigital.com/v1` |
| `WB2CODEX_DEBUG` | 设置后把调试请求落盘（谨慎使用） | 未设置 |
| `WB2CODEX_DEBUG_DIR` | 调试文件目录 | 项目目录 |
| `WB2CODEX_NODE` | `start-bridge.ps1` 使用的 Node 路径 | 自动从 PATH 查找 |

可以只在当前 PowerShell 会话中设置：

```powershell
$env:WB2CODEX_VAULT = "D:\path\to\workbuddy-vault"
$env:WB2CODEX_OFFICIAL_PROXY = "http://127.0.0.1:7890"
```

### 蚂蚁数科 MaaS 账号

任选一种方式：

1. 复制示例文件后编辑：

```powershell
copy maas-accounts.example.json maas-accounts.json
notepad maas-accounts.json
```

2. 使用脚本添加：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File maas-key.ps1 add -Label "my-account" -Key "sk-..."
```

3. 设置环境变量 `MASS_API_KEY`（作为兜底）

启动时 `start-bridge.ps1` 会自动执行 `maas-key.ps1 bootstrap`：

- 如果系统剪贴板里有看起来像 Ant Key 的字符串，会先向 `https://maas-api.antdigital.com/v1/models` 验证；验证通过才写入 `maas-accounts.json` 并设为 active
- 否则会验证账号池里的 Key（优先 active），选出一个可用的

### Codex 配置

推荐做法是先让 Codex 桌面端生成 `%USERPROFILE%\.codex\config.toml`，然后运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File switch-codex-config.ps1 -Mode wb
```

脚本会在当前 `config.toml` 中：

- 添加 `model_provider = "wb2codex"`
- 添加 `model_catalog_json`，指向 `wb-model-catalog.json`
- 追加 `[model_providers.wb2codex]` 段

关闭 Codex 后，`launch-wb-codex.bat` 会自动切回官方配置。

也可以参考 `config.wb.example.toml` 手工配置（需把 `<YOUR_USER>` 改成你的 Windows 用户名）。

---

## 使用

### 一键启动（推荐）

双击 `launch-wb-codex.bat`（可以在桌面为它创建快捷方式）：

1. 把 Codex 配置切到 WB 模式
2. 启动桥接器（隐藏窗口）
3. 启动 Codex 桌面端
4. Codex 退出后自动停止桥接器，并把配置切回官方模式

> 要求：启动时 Codex 桌面端不能已经在运行；如果已在运行，脚本会退出。

### 手动启动

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File start-bridge.ps1
```

然后正常启动 Codex 桌面端。

### 模型名称

启动后模型列表由上游动态生成。以启动日志或 `wb-model-catalog.json` 为准。常见示例如下：

- `g/qwen4-max`
- `cn/deepseek-v4.1-flash`
- `ant/glm-5.4`
- `o/gpt-6-luna`

### 更换蚂蚁数科 Key

最省事的方式：

1. 在蚂蚁数科控制台删除旧 Key，创建新 Key
2. 点页面上的“复制”
3. 关闭 Codex（桥接器随之停止）
4. 双击 `launch-wb-codex.bat`

启动脚本会读取剪贴板里的新 Key，验证后自动写入并设为 active。

也可以手动管理：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File maas-key.ps1 list
powershell -NoProfile -ExecutionPolicy Bypass -File maas-key.ps1 use -Label "my-account"
```

---

## 文件说明

| 文件 | 用途 |
|---|---|
| `bridge.mjs` | 桥接器本体（Responses ↔ Chat Completions 翻译、多来源路由、账号池） |
| `start-bridge.ps1` | 启动桥接器（隐藏窗口；已在运行则跳过；启动前自动选 Key） |
| `launch-wb-codex.bat` | 一键启动器（切配置 → 起桥 → 起 Codex → 退出后停桥并切回） |
| `switch-codex-config.ps1` | 在官方配置和桥接配置之间切换 |
| `maas-key.ps1` | 蚂蚁数科 Key 管理（add/use/list/remove/import-dsh/bootstrap） |
| `config.wb.example.toml` | 桥接模式配置示例 |
| `config.official.example.toml` | 官方模式配置示例 |
| `maas-accounts.example.json` | 蚂蚁数科账号池示例（不含真实 Key） |
| `CHANGELOG.md` | 版本更新日志 |

---

## 已知限制

- 主要支持文本对话和 function_call；图片、视频、音频类模型不承载
- Codex 内置的 `apply_patch` 等 grammar 约束工具可能与上游不兼容，此时会退回用 shell 编辑
- 上游接口、模型名、鉴权方式可能随时变化；如果失效，需要更新代码
- WorkBuddy 的 `global` 和 `cn` 两个 vault 凭据都需要存在
- 模型可用性取决于你的 WorkBuddy 账号套餐和额度
- 官方模型透传依赖 `%USERPROFILE%\.codex\auth.json` 和可访问 `chatgpt.com` 的网络
- 蚂蚁数科 MaaS 需要有效 Key 和可用额度
- `launch-wb-codex.bat` 中的 Codex AppID 取决于桌面端安装方式；如果无法自动拉起 Codex，请手动启动 Codex 或修改脚本
- 连接上游时可能返回限流或额度错误（如 11158），属于上游行为，不是桥接器 bug

---

## 隐私与安全

- 桥接器只监听 `127.0.0.1:8787`，**没有本地鉴权**；不要把该端口暴露到公网或反向代理
- 凭据只从本机文件/环境变量读取，只会发往对应的上游 API
- `start-bridge.ps1` 启动时**会读取系统剪贴板**：如果内容看起来是 Ant Key，会向 `maas-api.antdigital.com/v1/models` 发送一次验证请求
- 调试日志只写在本机
- **不要把** `maas-accounts.json`、`auth.json`、vault 文件、日志、数据库提交到仓库
- 如果不再使用，建议在控制台删除对应的 API Key

---

## 免责声明

- 本项目是个人非官方项目，与 WorkBuddy、腾讯、OpenAI、GitHub、蚂蚁数科无任何关联，也未获得其认可或授权
- 使用本项目前，请阅读并遵守相关服务的条款和政策
- 本项目不提供任何明示或暗示的担保；因使用本项目产生的任何直接或间接风险由使用者自行承担
- 上游接口变更可能导致本项目失效，维护者没有义务保证持续可用

---

## 更新日志

版本变更记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 许可证

本项目使用 MIT 许可证，详见 [LICENSE](LICENSE)。

第三方代码声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

---

## 致谢

- [dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)（MIT，Copyright (c) 2026 LaoDing）：渠道兼容处理的部分实现来源

---

## English

wb2codex is a local Windows bridge that exposes WorkBuddy (Global/CN), Ant Digital MaaS, and optionally the official ChatGPT models as an OpenAI Responses API endpoint on `127.0.0.1:8787`, allowing OpenAI Codex Desktop to use them in one model list.

Requirements: Windows 10/11, Node.js (tested on 24.21.0), OpenAI Codex Desktop, WorkBuddy credentials in the vault format described above, and optionally an Ant Digital MaaS API key.

It is an unofficial personal project, not affiliated with WorkBuddy, Tencent, OpenAI, GitHub, or Ant Digital. Use at your own risk. Version history: see [CHANGELOG.md](CHANGELOG.md). Licensed under MIT.
