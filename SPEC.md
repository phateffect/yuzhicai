# yuzhicai（预制菜）— SPEC v1.0

> 已纳入 Sandbox Lifecycle & Run Semantics Amendment；以修订后的 Run 与验收语义为准。
>
> No cooking. Just coding.
>
> 拒绝现炒，开箱即码。

## 1. 项目定位

yuzhicai 是一个基于 mise 的、多 Backend 的开发环境预热与快照管理工具。

**A mise-native, multi-backend development environment snapshot manager.**

它负责提前准备项目的源代码、工具链和依赖，并通过 Sandbox Provider 的原生 Snapshot 能力保存完整开发环境，使用户可以快速创建可用的开发环境。

潜在使用场景：

- Coding Agent 开发环境。
- 自动化代码 Review。
- 临时开发环境。
- CI 和测试环境。
- 私有项目依赖预热。

yuzhicai 必须是一个独立、完整、可复用的工具，不依赖任何 Agent、Agent Orchestrator 或特定开发平台。

Shogun 可以是 yuzhicai 的消费者，但不是 yuzhicai 的设计前提。

---

## 2. 核心设计原则

1. **Mise-native**：通过 mise 统一项目工具链及环境准备协议。
2. **Snapshot-native**：使用 Backend 原生 Snapshot，不自行实现快照存储。
3. **Multi-backend**：所有 Provider 共用一个内部 Backend 契约，可依次接入多个 Sandbox Provider；每份配置使用一个 Provider。
4. **Project-centric**：以项目为单位管理预热环境。
5. **Credential-less guest**：真实认证凭证不进入 Sandbox。
6. **Read-only authentication**：所有外部资源认证凭证必须为只读权限。
7. **Open consumption**：消费者可以直接使用原生 SDK 消费 Snapshot。
8. **Standalone-first**：不依赖其他业务系统即可完整使用。
9. **Fail closed**：不支持所需安全能力的 Backend 必须明确拒绝操作。
10. **Keep it simple**：优先使用成熟库和 Provider 原生能力，避免重复建设。

---

## 3. 非目标

yuzhicai 不负责：

- Agent 编排。
- Pi RPC 或其他 Agent 协议。
- LLM API Key 管理。
- Agent Session 管理。
- Git Push 和 MR 创建。
- Git Mirror。
- Working Copy 压缩及分发。
- OSS 或其他对象存储快照分发。
- 全局共享依赖缓存。
- Gradle、npm、uv 等包管理器专用适配。
- 自建 HTTP Proxy 或 TLS MITM Proxy。
- 通用 Sandbox Gateway。
- 远程进程代理。
- 文件上传下载代理。
- 跨 Backend Snapshot 迁移。
- 自动跨云调度及故障转移。

---

## 4. 技术栈

| Component | Technology |
|---|---|
| Language | TypeScript |
| Runtime | Node.js 24 及以上，mise 跟随 LTS |
| Package Manager | pnpm |
| Toolchain | mise |
| CLI | Commander.js |
| HTTP Server | Hono |
| API Schema | Zod / OpenAPI |
| Configuration | TOML |
| Database | SQLite |
| Database Access | Drizzle ORM + better-sqlite3 |
| Concurrency | p-queue |
| Scheduler | croner（Server 模式） |
| Logging | pino |
| Testing | Vitest |
| Sandbox SDK | E2B SDK |

技术选型原则：

- 优先使用成熟、流行的库。
- 不自行实现已有成熟解决方案的基础设施。
- 不使用 Redis、Kafka 或其他外部中间件。
- 不使用微服务架构。
- 不引入复杂的依赖注入框架。
- 初期使用单一代码库及单一 npm package。
- 需要编写辅助脚本时，根据实际任务选择 Shell、Python 或 TypeScript，不强制统一。

---

## 5. 整体架构

```text
              CLI / SDK / HTTP API
                       │
                yuzhicai Core
                       │
       ┌───────────────┼───────────────┐
       │               │               │
    Project         Prepare         Snapshot
    Registry        Engine          Registry
       │               │               │
       └───────────────┼───────────────┘
                       │
              Network Profile
                       │
                Backend Driver
                       │
                Aliyun Sandbox
```

CLI、SDK 和 HTTP API 共用 Core。

SQLite 保存项目、任务和快照元数据，不保存 Snapshot 文件本身。

实际环境和快照能力由 Backend 管理。

---

## 6. 核心领域模型

### 6.1 Project

描述需要预热的 Git 项目。

主要属性：

- ID
- Repository URL
- Default branch
- Workspace path
- Backend bindings
- Network profile
- Prepare schedule
- Enabled

项目不需要声明使用哪种语言、构建工具或包管理器。

### 6.2 Backend

描述具体的 Sandbox Provider 实例及连接配置。

一份配置只有一个 Backend，由 `[backend].provider` 选择，例如：

- `aliyun`：阿里云 Agent Sandbox。

Backend 是配置实例，不等于 Driver。Snapshot 以 provider 名称归属 Backend。使用另一个 Team、地域或 Provider 时，使用独立的配置目录和状态目录。

### 6.3 Template

Backend 原生基础环境。

例如：

- E2B Template，例如阿里云 Agent Sandbox 模板。

yuzhicai 引用已有 Template，也可以按 `[backend.template]` 声明构建并版本化托管 Template。

### 6.4 Network Profile

声明 Sandbox 可以访问的网络资源，以及由 Backend 出站代理注入的 HTTP Header。

Network Profile 与 Snapshot 独立管理，只声明主机规则，不声明凭证。凭证在 `authorizations.toml` 中定义为命名认证，由项目的 snapshot 与 runtime 阶段分别选用。项目和默认配置都未设置 Network Profile 时，后端采用默认网络策略。

### 6.5 Snapshot

项目预热后的完整环境状态。

Snapshot 归属于：

```text
Project × Backend
```

不同 Backend 的 Snapshot 独立管理，不可互换。

### 6.6 Job

描述一次预热、重建或环境初始化操作。

### 6.7 Sandbox Descriptor

描述已经创建并初始化完成的原生 Sandbox。

它是环境交付描述，不是通用远程执行接口。

---

## 7. Backend 设计

### 7.1 支持范围

当前支持：

| Backend | 配置 |
|---|---|
| 阿里云 Agent Sandbox | `provider = "aliyun"`（E2B SDK + Aliyun adapter） |

计划支持：

| Backend | 配置 |
|---|---|
| 火山云 Sandbox | `provider = "volcengine"`（e2b / volcengine adapter） |
| 原生 E2B | `provider = "e2b"`（可选） |

尽可能复用 E2B SDK，但不能假设所有 E2B-compatible Provider 的能力及生命周期语义完全一致。

### 7.2 内部接口

以下为概念接口，具体类型根据 SDK 能力调整。

