/**
 * 补正流程关键链路断言：
 * 驳回回写月报台账、唯一可受理审核单、重新打开旧审核、
 * 从月报台账继续送审、兼容已有登记号、其他流域不受影响。
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { listRows, saveRows } from '@/data/local-store'
import { SEED_ROWS } from '@/data/seed'
import type { EntryRow } from '@/data/types'
import { createEntry, listEntries, runAction } from '@/api/local-service'
import {
  ensureCorrectionAudit,
  getActionableAuditForReport,
  getAuditTrailForReport,
  getReportReviewSummary,
  linkedReportRegNo,
} from '@/domain/correction'

function resetAllData() {
  for (const [key, rows] of Object.entries(SEED_ROWS)) {
    saveRows(key, rows.map((row) => ({ ...row })))
  }
}

function makeMonthly(over: Partial<EntryRow>): EntryRow {
  return {
    id: 9001,
    status: '已确认',
    pending: false,
    abnormal: false,
    统计月份: '2026-11',
    流域名称: '流域-0001',
    达标率: '92%',
    登记编号: 'MONT-9001',
    负责人: '经办人甲',
    生效版本: 'v1',
    附注: '',
    ...over,
  } as unknown as EntryRow
}

function monthlyByRegNo(regNo: string): EntryRow {
  const row = listRows('monthly').find((item) => String(item['登记编号']) === regNo)
  if (!row) throw new Error(`月报 ${regNo} 不存在`)
  return row
}

function auditsFor(regNo: string): EntryRow[] {
  return getAuditTrailForReport(regNo)
}

/** 走完整驳回链路：送审 → 审核员登记不通过结论 → 提交审核终审 */
async function seedRejectedReport(): Promise<{ rejectSheet: EntryRow }> {
  saveRows('monthly', [
    ...listRows('monthly'),
    makeMonthly({}),
    makeMonthly({ id: 9002, 流域名称: '流域-0002', 登记编号: 'MONT-9002' }),
  ])
  // 经办人送审，自动生成在办审核单
  const submit = await runAction('monthly', 9001, '提交月报')
  expect(submit.ok).toBe(true)
  // 审核员登记不通过结论并终审
  const created = await createEntry('audit', {
    审核编号: 'AUDIT-R1',
    审核结论: '不通过-溶解氧数据缺失',
    审核日期: '2026-12-01',
    登记编号: 'AUDIT-R1',
    负责人: '审核员',
    生效版本: 'v1',
    附注: '关联监测月报 2026-11 流域-0001 [报告:MONT-9001]',
  })
  expect(created.ok).toBe(true)
  const rejectSheet = listRows('audit').find((row) => row['审核编号'] === 'AUDIT-R1')
  if (!rejectSheet) throw new Error('驳回单登记失败')
  const confirmed = await runAction('audit', Number(rejectSheet.id), '提交审核')
  expect(confirmed.ok).toBe(true)
  return { rejectSheet }
}

beforeEach(() => resetAllData())

describe('驳回后的状态变更与回写', () => {
  it('审核不通过 → 原月报撤回待补正，结论回写台账，其他流域不受影响', async () => {
    await seedRejectedReport()

    const rejected = monthlyByRegNo('MONT-9001')
    expect(rejected.status).toBe('已撤回')
    expect(rejected.pending).toBe(true)
    expect(rejected.abnormal).toBe(true)
    expect(rejected['审核结论']).toBe('不通过-溶解氧数据缺失')
    expect(rejected['驳回理由']).toBe('不通过-溶解氧数据缺失')
    expect(rejected['驳回审核编号']).toBe('AUDIT-R1')

    // 其他流域的月报原样保留
    const other = monthlyByRegNo('MONT-9002')
    expect(other.status).toBe('已确认')
    expect(other['审核结论']).toBeUndefined()
    expect(other['驳回理由']).toBeUndefined()
  })

  it('终审生效后同报告的在办重复单被作废，只留一张有效单', async () => {
    await seedRejectedReport()
    const trail = auditsFor('MONT-9001')
    // 送审自动单 + 驳回单共两张，自动单已被取代
    expect(trail.length).toBe(2)
    const autoSheet = trail.find((row) => row['审核编号'] !== 'AUDIT-R1')
    expect(autoSheet?.status).toBe('已撤回')
    expect(String(autoSheet?.['核验说明'] ?? '')).toContain('仅供核验')
    // 当前没有可受理单（等待补正）
    expect(getActionableAuditForReport('MONT-9001')).toBeNull()
  })

  it('已终审的驳回单不能再次接受提交', async () => {
    const { rejectSheet } = await seedRejectedReport()
    const again = await runAction('audit', Number(rejectSheet.id), '提交审核')
    expect(again.ok).toBe(false)
    expect(again.message).toContain('仅供核验')
    // 也不能借「提交确认」绕过重新打开
    const backdoor = await runAction('audit', Number(rejectSheet.id), '提交确认')
    expect(backdoor.ok).toBe(false)
    expect(backdoor.message).toContain('重新打开')
  })
})

