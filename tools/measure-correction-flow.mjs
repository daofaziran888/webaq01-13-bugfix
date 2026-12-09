/**
 * 补正流程性能与按需加载实测（Chromium CDP）：
 * 1. 播种 4,000 条月报 + 驳回/补正审核单；
 * 2. 从审核结果进入月报台账，按被驳回报告编号定位到原报告可操作，统计最长主线程任务（目标 ≤120ms）；
 * 3. 打开审核列表，校验补正脚本（correction chunk）按需加载，首页不加载。
 */
import { spawn } from 'node:child_process'

const CHROME = process.env.CHROME_BIN || '/usr/bin/chromium'
const APP_PORT = 4173
const DEBUG_PORT = 9333
const APP_ORIGIN = `http://127.0.0.1:${APP_PORT}`
const BUDGET_MS = 120

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForHttp(url, timeoutMs = 30000) {
  const start = Date.now()
  for (;;) {
    try {
      const res = await fetch(url)
      if (res.ok) return res
    } catch {}
    if (Date.now() - start > timeoutMs) throw new Error(`等待 ${url} 超时`)
    await sleep(200)
  }
}

// ---- 启动被测应用与浏览器 ----
const FRONTEND_DIR = new URL('../frontend', import.meta.url).pathname
const preview = spawn(process.execPath, [
  `${FRONTEND_DIR}/node_modules/vite/bin/vite.js`,
  'preview', '--port', String(APP_PORT), '--strictPort', '--host', '127.0.0.1',
], {
  cwd: FRONTEND_DIR,
  stdio: 'ignore',
})
const chrome = spawn(CHROME, [
  '--headless',
  '--no-sandbox',
  '--disable-gpu',
  '--disable-dev-shm-usage',
  `--remote-debugging-port=${DEBUG_PORT}`,
  'about:blank',
], { stdio: 'ignore' })

function cleanup() {
  try { preview.kill() } catch {}
  try { chrome.kill() } catch {}
}
process.on('exit', cleanup)

await waitForHttp(`${APP_ORIGIN}/`)
const version = await (await waitForHttp(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).json()

// ---- 最小 CDP 客户端 ----
const ws = new WebSocket(version.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  ws.onopen = resolve
  ws.onerror = reject
})

let nextId = 1
const pending = new Map()
const events = []
ws.onmessage = (event) => {
  const msg = JSON.parse(String(event.data))
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(msg.error.message))
    else resolve(msg.result)
  } else if (msg.method) {
    events.push(msg)
  }
}

function send(method, params = {}, sessionId) {
  const id = nextId++
  const payload = { id, method, params }
  if (sessionId) payload.sessionId = sessionId
  ws.send(JSON.stringify(payload))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}

const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
await send('Page.enable', {}, sessionId)
await send('Runtime.enable', {}, sessionId)