```typescript
interface Backend {
  capabilities(): BackendCapabilities;

  create(
    template: TemplateRef,
    options: SandboxOptions,
  ): Promise<SandboxRef>;

  restore(
    snapshot: SnapshotRef,
    options: SandboxOptions,
  ): Promise<SandboxRef>;

  /** 替换运行中 Sandbox 的出站主机规则与凭证。 */
  applyNetwork(
    sandbox: SandboxRef,
    network: ResolvedNetworkProfile,
  ): Promise<void>;

  exec(
    sandbox: SandboxRef,
    command: Command,
  ): Promise<ExecResult>;

  snapshot(
    sandbox: SandboxRef,
  ): Promise<SnapshotRef>;

  destroy(
    sandbox: SandboxRef,
  ): Promise<void>;

  deleteSnapshot(
    snapshot: SnapshotRef,
  ): Promise<void>;

  describeSnapshot(
    snapshot: SnapshotRef,
  ): Promise<SnapshotInfo>;
}
```

内部 Backend 接口仅服务于 yuzhicai 的环境准备及快照管理逻辑。

不直接将其作为公共 Sandbox API 暴露。

### 7.3 Capability Model

至少需要描述：

- Native snapshot support。
- Snapshot expiration。
- Concurrent snapshot restoration。
- Snapshot deletion。
- Native HTTP egress header replacement。
- Host-based network policy。
- Path-based network policy（如支持）。
- Sandbox reconnection。
- Sandbox lifetime independent of client。
- Detached Sandbox support。
- PTY support。
- Snapshot accessibility by external clients。
- 在运行中的 Sandbox 上替换出站规则与凭证。

Sandbox 交付分为两类：

- **Foreground**：宿主进程持有 Sandbox 直到命令结束，然后销毁它。
- **Detached**：Sandbox 由 Provider 独立管理，创建进程退出后仍可被外部消费者访问和管理。

不要为了统一接口而隐藏重要的 Provider 差异。不得为了模拟 Detached 生命周期引入 Daemon、Background VM Supervisor、Sandbox Gateway、Remote Execution Server、Process Proxy 或自建网络代理。

不满足必要能力时，明确返回 unsupported capability 错误。未证明独立生命周期、外部访问和持久认证的 Backend 必须拒绝 Detached Run。

### 7.4 Backend Contract Tests

每个 Driver 必须通过对应的集成测试：

- Create。
- Exec。
- Snapshot。
- Restore。
- Concurrent restore isolation。
- Snapshot deletion。
- Network authentication。
- Credential isolation。
- Lifecycle cleanup。

---

## 8. Base Template

基础 Template 应尽可能通用。

建议包含：

- Linux 基础运行环境。
- Git。
- mise。
- CA certificates。
- Shell。
- 常用基础命令行工具。

可选包含：

- Pi。
- 其他通用开发工具。

Pi 不是 yuzhicai 的强制依赖。

Base Template 不应包含：

- 具体项目的源代码。
- 具体项目的依赖。
- Git Token。
- SSH 私钥。
- Registry Token。
- 云平台凭证。
- LLM API Key。

Template 由用户自行管理，或由 `yzc build` 从 `[backend.image]` 构建并推送的镜像创建。

yuzhicai 记录 Template Reference 及可获得的版本标识。

Template 更新后，应支持强制全量重建。

---

## 9. Mise Project Contract

所有接入 yuzhicai 的项目必须使用 mise，并提供：

```bash
mise install
mise run prepare
```

### 9.1 mise install

负责安装项目声明的工具链。

例如：

- Java。
- Node.js。
- Python。
- pnpm。
- uv。
- Rust。
- Go。

### 9.2 mise run prepare

负责准备项目开发环境。项目任务须可重复执行、无需交互。每次全量或增量快照构建（含构建者定时任务）只安装一次工具，在同一沙箱、同一工作目录、同一 snapshot 阶段环境下连续执行两次 `mise run prepare`，中间不清理工作区。任一次失败立即停止，不发布新快照，保留原 head。运行和分支交付时的 Git 刷新仍只执行一次任务，普通 create 跳过刷新。详见 [ADR-0020](docs/adr/0020-two-pass-snapshot-prepare.md)。

例如：

- 下载 Gradle Wrapper。
- 解析 Gradle 依赖。
- 下载 npm / pnpm 依赖。
- 下载 Cargo 依赖。
- 创建 Python virtual environment。
- 下载项目需要的其他开发工具。

具体实现由项目维护者决定。

yuzhicai 不理解这些操作的内部语义。

项目在 `runtime.toml` 中有两个阶段：`[projects.<id>.snapshot]` 用于预热，`[projects.<id>.runtime]` 是交付给用户的 Sandbox 所保留的访问，用于 run 和 detach。每个阶段通过 `authorizations` 选用命名认证，并可用 `envs` 追加变量。`[defaults.env]` 为所有项目的两个阶段声明公共非机密环境变量，`[authorizations.<name>.env]` 为选用该认证的阶段声明关联变量。这些表可以配置 Git 和 mise，只接受非机密字面量，拒绝 `env:` 密钥引用。

环境按 `defaults.env`、阶段 `authorizations` 顺序排列的 `authorizations.<name>.env`、阶段 `envs` 依次合并，后者覆盖前者。`NO_PROXY` 和 `no_proxy` 在每个阶段合并后统一使用回环地址、用户配置与该阶段生效的 Header 注入主机的并集。同一有效环境用于该阶段的 Sandbox 创建或恢复（Provider 支持时）、命令执行和 shell 初始化。`yzc run` 通过 `mise exec` 启动命令。预热将 snapshot 阶段的有效非机密环境与 mise 初始化写入快照中的用户 shell 配置。真实凭证由后端出站代理注入。

恢复的 Sandbox 先以 snapshot 阶段的访问刷新 Git 和 mise，然后在交付前清除全部凭证，只注入 runtime 阶段选中的认证。

`[defaults].hosts` 为所有项目声明静态域名映射，格式为 `hosts = { "192.168.1.11" = ["bju", "bju-ext-001"] }`。键必须是 IPv4 或 IPv6 地址，值是非空的精确 hostname 数组。Clean 和 Incremental Prepare 必须在 Git clone/fetch 前将映射写入 Sandbox 的 `/etc/hosts`，每个地址及其 hostname 占一行。目录可写时直接更新，否则使用非交互 `sudo -n`；权限不足会在 Git 前使 Prepare 失败。Yuzhicai 使用带起止标记的受管块幂等替换旧映射，保留非受管内容；配置移除后，下次 Prepare 清理该受管块。写入失败会使 Prepare 失败且不得发布 Snapshot。Resolve 和 Run 不单独刷新 hosts，而是使用 Snapshot 中保存的文件。

### 9.3 Prepare Contract

prepare 必须：

- Idempotent。
- Non-interactive。
- Incremental。
- Fail-fast。
- 可重复执行。
- 使用非零退出码表示失败。
- 不部署应用。
- 不发布制品。
- 不执行 Git Push。
- 不依赖持续运行的后台进程。
- 不持久化敏感认证信息。
- 尽可能使用锁定版本。
- 将必要状态保存到 Snapshot 可捕获的文件系统。

