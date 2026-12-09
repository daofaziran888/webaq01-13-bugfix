<template>
  <section class="page" :data-module="meta.key">
    <header class="page-head">
      <div>
        <h2>{{ meta.name }}</h2>
        <p class="page-desc">{{ meta.desc }}</p>
      </div>
      <div class="page-actions">
        <button class="btn primary" data-testid="open-create" type="button" @click="openCreate">
          登记{{ meta.entity }}
        </button>
        <button class="btn" data-testid="export" type="button" @click="exportRows">
          导出{{ meta.name }}清单
        </button>
        <button
          v-if="hasCrossModules"
          class="btn"
          data-testid="toggle-cross"
          type="button"
          @click="showCrossPanel = !showCrossPanel"
        >
          {{ showCrossPanel ? '收起' : '展开' }}关联数据
        </button>
      </div>
    </header>

    <div class="stat-row">
      <article v-for="item in stats" :key="item.label" class="stat-card">
        <span class="stat-label">{{ item.label }}</span>
        <strong class="stat-value">{{ item.value }}</strong>
      </article>
    </div>

    <p class="status-legend">
      <span v-for="item in statusSummary" :key="item.status" class="legend-item">
        {{ item.status }}：{{ item.count }}
      </span>
    </p>

    <!-- 跨模块关联面板 -->
    <div v-if="showCrossPanel && crossModules.length > 0" class="cross-panel" data-testid="cross-panel">
      <h4>跨模块关联数据</h4>
      <div v-for="mod in crossModules" :key="mod.moduleKey" class="cross-section">
        <h5>{{ mod.label }} ({{ mod.rows.length }} 条)</h5>
        <table v-if="mod.rows.length > 0" class="data-table compact">
          <thead>
            <tr>
              <th v-for="col in mod.columns" :key="col">{{ col }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(r, i) in mod.rows.slice(0, 5)" :key="i">
              <td v-for="col in mod.columns" :key="col">{{ r[col] ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
        <p v-else class="cross-empty">暂无关联数据</p>
      </div>
    </div>

    <form class="filter-bar" @submit.prevent="onQuery">
      <label v-for="field in filterFields" :key="field" class="filter-item">
        <span>{{ field }}</span>
        <input v-model="filters[field]" :data-testid="`filter-${field}`" :placeholder="`按${field}检索`" />
      </label>
      <button class="btn" data-testid="query" type="submit">查询</button>
      <button class="btn ghost" data-testid="reset" type="button" @click="resetFilters">重置条件</button>
    </form>

    <div class="table-scroll"><table class="data-table">
      <thead>
        <tr>
          <th v-for="column in meta.fields" :key="column">{{ column }}</th>
          <th>当前状态</th>
          <th>可执行动作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="String(row.id)" :data-testid="`row-${row.id}`" :data-status="String(row.status)">
          <td v-for="column in meta.fields" :key="column">{{ row[column] ?? '—' }}</td>
          <td>{{ row.status }}</td>
          <td class="row-actions">
            <template v-if="meta.key === 'audit' && auditLinks[Number(row.id)]">
              <span
                class="tag"
                :class="auditLinks[Number(row.id)].actionable ? 'tag-actionable' : 'tag-readonly'"
                :data-testid="`audit-tag-${row.id}`"
              >{{ auditLinks[Number(row.id)].actionable ? '可受理' : '仅供核验' }}</span>
              <span
                v-if="!auditLinks[Number(row.id)].actionable && auditLinks[Number(row.id)].currentNo"
                class="tag-note"
                :data-testid="`audit-current-${row.id}`"
              >在办单 {{ auditLinks[Number(row.id)].currentNo }}</span>
              <RouterLink
                class="link"
                :data-testid="`audit-monthly-${row.id}`"
                :to="{ path: '/monthly', query: { 登记编号: auditLinks[Number(row.id)].regNo } }"
              >关联月报</RouterLink>
            </template>
            <button
              v-for="action in meta.actions"
              :key="action"
              class="link"
              type="button"
              :data-testid="`action-${row.id}-${action}`"
              @click="runActionWithSideEffect(action, row)"
            >
              {{ action }}
            </button>
            <button
              v-if="meta.key === 'monthly'"
              class="link"
              type="button"
              :data-testid="`trail-toggle-${row.id}`"
              @click="toggleTrail(row)"
            >
              {{ trailForId === Number(row.id) ? '收起审核' : '审核记录' }}
            </button>
          </td>
        </tr>
        <tr v-if="!rows.length">
          <td :colspan="meta.fields.length + 2" class="empty-state">
            暂无{{ meta.name }}数据，可先登记{{ meta.entity }}
          </td>
        </tr>
      </tbody>
    </table></div>

    <div class="pagination" data-testid="pagination">
      <button class="btn" data-testid="page-prev" type="button" :disabled="page <= 1" @click="goPage(page - 1)">
        上一页
      </button>
      <span data-testid="page-info">第 {{ page }} / {{ totalPages }} 页</span>
      <button class="btn" data-testid="page-next" type="button" :disabled="page >= totalPages" @click="goPage(page + 1)">
        下一页
      </button>
    </div>

    <!-- 月报审核记录面板：用原登记号查原驳回与本次补正 -->
    <div v-if="meta.key === 'monthly' && trailForId !== null" class="trail-panel" data-testid="audit-trail">
      <h4>审核记录 · 报告 {{ trailRegNo || '（无登记编号）' }}</h4>
      <p class="trail-summary">
        <span data-testid="trail-status">台账状态：{{ trailStatus }}</span>
        <span v-if="trailConclusion" data-testid="trail-conclusion">最近审核结论：{{ trailConclusion }}</span>
        <span v-if="trailRejectReason" data-testid="trail-reject-reason">原驳回理由：{{ trailRejectReason }}</span>
      </p>
      <table class="data-table compact">
        <thead>
          <tr>
            <th>审核编号</th>
            <th>审核结论</th>
            <th>审核日期</th>
            <th>当前状态</th>
            <th>补正来源</th>
            <th>标记</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in trailRows" :key="item.id" :data-testid="`trail-${item.id}`">
            <td>{{ item.code }}</td>
            <td>{{ item.conclusion }}</td>
            <td>{{ item.date }}</td>
            <td>{{ item.status }}</td>
            <td>{{ item.source || '—' }}</td>
            <td>{{ item.role }}</td>
          </tr>
          <tr v-if="!trailRows.length">
            <td colspan="6" class="empty-state">该报告暂无审核记录</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="showCreate" class="modal-backdrop" data-testid="create-modal">
      <form class="modal" @submit.prevent="submitCreate">
        <h3>登记{{ meta.entity }}</h3>
        <label v-for="field in meta.fields" :key="field" class="create-field">
          <span>{{ field }}</span>
          <input v-model="createValues[field]" :data-testid="`create-${field}`" :required="meta.fields.slice(0, 3).includes(field)" />
        </label>
        <div class="page-actions">
          <button class="btn" type="button" @click="showCreate = false">取消</button>
          <button class="btn primary" data-testid="submit-create" type="submit" :disabled="creating">
            {{ creating ? '提交中…' : '确认登记' }}
          </button>
        </div>
      </form>
    </div>

    <footer class="page-foot">
      <span>共 {{ total }} 条{{ meta.name }}记录</span>
      <span v-if="sideEffectNote" class="side-effect-note">{{ sideEffectNote }}</span>
      <span v-if="errorMessage" class="error-text">{{ errorMessage }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'

import {
  createEntry,
  downloadEntries,
  listEntries,
  moduleMeta,
  runAction as applyAction,
} from '@/api/local-service'
import type { EntryRow } from '@/data/types'
import { allRows } from '@/data/local-store'

const props = defineProps<{ moduleKey: string }>()
const meta = moduleMeta(props.moduleKey)
const route = useRoute()

// 大台账分页：每页只渲染固定条数，避免一次性渲染全部记录拖出长任务
const PAGE_SIZE = 50

const rows = ref<EntryRow[]>([])
const total = ref(0)
const page = ref(1)
const statusCounts = ref<Record<string, number>>({})
const errorMessage = ref('')
const sideEffectNote = ref('')
const filters = ref<Record<string, string>>({})
// 各模块都可按登记编号检索，月报台账按被驳回的报告编号定位补正
const filterFields = meta.fields.includes('登记编号')
  ? [...meta.fields.slice(0, 3), '登记编号']
  : meta.fields.slice(0, 3)
const showCreate = ref(false)
const creating = ref(false)
const createValues = ref<Record<string, string>>({})
const showCrossPanel = ref(false)

// 数据审核：关联月报与补正状态（打开审核列表时按需加载补正脚本后填充）
type AuditLink = { regNo: string; actionable: boolean; currentNo: string }
const auditLinks = ref<Record<number, AuditLink>>({})

// 监测月报：审核记录面板（原驳回 + 本次补正）
type TrailRow = { id: number; code: string; conclusion: string; date: string; status: string; source: string; role: string }
const trailForId = ref<number | null>(null)
const trailRegNo = ref('')
const trailStatus = ref('')
const trailConclusion = ref('')
const trailRejectReason = ref('')
const trailRows = ref<TrailRow[]>([])

// 跨模块关联
const hasCrossModules = computed(() => {
  return ['station', 'patrol', 'flow', 'transfer', 'handover'].includes(props.moduleKey)
})

const crossModules = ref<Array<{ moduleKey: string; label: string; columns: string[]; rows: EntryRow[] }>>([])

async function buildCrossPanelData() {
  crossModules.value = []
  const data = allRows()

  if (props.moduleKey === 'station') {
    // 选取第一条已确认站点
    const confirmedStation = rows.value.find((r) => r.status === '已确认')
    if (confirmedStation) {
      const stationDomain = await import('@/domain/station')
      const code = String(confirmedStation['站点编号'] || '')
      crossModules.value = [
        {
          moduleKey: 'water',
          label: '关联水质记录',
          columns: ['采样点位', '溶解氧值', '浊度读数', 'status'],
          rows: stationDomain.getWaterRecordsForStation(code),
        },
        {
          moduleKey: 'air',
          label: '关联气体分析',
          columns: ['监测点位', '二氧化硫', '氮氧化物', 'status'],
          rows: stationDomain.getAirRecordsForStation(code),
        },
        {
          moduleKey: 'noise',
          label: '关联噪声监测',
          columns: ['监测点位', '分贝读数', '监测时段', 'status'],
          rows: stationDomain.getNoiseRecordsForStation(code),
        },
        {
          moduleKey: 'patrol',
          label: '关联巡查路径',
          columns: ['起点编号', '终点编号', '路径长度', 'status'],
          rows: stationDomain.getPatrolPathsForStation(code),
        },
        {
          moduleKey: 'device',
          label: '关联监测设备',
          columns: ['设备编号', '校准日期', '下次维护', 'status'],
          rows: stationDomain.getDevicesForStation(code),
        },
      ]
      const alertSummary = stationDomain.getAlertSummaryForStation(code)
      if (alertSummary.total > 0) {
        crossModules.value.push({
          moduleKey: 'alert',
          label: `超标报警汇总 (共${alertSummary.total}条)`,
          columns: [],
          rows: [],
        })
      }
    }
  } else if (props.moduleKey === 'patrol') {
    const confirmedPatrol = rows.value.find((r) => r.status === '已确认')
    if (confirmedPatrol) {
      const start = String(confirmedPatrol['起点编号'] || '')
      const end = String(confirmedPatrol['终点编号'] || '')
      crossModules.value = [
        {
          moduleKey: 'water',
          label: '路径覆盖水质记录',
          columns: ['采样点位', '溶解氧值', '浊度读数', 'status'],
          rows: (data['water'] || []).filter((r) => {
            const pt = String(r['采样点位'] || '')
            return pt.includes(start) || pt.includes(end)
          }),
        },
      ]
    }
  } else if (props.moduleKey === 'flow') {
    const confirmedFlow = rows.value.find((r) => r.status === '已确认')
    if (confirmedFlow) {
      const { sectionMonitoringSnapshot } = await import('@/domain/flow')
      const section = String(confirmedFlow['断面编号'] || '')
      sectionMonitoringSnapshot(section)
      crossModules.value = [
        {
          moduleKey: 'summary',
          label: `断面 ${section} 综合监测`,
          columns: [],
          rows: [],
        },
      ]
    }
  } else if (props.moduleKey === 'transfer') {
    const confirmedTransfer = rows.value.find((r) => r.status === '已确认')
    if (confirmedTransfer) {
      const { buildSampleTrace } = await import('@/domain/transfer')
      const sampleCode = String(confirmedTransfer['样品编号'] || '')
      const trace = buildSampleTrace(sampleCode)
      crossModules.value = [
        {
          moduleKey: 'trace',
          label: `样品 ${sampleCode} 追溯链路 (${trace.totalTransferSteps}步流转)`,
          columns: [],
          rows: [],
        },
      ]
    }
  } else if (props.moduleKey === 'handover') {
    const handover = rows.value[rows.value.length - 1]
    if (handover) {
      const { handoverSummaryForPerson } = await import('@/domain/handover')
      const person = String(handover['交班人员'] || '')
      const summary = handoverSummaryForPerson(person)
      crossModules.value = [
        {
          moduleKey: 'summary',
          label: `交班汇总：待处理 ${summary.totalPendingItems} 项`,
          columns: [],
          rows: [],
        },
      ]
    }
  }
}

const stats = computed(() => [
  { label: meta.metrics[0], value: total.value },
  { label: meta.metrics[1], value: statusCounts.value[meta.statuses[1]] ?? 0 },
  {
    label: meta.metrics[2],
    value:
      statusCounts.value[meta.statuses.includes('已确认') ? '已确认' : meta.statuses[meta.statuses.length - 1]] ?? 0,
  },
])
const statusSummary = computed(() =>
  meta.statuses.map((status) => ({
    status,
    count: statusCounts.value[status] ?? 0,
  })),
)
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)))

function resetFilters() {
  filters.value = {}
  page.value = 1
  void reload()
}

function onQuery() {
  page.value = 1
  void reload()
}

function goPage(target: number) {
  const clamped = Math.min(Math.max(1, target), totalPages.value)
  if (clamped === page.value) return
  page.value = clamped
  void reload()
}

async function exportRows() {
  errorMessage.value = ''
  try {
    await downloadEntries(meta.key, filters.value)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

function openCreate() {
  createValues.value = Object.fromEntries(meta.fields.map((field) => [field, '']))
  errorMessage.value = ''
  showCreate.value = true
}

async function submitCreate() {
  creating.value = true
  errorMessage.value = ''
  try {
    const result = await createEntry(meta.key, createValues.value)
    if (!result.ok) throw new Error(result.message)
    showCreate.value = false
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '登记失败'
  } finally {
    creating.value = false
  }
}

async function runActionWithSideEffect(action: string, row: EntryRow) {
  errorMessage.value = ''
  sideEffectNote.value = ''
  try {
    const result = await applyAction(meta.key, Number(row.id), action)
    if (!result.ok) throw new Error(result.message)

    // 服务层联动说明（如审核结论回写月报台账）
    const notes: string[] = []
    if (result.note) notes.push(result.note)

    // 其余跨模块副作用（领域脚本按需加载）
    const extra = await applyCrossModuleSideEffect(action, row)
    if (extra) notes.push(extra)
    if (notes.length > 0) sideEffectNote.value = notes.join('；')

    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '操作失败'
  }
}

async function applyCrossModuleSideEffect(action: string, row: EntryRow): Promise<string> {
  const notes: string[] = []

  // 水质记录提交确认 → 触发超标报警检查
  if (props.moduleKey === 'water' && action === '提交确认') {
    const { submitWaterWithAlertCheck } = await import('@/domain/water')
    const { alert } = submitWaterWithAlertCheck(row)
    if (alert) notes.push(`自动生成超标报警 #${alert.id}`)
  }

  // 噪声监测提交确认 → 触发噪声报警
  if (props.moduleKey === 'noise' && action === '提交确认') {
    const { checkNoiseAndAlert } = await import('@/domain/noise')
    const alert = checkNoiseAndAlert(row)
    if (alert) notes.push(`噪声超标，已生成报警 #${alert.id}`)
  }

  // 气体分析提交确认 → 触发空气质控报警
  if (props.moduleKey === 'air' && action === '提交确认') {
    const { checkAirAndAlert } = await import('@/domain/air')
    const alert = checkAirAndAlert(row)
    if (alert) notes.push(`气体超标，已生成报警 #${alert.id}`)
  }

  // 标样核查完成 → 核查结果异常报警 + 设备状态更新
  if (props.moduleKey === 'calibration' && action === '完成核查') {
    const { checkCalibrationAndAlert, updateDeviceOnCalibration } = await import('@/domain/calibration')
    const alert = checkCalibrationAndAlert(row)
    if (alert) notes.push(`核查异常，已生成报警 #${alert.id}`)
    const { message } = updateDeviceOnCalibration(row)
    notes.push(message)
  }

  // 分析报告生成 → 触发审核
  if (props.moduleKey === 'lab' && action === '生成报告') {
    const { createAuditForLabReport } = await import('@/domain/lab')
    const audit = createAuditForLabReport(row)
    if (audit) notes.push(`已生成审核任务 #${audit.id}`)
  }

  // 超标报警确认 → 生成班次交班
  if (props.moduleKey === 'alert' && action === '发出报警') {
    const { createHandoverOnAlertConfirm } = await import('@/domain/alert')
    const todo = createHandoverOnAlertConfirm(row)
    if (todo) notes.push(`已生成交班待办 #${todo.id}`)
  }

  // 样品流转确认 → 生成标样核查建议
  if (props.moduleKey === 'transfer' && action === '提交确认') {
    const { suggestCalibrationForSample } = await import('@/domain/transfer')
    const sampleCode = String(row['样品编号'] || '')
    const cal = suggestCalibrationForSample(sampleCode)
    if (cal) notes.push(`建议标样核查 #${cal.id}`)
  }

  // 设备确认 → 检测过期生成交班
  if (props.moduleKey === 'device' && action === '提交确认') {
    const { createHandoverTodoForOverdueDevice } = await import('@/domain/device')
    createHandoverTodoForOverdueDevice(row)
    const overdue = new Date(String(row['下次维护'] || '')).getTime() < Date.now()
    if (overdue) notes.push(`设备已过期，自动生成交班待办`)
  }

  // 班次交班确认 → 生成巡检提醒
  if (props.moduleKey === 'handover' && action === '确认交班') {
    const { generateHandoverPatrolReminder } = await import('@/domain/handover')
    const { message } = generateHandoverPatrolReminder(row)
    notes.push(message)
  }

  return notes.join('；')
}

// 数据审核：按需加载补正脚本，标注每张关联单的可受理状态
async function refreshAuditExtras() {
  if (props.moduleKey !== 'audit') return
  const correction = await import('@/domain/correction')
  const map: Record<number, AuditLink> = {}
  for (const row of rows.value) {
    const regNo = correction.linkedReportRegNo(row)
    if (!regNo) continue
    const actionable = correction.getActionableAuditForReport(regNo)
    map[Number(row.id)] = {
      regNo,
      actionable: actionable ? Number(actionable.id) === Number(row.id) : false,
      currentNo: actionable ? String(actionable['审核编号'] ?? '') : '',
    }
  }
  auditLinks.value = map
}

// 监测月报：按需加载补正脚本，展开某条报告的审核记录
async function buildTrail(row: EntryRow) {
  const correction = await import('@/domain/correction')
  const regNo = String(row['登记编号'] ?? '').trim()
  const summary = correction.getReportReviewSummary(regNo)
  trailRegNo.value = regNo
  trailStatus.value = String(row.status)
  trailConclusion.value = String(row['审核结论'] ?? '')
  trailRejectReason.value = String(row['驳回理由'] ?? '')
  trailRows.value = summary.trail.map((entry) => ({
    id: Number(entry.audit.id),
    code: String(entry.audit['审核编号'] ?? ''),
    conclusion: String(entry.audit['审核结论'] ?? ''),
    date: String(entry.audit['审核日期'] ?? ''),
    status: String(entry.audit.status),
    source: String(entry.audit['补正来源'] ?? entry.audit['核验说明'] ?? ''),
    role: entry.role,
  }))
}

async function toggleTrail(row: EntryRow) {
  if (trailForId.value === Number(row.id)) {
    trailForId.value = null
    return
  }
  trailForId.value = Number(row.id)
  await buildTrail(row)
}

let requestNumber = 0
async function reload() {
  const current = ++requestNumber
  errorMessage.value = ''
  try {
    const payload = listEntries(meta.key, filters.value, page.value, PAGE_SIZE)
    if (current !== requestNumber) return
    rows.value = payload.items
    total.value = payload.total
    statusCounts.value = payload.statusCounts ?? {}
    if (meta.key === 'audit') await refreshAuditExtras()
    if (meta.key === 'monthly' && trailForId.value !== null) {
      const trailRow = payload.items.find((row) => Number(row.id) === trailForId.value)
      if (trailRow) await buildTrail(trailRow)
    }
    if (showCrossPanel.value) await buildCrossPanelData()
  } catch (error) {
    if (current === requestNumber) errorMessage.value = error instanceof Error ? error.message : '业务列表读取失败'
  }
}

// 支持从审核结果等页面带条件进入（如 /monthly?登记编号=MONT-0001）
function applyRouteQuery() {
  for (const field of filterFields) {
    const value = route.query[field]
    if (typeof value === 'string' && value.trim() !== '') {
      filters.value[field] = value
    }
  }
}

watch(
  () => route.query,
  () => {
    applyRouteQuery()
    page.value = 1
    void reload()
  },
)

watch(showCrossPanel, (val) => {
  if (val) void buildCrossPanelData()
})

onMounted(() => {
  applyRouteQuery()
  void reload()
})
</script>
