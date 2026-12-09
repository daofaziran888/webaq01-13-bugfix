# 环境监测记录

登记流域监测点位与水质分析数据，管理样品流转与超标报警，生成监测月报。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 监测站点 | `station` | 监测站点 | 站点编号、所属流域、监测类型 |
| 水质记录 | `water` | 水质记录 | 采样点位、溶解氧值、浊度读数 |
| 噪声监测 | `noise` | 噪声监测 | 监测点位、分贝读数、监测时段 |
| 气体分析 | `air` | 气体分析 | 监测点位、二氧化硫、氮氧化物 |
| 土壤检测 | `soil` | 土壤检测 | 采样编号、有机质、重金属 |
| 巡查路径 | `patrol` | 巡查路径 | 起点编号、终点编号、路径长度 |
| 监测设备 | `device` | 监测设备 | 设备编号、校准日期、下次维护 |
| 分析报告 | `lab` | 分析报告 | 样本编号、检测指标、分析方法 |
| 现场照片 | `photo` | 现场照片 | 拍摄对象、拍摄时段、照片序号 |
| 流量测定 | `flow` | 流量测定 | 断面编号、流速读数、过流面积 |
| 浮游生物 | `plankton` | 浮游生物 | 采样编号、优势种群、密度计数 |
| 底泥记录 | `sediment` | 底泥记录 | 断面编号、泥层厚度、有机质值 |
| 超标报警 | `alert` | 超标报警 | 监测项目、超标倍数、通知对象 |
| 样品流转 | `transfer` | 样品流转 | 样品编号、接收单位、送样日期 |
| 标样核查 | `calibration` | 标样核查 | 标样编号、标样浓度、核查结果 |
| 监测月报 | `monthly` | 监测月报 | 统计月份、流域名称、达标率 |
| 班次交班 | `handover` | 班次交班 | 交班人员、接班人员、待办事项 |
| 数据审核 | `audit` | 数据审核 | 审核编号、审核结论、审核日期 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 列表分页读取（默认每页 50 条），大台账不会一次性渲染全部记录；各模块都可按
  `登记编号` 检索，也支持 `/<模块>?登记编号=xxx` 带条件进入。
- 领域脚本按需加载：页面与 `local-service.ts` 只在使用时动态引入对应
  `frontend/src/domain/<模块>.ts`，补正逻辑集中在 `frontend/src/domain/correction.ts`。
- 想回到初始数据：清掉浏览器里 `enviro-monitor-desk:entries` 这一项，或调用 `resetModule(模块)`。

## 月报驳回与补正流程

- 数据审核终审「不通过/驳回」时，结论回写月报台账：关联月报撤回为「已撤回」待补正，
  台账记录审核结论与驳回理由，审批列表与月报台账同步更新，其他流域不受影响。
- 同一报告登记号任意时刻最多一张「可受理」审核单：月报重复/并发送审只会并入在办单，
  不会重复建单；终审生效时同报告的其余在办单自动作废留痕。
- 已终审的审核单仅供核验、决定可回查；没有在办单时可用「重新打开」接续原单办理补正，
  已有在办单时补正须走当次送审号码。审核员只能在一张有效单上接受提交。
- 月报台账每行「审核记录」可按原登记号查看原驳回与本次补正来源；审核列表的关联单
  标注「可受理/仅供核验」，并可带原登记号跳回月报台账。

## 实测

`tools/measure-correction-flow.mjs` 用 Chromium（CDP）实测补正链路：播种 4,000 条月报后，
从审核结果进入台账定位被驳回报告到可操作，最长主线程任务 ≤ 120 ms；并校验审核列表
按需加载补正脚本、重复提交/重新打开/有效单守卫。运行：`node tools/measure-correction-flow.mjs`。