### 9.4 Trust Model

mise 配置和 prepare task 都是可执行代码。

凭证进入项目的唯一途径是配置作者把命名认证显式挂载到项目的某个阶段（ADR-0017）。项目不再有 `trusted` 开关：旧配置中的 `trusted` 键被容忍并忽略。`mise --yes trust` 在每次 prepare 中无条件执行；挂载了哪些认证，项目的构建脚本就只能使用哪些凭证。

---

## 10. Network Profile & Authentication

### 10.1 唯一认证机制

所有注入 Sandbox 外部资源访问权限的凭证，统一通过：

**Backend-native HTTP Egress Header Replacement**

实现。

不支持：

- 向 Sandbox 注入真实 Token 环境变量。
- 向 Sandbox 写入真实凭证文件。
- 注入 SSH 私钥。
- 持久化 Git Credential Store。
- 在 Git URL 中嵌入真实密码。
- 不安全的认证 fallback。

Git Repository 使用 HTTPS。

### 10.2 认证工作流

```text
Sandbox HTTP Request
         │
         ▼
Backend Native Egress Proxy
         │
         ├── Match destination
         ├── Replace configured headers
         │
         ▼
Authenticated Upstream Request
```

真实凭证仅存在于可信控制面及 Backend 的可信代理中。

Sandbox 内的程序不能直接读取真实认证凭证。

如果客户端必须提供本地认证信息才能发起请求，可以使用不包含真实秘密的 dummy credentials。

### 10.3 Read-only Policy

用户必须提供只读、最小权限的认证凭证。

包括：

- Git repository read access。
- Maven artifact download access。
- npm package read access。
- PyPI package read access。
- 其他 HTTP 资源读取权限。

yuzhicai 不支持配置写入型凭证作为预期使用方式。

但 yuzhicai 无法通用验证任意 Token 的实际权限，因此用户必须负责凭证权限配置。

Read-only 是强制接入协议，而不是 yuzhicai 能够独立保证的上游授权属性。

### 10.4 Unified Authorizations

不区分：

- Git Credentials。
- Prepare Credentials。
- Runtime Credentials。
- Package Manager Credentials。

命名认证在 `authorizations.toml` 中统一定义，与项目阶段选中的 Network Profile 合并后，由同一出站代理执行。

例如：

```toml
[authorizations.gitlab]
host = "git.example.com"
type = "gitlab"
args = { token = "env:GITLAB_PAT" }

[authorizations.nexus]
host = "nexus.example.com"
type = "basic_auth"
args = { userName = "reader", password = "env:NEXUS_PASSWORD" }
availableInRuntime = true

[authorizations.pypi]
host = "pypi.example.com"
type = "header"
args = { header = "Authorization", value = "env:PYPI_READONLY_AUTH" }
```

Header 值可以是：

- Basic Authentication。
- Bearer Token。
- 自定义认证 Header。

`header` 类型的 `value` 从环境变量读取完整的 Header 值。控制面也可以根据 `gitlab`、`github` 和 `basic_auth` 生成常见的认证 Header。

```toml
[projects.kt-mixer]
repository = "https://git.example.com/team/kt-mixer.git"

[projects.kt-mixer.snapshot]
authorizations = ["gitlab", "nexus"]

[projects.kt-mixer.runtime]
authorizations = ["nexus"]
```

`gitlab` 和 `github` 接受一个 Token 引用，用于 Git HTTPS 认证。`basic_auth` 接受用户名字面量和密码引用。多个项目可以引用同一个命名认证。命名认证可选的 `env` 只应用于选用它的阶段。

`availableInRuntime` 默认为 `false`：认证默认只能在预热（snapshot 阶段）使用，设为 `true` 后项目才能在 runtime 阶段选用。

Network Profile 只声明主机规则（`allowed`、`denied`、`paths`），不能声明凭证或 `env`。创建或恢复 Sandbox 时，合并该阶段选中的认证与 Network Profile 的主机规则；同一主机上重复的 Header 拒绝配置，Header 名称比较忽略大小写。认证进入项目的唯一方式是显式挂载（ADR-0017）；旧配置中的 `trusted` 键被容忍并忽略，运行时的 Network Profile 覆盖不改变这一规则。

### 10.5 Secret Resolution

第一版支持：

```text
env:VARIABLE_NAME
```

通过宿主机环境变量解析凭证。

用户可以结合 SOPS 使用：

```bash
sops exec-env secrets.enc.yaml \
  'yzc prepare --all'
```

后续可以按需增加其他 Secret Resolver。

不自行实现 Secret Manager。

配置文件及 SQLite 不保存真实凭证。

解析后的 Header 不得出现在 CLI 输出、HTTP API 响应、任务日志或异常信息中。

### 10.6 Network Access Control

认证规则和网络访问规则是两个独立概念。

Network Profile 可以包含：

- Exact host matching。
- Allowed destinations。
- Denied destinations。
- 阿里云托管 VPC 模板可使用空 Profile，由 VPC、路由和安全组管控出网。
- Path restrictions（Backend 支持时）。

默认不使用宽泛的域名通配符。

未匹配认证规则的请求不得携带真实凭证。

不允许将凭证通过跨域重定向泄露给其他服务。

必须保持 TLS 校验，不得通过关闭 TLS verification 解决 CA 兼容性问题。

### 10.7 Runtime Access

预热阶段与运行阶段使用相同的认证机制。

用户通过项目的 runtime 阶段决定运行环境使用哪些认证和主机规则。

例如，用户可以授权 Sandbox：

- Clone 其他公司内部 Git Repository。
- 下载新的私有依赖。
- 查询其他只读 HTTP 资源。

yuzhicai 不限制这些正常操作。

但是，允许读取私有数据不等于能够防止数据外传。用户需要根据安全要求配置出站网络访问范围。

### 10.8 Snapshot and Authority Separation

```text
Snapshot        = Environment
Network Profile = Authority
```

Snapshot 不应包含真实认证凭证或持久化认证策略。

每次创建或恢复 Sandbox 时：

1. 重新解析该阶段选中的认证与 Network Profile。
2. 应用当前认证策略。
3. 确认旧策略不会被继承。
4. 在策略成功应用后才允许执行项目代码。

凭证轮换不应要求重新构建 Snapshot。

如果 Provider 无法安全地分离 Snapshot 与认证策略，则该 Provider 不满足认证场景的接入要求。

---

## 11. Configuration

使用 TOML。一份配置是同一目录下的三个文件：

```text
~/.config/yuzhicai/
├── config.toml          # Backend、镜像与 Template 构建、预热行为、主机规则
├── authorizations.toml  # 命名认证（凭证引用）
└── runtime.toml         # 项目及各阶段的访问选择
```

默认状态目录：

```text
~/.local/share/yuzhicai/
```

