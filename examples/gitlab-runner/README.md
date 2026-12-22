# GitLab Snapshot Runner 试部署

当前为未完成云端验收的 Custom Executor。只支持同一 Linux Manager、一个 GitLab HTTPS origin、当前 Aliyun Team 和一个固定的 `ci-jvm` profile。使用独立受保护 Runner，限制到授权项目，关闭 untagged 和外部 fork，注册 tag `yzc-snapshot`。保持原 K8s Runner 不变，回退时切回原 tag 和 CI 配置。先在隔离的测试项目验证。

## 前提

- 一个专用的受信任 GitLab 测试项目和受保护分支；一个 Aliyun Team、一个地域和一套专用 SQLite 状态。
- 一个已预热的 CI 模板（不是普通开发模板），需使用 `user` 和 `/home/user`，预建并授权其写入 `/builds`、`/cache/gitlab`，安装 CA、Bash、Git、curl、mise、匹配架构和版本的 gitlab-runner 二进制（无需服务）、按需安装 LFS。提供独立的 guest dockerd，恢复后须可直接运行 `docker info`，禁止挂载 Manager socket。模板和 Aliyun 配额要支持配置的最大寿命。
- 服务环境中的 `E2B_API_KEY`、`E2B_DOMAIN`、`E2B_API_URL`，且 `E2B_API_URL` 必须等于 `https://api.$E2B_DOMAIN`。不要把服务环境写入 Runner 的 builds environment 或 GitLab CI 变量。
- 镜像内 gitlab-runner 版本、`runner.toml` 的 `runnerVersion`、CI 模板内的 guest 版本三者必须一致。示例以 `18.9.0` 为协议参考，部署时选择已更新且通过验收的固定版本。

## 容器部署（Docker Compose，推荐）

[compose.yaml](compose.yaml) 把独立的 GitLab Runner 和 `yzc-runner` 驱动装进同一个容器，以宿主机的 Docker 运行。它不挂载 Docker socket，也不需要 DinD：GitLab Runner 通过 Custom Executor 调用的 `yzc-runner`，实际执行发生在远端 Aliyun 沙箱。宿主机原有的普通 Runner 和 systemd 服务不受影响。

容器内固定路径：

| 宿主机挂载 | 容器内 | 用途 |
| --- | --- | --- |
| `./yuzhicai-config` | `/config/yuzhicai`（只读） | `config.toml`、`authorizations.toml`、`runtime.toml`、`runner.toml` |
| `./gitlab-runner` | `/etc/gitlab-runner`（只读） | GitLab Runner 的 `config.toml`，含 runner token |
| `./gitlab-runner/.runner_system_id` | `/etc/gitlab-runner/.runner_system_id`（可写） | 单独覆盖只读挂载，持久化稳定的 Runner system ID |
| `yzc-state` 命名卷 | `/data` | SQLite 数据库、WAL、execution 记录与 GitLab Runner 工作目录 |

容器内进程以 UID/GID `10001` 的 `yzc` 用户运行；镜像入口设置 `umask 077`。

### 1. 准备配置

在仓库检出的 `examples/gitlab-runner` 目录执行（下文路径均以此为当前目录）：

```bash
install -d -m 700 gitlab-runner yuzhicai-config
cp .env.example .env
cp config.toml.example gitlab-runner/config.toml
test -e gitlab-runner/.runner_system_id || install -m 600 /dev/null gitlab-runner/.runner_system_id
cp runner.toml.example yuzhicai-config/runner.toml
cp runtime.toml.example yuzhicai-config/runtime.toml
cp yuzhicai-config.toml.example yuzhicai-config/config.toml
```

如需预热私有 Git 仓库，再准备 `authorizations.toml`，只在项目的 snapshot 阶段选用该授权，不要在 runtime 阶段选择：

```bash
cp authorizations.toml.example yuzhicai-config/authorizations.toml
```

然后在项目的 runtime.toml 中加上：

```toml
[projects.message-service-ci.snapshot]
authorizations = ["gitlab"]
```

