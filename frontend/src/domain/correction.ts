import { listRows, saveRows } from '@/data/local-store'
import type { EntryRow } from '@/data/types'

/**
 * 补正流程核心：数据审核 ↔ 监测月报 的关联、驳回回写与唯一可受理审核单。
 *
 * 约定：
 * - 审核单通过「关联登记编号」字段或附注里的 `[报告:登记编号]` 标记关联月报；
 *   老数据只有「关联监测月报 2026-11 流域-0001」这类附注，按统计月份+流域名称
 *   或附注中直接出现的报告登记编号兼容解析。
 * - 同一报告登记号任意时刻最多一张「可受理」审核单（草稿/待确认）；
 *   已确认/已撤回的审核单为终审单，仅供核验，结论留痕可回查。
 */

const REJECT_RE = /不通过|驳回/
const PASS_RE = /通过/
const FINAL_STATUSES = ['已确认', '已撤回']

export function isRejectConclusion(conclusion: string): boolean {
  return REJECT_RE.test(conclusion)
}

export function isPassConclusion(conclusion: string): boolean {
  return !isRejectConclusion(conclusion) && PASS_RE.test(conclusion)
}

export function isDefinitiveConclusion(conclusion: string): boolean {
  return isRejectConclusion(conclusion) || isPassConclusion(conclusion)
}

export function isFinalizedAudit(auditRow: EntryRow): boolean {
  return FINAL_STATUSES.includes(String(auditRow.status))
}

/** 可受理 = 尚未终审（草稿/待确认），审核员只能在可受理单上接受提交 */
export function isActionableAudit(auditRow: EntryRow): boolean {
  return !isFinalizedAudit(auditRow)
}

// ---- 月报索引：按行数组引用缓存，数据落盘更换引用后自动重建 ----

let monthlyCache: { rows: EntryRow[]; byRegNo: Map<string, EntryRow> } | null = null

function monthlyIndex(): { rows: EntryRow[]; byRegNo: Map<string, EntryRow> } {
  const rows = listRows('monthly')
  if (!monthlyCache || monthlyCache.rows !== rows) {
    const byRegNo = new Map<string, EntryRow>()
    for (const row of rows) {
      const regNo = String(row['登记编号'] ?? '').trim()
      if (regNo && !byRegNo.has(regNo)) byRegNo.set(regNo, row)
    }
    monthlyCache = { rows, byRegNo }
  }
  return monthlyCache
}

function parseReportToken(note: string): string {
  const matched = note.match(/\[报告[:：]\s*([^\]\s]+)\s*\]/)
  return matched ? matched[1].trim() : ''
}

/** 解析审核单关联的月报登记编号；解析不到返回空串（未关联） */
export function linkedReportRegNo(auditRow: EntryRow): string {
  const direct = String(auditRow['关联登记编号'] ?? '').trim()
  if (direct) return direct
  const note = String(auditRow['附注'] ?? '')
  if (!note) return ''
  const token = parseReportToken(note)
  if (token) return token
  const { rows } = monthlyIndex()
  // 兼容：附注里直接写了报告登记编号
  for (const row of rows) {
    const regNo = String(row['登记编号'] ?? '').trim()
    if (regNo && note.includes(regNo)) return regNo
  }
  // 兼容旧格式：「关联监测月报 2026-11 流域-0001」（统计月份 + 流域名称）
  for (const row of rows) {
    const month = String(row['统计月份'] ?? '').trim()
    const basin = String(row['流域名称'] ?? '').trim()
    if (month && basin && note.includes(month) && note.includes(basin)) {
      return String(row['登记编号'] ?? '').trim()
    }
  }
  return ''
}