支持 XDG Base Directory 规范及显式路径覆盖。`--config` 指向 `config.toml`，另外两个文件从同一目录读取，可以缺省。

### 11.1 Example

`config.toml`：

```toml
[backend]
provider = "aliyun"
region = "cn-beijing"
teamId = "team-id"
apiKey = "env:E2B_API_KEY"
aliyunAccessKeyId = "env:ALIBABA_CLOUD_ACCESS_KEY_ID"
aliyunAccessKeySecret = "env:ALIBABA_CLOUD_ACCESS_KEY_SECRET"
concurrency = 10

[backend.image]
tag = "registry.example.com/team/yuzhicai:1.8.0"
extraMiseTools = ["pi@latest"]

[backend.imageRegistry.auth]
username = "reader"
password = "env:REGISTRY_PASSWORD"

[backend.template]
specs = ["2c8g", "1c2g"]
diskGiB = 15

[defaults]
retention = 3
hosts = { "192.168.1.11" = ["bju", "bju-ext-001"] }

[defaults.env]
HTTPS_PROXY = "http://proxy.example.com:1080"

[network-profiles.company]
allowed = ["git.example.com", "nexus.example.com"]
```

`authorizations.toml` 与 `runtime.toml` 见 10.4。

以上字段为配置结构示例，实际字段根据 SDK 确定。

### 11.2 Source of Truth

TOML 是声明式项目及 Backend 配置的主要来源。

SQLite 保存运行时状态。

CLI 和 HTTP API 对项目配置的修改必须通过统一 Config Store。写入方使用配置目录中的 SQLite 锁串行执行读取、修改和写回，并逐个原子替换内容发生变化的 TOML 文件。

避免 TOML 与 SQLite 同时保存两份可独立修改的项目配置。

---

## 12. Snapshot Lifecycle

### 12.1 Snapshot Content

Snapshot 应包含：

- Git Repository。
- 完整 `.git` 目录。
- 已 checkout 的项目源代码。
- mise 安装的工具链。
- 包管理器依赖。
- prepare 产生的必要开发环境状态。

Snapshot 不应包含：

- 真实认证凭证。
- Agent Session。
- 用户任务产生的临时修改。
- 不必要的运行时进程状态。

### 12.2 Initial Prepare

```text
Create from Template
        │
Apply Snapshot-Phase Access
        │
Configure Default Hosts
        │
Git Clone
        │
Checkout Default Branch
        │
mise install
        │
mise run prepare (1/2)
        │
mise run prepare (2/2)
        │
Quiesce Environment
        │
Create Native Snapshot
        │
Publish Snapshot
        │
Cleanup Temporary Sandbox
```

只有全部步骤成功后，才能发布新 Snapshot。

### 12.3 Incremental Prepare

默认复用最新有效 Snapshot（ADR-0016）：不再做来源指纹校验，构建配置只有一个权威（构建者配置）。快照元数据保留信息性来源——分支、commit、构建时间与 `templateIdentity`（托管构建指纹或 Template ID）。构建者自身的模板或镜像变化使 `templateIdentity` 不再匹配，下一次 prepare 自动转为全量重建；成员配置漂移不再被检测，服务端响应即权威。当前 Backend 的旧快照仍可列出和 pin。

```text
Restore Latest Snapshot
        │
Apply Current Snapshot-Phase Access
        │
Configure Default Hosts
        │
Git Fetch
        │
Reset to Remote Default Branch
        │
mise install
        │
mise run prepare (1/2)
        │
mise run prepare (2/2)
        │
Quiesce Environment
        │
Create New Snapshot
        │
Atomically Update Latest
```

失败时保留旧 Snapshot。

预热操作必须在独立 Sandbox 中执行，不能修改已发布的 Snapshot。

### 12.4 Clean Prepare

从 Base Template 重新构建。

适用场景：

- Template 更新。
- Snapshot 不可用。
- Snapshot 已过期。
- 依赖状态异常。
- 定期清理历史依赖。
- 用户主动要求重建。

支持：

```bash
yzc prepare kt-mixer --clean
```

建议支持可配置的周期性全量重建策略，例如每周一次。

### 12.5 Publication

Snapshot 视为不可变制品。

latest 是元数据指针，而不是可变 Snapshot。

发布必须原子化。发布事务检查 Prepare 租约仍有效并属于当前任务。长时间 Provider 或 mise 操作期间续租。Snapshot Reference 和过期时间由 Backend 返回。

Prepare 创建的阿里云 Provider Snapshot 使用 `<project>-<snapshot-id>` 显示名称，例如 `kt-mixer-0d4f1f93-864e-428d-935d-b1f22f5b03ab`。项目前缀统一为小写字母、数字和连字符，完整名称最多 63 个字符。内部 UUID、Provider Reference 和恢复行为不变，已有 Snapshot 不改名。

禁止：

- 失败结果覆盖成功结果。
- 并发任务导致旧结果覆盖新结果。
- Agent Sandbox 回写公共 Snapshot。

### 12.6 Snapshot Retention

支持：

- 保留最近 N 个成功 Snapshot。
- Provider expiration tracking。
- 删除过期 Snapshot。
- 删除未发布的孤立 Snapshot。
- 手动 GC。
- Snapshot pinning。

默认建议保留最近 3 个成功版本。

如果 Provider 存在 Snapshot TTL，必须提前预热，避免 latest 过期。

GC 必须尊重活跃的恢复操作及有效的保留租约。GC 在 SQLite 事务里重新检查保护状态并认领待删除快照。认领后的快照无法 pin 或 restore，Provider 删除失败后可由下次 GC 重试。

外部消费者直接使用原生 SDK 时，yuzhicai 无法天然感知所有使用情况，因此应提供显式 pin / lease 机制。

---

## 13. Snapshot Consumption

Snapshot 是 yuzhicai 的核心交付物。

提供两种独立消费模式。

### 13.1 Resolve Snapshot

消费者获取 Snapshot Descriptor，然后自行使用 Provider 原生 SDK。

```bash
yzc resolve kt-mixer --json
```

示例输出：

```json
{
  "project": "kt-mixer",
  "backend": "aliyun",
  "driver": "e2b",
  "snapshotRef": "snapshot-xxx",
  "commit": "a82f9c1",
  "workspace": "/workspace/kt-mixer",
  "preparedAt": "2026-12-04T03:00:00Z",
  "expiresAt": null
}
```

消费者自行负责：

- Sandbox 创建。
- 网络策略应用。
- Git Checkout。
- 依赖补齐。
- 命令执行。
- 文件操作。
- 进程管理。
- Sandbox 销毁。

消费者需要具备相应的 Provider 访问权限。

Snapshot Descriptor 不包含真实凭证。

### 13.2 Foreground Run

所有支持环境恢复的 Backend 都可以提供前台命令执行：