填写占位符：

- `gitlab-runner/config.toml`：在 GitLab 测试项目中新建 Project Runner（tag `yzc-snapshot`，关闭 untagged jobs），把 runner token 写入 `token`。不要复用原 K8s Runner 的 token。
- `yuzhicai-config/config.toml`：填写 `region`、`teamId`、已有 CI 模板的 `template`，以及 `apiKey = "env:E2B_API_KEY"`。使用已有模板时不要写 `[backend.template]` 或 `[backend.image]`。`timeoutMs` 必须不小于 CI Job `timeout` + 120 秒清理余量，且不超过 24 小时。
- `yuzhicai-config/runner.toml`：填写 `instance`、`namespace`（一旦使用不要更换）、数字项目 ID 到项目名的映射，并让 `runnerVersion` 与镜像内 gitlab-runner 和 guest 模板一致。
- `yuzhicai-config/runtime.toml`：填写项目名、仓库 HTTPS URL、分支和 `workspace = "/builds/workspace"`。仓库 URL 不能带凭据，且必须与 GitLab 项目一致。
- `.env`：填写 `E2B_API_KEY`、`E2B_DOMAIN`、`E2B_API_URL`。`GITLAB_PAT` 只在预热私有仓库时需要，优先按下方步骤安全读入 shell，并在一次性命令里用 `-e GITLAB_PAT`（仅变量名）传入；也可以放在这里（仅专用服务使用）。镜像会从仓库构建，构建参数 `YZC_GITLAB_RUNNER_VERSION`、`YZC_GITLAB_RUNNER_ARCH`（`amd64`/`arm64`）、`YZC_GITLAB_RUNNER_SHA256`、`YZC_IMAGE_TAG` 可通过 `.env` 或 shell 环境覆盖。

设置权限，使容器用户 UID/GID `10001` 可以读取挂载内容并写入 Runner 身份文件：

```bash
chmod 600 .env gitlab-runner/config.toml gitlab-runner/.runner_system_id
sudo chown -R 10001:10001 gitlab-runner yuzhicai-config
sudo chmod 700 gitlab-runner yuzhicai-config
```

`.runner_system_id` 是唯一可写的 Runner 配置挂载。准备命令会保留已有文件；不要清空它，否则重启后的 Runner 身份会变化。

### 2. 构建镜像

```bash
docker compose build
```

镜像包含 Node 24 运行时、`dist/`、`migrations/`、生产依赖、固定的 `gitlab-runner` 二进制，以及 `yzc`/`yzc-runner` 入口。源码、密钥和配置都不打进镜像。默认架构为 `amd64`；ARM 主机请设置 `YZC_GITLAB_RUNNER_ARCH=arm64`。

### 3. 预热快照并检查

以下是同一镜像的一次性命令，共享 `yzc-state` 卷，不需要先启动常驻 Runner：

```bash
docker compose run --rm runner yzc doctor
docker compose run --rm runner yzc prepare message-service-ci
docker compose run --rm runner yzc-runner doctor
docker compose run --rm runner yzc-runner gc --dry-run
docker compose run --rm runner yzc gc --dry-run
```

`yzc prepare` 使用 snapshot 阶段访问拉取代码、安装工具并发布 V1 head。预热私有仓库时，在交互 shell 中无回显读入 PAT，只把变量名传给一次性容器，完成后立即清除：

```bash
read -rsp "GitLab PAT: " GITLAB_PAT; echo
export GITLAB_PAT
docker compose run --rm -e GITLAB_PAT runner yzc prepare message-service-ci
unset GITLAB_PAT
```

这样令牌不会进入命令行参数或常驻 Runner 环境。`yzc-runner doctor` 检查 Manager 版本、配置、端点及本地 head；它不创建资源，也不能验证远端实际可用性。首次 `prepare` 前的 `yzc-runner doctor` 因没有 head 返回 `ready: false` 是正常的。

预热成功后启动常驻 Runner：

```bash
docker compose up -d
docker compose ps
docker compose logs -f runner
```