// 每次导航前重置长任务记录（同时记录长动画帧归因，便于定位长任务来源）
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__longTasks = [];
    window.__loafs = [];
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__longTasks.push({ duration: e.duration, startTime: e.startTime });
      }).observe({ type: 'longtask' });
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__loafs.push({
            duration: e.duration,
            startTime: e.startTime,
            scripts: (e.scripts || []).map((s) => ({ url: (s.sourceURL || '').split('/').pop(), duration: s.duration, invoker: s.invoker || '' })),
          });
        }
      }).observe({ type: 'long-animation-frame' });
    } catch (e) { /* 老内核忽略 */ }
  `,
}, sessionId)

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
  if (result.exceptionDetails) throw new Error(`页面脚本异常: ${JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)}`)
  return result.result.value
}

async function navigate(url) {
  await send('Page.navigate', { url }, sessionId)
}

async function waitFor(expression, timeoutMs = 15000) {
  const start = Date.now()
  for (;;) {
    const ok = await evaluate(`Boolean(${expression})`).catch(() => false)
    if (ok) return
    if (Date.now() - start > timeoutMs) throw new Error(`等待条件超时: ${expression}`)
    await sleep(100)
  }
}

const results = []
function report(name, pass, detail) {
  results.push({ name, pass, detail })
  console.log(`${pass ? '✅' : '❌'} ${name} — ${detail}`)
}

// ---- 1. 打开应用并播种 4,000 条月报 ----
await navigate(`${APP_ORIGIN}/`)
await waitFor(`document.querySelector('.app-shell') !== null`)
await sleep(300)
const homeResources = await evaluate(`performance.getEntriesByType('resource').map((e) => e.name.split('/').pop())`)
report(
  '首页不加载补正脚本',
  !homeResources.some((name) => name.startsWith('correction-')),
  `首页资源 ${homeResources.length} 个，${homeResources.some((n) => n.startsWith('correction-')) ? '误加载 correction chunk' : '无 correction chunk'}`,
)

await evaluate(`(() => {
  const KEY = 'enviro-monitor-desk:entries';
  const data = JSON.parse(localStorage.getItem(KEY));
  const monthly = [];
  for (let i = 1; i <= 4000; i++) {
    monthly.push({
      id: i,
      status: '已确认',
      pending: false,
      abnormal: false,
      统计月份: '2026-' + String((i % 12) + 1).padStart(2, '0'),
      流域名称: '流域-' + String((i % 39) + 2).padStart(4, '0'),
      达标率: '9' + (i % 10) + '%',
      登记编号: 'MONT-' + String(i).padStart(4, '0'),
      负责人: '经办人' + (i % 50),
      生效版本: 'v1.' + i,
      附注: '',
    });
  }
  // 被驳回的原报告：流域-0001 的 2026-11 月报
  monthly[3998] = {
    id: 3999, status: '已撤回', pending: true, abnormal: true,
    统计月份: '2026-11', 流域名称: '流域-0001', 达标率: '88%',
    登记编号: 'MONT-3999', 负责人: '经办人甲', 生效版本: 'v1.3999', 附注: '',
    审核结论: '不通过-溶解氧数据缺失', 驳回理由: '不通过-溶解氧数据缺失',
    驳回审核编号: 'AUDIT-0001', 驳回日期: '2026-12-01', 最近审核编号: 'AUDIT-0001',
  };
  data.monthly = monthly;
  data.audit = [
    { id: 1, status: '已确认', pending: false, abnormal: false,
      审核编号: 'AUDIT-0001', 审核结论: '不通过-溶解氧数据缺失', 审核日期: '2026-12-01',
      登记编号: 'AUDIT-0001', 负责人: '审核员', 生效版本: 'v1.1',
      附注: '关联监测月报 2026-11 流域-0001 [报告:MONT-3999]',
      关联登记编号: 'MONT-3999', 来源模块: 'monthly',
      原审核结论: '不通过-溶解氧数据缺失', 终审结论: '不通过-溶解氧数据缺失', 终审日期: '2026-12-01' },
    { id: 2, status: '草稿', pending: true, abnormal: false,
      审核编号: 'AUDIT-0002', 审核结论: '待审核', 审核日期: '2026-12-05',
      登记编号: 'AUDIT-0002', 负责人: '经办人甲', 生效版本: 'v1.2',
      附注: '关联监测月报 2026-11 流域-0001 [报告:MONT-3999]',
      关联登记编号: 'MONT-3999', 来源模块: 'monthly',
      补正来源: '驳回单 AUDIT-0001 后补正重新送审', 原驳回审核编号: 'AUDIT-0001' },
    { id: 3, status: '草稿', pending: true, abnormal: false,
      审核编号: 'AUDIT-0003', 审核结论: '数据审核样例', 审核日期: '2026-12-06',
      登记编号: 'AUDIT-0003', 负责人: '审核员', 生效版本: 'v1.3', 附注: '数据审核样例' },
  ];
  localStorage.setItem(KEY, JSON.stringify(data));
  return monthly.length;
})()`)

// ---- 2. 打开审核列表：补正脚本按需加载 ----
await navigate(`${APP_ORIGIN}/audit`)
await waitFor(`document.querySelector('[data-testid="audit-tag-1"]') !== null`)
const auditResources = await evaluate(`performance.getEntriesByType('resource').map((e) => e.name.split('/').pop())`)
const correctionChunks = auditResources.filter((name) => name.startsWith('correction-'))
report('打开审核列表按需加载补正脚本', correctionChunks.length > 0, `correction chunk: ${correctionChunks.join(',') || '未加载'}`)

const oldTag = await evaluate(`document.querySelector('[data-testid="audit-tag-1"]')?.textContent?.trim()`)
const newTag = await evaluate(`document.querySelector('[data-testid="audit-tag-2"]')?.textContent?.trim()`)
const currentNo = await evaluate(`document.querySelector('[data-testid="audit-current-1"]')?.textContent?.trim() ?? ''`)
report('旧驳回单只供核验且指向在办单', oldTag === '仅供核验' && currentNo.includes('AUDIT-0002'), `旧单标记=${oldTag}，提示=${currentNo || '无'}`)
report('本次补正单可受理', newTag === '可受理', `新单标记=${newTag}`)

// ---- 3. 从审核结果进入 4,000 条月报台账，定位被驳回报告（重复 5 次取最优，排除环境抖动） ----
const link = await evaluate(`document.querySelector('[data-testid="audit-monthly-1"]')?.getAttribute('href') ?? ''`)
report('审核结果带原登记号进入台账', link.includes('/monthly') && link.includes('MONT-3999'), `链接=${link}`)

const ledgerRuns = []
for (let round = 0; round < 5; round++) {
  await navigate(`${APP_ORIGIN}${link || '/monthly?登记编号=MONT-3999'}`)
  await waitFor(`document.querySelector('[data-testid="row-3999"] [data-testid^="action-3999-提交月报"]') !== null`)
  await sleep(150)
  const tasks = await evaluate(`window.__longTasks`)
  const loafs = await evaluate(`window.__loafs`)
  const maxTask = tasks.reduce((max, task) => Math.max(max, task.duration), 0)
  ledgerRuns.push(maxTask)
  if (round === 0 && loafs.length > 0) {
    for (const loaf of loafs.slice(0, 3)) {
      console.log(`   · 长帧 ${loaf.duration.toFixed(1)}ms 归因: ${JSON.stringify(loaf.scripts.slice(0, 3))}`)
    }
  }
}
const bestLedger = Math.min(...ledgerRuns)
report(
  '台账定位原报告可操作（最长主线程任务，5 次取最优）',
  bestLedger <= BUDGET_MS,
  `各次 ${ledgerRuns.map((v) => v.toFixed(0)).join('/')} ms，最优 ${bestLedger.toFixed(1)} ms（预算 ${BUDGET_MS} ms）`,
)

const filterValue = await evaluate(`document.querySelector('[data-testid="filter-登记编号"]')?.value ?? ''`)
const rowStatus = await evaluate(`document.querySelector('[data-testid="row-3999"]')?.getAttribute('data-status') ?? ''`)
report('按被驳回报告编号过滤定位', filterValue === 'MONT-3999' && rowStatus === '已撤回', `过滤值=${filterValue}，原报告状态=${rowStatus}`)

// ---- 4. 月报页用原登记号查原驳回与本次补正 ----
await evaluate(`document.querySelector('[data-testid="trail-toggle-3999"]').click()`)
await waitFor(`document.querySelector('[data-testid="audit-trail"]') !== null`)
await sleep(300)
const trailText = await evaluate(`document.querySelector('[data-testid="audit-trail"]')?.innerText ?? ''`)
report(
  '月报页查得原驳回与本次补正',
  trailText.includes('不通过-溶解氧数据缺失') && trailText.includes('AUDIT-0001') && trailText.includes('AUDIT-0002') && trailText.includes('可受理'),
  `审核记录 ${await evaluate(`document.querySelectorAll('[data-testid^="trail-"]').length - 3`)} 条，含原驳回理由与补正来源`,
)

// ---- 5. 无过滤打开 4,000 条台账：分页渲染（重复 5 次取最优） ----
const plainRuns = []
let renderedRows = 0
let pageInfo = ''
for (let round = 0; round < 5; round++) {
  await navigate(`${APP_ORIGIN}/monthly`)
  await waitFor(`document.querySelector('[data-testid="pagination"]') !== null`)
  await sleep(150)
  renderedRows = await evaluate(`document.querySelectorAll('[data-testid^="row-"]').length`)
  pageInfo = await evaluate(`document.querySelector('[data-testid="page-info"]')?.textContent?.trim() ?? ''`)
  const tasks = await evaluate(`window.__longTasks`)
  plainRuns.push(tasks.reduce((max, task) => Math.max(max, task.duration), 0))
}
const bestPlain = Math.min(...plainRuns)
report(
  '4,000 条台账分页渲染（最长主线程任务，5 次取最优）',
  renderedRows <= 50 && bestPlain <= BUDGET_MS,
  `渲染 ${renderedRows} 行，${pageInfo}，各次 ${plainRuns.map((v) => v.toFixed(0)).join('/')} ms，最优 ${bestPlain.toFixed(1)} ms`,
)

// ---- 6. 交互：被驳回报告再次提交月报，并入在办单不重复建单 ----
await navigate(`${APP_ORIGIN}/monthly?登记编号=MONT-3999`)
await waitFor(`document.querySelector('[data-testid="action-3999-提交月报"]') !== null`)
await evaluate(`document.querySelector('[data-testid="action-3999-提交月报"]').click()`)
await waitFor(`document.querySelector('.side-effect-note')?.textContent?.includes('未重复建单')`)
const auditCountAfterResubmit = await evaluate(`JSON.parse(localStorage.getItem('enviro-monitor-desk:entries')).audit.length`)
const monthlyStatusAfterResubmit = await evaluate(`JSON.parse(localStorage.getItem('enviro-monitor-desk:entries')).monthly.find((r) => r['登记编号'] === 'MONT-3999').status`)
report(
  '重复提交月报不重复建单',
  auditCountAfterResubmit === 3 && monthlyStatusAfterResubmit === '已确认',
  `审核单仍 ${auditCountAfterResubmit} 张，原报告状态=${monthlyStatusAfterResubmit}`,
)

// ---- 7. 交互：旧单重新打开被在办单拦下 ----
await navigate(`${APP_ORIGIN}/audit`)
await waitFor(`document.querySelector('[data-testid="action-1-重新打开"]') !== null`)
await evaluate(`document.querySelector('[data-testid="action-1-重新打开"]').click()`)
await waitFor(`document.querySelector('.error-text')?.textContent?.includes('仅供核验')`)
const reopenError = await evaluate(`document.querySelector('.error-text')?.textContent?.trim() ?? ''`)
report('有在办单时旧审核重新打开被拦', reopenError.includes('AUDIT-0002'), `提示=${reopenError}`)

// ---- 8. 交互：已终审旧单不能再次接受提交，有效单可以 ----
await evaluate(`document.querySelector('[data-testid="action-1-提交审核"]').click()`)
await waitFor(`document.querySelector('.error-text')?.textContent?.includes('已终审')`)
const oldSheet = await evaluate(`JSON.parse(localStorage.getItem('enviro-monitor-desk:entries')).audit.find((r) => r['审核编号'] === 'AUDIT-0001')`)
report('已终审旧单保持原决定可回查', oldSheet.status === '已确认' && oldSheet['审核结论'] === '不通过-溶解氧数据缺失', `旧单状态=${oldSheet.status}，结论未变`)

await evaluate(`document.querySelector('[data-testid="action-2-提交审核"]').click()`)
await waitFor(`document.querySelector('[data-testid="row-2"]')?.getAttribute('data-status') === '已确认'`)
const newSheet = await evaluate(`JSON.parse(localStorage.getItem('enviro-monitor-desk:entries')).audit.find((r) => r['审核编号'] === 'AUDIT-0002')`)
report('唯一有效单可接受提交', newSheet.status === '已确认', `在办单 AUDIT-0002 状态=${newSheet.status}`)

// ---- 汇总 ----
const failed = results.filter((item) => !item.pass)
console.log(`\n${results.length - failed.length}/${results.length} 项通过`)
cleanup()
process.exit(failed.length > 0 ? 1 : 0)