```bash
yzc run kt-mixer -- ./gradlew check
yzc run kt-mixer --ref feature/foo -- pi
yzc run kt-mixer --network public --no-pty -- sh
yzc run kt-mixer --branch main --new-branch feature/x -- bash   # 成员模式
```

流程：

1. Resolve 最新有效 Snapshot。
2. 以 snapshot 阶段选中的认证与 Network Profile Restore 独立 Sandbox。两个阶段的凭证引用在解析凭证和首次预热之前完成校验。
3. Git Fetch，并更新到最新的默认分支；给出 `--ref` 时 Checkout 指定的 branch、tag 或 commit。
4. 执行 mise install。
5. 执行 mise run prepare。
6. 清除 Sandbox 上的全部凭证，只注入 runtime 阶段选中的认证与 Network Profile。
7. 以 runtime 阶段的环境初始化 Shell。
8. 执行请求的 command。
9. 保持宿主进程存活直到 command 完成。
10. 销毁 Sandbox。
11. 返回 command exit code。

预热所需的访问（例如私有 Git 仓库）因此只存在于刷新过程，交付的 Sandbox 只保留 runtime 阶段的访问。

成员模式（`[server] url` 指向构建者）改为：`run` 请求构建者交付一个已 prepare、零凭证的 Sandbox（`--branch`/`--new-branch` 作为交付参数，`--ref` 不可用），用成员自己的 Team key 连接，注入成员自己的 runtime 阶段，初始化 Shell 后执行命令；退出时销毁。构建级凭证只存在于构建者配置；成员机器不需要 Git 或 Nexus 权限。`--detach` 与 PTY 仍按能力验证状态关闭。

如果没有可用 Snapshot，默认触发首次预热，或根据调用参数明确失败。初始化或命令执行被取消时，清理临时 Sandbox。

CLI 必须转发 stdout / stderr，支持非交互式命令并正确传播退出码。Backend 支持 PTY 时使用 Provider 原生 PTY 支持交互式命令；不支持时明确报告限制。yuzhicai 不自行实现 PTY 或远程终端协议，也不返回已经失效的 Sandbox Descriptor。

### 13.3 Create 与 Detached Run

`yzc create <project> [--branch <name>] [--new-branch <name>] [--network <profile>] [--fail-if-missing] [--json]` 与 Detached Run 共用能力门控及 Sandbox Descriptor。默认保留预热提交，恢复时保留主机规则且不注入 snapshot 凭证，跳过 Git 刷新和 mise 预热，交付前应用 runtime 阶段并初始化 Shell。单机缺少快照时默认预热一次，指定 --fail-if-missing 时直接失败。成员模式要求构建者已有可用快照。指定分支时刷新并预热，新分支基于指定或默认远端分支，仅在 Sandbox 内创建。

`yzc sandboxes [--json]` 列出当前状态目录、后端、地域和 Team 下由 create 或 run --detach 交付且未记录销毁的实例，不查询云端存活状态。`yzc destroy <sandbox-id> [--json]` 只处理这些实例，通过 SQLite 租约互斥，成功后更新本地状态，失败可重试。见 [ADR-0018](docs/adr/0018-prepared-sandbox-creation.md)。

Detached Run 是可选 Backend Capability：

```bash
yzc run kt-mixer --detach --json
```

只有 Backend 同时满足以下条件时才允许执行：

- Sandbox 在创建进程退出后继续存活。
- 外部消费者可以访问 Sandbox。
- Network authentication 在创建进程退出后仍然有效。
- 消费者可以管理 Sandbox 生命周期。

成功后返回 Sandbox Descriptor，消费者使用原生 SDK 并承担后续生命周期责任。未证明这些能力的 Backend（当前包括阿里云）必须返回明确的 `UnsupportedCapabilityError`，禁止静默降级或返回失效 Descriptor。

yuzhicai 可以提供显式 destroy 便利操作，但不得演变为通用 Sandbox Gateway。

---

## 14. Public API Boundary

yuzhicai 的公共 API 面向环境管理领域。

概念接口：

```typescript
interface Yuzhicai {
  register(project: ProjectSpec): Promise<void>;

  prepare(
    project: string,
    options?: PrepareOptions,
  ): Promise<SnapshotDescriptor>;

  resolve(
    project: string,
    options?: ResolveOptions,
  ): Promise<SnapshotDescriptor>;

  run(
    options: RunOptions,
  ): Promise<RunResult>;

  create(options: Omit<LaunchOptions, "ref">): Promise<SandboxDescriptor>;
  sandboxes(): SandboxDescriptor[];
  destroy(sandboxId: string): Promise<void>;

  detach(
    options: LaunchOptions,
  ): Promise<SandboxDescriptor>;

  listSnapshots(
    project: string,
  ): Promise<SnapshotDescriptor[]>;

  gc(
    options?: GCOptions,
  ): Promise<GCResult>;
}
```

不提供公共：

- exec API。
- spawn API。
- PTY API。
- stdin / stdout proxy。
- SSH proxy。
- File API。
- Port forwarding API。
- Pi RPC API。

这些能力由 Provider 原生 SDK 提供。

如果未来出现多个组件需要通用 Sandbox SDK，可以独立抽取 Library，不应扩张 yuzhicai 的职责。

---

## 15. CLI

CLI 名称：

```text
yzc
```

CLI 是第一阶段的主要用户接口。

### 15.1 Project Management

```bash
yzc add https://git.example.com/team/kt-mixer.git
yzc rm kt-mixer
yzc ls
yzc inspect kt-mixer
```

`add` 把项目写入 `runtime.toml`。`--authorization` 与 `--runtime-authorization` 分别为 snapshot 和 runtime 阶段选用认证，`--network` 选择主机规则 Profile。

### 15.2 Prepare

```bash
yzc build
yzc build --image [--no-push]
yzc build --template
```

`yzc build` 按 `[backend]` 生成可用的 Template。存在 `[backend.image]` 时，先用 Provider 内置的 Dockerfile（`images/<provider>/Dockerfile`，暂不支持指定）和 Docker 或 Podman 构建镜像，安装默认 mise 工具与 `extraMiseTools`，打上 `tag`，并在 `push = true`（默认）时推送到 `tag` 指向的仓库。随后为 `[backend.template]` 的每个 spec 构建一个新的 Template 版本并等待 ready；每个 spec 都使用 `image.tag`，因此跳过安装步骤。`--image` 只构建镜像，`--template` 只构建 Template，`--no-push` 不推送。推送和 Template 拉取私有仓库时使用 `[backend.imageRegistry.auth]`：密码在控制面解析后经标准输入传给引擎，只写入构建后即删除的临时凭据文件。

阿里云官方基础镜像的 Template 安装步骤和内置 Dockerfile 均安装 `gcc`、`libc6-dev`、`zlib1g-dev` 和 `binutils`。项目通过 mise 选择 JDK。外部自定义镜像自行提供工具链。