GitLab 中应看到新的 Runner 在线。先用测试流水线验证，确认 `get_sources` 执行、旧/新 commit、tag 和 MR 合并 SHA、并发隔离、`after_script`、跨 Job 下载、JUnit 与退出 42 的允许失败状态。

### 4. 宿主机定时任务（cron）

定时任务在宿主机执行，通过一次性容器共享状态卷。示例 `/etc/cron.d/yzc-runner`（路径按实际检出目录调整）：

```cron
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
* * * * * root cd /opt/yuzhicai/examples/gitlab-runner && flock -n /run/lock/yzc-runner-gc.lock docker compose run --rm -T runner yzc-runner gc >>/var/log/yzc-runner-gc.log 2>&1
0 3 * * * root cd /opt/yuzhicai/examples/gitlab-runner && flock -n /run/lock/yzc-runner-prewarm.lock docker compose run --rm -T runner yzc prepare message-service-ci >>/var/log/yzc-runner-prewarm.log 2>&1
0 5 * * * root cd /opt/yuzhicai/examples/gitlab-runner && flock -n /run/lock/yzc-runner-snapshot-gc.lock docker compose run --rm -T runner yzc gc >>/var/log/yzc-runner-snapshot-gc.log 2>&1
```

- 每分钟运行 `yzc-runner gc` 清理 Job 沙箱和执行记录。启用前用 `yzc-runner gc --dry-run` 查看 execution key。
- 每天 05:00 运行 `yzc gc`，清理过期、孤立或超出保留数量的快照。示例配置为 `retention = 3`，当前 head、固定快照和有活跃恢复租约的快照会受到保护。启用前用 `yzc gc --dry-run` 核对候选快照。
- 预热频率必须早于快照过期时间（默认 7 天），例如每天一次；只从受保护分支和可信预热流程刷新。
- 监控 `docker compose logs` stderr 的 `system_failure` 及 `cleanup_pending`。容器重启后依赖持久化卷中的 SQLite 记录继续清理，进程崩溃时恢复租约默认 30 分钟到期。
- 如果使用私有仓库预热，需要让 cron 的这次 `docker compose run` 能拿到 `GITLAB_PAT`（例如放进 `.env`，或用仅 root 可读的环境脚本导出后传入 `-e GITLAB_PAT`），不要把令牌写进 cron 命令行。

### 5. 维护

- **停机**：Compose 使用 `SIGQUIT` 让 Runner 停止接收新 Job，并等待已有 Job 和清理完成。`stop_grace_period` 为 24 小时，覆盖驱动支持的最长执行期限；升级、备份和回退应安排在允许等待活跃 Job 的维护窗口。
- **升级**：先备份状态，再执行 `git pull && docker compose build && docker compose stop runner && docker compose up -d`。SQLite 迁移会在启动时自动运行。不要同时运行多个共享该状态卷的 Runner 实例。
- **备份**：暂停上述定时任务，等一次性容器退出并停止 Runner 后备份整个卷，包括 WAL，并同时保留 `gitlab-runner/.runner_system_id`，恢复时沿用同一 Runner 身份：

  ```bash
  (
    set -e
    umask 077
    docker compose stop runner
    trap 'docker compose start runner' EXIT
    docker run --rm --user 0:0 \
      -v yzc-runner_yzc-state:/data:ro \
      alpine tar czf - -C /data . > yzc-state.tgz.tmp
    mv yzc-state.tgz.tmp yzc-state.tgz
  )
  # 确认启动成功后恢复定时任务
  ```