/** 精确定位审核单关联的那一条月报；找不到返回 null，绝不波及其他流域 */
export function findMonthlyRowForAudit(auditRow: EntryRow): EntryRow | null {
  const regNo = linkedReportRegNo(auditRow)
  if (!regNo) return null
  const { rows, byRegNo } = monthlyIndex()
  const exact = byRegNo.get(regNo)
  if (exact) return exact
  // 登记编号对不上时的兼容：按附注里的统计月份+流域名称定位
  const note = String(auditRow['附注'] ?? '')
  if (!note) return null
  for (const row of rows) {
    const month = String(row['统计月份'] ?? '').trim()
    const basin = String(row['流域名称'] ?? '').trim()
    if (month && basin && note.includes(month) && note.includes(basin)) return row
  }
  return null
}

/** 某报告登记号关联的全部审核单（按登记先后排序），旧驳回与新补正都能回查 */
export function getAuditTrailForReport(regNo: string): EntryRow[] {
  const key = regNo.trim()
  if (!key) return []
  return listRows('audit')
    .filter((audit) => linkedReportRegNo(audit) === key)
    .sort((a, b) => Number(a.id) - Number(b.id))
}

/** 当前唯一可受理的审核单；有多张历史遗留时取最新一张 */
export function getActionableAuditForReport(regNo: string): EntryRow | null {
  const trail = getAuditTrailForReport(regNo)
  const actionable = trail.filter(isActionableAudit)
  return actionable.length > 0 ? actionable[actionable.length - 1] : null
}

/**
 * 月报送审：确保只有一张可受理审核单。
 * 检查与建单在同一个同步函数内完成，并发/重复提交只会并入在办单。
 */
export function ensureCorrectionAudit(monthlyRow: EntryRow): { audit: EntryRow | null; created: boolean } {
  if (String(monthlyRow.status) !== '已确认') return { audit: null, created: false }
  const regNo = String(monthlyRow['登记编号'] ?? '').trim()
  if (regNo) {
    const existing = getActionableAuditForReport(regNo)
    if (existing) return { audit: existing, created: false }
  } else {
    // 无登记编号的老数据：按 统计月份+流域名称 去重
    const month = String(monthlyRow['统计月份'] ?? '')
    const basin = String(monthlyRow['流域名称'] ?? '')
    const duplicated = listRows('audit').find((audit) => {
      if (!isActionableAudit(audit)) return false
      const note = String(audit['附注'] ?? '')
      return Boolean(month && basin && note.includes(month) && note.includes(basin))
    })
    if (duplicated) return { audit: duplicated, created: false }
  }
  const auditRows = listRows('audit')
  const id = Math.max(0, ...auditRows.map((row) => Number(row.id) || 0)) + 1
  const code = `AUDIT-${String(id).padStart(4, '0')}`
  const priorRejects = regNo
    ? getAuditTrailForReport(regNo).filter(
        (audit) => isFinalizedAudit(audit) && isRejectConclusion(String(audit['审核结论'] ?? '')),
      )
    : []
  const lastReject = priorRejects[priorRejects.length - 1]
  const audit: EntryRow = {
    id,
    status: '草稿',
    pending: true,
    abnormal: false,
    审核编号: code,
    审核结论: '待审核',
    审核日期: new Date().toISOString().slice(0, 10),
    登记编号: code,
    负责人: String(monthlyRow['负责人'] || '审核组'),
    生效版本: `v1.${id}`,
    附注: `关联监测月报 ${monthlyRow['统计月份']} ${monthlyRow['流域名称']}${regNo ? ` [报告:${regNo}]` : ''}`,
    来源模块: 'monthly',
    关联登记编号: regNo,
    补正来源: lastReject ? `驳回单 ${lastReject['审核编号']} 后补正重新送审` : '首次送审',
  }
  if (lastReject) {
    audit['原驳回审核编号'] = String(lastReject['审核编号'])
  }
  saveRows('audit', [...auditRows, audit])
  return { audit, created: true }
}

/**
 * 审核结论回写月报台账：不通过 → 月报撤回待补正并记录驳回理由；
 * 通过 → 月报恢复已确认。只改关联的那一条，其他流域不受影响。
 */