未配置 `engine` 时依次通过 `docker info`、`podman info` 探测首个可用引擎。单个 `proxy` 同时用于 HTTP 和 HTTPS，不接受嵌入凭证。平台固定为 `linux/amd64`，无需声明。`buildTimeoutMs` 控制等待构建租约和 Provider ready 的最长时间，默认 `1200000` 毫秒。Template 管理使用 `aliyunAccessKeyId` 与 `aliyunAccessKeySecret` 引用的 RAM 凭证，缺少时在调用 OpenAPI 前拒绝。

```bash
yzc prepare kt-mixer
yzc prepare kt-mixer --clean
yzc prepare kt-mixer

yzc prepare --all
yzc prepare --all --concurrency 10
```

### 15.3 Snapshot Management

```bash
yzc snapshots kt-mixer
yzc resolve kt-mixer
yzc resolve kt-mixer --json

yzc pin <snapshot-id>
yzc unpin <snapshot-id>

yzc gc
yzc gc --dry-run
```

### 15.4 Run

```bash
yzc run kt-mixer --no-pty -- bash
yzc run kt-mixer --ref feature/foo -- ./gradlew check
yzc run kt-mixer --network public --no-pty -- sh
yzc run kt-mixer --detach --json
```

前台模式必须提供 `-- <command> [args...]`，命令的 stdout / stderr 直接转发，进程退出码与命令一致。`--json` 仅用于 Detached Run 的 Sandbox Descriptor，避免与命令 stdout 混用。

### 15.5 Diagnostics

```bash
yzc backend
yzc jobs
yzc logs <job-id>
yzc doctor
```

doctor 应检查：

- 配置合法性。
- Backend 连通性。
- Template 可用性。
- 必要 Capability。
- Secret Reference 是否可解析。
- 本地运行环境。
- Snapshot 过期情况。

不得输出真实凭证。

### 15.6 CLI UX

- 默认提供适合人类阅读的输出。
- 支持稳定的 JSON 输出。
- JSON 模式下日志输出到 stderr。
- 支持非交互式执行。
- 支持合理的退出码。
- 长任务展示进度。
- 支持 Ctrl-C 取消及必要清理。
- 错误信息应包含可操作的修复建议。

---

## 16. Team Mode（构建者服务器）

ADR-0015 取代了原 Server Mode 非目标：一套代码、两种角色。快照只由构建者生产；成员通过 HTTP 获取已准备好的 Sandbox。

```bash
yzc serve   # 要求 config.toml 声明 [server] listen
```

构建者与 CLI 复用相同 Core 与 Backend 适配器。认证为部署级 Bearer Token（`[server].token` 的 `env:` 引用）；成员配置声明 `[server] url` 与同一个 Token 引用。仅 HTTPS 暴露（回环地址允许明文 http 用于本地开发）。

实际 API：

| Method | Path | 说明 |
|---|---|---|
| GET | /healthz | 存活探测，无需认证 |
| GET | /projects/{name} | 项目信息与 head 元数据（commit、分支、构建时间、过期时间、preparedBy） |
| POST | /projects/{name}/sandboxes | 交付 Sandbox：`{branch?, newBranch?, prepared?}` → `{sandboxId, workspace, branch, commit, snapshotRef}` |

交付语义：restore 最新 head → fetch → checkout 指定分支或从其创建沙箱内新分支（不 push）→ `mise install` + `mise run prepare`（构建者 snapshot 阶段访问）→ 清除全部凭证 → 返回。同一项目的构建与交付排队执行，总并发取全局和 Backend 限制中的较小值。每个请求独占一个 Sandbox。交付前失败或断连时尝试销毁沙箱，内部错误详情保留在构建者任务记录中。清除凭证时保留主机访问限制，成功后由成员接管 Sandbox。

凭证边界：真实凭证只存在于构建者配置（snapshot 阶段）与后端 egress 代理；成员配置只持有 runtime 阶段授权，凭据不经过构建者。响应只携带沙箱与快照引用。构建者只 fetch，不 push；成员推送自己的代码属于用户自己的选择（把自己的 Git 凭证挂进 runtime 阶段）。

`prepared: true` 与分支参数互斥，构建者跳过代码刷新和 mise 预热，仍在交付前清空凭证。

成员能力门控：成员连接外来沙箱依赖 `sandboxReconnection` 能力验证（Phase 0 契约：跨 key 连接、成员侧 applyNetwork、定时构建周期）。验证未通过前成员 `run` 失败关闭。

不实现 Web UI、多租户访问控制、异步 Job API、任务取消与 OpenAPI 文档；这些留待按需引入。

---

## 17. Scheduling & Concurrency

### 17.1 Standalone Mode

第一阶段支持通过外部 cron 或 systemd timer 调度。

例如：

```cron
0 3 * * * yzc prepare --all
```

### 17.2 Builder Server 调度

已实现（ADR-0015）：内置间隔调度，每个启用项目按 `schedule`（默认 `1d`，最小 `1h`）增量构建；同一项目同时只有一个构建在飞（SQLite prepare lease 兜底），错过的 tick 合并；失败保留旧 head，下个间隔重试。服务器重启后从已存 head 时间戳恢复进度，不立即重建。间隔必须保持在前端快照寿命（7 天）之内，doctor 对超限配置告警。

### 17.3 Concurrency

项目之间允许并行预热。`prepare --all` 等待本批次所有启用项目结束，再返回结果或报告首个错误。每个项目独立发布，失败项目保留原 head。

Backend 的并发上限由 `[backend].concurrency` 配置。

同一 Project × Backend 同时只允许一个 Prepare Job。

p-queue 负责进程内调度。

SQLite 事务、锁或租约负责跨进程互斥。

不能仅依赖内存队列保证全局并发约束。

### 17.4 Recovery

Job 状态持久化。

恢复流程在同一 SQLite IMMEDIATE 事务中读取活跃租约、标记中断任务并筛选待清理的沙箱。前台命令执行时沙箱为 `ready`，由任务租约保护，确认销毁后才能记录任务成功。只有独立交付或构建者移交的沙箱会被标记为 `delivered`。恢复跳过这些记录，包括历史记录。

临时沙箱清理和显式销毁共用按沙箱 ID 分配的销毁租约。远端调用在事务外执行。恢复只在后端已验证重连能力时尝试销毁，无法清理时记录为 `orphaned`。见 [ADR-0021](docs/adr/0021-sandbox-job-ownership.md)。

进程异常退出后：

- 识别未完成任务。
- 检查遗留 Sandbox。
- 检查未发布 Snapshot。
- 清理孤立资源。
- 恢复或重新执行可安全重试的任务。

不要求第一版支持分布式 Worker 或多 Server 实例。

---

## 18. Data Model

SQLite 主要保存运行时元数据。

### 18.1 snapshots

- id
- project_id
- backend_id
- provider_snapshot_ref
- template_ref
- git_commit
- created_at
- expires_at
- status
- metadata

### 18.2 snapshot_heads

- project_id
- backend_id
- snapshot_id
- updated_at