- **状态与回退**：`docker compose down` 不会删除命名卷；`down -v` 会删除状态卷，不要在有未清理 execution 时使用。回退时停止并禁用这个 Compose 服务，把测试项目的 CI 配置/tag 切回原 K8s Runner，先 `docker compose run --rm runner yzc-runner gc` 清理记录，再移除服务。不要按猜测的 provider ID 删除未知实例，也不要改动宿主机原普通 Runner。
- 全程保持 `namespace`、映射和 Team 稳定；变更前先排空任务并清理旧范围。持久化整个状态目录含 WAL，不要与开发环境或其他 Manager 共享数据库。
- 用 VPC 及安全组阻断 metadata、Manager、其他 Job 和管理接口，实测出站与隔离后再启用。脚本本身含 GitLab 下发的短期凭证，按 GitLab 的保护和掩码策略处理。容器建议以非 root 运行；不要挂载 Docker socket 或宿主可写目录（除上表挂载和状态卷）；上线前可再评估只读 rootfs。

## 宿主机直接部署（不使用容器）

也支持不容器化、由 systemd 等直接运行：

1. 用同一专用服务用户运行 Manager、驱动、定时 GC 和可信的快照预热任务。配置目录及状态目录权限 0700，umask 077。默认使用 `~/.config/yuzhicai` 及 `~/.local/share/yuzhicai`，可用 XDG_CONFIG_HOME、XDG_DATA_HOME 指定父目录。持久化整个状态目录含 WAL。禁止多 Manager 共享，禁止在这个库内切换 Team 或地域。使用专用数据库，避免开发环境快照进入 CI。
2. 在仓库执行 `mise install`、`mise exec -- pnpm install --frozen-lockfile`、`mise exec -- pnpm build`。保留 dist、migrations 和运行依赖，确保服务 PATH 中有 Node 24+。在仓库根目录运行 `chmod +x dist/runner/main.js` 和 `ln -s "$PWD/dist/runner/main.js" /usr/local/bin/yzc-runner`。安装官方 gitlab-runner，示例以 18.9.0 为协议参考，部署时选择已更新且通过验收的固定版本，同步更新 guest 和 runner.toml。
3. [config.toml.example](config.toml.example) 属于 GitLab Runner，注册时安全写入 token。不要将 token 放入 Job 变量或 guest。将 [runner.toml.example](runner.toml.example) 和 [runtime.toml.example](runtime.toml.example) 去掉后缀放入 yuzhicai 配置目录。替换实例、项目 ID、仓库和项目名。每个映射必须对应独立可信项目。驱动按 JOB_RESPONSE_FILE 的 id、job_info.project_id、git_info.sha、git_info.repo_url 和 runner_info.timeout 校验，忽略可伪造的 CI 项目变量。仅接受空 image、services，不提供冷启动回退。
4. 同目录按[主文档](../../README.md)配置 yuzhicai 的 config.toml、authorizations.toml（可直接从 [yuzhicai-config.toml.example](yuzhicai-config.toml.example) 和 [authorizations.toml.example](authorizations.toml.example) 开始），设置 `[backend]` 的 region、teamId、`template`、`timeoutMs`。在服务环境中设置 E2B_API_KEY、E2B_DOMAIN、E2B_API_URL。确认模板和配额支持配置的最大寿命。运行超时加 120 秒清理余量不能超过 timeoutMs 和 24 小时，重连时只请求剩余时间。不要把服务环境写入 Runner 的 builds environment。复用项目 host 规则，省略所有预热及运行期授权。用 VPC 及安全组阻断 metadata、Manager、其他 Job 和管理接口，实测出站与隔离后再启用。脚本本身含 GitLab 下发的短期凭证，按 GitLab 的保护和掩码策略处理。
5. 预热后运行 `yzc-runner doctor` 检查 Manager 版本、配置、端点及本地 head。它不创建资源，无法验证远端实际可用性。每分钟由同一用户和环境运行 `yzc-runner gc`，先用 `yzc-runner gc --dry-run` 查看 execution key。另行每天运行 `yzc gc` 清理快照，启用前用 `yzc gc --dry-run` 核对候选快照。监控 stderr 的 system_failure 及 cleanup_pending。全程保持 namespace、映射和 Team 稳定，变更前先排空任务并清理旧范围。

## 可信 CI Snapshot

