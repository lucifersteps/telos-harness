# DSH 0.2.2-rc.5 适配验证（2026-11-20）

本次适配以官方 macOS arm64 Desktop 0.2.2-rc.5 为目标，同时保留旧 CLI 0.2.1-rc.2 和 Desktop 0.2.2-rc.1 的兼容路径。本机继续使用 experimental；main 的构建只用于隔离验证，未替换本机实验功能。

## 变更

- Office 根据宿主公开配置 schema 识别新接口：旧宿主保留 `cli: false`；新宿主选择 `pythonEnvironment`，根据 `load_workspace_dependencies` 是否实际可用决定使用随附环境还是用户环境。
- 复用宿主已有 Office 工具；保存过旧预设而缺少工具时，挂载新版原生 Office 工具，继续使用宿主技能激活、文件授权和服务不可用错误，不复制转换引擎或绕过权限。
- 微信通道限制团队任务工具，并在后续工具注册时补上限制。旧宿主会拒绝不存在的工具名，因此只限制已经注册的工具，执行 guard 始终保留。
- experimental 额外同步 main 0.6.1 的 Apple 来源隔离、未知字段、会话上下文和错误日志修复，保留目标督促、行为分析、健康接收端及配置。

## 官方应用核验

通过应用内更新从 rc.1 升级至 rc.5；升级前备份旧应用和 DSH 数据目录。应用 About 窗口确认版本。官方 nightly-mac.yml 对应 ZIP 的 SHA-512 校验通过，6,507 个普通文件与安装后内容一致。系统环境下的 `codesign --verify --deep --strict` 通过，签名为 Hangzhou DeepSeek Artificial Intelligence Co., Ltd，Team ID `NAN929V4UM`，带有 stapled notarization ticket。

## 测试边界

宿主集成测试使用隔离 `DSH_HOME`，微信、模型、Apple 为模拟服务；Office 转换使用合成 Word 文件和真实宿主原生转换引擎。健康测试仅使用合成数据和临时接收端。未通过测试向真实微信发送消息或改动用户 Apple 数据。

## 测试结果

| 范围 | 结果 |
| --- | --- |
| main 安装包的 CLI/Desktop 文件、查询降级、工具边界、定时通知、长会话、Office 转换及搜索专项 | 27 通过 |
| main JavaScript，官方 Desktop rc.5 / rc.1 | 各 46 通过 |
| experimental 完整 Python 回归及补测 | 638 通过，50 跳过，无未解决失败 |
| experimental JavaScript，官方 Desktop rc.5 | 71 通过 |

实验版完整回归首轮耗时 1145.59 秒，635 通过、50 跳过，1 项新 Office 测试错误地把原生文本回执当作 JSON。转换本身成功；修正测试后在最终包上复验通过，另增加并通过搜索 API 成功／失败和旧预设 Office 恢复两项，合计 638 个通过场景。没有把重复执行计入总数。50 项跳过依赖额外账号、媒体运行时或系统环境。

安装包 `telos-harness-0.6.2-experimental.2-macos-arm64.tgz` 完整重编译 Python、Swift Apple 助手及 SILK，随后复用这些组件收录最终 JS 修正。173 个清单文件逐项哈希核验通过，实验模块保留；Apple 和 Python 组件的签名验证通过（本地 ad-hoc）。SHA-256：`0fb5f2837322e53d71172404fdd07074f898b9c3eff605ad148afbd1d78344d0`。

升级回归使用与已发布 SHA-256 一致的 `0.6.1-experimental.1` 归档，核对配置、登录、历史、用户定时任务和实验能力保留。

## 本机安装

退出 DSH 并确认 Telos 子进程停止后，备份完整 DSH 用户目录，通过官方 CLI 的 desktop profile 离线安装候选包。安装前后校验 24 个配置、凭据、业务数据和历史文件内容完全一致，其中 6 个原生会话日志另行核对通过。

重新打开 DSH 后，插件页显示 `v0.6.2-experimental.2`、Telos「运行中」、微信「已登录」；原有目标执行督促、行为观察、心跳和固定提醒配置仍显示。用户现有模型、人设及写入方式保留。验证过程没有发送真实测试消息或发起 Apple 写入。

升级后的补充检查发现，新编译的 Apple 助手对日历和提醒事项均返回 `not_determined`；新旧助手的本地 ad-hoc 签名不同，旧授权未被新版助手识别。停止 Telos 后，通过插件页重新发起授权，由用户允许两项系统权限；随后调用原生 `status` 确认 `event_status` 和 `reminder_status` 均为 `full_access`，插件显示「已授权」，并重新启动 Telos。该检查验证权限恢复，不等同于实际日历／提醒事项查询验收。重新授权按钮在 Telos 运行期间禁用，须先停止再授权。

应用与用户目录备份保存在本地工作区的 `local-backups/dsh-before-rc5-20261120/`；安装前的数据快照位于其 `before-telos-install/` 子目录。备份目录权限为仅当前用户可访问。

本地候选包不代表已发布 GitHub Release，也不代表已实测朋友的 macOS/账户组合。

## 上游依据

- [rc.2 发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.2)
- [Office 迁移指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/docs/upgrade-guide/v0.2.2-alpha.3/office-operation-tools/guide.zh.md)
- [Session.append 迁移指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/docs/upgrade-guide/v0.2.2-rc.1/session-append-overloads/guide.zh.md)
- [rc.5 发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)