Project ID 与 Backend ID 组成唯一键。

### 18.3 jobs

- id
- type
- project_id
- backend_id
- status
- current_step
- attempt
- created_at
- started_at
- finished_at
- error
- result

### 18.4 resource_leases

- id
- resource_type
- resource_ref
- owner
- created_at
- expires_at

用于并发控制、资源保留及恢复操作保护。

### 18.5 managed_sandboxes

记录 yuzhicai 创建但尚未完成交付或清理的 Sandbox。

至少包含：

- id
- backend_id
- provider_sandbox_ref
- job_id
- status
- created_at
- expires_at

成功交付的 Sandbox 不应被后台 GC 随意销毁。

所有表结构必须有明确的 migration 管理。

---

## 19. Security Requirements

### 19.1 Credential Isolation

真实外部资源凭证只能存在于：

- yuzhicai 可信控制面。
- Backend 可信出站代理。

不能存在于：

- Guest environment variables。
- Guest filesystem。
- Git config。
- Snapshot。
- Public API response。
- CLI output。
- Job logs。

### 19.2 Network Authentication

必须验证：

- 精确目标匹配。
- Header replacement semantics。
- Header name case handling。
- Redirect behavior。
- TLS certificate verification。
- Java、Node.js、Python、Git 的 CA 兼容性。
- Guest 无法直接读取真实 Header。
- Snapshot 不会继承旧认证策略。

### 19.3 Authorization

用户负责提供只读凭证。

Team Mode v1 是单租户：一个部署级 Bearer Token 授权全部项目。成员请求只映射到构建者配置中已声明的项目；未声明的项目名返回 404。多租户访问控制留待按需引入。
- Snapshot。

不能通过 API 任意扩大凭证权限范围。

### 19.4 Snapshot Confidentiality

Snapshot 可能包含：

- 私有源代码。
- 私有依赖。
- 内部服务配置。
- 其他公司内部数据。

因此 Snapshot 本身属于敏感制品。

使用 public Network Profile 不会移除 Snapshot 已包含的私有数据。

### 19.5 Failure Policy

如果 Backend 无法满足必要的认证隔离或网络策略要求：

- 明确失败。
- 不静默降级。
- 不注入明文凭证。
- 不关闭 TLS verification。
- 不绕过安全检查。

---

## 20. Shogun Integration

本章节仅描述可能的消费方式，不构成 yuzhicai 的实现依赖。

未来 Shogun 可以：

1. 通过 yuzhicai 注册 Git Project。
2. 选择 Backend 和 Network Profile。
3. 触发首次预热。
4. 获取最新 Snapshot。
5. 调用 run，或自行使用原生 SDK 恢复 Snapshot。
6. 使用 Provider 原生 SDK 连接 Sandbox。
7. 启动 Pi RPC。
8. 管理 Agent Session。
9. 提取代码变更。
10. 销毁 Sandbox。

```text
Shogun
   │
   ├── yuzhicai API
   │      ├── Register
   │      ├── Prepare
   │      ├── Resolve
   │      └── Run
   │
   └── Native Sandbox SDK
          ├── Connect
          ├── Start Pi RPC
          ├── Agent Operations
          └── Destroy
```

yuzhicai 不包含任何 Shogun-specific 代码。

其他消费者可以完全绕过 Shogun 使用 yuzhicai。

---

## 21. Project Structure

建议结构：

```text
yuzhicai/
├── mise.toml
├── package.json
├── pnpm-lock.yaml
├── tsconfig.json
├── src/
│   ├── core/
│   ├── config/
│   ├── projects/
│   ├── templates/
│   ├── backends/
│   │   ├── types.ts
│   │   └── e2b/
│   ├── images/
│   ├── network/
│   │   ├── profiles.ts
│   │   ├── secrets.ts
│   │   └── policy.ts
│   ├── prepare/
│   ├── snapshots/
│   ├── jobs/
│   ├── db/
│   ├── cli/
│   └── server/
├── migrations/
├── tests/
│   ├── unit/
│   ├── contract/
│   └── integration/
├── examples/
├── README.md
├── SPEC.md
└── AGENTS.md
```

目录结构仅作为建议。

不要为了匹配目录而创建空洞抽象。

---

## 22. Implementation Roadmap

### P0 — Capability Validation

在正式实现前，验证阿里云及后续 Provider 的实际能力。

重点验证：

- Native Snapshot 创建与恢复。
- Snapshot 持久化范围。
- 并发恢复隔离。
- 原生 HTTP Header Replacement。
- 私有 Git HTTPS Clone。
- Gradle、pnpm、uv 的认证兼容性。
- Credential isolation。
- Snapshot 与 Network Profile 分离。
- Sandbox 能否被外部客户端重新连接。
- Sandbox 能否脱离创建进程独立存活。

记录验证结果及已知限制。

不要根据 E2B-compatible 宣传直接推断所有 API 均可用。

### P1 — Aliyun Core

实现：

- TypeScript 项目基础设施。
- Config Store。
- Backend abstraction。
- Aliyun Driver（E2B SDK）。
- Network Profile。
- Secret Resolver。
- Initial Prepare。
- Snapshot publication。
- Snapshot restore。
- 基础 CLI。

完成最小端到端闭环。

### P2 — Standalone Tool

实现：

- Project management。
- Incremental Prepare。
- Clean Prepare。
- SQLite metadata。
- Job tracking。
- Bounded concurrency。
- Snapshot retention。
- GC。
- Resolve。
- Run。
- JSON output。
- Doctor。

此阶段结束后，yuzhicai 应成为完整可独立使用的工具。

### P3 — Cloud Backends