export function writeBackAuditConclusion(auditRow: EntryRow): {
  revertedModules: string[]
  revertCount: number
  monthly: EntryRow | null
} {
  const conclusion = String(auditRow['审核结论'] ?? '')
  if (!isDefinitiveConclusion(conclusion)) {
    return { revertedModules: [], revertCount: 0, monthly: null }
  }
  const monthly = findMonthlyRowForAudit(auditRow)
  if (!monthly) {
    return { revertedModules: [], revertCount: 0, monthly: null }
  }
  const rows = listRows('monthly')
  const index = rows.findIndex((row) => Number(row.id) === Number(monthly.id))
  if (index < 0) return { revertedModules: [], revertCount: 0, monthly: null }
  const rejected = isRejectConclusion(conclusion)
  const updated: EntryRow = {
    ...rows[index],
    status: rejected ? '已撤回' : '已确认',
    pending: rejected,
    abnormal: rejected,
    审核结论: conclusion,
    最近审核编号: String(auditRow['审核编号'] ?? ''),
    最近审核日期: String(auditRow['审核日期'] ?? ''),
  }
  if (rejected) {
    updated['驳回理由'] = conclusion
    updated['驳回审核编号'] = String(auditRow['审核编号'] ?? '')
    updated['驳回日期'] = String(auditRow['审核日期'] ?? '')
  }
  const next = [...rows]
  next[index] = updated
  saveRows('monthly', next)
  return {
    revertedModules: rejected ? ['monthly'] : [],
    revertCount: rejected ? 1 : 0,
    monthly: updated,
  }
}

/** 终审生效后，同报告其余未终审审核单作废（保留可回查），只留一张有效单 */
function supersedeSiblingAudits(regNo: string, keepId: number, keepCode: string): number {
  const rows = listRows('audit')
  let changed = 0
  const next = rows.map((audit) => {
    if (Number(audit.id) === keepId || !isActionableAudit(audit)) return audit
    if (linkedReportRegNo(audit) !== regNo) return audit
    changed += 1
    return {
      ...audit,
      status: '已撤回',
      pending: false,
      核验说明: `已被 ${keepCode} 取代，仅供核验`,
    }
  })
  if (changed > 0) saveRows('audit', next)
  return changed
}

/**
 * 审核动作守卫：
 * - 提交审核：已终审的关联单仅供核验，不能重复接受提交；
 *   同报告存在更新可受理单时，只能在最新有效单上接受提交。
 * - 重新打开：仅终审后的关联单可用，且同报告没有在办审核单（接续原单补正）。
 * - 提交确认：不能绕过「重新打开」把终审关联单退回在办。
 */
export function guardAuditAction(auditRow: EntryRow, action: string): { ok: boolean; message: string } {
  const regNo = linkedReportRegNo(auditRow)
  if (action === '提交审核') {
    if (!regNo) return { ok: true, message: '' }
    const actionable = getActionableAuditForReport(regNo)
    if (isFinalizedAudit(auditRow)) {
      const hint = actionable
        ? `当前可受理审核单：${actionable['审核编号']}`
        : '暂无在办审核单，可重新打开本单接续办理，或从月报台账重新送审'
      return {
        ok: false,
        message: `审核单 ${auditRow['审核编号']} 已终审（${auditRow['审核结论']}），仅供核验；${hint}`,
      }
    }
    if (actionable && Number(actionable.id) !== Number(auditRow.id)) {
      return {
        ok: false,
        message: `审核员只能在有效单 ${actionable['审核编号']} 上接受提交，本单仅供核验`,
      }
    }
    return { ok: true, message: '' }
  }
  if (action === '重新打开') {
    if (!regNo) return { ok: false, message: `审核单 ${auditRow['审核编号']} 未关联监测月报，不能重新打开` }
    if (!isFinalizedAudit(auditRow)) {
      return { ok: false, message: `审核单 ${auditRow['审核编号']} 仍在办理中，无需重新打开` }
    }
    const actionable = getActionableAuditForReport(regNo)
    if (actionable) {
      return {
        ok: false,
        message: `已存在可受理审核单 ${actionable['审核编号']}，本单仅供核验，补正结果须通过当次送审号码办理`,
      }
    }
    return { ok: true, message: '' }
  }
  if (action === '提交确认' && regNo && isFinalizedAudit(auditRow)) {
    return { ok: false, message: '已终审的关联审核单请使用「重新打开」接续办理补正' }
  }
  return { ok: true, message: '' }
}

