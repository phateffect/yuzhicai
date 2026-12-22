# GitLab Snapshot Runner 试部署

当前为未完成云端验收的 Custom Executor。只支持同一 Linux Manager、一个 GitLab HTTPS origin、当前 Aliyun Team 和一个固定的 `ci-jvm` profile。使用独立受保护 Runner，限制到授权项目，关闭 untagged 和外部 fork，注册 tag `yzc-snapshot`。保持原 K8s Runner 不变，回退时切回原 tag 和 CI 配置。先在隔离的测试项目验证。

## 部署

1. 用同一专用服务用户运行 Manager、驱动、定时 GC 和可信的快照预热任务。配置目录及状态目录权限 0700，umask 077。默认使用 `~/.config/yuzhicai` 及 `~/.local/share/yuzhicai`，可用 XDG_CONFIG_HOME、XDG_DATA_HOME 指定父目录。持久化整个状态目录含 WAL。禁止多 Manager 共享，禁止在这个库内切换 Team 或地域。使用专用数据库，避免开发环境快照进入 CI。
2. 在仓库执行 `mise install`、`mise exec -- pnpm install --frozen-lockfile`、`mise exec -- pnpm build`。保留 dist、migrations 和运行依赖，确保服务 PATH 中有 Node 24+。在仓库根目录运行 `chmod +x dist/runner/main.js` 和 `ln -s "$PWD/dist/runner/main.js" /usr/local/bin/yzc-runner`。安装官方 gitlab-runner，示例以 18.9.0 为协议参考，部署时选择已更新且通过验收的固定版本，同步更新 guest 和 runner.toml。
3. [config.toml.example](config.toml.example) 属于 GitLab Runner，注册时安全写入 token。不要将 token 放入 Job 变量或 guest。将 [runner.toml.example](runner.toml.example) 和 [runtime.toml.example](runtime.toml.example) 去掉后缀放入 yuzhicai 配置目录。替换实例、项目 ID、仓库和项目名。每个映射必须对应独立可信项目。驱动按 JOB_RESPONSE_FILE 的 id、job_info.project_id、git_info.sha、git_info.repo_url 和 runner_info.timeout 校验，忽略可伪造的 CI 项目变量。仅接受空 image、services，不提供冷启动回退。
4. 同目录按[主文档](../../README.md)配置 yuzhicai 的 config.toml、authorizations.toml。例如使用现成 CI 模板，在 config.toml 中设置

   ```toml
   [backend]
   provider = "aliyun"
   region = "cn-beijing"
   teamId = "replace-team"
   template = "replace-ci-template-id"
   timeoutMs = 1800000
   ```

   在服务环境中设置 E2B_API_KEY、E2B_DOMAIN、E2B_API_URL。确认模板和配额支持配置的最大寿命。运行超时加 120 秒清理余量不能超过 timeoutMs 和 24 小时，重连时只请求剩余时间。不要把服务环境写入 Runner 的 builds environment。复用项目 host 规则，省略所有预热及运行期授权。用 VPC 及安全组阻断 metadata、Manager、其他 Job 和管理接口，实测出站与隔离后再启用。脚本本身含 GitLab 下发的短期凭证，按 GitLab 的保护和掩码策略处理。
5. 预热后运行 `yzc-runner doctor` 检查 Manager 版本、配置、端点及本地 head。它不创建资源，无法验证远端实际可用性。每分钟由同一用户和环境运行 `yzc-runner gc`，先用 `yzc-runner gc --dry-run` 查看 execution key。监控 stderr 的 system_failure 及 cleanup_pending。全程保持 namespace、映射和 Team 稳定，变更前先排空任务并清理旧范围。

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