describe('重复提交与并发送审', () => {
  it('并发提交月报只留一张可受理审核单', async () => {
    saveRows('monthly', [...listRows('monthly'), makeMonthly({})])
    const before = listRows('audit').length
    const [first, second] = await Promise.all([
      runAction('monthly', 9001, '提交月报'),
      runAction('monthly', 9001, '提交月报'),
    ])
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    const created = listRows('audit').length - before
    expect(created).toBe(1)
    const actionable = getActionableAuditForReport('MONT-9001')
    expect(actionable).not.toBeNull()
    expect(auditsFor('MONT-9001').filter((row) => row.status !== '已确认' && row.status !== '已撤回').length).toBe(1)
  })

  it('驳回后再次送审只新增一张补正单，重复点击并入在办单', async () => {
    await seedRejectedReport()
    const before = listRows('audit').length

    const resubmit = await runAction('monthly', 9001, '提交月报')
    expect(resubmit.ok).toBe(true)
    expect(listRows('audit').length - before).toBe(1)
    expect(resubmit.note).toContain('已生成审核任务')

    // 直接再点提交月报，不再多出审核待办
    const again = await runAction('monthly', 9001, '提交月报')
    expect(again.ok).toBe(true)
    expect(listRows('audit').length - before).toBe(1)
    expect(again.note).toContain('未重复建单')

    const actionable = getActionableAuditForReport('MONT-9001')
    expect(actionable).not.toBeNull()
    expect(String(actionable?.['补正来源'] ?? '')).toContain('AUDIT-R1')
  })
})

describe('重新打开旧审核', () => {
  it('没有在办单时可接续原单办理，原驳回理由留痕', async () => {
    const { rejectSheet } = await seedRejectedReport()
    const reopened = await runAction('audit', Number(rejectSheet.id), '重新打开')
    expect(reopened.ok).toBe(true)
    expect(reopened.note).toContain('接续原单')

    const sheet = listRows('audit').find((row) => row['审核编号'] === 'AUDIT-R1')
    expect(sheet?.status).toBe('待确认')
    expect(String(sheet?.['原审核结论'] ?? '')).toBe('不通过-溶解氧数据缺失')
    expect(String(sheet?.['补正来源'] ?? '')).toContain('重新打开')

    // 接续原单后，月报台账继续送审并入原单，不再新建审核单
    const before = listRows('audit').length
    const resubmit = await runAction('monthly', 9001, '提交月报')
    expect(resubmit.ok).toBe(true)
    expect(resubmit.note).toContain('未重复建单')
    expect(listRows('audit').length).toBe(before)
    const actionable = getActionableAuditForReport('MONT-9001')
    expect(actionable?.['审核编号']).toBe('AUDIT-R1')
  })

  it('已有在办补正单时旧单只供核验，补正走当次送审号码', async () => {
    const { rejectSheet } = await seedRejectedReport()
    // 经办人先从月报台账重新送审，产生新的在办单
    const resubmit = await runAction('monthly', 9001, '提交月报')
    expect(resubmit.ok).toBe(true)
    const actionable = getActionableAuditForReport('MONT-9001')
    expect(actionable).not.toBeNull()

    // 此时重新打开旧审核应被拦下，并指向当次送审号码
    const reopened = await runAction('audit', Number(rejectSheet.id), '重新打开')
    expect(reopened.ok).toBe(false)
    expect(reopened.message).toContain(String(actionable?.['审核编号']))
    expect(reopened.message).toContain('仅供核验')

    // 旧单保持已确认终审态，实际可办的仍是当次送审单
    const old = listRows('audit').find((row) => row['审核编号'] === 'AUDIT-R1')
    expect(old?.status).toBe('已确认')
    expect(getActionableAuditForReport('MONT-9001')?.['审核编号']).toBe(actionable?.['审核编号'])
  })
})

