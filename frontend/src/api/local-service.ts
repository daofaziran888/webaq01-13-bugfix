import { MODULE_BY_KEY } from '@/data/modules'
import { allRows, listRows, resetRows, saveRows } from '@/data/local-store'
import type { ActionResult, EntryRow, ModuleMeta, OverviewResult, PageResult } from '@/data/types'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

// 领域模块的通用形状：校验、动作目标，以及可选的动作守卫与落盘后联动。
type DomainModule = {
  validate: (values: Record<string, string>) => string[]
  actionTarget: (action: string) => string | undefined
  actionGuard?: (row: EntryRow, action: string) => { ok: boolean; message: string }
  afterAction?: (row: EntryRow, action: string) => string | void
}

// 领域脚本按需加载：每个模块独立 chunk，用到哪个模块才加载哪个，
// 像数据审核的补正逻辑只会在打开审核列表、办理补正时才拉取。
const DOMAIN_LOADERS: Record<string, () => Promise<DomainModule>> = {
  station: () => import('@/domain/station'),
  water: () => import('@/domain/water'),
  noise: () => import('@/domain/noise'),
  air: () => import('@/domain/air'),
  soil: () => import('@/domain/soil'),
  patrol: () => import('@/domain/patrol'),
  device: () => import('@/domain/device'),
  lab: () => import('@/domain/lab'),
  photo: () => import('@/domain/photo'),
  flow: () => import('@/domain/flow'),
  plankton: () => import('@/domain/plankton'),
  sediment: () => import('@/domain/sediment'),
  alert: () => import('@/domain/alert'),
  transfer: () => import('@/domain/transfer'),
  calibration: () => import('@/domain/calibration'),
  monthly: () => import('@/domain/monthly'),
  handover: () => import('@/domain/handover'),
  audit: () => import('@/domain/audit'),
}

const domainCache = new Map<string, Promise<DomainModule>>()

export function loadDomain(key: string): Promise<DomainModule> {
  moduleMeta(key)
  let cached = domainCache.get(key)
  if (!cached) {
    cached = DOMAIN_LOADERS[key]()
    domainCache.set(key, cached)
  }
  return cached
}

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

// 分页读取：不传 size 时保持旧行为返回全部命中；传了 size 只返回当前页切片，
// 状态分布始终基于全部命中记录，大台账下统计卡片不受影响。
export function listEntries(
  key: string,
  filters: Record<string, string> = {},
  page = 1,
  size?: number,
): PageResult {
  const matched = filterRows(listRows(key), filters)
  const statusCounts: Record<string, number> = {}
  for (const row of matched) {
    const status = String(row.status)
    statusCounts[status] = (statusCounts[status] ?? 0) + 1
  }
  if (size === undefined || size <= 0) {
    return { items: matched, total: matched.length, page: 1, size: matched.length, statusCounts }
  }
  const safePage = Math.max(1, Math.floor(page))
  const start = (safePage - 1) * size
  return {
    items: matched.slice(start, start + size),
    total: matched.length,
    page: safePage,
    size,
    statusCounts,
  }
}

export async function createEntry(key: string, values: Record<string, string>): Promise<ActionResult> {
  const meta = moduleMeta(key)
  const domain = await loadDomain(key)
  const missing = domain.validate(values)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
  }
  const rows = listRows(key)
  const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
  const entry: EntryRow = {
    id,
    ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
  }
  saveRows(key, [...rows, entry])
  return { ok: true, message: `${meta.entity}已登记` }
}

export async function runAction(key: string, id: number, action: string): Promise<ActionResult> {
  const meta = moduleMeta(key)
  const domain = await loadDomain(key)
  const target = domain.actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }
  }
  const hold = meta.hold
  if (hold && action === hold.action) {
    const link = rows[index][hold.match_field]
    if (!link || listRows(hold.source).some(row => row[hold.match_field] === link && row.status === hold.source_status)) {
      return { ok: false, message: hold.message }
    }
  }
  // 模块级守卫（如审核的唯一可受理单规则）在状态变更前校验
  const guard = domain.actionGuard?.(rows[index], action)
  if (guard && !guard.ok) {
    return { ok: false, message: guard.message }
  }
  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...rows[index],
    status: target,
    pending: target !== lastStatus && target !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
  }
  const next = [...rows]
  next[index] = updated
  saveRows(key, next)
  // 落盘后联动（如审核结论回写月报台账），与状态变更同属一次办理
  const note = domain.afterAction?.(updated, action) || ''
  return { ok: true, message: `${meta.entity}已${action}，当前状态「${target}」`, note }
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => row[field] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `\uFEFF${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}
