# Streaks 快捷指令配置

创建与频次管理的最新实现和实际验收结果见 [管理协议](../docs/streaks-management.md)。以下主要描述独立的打卡绑定协议；不能据此推断新建任务已具备打卡能力。

本目录说明适配器协议。这里没有经过签名的 `.shortcut` 文件，也没有声称样例已在真实任务上验证。第一版只支持普通、每日一次、正向任务。计时、反向、健康关联、多次任务和历史写入均关闭。

## 本机探测记录

2026-10-30，在本机执行 `/usr/bin/shortcuts help` 成功，命令包含 `run/list/view/sign`。只读执行 `/usr/bin/shortcuts list` 返回 `Couldn’t communicate with a helper application.`。随后在获准的执行环境中，`shortcuts list` 成功，列出 5 个现有快捷指令；未发现本插件的 `Telos-Streaks-*` 固定目标快捷指令。本记录不列出用户私人快捷指令名称。命令与快捷指令服务可用，但 Streaks 读写协议仍未验证。没有执行任何打卡写入。

官方资料确认 Mac 上有完成、进度、暂停和导出等快捷指令动作，但没有发布完整字段契约。实际字段、稳定 ID、无弹窗行为、iCloud 同步和任务每天起点仍需在目标机核对。

## 配置操作

1. 由用户选定一个普通的每日一次正向任务，并确认 Streaks 的“一天起点”。
2. 在快捷指令 App 内创建固定目标的读取和完成快捷指令。任务选择器固定为这一项，不使用名称模糊搜索，不用“每次询问”、选择菜单或弹窗。插件不会读取 Streaks 私有数据库。
3. 读取动作应返回真实任务状态和配置，组装为下文 `json-v1`。观察值必须由 Streaks 动作提供，不可将示例日期、状态或任务字段写成永久常量伪造读回。若某项字段无法取得，就保留该绑定未验证状态，先不开放写入。
4. 在获准的测试任务上验证读取→完成→读回。检查目标、日期和状态；退出码 0 本身不足以证明打卡成功。没有用户授权的测试任务时，继续使用模拟测试，不修改现有历史。
5. 只有确实测过的动作才能把对应 `verified`、`unattended` 改为 `true`。`date: "today"` 表示只能操作当前习惯日；跨日恢复不会把旧日操作写入新一天。具有输入日期的动作，必须验证后才使用 `date: "input", input: "json-v1"`。
6. CSV 历史仅使用 Streaks 正式导出。检查真实列名和状态值，再填写 `columns` 和 `statuses`；适配器会导出全量后按日期与固定任务筛选。这里不假定原生导出支持日期范围。

## 绑定配置

[bindings.example.json](./bindings.example.json) 是未启用的模板。实际配置由可信安装端提供，工具参数不能让模型改变快捷指令名或任务归属。每次准备写入的操作都会保存这一绑定的版本与目标快照。

`target` 包含任务真实名称、类型、周期、每日目标。确有稳定 ID 时添加 `task_id`；没有就省略，用固定目标快捷指令及任务配置指纹校验。不要把随机构造的字符串当成 Streaks ID。适配器输出 `fingerprint` 是配置校验摘要，不是 Streaks 任务 ID。

`fingerprint` 可省略，由目标字段计算；若提供则必须等于 `fingerprintTask(target, {timezone, day_start})`。更名、周期或目标变化会停止写入并要求重新绑定。Shortcut 编辑后必须重新验证配置，不能仅保留旧的 `verified: true`。

## 读取输出 `json-v1`

以下仅为协议样例，字段必须来自本轮真实观察。日期按照绑定时区和 Streaks 一天起点计算。读取日期与请求不符、任务身份或配置变化时，适配器拒绝将结果作为写入依据。

```json
{
  "day": "2026-10-30",
  "status": "incomplete",
  "task": {
    "name": "用户选定的任务名",
    "kind": "positive",
    "frequency": "daily",
    "target": 1,
    "timezone": "Asia/Shanghai",
    "day_start": "00:00"
  }
}
```

状态可用 `complete / incomplete / unknown / paused / archived`。没有明确观察时用 `unknown`；没有记录、没有回复或未同步不等于没做。`paused`、`archived` 能被读取时会禁止写入；只有确实验证这些状态能被读取才设置 `lifecycle_verified: true`。否则请通过插件暂停来取消微信回访。

## 输入与输出

`input: "none"` 不附加输入参数；固定快捷指令是首选。`input: "json-v1"` 使用权限为 0600 的临时文件，通过 `shortcuts run <固定名称> -i <文件>` 传入 `{ "version": 1, "action": "read|complete|history", "day": "..." }`；历史改用 `start/end`。只有已验证会使用这些字段的快捷指令才能启用此协议。

读取和历史通过 `-o` 输出到隔离临时目录的 JSON / CSV 文件，不将日志 stdout 当成结构化结果。完成动作 `output: "none"` 后必须重新读取。快捷指令仅支持今天时，先读和下发前都核对习惯日；不能消除外部 App 在边界瞬间跨日的所有风险，建议避免在每日重置点附近打卡。

快捷指令通过 `/usr/bin/shortcuts` 与参数数组执行，没有 shell 拼接。临时文件结束后清理。超时、取消、非零退出或读回无法核实的写入返回 `unknown`，不得盲目再次完成。核心持久化层负责逻辑去重、崩溃恢复和后续核对。

CSV `columns` 至少提供 `day/status` 和 `task_id` 或 `name`。日期需为 `YYYY-MM-DD`；格式不同应在已验证的快捷指令中规范化。`statuses` 显式将实际导出值映射到 `complete/missed/skipped/partial/unknown`，不根据 streak 数值猜测。使用名称筛选时，导出应只含这个固定目标；重复同名任务同日期会报歧义错误。

## 官方依据

- [Streaks：快捷指令](https://streaks.app/help/shortcuts-introduction/)
- [Streaks：正式 CSV 导出](https://streaks.app/help/export-task-data/)
- [Apple：从命令行运行快捷指令](https://support.apple.com/en-sa/guide/shortcuts-mac/apd455c82f02/mac)