/** 审核动作落盘后的联动：结论留痕、回写月报台账、作废重复在办单 */
export function afterAuditAction(auditRow: EntryRow, action: string): string {
  const notes: string[] = []
  if (action === '提交审核') {
    let current = auditRow
    const rows = listRows('audit')
    const index = rows.findIndex((row) => Number(row.id) === Number(auditRow.id))
    if (index >= 0) {
      const stored = rows[index]
      const patched: EntryRow = {
        ...stored,
        终审结论: String(stored['审核结论'] ?? ''),
        终审日期: new Date().toISOString().slice(0, 10),
      }
      if (!stored['原审核结论']) {
        patched['原审核结论'] = String(stored['审核结论'] ?? '')
      }
      const next = [...rows]
      next[index] = patched
      saveRows('audit', next)
      current = patched
    }
    const regNo = linkedReportRegNo(current)
    const conclusion = String(current['审核结论'] ?? '')
    if (regNo && isDefinitiveConclusion(conclusion)) {
      const superseded = supersedeSiblingAudits(regNo, Number(current.id), String(current['审核编号'] ?? ''))
      if (superseded > 0) notes.push(`已作废 ${superseded} 张重复在办审核单`)
    }
    const { monthly, revertCount } = writeBackAuditConclusion(current)
    if (monthly) {
      notes.push(`审核结论已回写月报台账：${monthly['登记编号']} → ${monthly.status}`)
      if (revertCount > 0) notes.push('原月报已撤回待补正')
    }
  }
  if (action === '重新打开') {
    const rows = listRows('audit')
    const index = rows.findIndex((row) => Number(row.id) === Number(auditRow.id))
    if (index >= 0) {
      const stored = rows[index]
      const original = String(stored['原审核结论'] ?? stored['审核结论'] ?? '')
      const next = [...rows]
      next[index] = {
        ...stored,
        原审核结论: original,
        补正来源: `重新打开原审核单接续补正（原终审：${original}）`,
      }
      saveRows('audit', next)
      notes.push(`接续原单 ${stored['审核编号']} 办理补正，原终审结论「${original}」已留痕可回查`)
    }
  }
  return notes.join('；')
}

export type AuditTrailEntry = {
  audit: EntryRow
  role: string
  actionable: boolean
}

/** 月报台账视角的审核记录汇总：原驳回、本次补正、当前可受理单一览 */
export function getReportReviewSummary(regNo: string): {
  regNo: string
  monthly: EntryRow | null
  actionable: EntryRow | null
  firstReject: EntryRow | null
  trail: AuditTrailEntry[]
} {
  const key = regNo.trim()
  const monthly = key ? (monthlyIndex().byRegNo.get(key) ?? null) : null
  const trail = getAuditTrailForReport(key)
  const actionable = getActionableAuditForReport(key)
  const firstReject =
    trail.find((audit) => isFinalizedAudit(audit) && isRejectConclusion(String(audit['审核结论'] ?? ''))) ?? null
  const entries: AuditTrailEntry[] = trail.map((audit) => {
    const finalized = isFinalizedAudit(audit)
    const conclusion = String(audit['审核结论'] ?? '')
    let role = '仅供核验'
    if (actionable && Number(actionable.id) === Number(audit.id)) role = '本次补正·可受理'
    else if (firstReject && Number(firstReject.id) === Number(audit.id)) role = '原驳回·仅供核验'
    else if (finalized && isRejectConclusion(conclusion)) role = '驳回记录·仅供核验'
    else if (finalized) role = '已终审·仅供核验'
    return { audit, role, actionable: actionable ? Number(actionable.id) === Number(audit.id) : false }
  })
  return { regNo: key, monthly, actionable, firstReject, trail: entries }
}