模板应使用 user 和 /home/user，预建并授权其写入 /builds、/cache/gitlab，安装 CA、Bash、Git、curl、mise、匹配架构和版本的 gitlab-runner 二进制（无需服务）、按需安装 LFS。提供独立的 guest dockerd，恢复后须可直接运行 docker info，禁止挂载 Manager socket。默认开发镜像未经这项验证。

在受保护分支的 mise prepare 任务中安装项目 JDK，使用 /home/user/.gradle、Gradle Wrapper 和项目实际测试任务预热，按项目锁定版本拉取 Kafka、PostgreSQL、Ryuk 等镜像。停止测试容器与 Gradle Daemon，清理编译输出、报告、临时数据、认证文件及历史。检查工作树、hooks、remote、credential helper 和内存中无残留凭证。凭证只由预热阶段的外部代理提供。确认镜像层所在文件系统包含在快照内。执行 `yzc prepare message-service-ci` 并在过期前刷新。只用可信预热生成的 head，驱动不会回写。probe 要求干净且 origin 精确匹配的 /builds/workspace，失败时直接清理。

## 验收与故障窗口

复制 [gitlab-ci.yml](gitlab-ci.yml) 到测试项目，按实际 Gradle 命令及报告路径调整。确认 get_sources 执行，分别验证新旧 commit、tag 和 MR 合并 SHA。对照 stderr 中同 Job 的 sandbox_id，检查两并发任务隔离、after_script 文件、跨 Job 下载、JUnit 和退出 42 的允许失败状态。分布式缓存需另配 GitLab Runner cache，验证两次流水线的上传与命中，避免重复归档 Gradle。测试 SIGTERM、断网、超时、强杀 Manager 和重启 GC。验证 Docker 网络、Ryuk 清理、镜像命中与 Kafka/PG 测试数。参考 [Custom Executor 协议](https://docs.gitlab.com/runner/executors/custom/)。

恢复时独占已有 restore 租约，竞争等待最多约 20 秒，完成后并行运行。进程崩溃时租约默认 30 分钟到期。创建时写入 yuzhicaiSession 标签。当前未验证 Aliyun 标签枚举和幂等创建，创建成功至 ID 落库间崩溃或响应丢失，未知实例只能依靠 provider TTL。不要按猜测的 ID 删除实例。已知实例销毁尝试两次，GC 处理失败、超期及卡住超过两分钟的清理，终态默认保留七天。中断的脚本执行结果未知时停止后续 run，可能无法执行 after_script，cleanup 仍可销毁。E2B 2.50.0 内部会累积命令输出，驱动只转发回调一次。上线前压测长日志及取消后的进程树。

## 性能报告（待实测）

当前无真实 GitLab 或 Aliyun 测量值。各组同一 SHA、测试集、Gradle 命令、CPU/内存及网络，至少运行五次。B 使用独立的冷模板基准环境，驱动不做冷启动降级。

| 组别 | 总耗时中位数及范围 | 准备耗时 | 测试数量与结果 | 成本 |
| --- | --- | --- | --- | --- |
| A 现有 K8s | 待测 | 待测 | 待测 | 待测 |
| B Aliyun 冷模板 | 待测 | 待测 | 待测 | 待测 |
| C Aliyun Snapshot | 待测 | 待测 | 待测 | 待测 |

分别记录排队、恢复、探测、源码、缓存、服务启动、测试、上传、销毁、预热频率与费用及实例计费时长。补测依赖变更、旧快照和并发两任务。先验证测试结果一致，再比较 B/C 快照收益及 A/C 替换收益。

## 单独验证 Aliyun 驱动

在已预热的隔离测试环境、暂停自动刷新 head 后运行以下命令。它会创建两个计费实例，要求 timeoutMs 至少 720000。使用模拟 Manager 输入验证探测、跨进程重连、隔离、日志、退出 42 和清理，仍需在 GitLab 上运行上述流水线。

```sh
mise exec -- pnpm build
YZC_RUN_ALIYUN_CONTRACT=1 YZC_RUNNER_CONTRACT_PROJECT=1234 mise exec -- pnpm exec vitest run tests/contract/runner.test.ts
```