当前优先接入阿里云 E2B，使用 `[backend].provider = "aliyun"`，通过环境变量提供 API Key 和端点。覆盖第二代沙箱的 prepare、快照恢复、前台命令和 GC。快照需要 Team 开通权限。`region` 与 `teamId` 声明地域和 Team；`[backend.template]` 声明 `specs`（或单个 CPU 与内存）和可选 VPC，显式 build 依次构建全部 specs，prepare 默认使用第一项。`[backend.image]` 用内置 Dockerfile 构建镜像并推送到 `tag` 指向的仓库，Template 直接使用该镜像并跳过安装步骤；`[backend.template.env]` 仅在不使用自定义镜像的安装步骤中生效，值为非机密字面量。私有 OCI 仓库使用非机密用户名和环境变量密码引用，密码仅进入认证后的创建请求，不进入 fingerprint 或资源标签，VPC 内仓库复用模板网络。本地构建和推送使用引擎自身的登录：yzc 在构建前确认已登录 `tag` 指向的仓库，不处理引擎的仓库密码，镜像与构建参数也不包含仓库凭证。Docker 推送前用 `jq` 查询登录元数据，配置的凭据助手通过 `list` 返回仓库和用户名。Podman 使用 `login --get-login`。显式 build 创建新版本或等待同配置的在建版本。冷启动 prepare 优先复用匹配的模板，配置或 VPC 变化时按需构建。模板 OpenAPI 使用 `aliyunAccessKeyId` 与 `aliyunAccessKeySecret` 引用的 RAM 凭证。本地别名由资源规格生成，如 `2c8g`。阿里云模板名格式为 `yuzhi-<规格>-YYYYMMDD-<序号>`，日期使用 Asia/Shanghai，同地域、Team、规格和日期下序号从 1 开始递增；旧 `YYYY-MM-DD` 日期版本不参与复用或序号分配。新模板就绪后才更新 SQLite 中的模板 ID。托管 VPC 模板可使用空 Profile，由 VPC 路由、安全组和模板配置控制出网。配置了可选的主机规则时，create 和 restore 会应用这些规则。Agent Sandbox 端点默认将主机 Header 规则应用到 HTTPS 443 端口。若后端显式配置 headerInjection = "host"，规则匹配该主机的 HTTPS 443 和明文 HTTP 80。保存快照前清除注入规则，恢复时重新解析并注入；standalone 交付前先清除全部凭证，再只注入 runtime 阶段选中的认证；团队模式下构建者交付前清除全部凭证，成员用 `Sandbox.connect` 连接后自行注入自己的 runtime 阶段。需要在真实 Provider 环境验证私有 Git clone 和凭证隔离。路径过滤、PTY 和 Detached Run 等待独立验证。

实现：

- Volcengine Adapter。
- Provider-specific capability validation。
- Snapshot expiration handling。
- Network authentication integration tests。

不能验证的能力必须明确标记，不得宣称已经支持。

### P4 — Service Mode

实现：

- Hono HTTP API。
- OpenAPI。
- API Authentication。
- Access Control。
- Persistent Job Queue。
- Built-in Scheduler。
- Client SDK。

不要求同时实现 Shogun。

---

## 23. Acceptance Criteria

### 23.1 Core Functionality

- 可以注册多个 Git 项目。
- 可以从 Template 预热项目。
- 可以通过 mise 准备任意受支持的技术栈。
- 可以创建原生 Snapshot。
- 可以增量更新 Snapshot。
- 可以从 Template 全量重建。
- 可以并行预热多个项目。
- 可以获取原生 Snapshot Descriptor。
- 可以前台执行命令并正确传播退出码。
- 不支持的 Backend 对 Detached Run 和 PTY 明确返回 capability 错误。

### 23.2 Isolation

- 同一 Snapshot 可以创建多个独立 Sandbox。
- 一个 Sandbox 的修改不会影响其他 Sandbox。
- 运行环境不能回写公共 Snapshot。
- 不同 Backend 的 Snapshot 独立管理。
- 预热失败不会覆盖上一份成功 Snapshot。

### 23.3 Authentication

- Git HTTPS Clone 可以通过出站认证访问私有项目。
- Gradle 可以下载私有依赖。
- pnpm 可以下载私有依赖。
- uv 可以下载私有依赖。
- Sandbox 内无法直接读取真实认证凭证。
- Snapshot 中不存在已配置的真实认证凭证。
- 用户授权后，运行环境可以 Clone 其他私有项目。
- 用户授权后，运行环境可以下载新的私有依赖。
- 凭证轮换不要求重新预热。
- 不支持认证能力的 Backend 明确失败。

### 23.4 Reliability

- 任务失败后能够清理临时资源。
- 进程重启后能够识别未完成任务。
- 并发 Prepare 不会破坏 latest 指针。
- Snapshot GC 不会删除已受保护的资源。
- Snapshot 过期可以被检测并处理。

### 23.5 Conditional Detached Delivery

以下验收项仅适用于支持 Detached Sandbox 的 Backend。当前没有已验证支持的后端，它们必须对 Detached Run 明确失败：

- 可以交付初始化完成且脱离创建进程存活的 Sandbox。
- 外部客户端可以重新连接。
- 创建进程退出后 Network authentication 持续有效。
- 消费者可以管理 Sandbox 生命周期。

前台命令执行成功并正确传播退出码，即满足运行环境消费的核心验收。

### 23.6 Reusability

- 不安装 Shogun 也可以完整使用 yuzhicai。
- 不安装 Pi 也可以完整使用 yuzhicai。
- 消费者可以直接使用原生 SDK 消费 Snapshot。
- 不需要 OSS。
- 不需要 Git Mirror。
- 不需要全局依赖缓存。
- 不需要特定包管理器插件。
- 不需要常驻 Server 即可执行基础预热操作。

---

## 24. Instructions for Implementation Agent

开始编码前：

1. 阅读本 SPEC。
2. 阅读相关 SDK 官方文档及源码。
3. 完成必要的 Capability Validation。
4. 记录设计中尚未验证的假设。
5. 优先实现最小可运行闭环。

实现过程中：

- 尽可能使用成熟库。
- 尽可能减少代码量。
- 不进行没有实际需求的抽象。
- 不自行实现 Provider 已提供的能力。
- 不将 Shogun 的需求提前引入 yuzhicai。
- 不添加本 SPEC 明确排除的功能。
- 不使用 Mock Test 冒充真实 Provider 集成测试。
- 不为了测试通过而削弱安全约束。
- 对重要设计决策记录简短 ADR。
- 保持 README、SPEC 和 AGENTS.md 一致。
- 为 CLI 提供完整的 help 和可运行示例。
- 每个阶段完成后运行相关测试并报告实际结果。

如果官方 SDK 能力与本 SPEC 存在冲突，应明确记录差异并调整实现，而不是虚构 API 或采用不安全的替代方案。

直接开始实施，不要仅输出架构建议。

---

## 25. Final Design Summary

```text
Project         = What to prepare
Backend         = Where to prepare
Template        = Starting environment
Network Profile = What can be accessed
Snapshot        = Prepared environment
```

yuzhicai 的核心工作：

```text
Git + mise + Native Sandbox
             │
             ▼
          Prepare
             │
             ▼
          Snapshot
             │
             ▼
      Ready-to-use Environment
```

Prepare once. Restore many.

No cooking. Just coding.

网络不好的话用HTTPS_PROXY=http://192.168.31.101:2080
开发环境用mise来管理 环境尽可能新 尽量用流行的包

## GitLab Custom Executor（实验性）

[ADR-0019](docs/adr/0019-gitlab-snapshot-runner.md) 增加独立入口 `yzc-runner`。
单 Manager 使用同一配置目录的 runner.toml 将受信 GitLab 实例和项目 ID
映射到独立 ci-jvm 项目。config 固定已发布 head，prepare 使用 restore 租约和
仅含主机规则的网络恢复，run 通过非 PTY stdin 执行 GitLab 生成的所有阶段。
cleanup 和 gc 只处理本 Manager 记录的实例。未确认执行结果时禁止重放。
[部署和验收](examples/gitlab-runner/README.md) 尚缺真实 GitLab 和 Aliyun 联调证据。
