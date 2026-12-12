# 水站光谱采样取证
交班工程师可以用同一份本地捕获重建仪表开机、同步、通道采样和采样关闭的过程。报告区分完整、取消、中断、读数不合格和未结束的窗口。报告中的两项读数是台架用代理量。
## 运行
使用 Node.js 22.23.4 和 npm 10.9.9。项目仅用 Node 内置模块。
```sh
npm test
npm run build
npm run acceptance
node samples/bench.mjs /tmp/spectrometer-bench
node bin/station-trace.mjs --help
```
`scan` 接收捕获、校准清单和案件目录。每次提交一代检查点。指定事件数可以分段办理，之后用相同输入继续。完整案件再次扫描返回同一提交。默认考察最新代，`report`、`audit`、`explain`、`witness` 可以用 `--generation` 查历史。 `compare` 显示两代之间新增的字节区间、丢失、开机变化及采样结论。
`report` 给出整案摘要。 `explain` 以十进制开机号和采样号组成的 `boot:cycle` 展开某次采样的通道证据及关闭原因。 `audit` 从任意字节偏移列出相交的第一个记录及其后记录，使用返回的 `continuation` 翻页。 `witness` 需要原捕获，核对采样点及其时钟锚在原始字节中的位置、摘要与 ADC 数据。 `verify` 需要原捕获和清单，对全部已提交代从头重放并核对。
## 独立校时复核
光谱报告签出后，另一台校时器的复核记录可以作为独立证据登记。校时文件是 `schema: 1` 的 JSON，含 `device` 和 `observations`；每条观测只给开机号 `boot`、原始 32 位毫秒计数 `tick` 和量得的 UTC 半开区间 `utcStartUs`/`utcEndUs`（十进制微秒字符串），不记录回绕轮次。
```sh
node bin/station-trace.mjs review --case <目录> --timing <校时文件>
node bin/station-trace.mjs review-verify --case <目录> --capture <捕获> --calibration <清单> --timing <校时文件>
node bin/station-trace.mjs review-witness --case <目录> --capture <捕获> --cycle <boot>:<cycle>
```
`review` 在案件目录的 `timing-review/` 下封存一份带内容哈希的复核文件，不改动任何既有检查点。观测先按设备与开机身份归属，再依据开机原始计数推算候选回绕轮次；与 900 秒保持期内的已接受 SYNC 矛盾的观测标记为 `rejected`，开机不存在或计数落在捕获跨度之外的分别标记为 `unknown-boot`、`outside-capture`。
- 原捕获已有 UTC 的采样点保持 `original-anchored`，校时器只做 `consistent`/`conflicting-evidence` 交叉核对，绝不改写原时间。
- 原捕获因锚超期而无 UTC 的采样点，仅当观测身份、轮次位置和保持期足以唯一确定时间时补为 `supplemented`，给出 UTC 区间、50 ppm 漂移余量和依据观测。
- 多个回绕轮次或多个校时锚都讲得通且推出不同时间时标记 `uncertain`，并在 `alternatives` 中保留全部候选及其依据；同号周期若属于另一次开机（重启），各自独立，不能跨开机借用补时。
`review-verify` 先独立重放原案（原捕获与清单），再核对校时文件哈希并从复核所绑定的检查点重新推导。复核文件固定在登记时的检查点代；案件随后推进到更新代时，原案仍可单独 `verify`，复核仍按其绑定代复验并注明已推进。校时文件在封存后变化时，结果为 `unverifiable` 并指明失去条件的是 `timing-input` 视图，原案视图保持已验证。 `review-witness` 让工程师在同一视图分别核对原始 ADC 字节、原 SYNC 锚（`anchorSources`）和校时器观测依据（`calibratorEvidence`）。
捕获上限 8 MiB，案件单次捕获最多 20,000 个取证事件，每案最多 256 代，每代最多 32 MiB。案件目录位于支持硬链接的本地文件系统。Linux 上提交会同步文件与目录。案件快照做内容校验与重放，持有原捕获和校准文件才能对数值归属完成独立验证。
## 二进制协议
字段均为小端。每帧以 ASCII `SPTR` 起始，接版本 u8、类型 u8、负载长度 u16、开机号 u32、序号 u32、原始毫秒计数 u32、负载，最后是 CRC-32/ISO-HDLC u32。校验范围从版本字节到负载末尾。版本为 1，负载最多 256 字节。证据偏移是从文件开头计算的半开区间。帧边界恢复会记录坏候选及跳过的字节。校验通过但无法理解的帧保留实际边界。
| 类型 | 有序负载字段 |
| --- | --- |
| 1 BOOT | 设备 u32、板卡 u16、固件 u16 |
| 2 SYNC | UTC 微秒 u64、不确定度微秒 u32 |
| 3 BEGIN | 窗口 u32、校准版 u16、曝光微秒 u32、通道数 u8、亮采重复数 u8 |
| 4 ADC | 窗口 u32、采样序位 u8、通道数 u8、各 ADC u16 |
| 5 SEAL | 窗口 u32 |
| 6 CANCEL | 窗口 u32、原因 u8（1 人工、2 光源联锁、3 电源切换） |
| 7 SHUTDOWN | 空 |
同一捕获来自一台设备。开机标签在本文件内不可复用，窗口号在所在开机内不可复用。滑过 32 位边界时仍按前向距离判断，只接受小于半圈的推进。精确重送按最后一帧判定。丢帧和弃用字节打断正在采样的窗口并使当前时间锚失效。校验通过的同序号冲突打断窗口。不同启动周期重新建立 UTC 证据。可信时间最长延伸 900 秒并增加 50 ppm 的计时不确定度。跨锚的窗口报告会单独标明。
## 采样和校准
校准清单由 `schema: 1` 和 `revisions` 组成。每个版本声明设备号、板卡号、适用固件闭区间、校准版本、通道定义和质量阈值。通道按物理顺序排列，包含波长、两项代理量响应、权重和饱和界。示例可以由台架脚本生成。测量先有同窗口遮光读数，随后是 1–5 组顺序亮采，再由封口帧确认。拟合以 1000 微秒曝光为参照。所有设置、帧内容和估计值只适用于自带的合成台架。

