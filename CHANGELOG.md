# 更新日志（Changelog）

本文件记录 `wb2codex` 面向使用者的重要变更。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

变更类型：

- **新增（Added）**：新功能
- **变更（Changed）**：现有行为的变化
- **弃用（Deprecated）**：即将移除的功能
- **移除（Removed）**：已移除的功能
- **修复（Fixed）**：缺陷修复
- **安全（Security）**：安全相关变更
- **已知限制（Known limitations）**：当前版本尚未解决的问题或设计边界

## [Unreleased]

未来的变更先记录在这里。公开发布新版本时，把本节内容移入对应版本条目并写上发布日期。

## [1.0.0] - 2026-12-22

首次公开发布。对应初始提交 `d9923dd`。

### 新增（Added）

#### 桥接服务

- 提供只监听 `127.0.0.1:8787`、零 npm 依赖的本地 HTTP 桥接服务。
- 实现 OpenAI Responses API（`/v1/responses`）与上游 Chat Completions 之间的双向翻译。
- 支持把上游流式响应转换回 Responses API 事件，供 Codex 桌面端正常读取。
- 启动时自动生成并刷新 `wb-model-catalog.json`，让 Codex 模型选择器直接列出多个来源的模型。

#### WorkBuddy 接入

- 支持 WorkBuddy Global 账号，模型前缀为 `g/<model>`。
- 支持 WorkBuddy CN 账号，模型前缀为 `cn/<model>`。
- 从 DeepSeek Harness（DSH）的 `workbuddy-vault` 读取两区凭据；启动时需要 `global\` 和 `cn\` 两个目录都存在。
- 支持 401 时使用 refresh token 自动续期，并把新凭据写回 vault。
- 处理 WorkBuddy 网关的渠道指纹校验（11128）：包括消息指纹 scrub 和中性头兜底重试。
- 针对 Global 节点偶发连接超时提供重试。

#### 蚂蚁数科 MaaS 接入

- 支持蚂蚁数科 MaaS 模型，模型前缀为 `ant/<model>`。
- 支持多个 API Key 组成账号池，支持 active 账号、失败自动切换。
- 支持通过 `maas-accounts.json`、环境变量 `MASS_API_KEY`、DSH `.credentials.yaml` 三种方式读取 Key。
- 新增 `maas-key.ps1` 管理脚本：`add`、`use`、`list`、`remove`、`import-dsh`、`bootstrap`。
- 启动时自动执行 `bootstrap`：如果剪贴板中有看起来有效的 Ant Key，会自动验证、导入并设为 active。

#### 官方模型透传

- 支持 ChatGPT 官方模型透传，模型前缀为 `o/<model>`。
- 使用 `~/.codex/auth.json` 中的官方登录态；支持 token 过期时刷新。
- 支持通过 `WB2CODEX_OFFICIAL_PROXY` 配置官方透传代理。

#### 配置与启动

- 新增 `start-bridge.ps1`：以隐藏窗口启动桥接器，已在运行则跳过；启动前自动挑选可用的 MaaS Key。
- 新增 `launch-wb-codex.bat` 一键启动器：切换 Codex 配置 → 启动桥接器 → 启动 Codex → 退出后停止桥接器并切回官方配置。
- 新增 `switch-codex-config.ps1`：在“官方配置”和“桥接配置”之间原地切换，按 `model_provider = "wb2codex"` 判断当前模式，可重复执行。
- 提供 `config.wb.example.toml` 与 `config.official.example.toml` 两套配置示例。
- 桥接器默认只绑定本机回环地址，不对外暴露。

#### 文档与发布

- 提供中文 README（含英文摘要），覆盖功能、原理、前置条件、配置、使用、限制、隐私安全、许可证和致谢。
- 提供 MIT `LICENSE` 与 `THIRD_PARTY_NOTICES.md`。
- 公开版本对个人路径、代理示例和敏感说明进行了脱敏；支持通过环境变量覆盖默认路径。
- 公开仓库启用了 Secret scanning 与 Push protection。

### 变更（Changed）

- 无。此版本为首次公开发布。

### 弃用（Deprecated）

- 无。

### 移除（Removed）

- 无。

### 修复（Fixed）

- 无。此版本为首次公开发布。

### 安全（Security）

- 公开仓库不包含真实 API Key、token、vault 文件、日志、数据库或本机敏感路径。
- `.gitignore` 排除了账号池、凭据、日志、数据库、调试文件和备份文件。
- 桥接器没有本地鉴权，因此默认只监听 `127.0.0.1`；请勿把 8787 端口暴露到公网或反向代理。

### 已知限制（Known limitations）

- 主要支持文本对话和 `function_call`；图片、视频、音频类模型不在承载范围内。
- Codex 内置的 `apply_patch` 等 grammar 约束工具可能与上游不兼容，此时可能退回使用 shell 编辑。
- 上游接口、模型名称和鉴权方式可能变化，失效时需要更新代码。
- WorkBuddy 双区 vault 必须同时存在；模型可用性取决于账号套餐和额度。
- 蚂蚁数科 MaaS 需要有效 Key 和可用额度。
- 官方模型透传需要可用的 `auth.json` 以及能访问 `chatgpt.com` 的网络或代理。
- `launch-wb-codex.bat` 依赖 Codex 桌面端的安装方式；如果 AppID 不匹配，需要手动启动 Codex 或修改脚本。
- 上游限流或额度错误（例如 11158）属于上游行为，不是桥接器缺陷。

### 升级与兼容性

- 本版本是首次公开发布，没有旧版本迁移步骤。
- 使用前请阅读 [README.md](README.md) 的“前置条件”和“隐私与安全”章节。

## 维护约定

- 每次准备发布时，把 `Unreleased` 下的条目归入新的版本条目，并写上发布日期。
- 变更按“新增 / 变更 / 弃用 / 移除 / 修复 / 安全 / 已知限制”分类。
- 版本号按“主版本.次版本.修订号”递增；存在破坏性变更时提升主版本号。
- 调用方式或配置格式发生不兼容变化时，必须写在“变更”或“升级与兼容性”中。

<!-- 版本链接 -->
[Unreleased]: https://github.com/shisenglin/wb2codex/compare/d9923dd4e196d889afcbf867e15ccde7590549a8...HEAD
[1.0.0]: https://github.com/shisenglin/wb2codex/commit/d9923dd4e196d889afcbf867e15ccde7590549a8