describe('从月报台账继续送审与回查', () => {
  it('补正送审后：原驳回与本次补正都能按原登记号回查', async () => {
    await seedRejectedReport()
    await runAction('monthly', 9001, '提交月报')

    const summary = getReportReviewSummary('MONT-9001')
    expect(summary.monthly?.['登记编号']).toBe('MONT-9001')
    expect(summary.firstReject?.['审核编号']).toBe('AUDIT-R1')
    expect(summary.actionable).not.toBeNull()
    expect(summary.trail.length).toBe(3) // 自动单(已取代) + 驳回单 + 补正单

    const roles = Object.fromEntries(summary.trail.map((entry) => [entry.audit['审核编号'], entry.role]))
    expect(roles['AUDIT-R1']).toBe('原驳回·仅供核验')
    expect(roles[String(summary.actionable?.['审核编号'])]).toBe('本次补正·可受理')

    // 最初驳回理由与本次补正来源都查得到
    expect(String(summary.actionable?.['补正来源'] ?? '')).toContain('AUDIT-R1')
    expect(String(summary.actionable?.['原驳回审核编号'] ?? '')).toBe('AUDIT-R1')
    expect(monthlyByRegNo('MONT-9001')['驳回理由']).toBe('不通过-溶解氧数据缺失')
  })

  it('审核员在补正单上接受提交（通过）后，月报恢复已确认', async () => {
    await seedRejectedReport()
    await runAction('monthly', 9001, '提交月报')
    const actionable = getActionableAuditForReport('MONT-9001')
    expect(actionable).not.toBeNull()

    // 审核员登记通过结论并终审当次送审号码
    const rows = listRows('audit')
    const patched = rows.map((row) =>
      Number(row.id) === Number(actionable?.id) ? { ...row, 审核结论: '通过-补正数据完整' } : row,
    )
    saveRows('audit', patched)
    const accepted = await runAction('audit', Number(actionable?.id), '提交审核')
    expect(accepted.ok).toBe(true)
    expect(accepted.note).toContain('回写月报台账')

    const monthly = monthlyByRegNo('MONT-9001')
    expect(monthly.status).toBe('已确认')
    expect(monthly['审核结论']).toBe('通过-补正数据完整')
    // 驳回历史仍然留痕可回查
    expect(monthly['驳回理由']).toBe('不通过-溶解氧数据缺失')
    expect(getActionableAuditForReport('MONT-9001')).toBeNull()
  })
})

describe('兼容已有登记号', () => {
  it('旧格式附注（统计月份+流域名称）能解析出报告登记号', () => {
    saveRows('monthly', [...listRows('monthly'), makeMonthly({})])
    const legacy = { 附注: '关联监测月报 2026-11 流域-0001' } as unknown as EntryRow
    expect(linkedReportRegNo(legacy)).toBe('MONT-9001')
  })

  it('附注直接写报告登记号也能解析', () => {
    saveRows('monthly', [...listRows('monthly'), makeMonthly({})])
    expect(linkedReportRegNo({ 附注: '报告 MONT-9001 数据异常' } as unknown as EntryRow)).toBe('MONT-9001')
    expect(linkedReportRegNo({ 关联登记编号: 'MONT-9001' } as unknown as EntryRow)).toBe('MONT-9001')
    expect(linkedReportRegNo({ 附注: '数据审核样例1' } as unknown as EntryRow)).toBe('')
  })

  it('未关联月报的审核单保持原有流转，不受守卫影响', async () => {
    const plain = await runAction('audit', 1, '提交审核')
    expect(plain.ok).toBe(true)
    const again = await runAction('audit', 1, '提交审核')
    expect(again.ok).toBe(true)
  })

  it('ensureCorrectionAudit 对无登记编号的老月报按月份+流域去重', () => {
    const row = makeMonthly({ 登记编号: '' })
    const first = ensureCorrectionAudit(row)
    const second = ensureCorrectionAudit(row)
    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.audit?.id).toBe(first.audit?.id)
  })
})

describe('大台账分页读取', () => {
  it('listEntries 分页切片与状态统计', () => {
    const rows: EntryRow[] = []
    for (let i = 1; i <= 120; i += 1) {
      rows.push(
        makeMonthly({
          id: 1000 + i,
          登记编号: `MONT-${String(1000 + i).padStart(4, '0')}`,
          status: i % 3 === 0 ? '待确认' : '已确认',
        }),
      )
    }
    saveRows('monthly', rows)

    const page1 = listEntries('monthly', {}, 1, 50)
    expect(page1.items.length).toBe(50)
    expect(page1.total).toBe(120)
    expect(page1.statusCounts?.['已确认']).toBe(80)
    expect(page1.statusCounts?.['待确认']).toBe(40)

    const page3 = listEntries('monthly', {}, 3, 50)
    expect(page3.items.length).toBe(20)

    const filtered = listEntries('monthly', { 登记编号: 'MONT-1101' }, 1, 50)
    expect(filtered.total).toBe(1)
    expect(filtered.items[0]['登记编号']).toBe('MONT-1101')
  })

  it('4000 条月报中按被驳回报告编号过滤只命中原报告', () => {
    const rows: EntryRow[] = []
    for (let i = 1; i <= 4000; i += 1) {
      rows.push(
        makeMonthly({
          id: i,
          登记编号: `MONT-${String(i).padStart(4, '0')}`,
          流域名称: `流域-${String((i % 40) + 1).padStart(4, '0')}`,
          status: i === 3999 ? '已撤回' : '已确认',
        }),
      )
    }
    saveRows('monthly', rows)
    const result = listEntries('monthly', { 登记编号: 'MONT-3999' }, 1, 50)
    expect(result.total).toBe(1)
    expect(result.items[0].status).toBe('已撤回')
    expect(result.items[0]['流域名称']).toBe('流域-0040')
  })
})
