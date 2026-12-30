import { readFileSync, writeFileSync } from 'node:fs'
import { Agent, get } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { containerUsage, FULL_CYCLES, FULL_MINUTES } from '../../../tools/performance.mjs'
import { api, base, createUser, loginUi, password } from '../management/helpers/fixtures'
import {
  installFrameMarks,
  prepareOfficialTarget,
  readFrameMarks,
  waitForClock,
  type OfficialFixture,
} from './fixtures'
import { assertCanvasEmptyAndWorkersClosed } from './input-fixtures'
import { safeFailureCode } from './reliability-results'
import { createShapedProxy } from './shaped-proxy'

interface Metric {
  unit: string
  kind: 'timing' | 'sampled'
  samples: number[]
  failures: number
}
// 正式限制每個來源每分鐘五次登入與五次連線驗證；沿用可靠性測試的 13 秒間隔，不調低政策。
const ATTEMPT_GAP_MS = 13000
// 首幀後略過啟動期，再以固定時間窗量測串流用量。
const SETTLE_MS = 2000
const WINDOW_MS = 8000
// 閒置政策為 30 分鐘；長時測試以固定間隔的一般點擊維持使用中。
const ACTIVITY_MINUTES = 10

// 缺少環境代表不是由 runner 執行，不提供可能誤導的預設值。
function env(name: string): string {
  const value = process.env['RDWEB_PERF_' + name]
  if (!value) throw new Error('Use tools/performance.mjs video')
  return value
}
const mode = env('MODE')
const samples = Number(env('SAMPLES'))
const minutes = Number(env('MINUTES'))
const users = Number(env('USERS'))
const tabs = Number(env('TABS'))
const rttMs = Number(env('RTT'))
const mbps = Number(env('MBPS'))
const [width, height] = env('RESOLUTION').split('x').map(Number) as [number, number]
const containers = { backend: env('BACKEND'), web: env('WEB'), target: env('TARGET') }

const metrics: Record<string, Metric> = {}
const notes = new Set<string>()
const environment: Record<string, string> = { peer: 'rustdesk ' + env('PEER') }
// 每次更新都重寫部分結果；中途停止時仍保留已量到的資料，且狀態維持中斷。
function save(status: 'passed' | 'failed' | 'interrupted', reason: string): void {
  writeFileSync(
    env('RESULT'),
    JSON.stringify({
      status,
      ...(status === 'passed' ? {} : { reason }),
      environment,
      notes: [...notes],
      metrics,
    }),
    { mode: 0o600 },
  )
}
// 取得或建立指標；失敗與樣本分開累計。
function metric(name: string, unit: string, kind: Metric['kind'] = 'sampled'): Metric {
  return (metrics[name] ??= { unit, kind, samples: [], failures: 0 })
}

// 整個瀏覽器（含 GPU 與所有 renderer）的累計 CPU 秒數與 PSS；PSS 不重複計算共享記憶體。
async function browserUsage(browser: Browser): Promise<{ cpu: number; memoryMiB: number }> {
  const cdp = await browser.newBrowserCDPSession()
  try {
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
    let memory = 0
    for (const { id } of processInfo)
      try {
        memory += Number(
          readFileSync(`/proc/${id}/smaps_rollup`, 'utf8').match(/^Pss:\s+(\d+) kB$/m)![1],
        )
      } catch {
        // 程序可能在列出後結束；其餘程序仍需計入。
      }
    return {
      cpu: processInfo.reduce((sum, { cpuTime }) => sum + cpuTime, 0),
      memoryMiB: memory / 1024,
    }
  } finally {
    await cdp.detach()
  }
}

// 以真實畫面判定首幀：頁內實際繪製時間與公開時鐘內容都必須成立。
async function firstFrame(page: Page): Promise<number> {
  await waitForClock(page, { width, height })
  const marks = await readFrameMarks(page)
  if (!(marks.started > 0 && marks.drawn > marks.started)) throw new Error('first_frame_missing')
  return marks.drawn - marks.started
}

// 固定時間窗內的繪製張數、瀏覽器與各容器用量；多個主控台的 FPS 逐一列為樣本。
async function measureStream(browser: Browser, pages: Page[]): Promise<void> {
  await delay(SETTLE_MS)
  // 同一時間點讀取所有累計值。
  const read = async () => ({
    at: performance.now(),
    browser: await browserUsage(browser),
    marks: await Promise.all(pages.map(readFrameMarks)),
    containers: Object.values(containers).map(containerUsage),
  })
  const before = await read()
  await delay(WINDOW_MS)
  const after = await read()
  const elapsed = (after.at - before.at) / 1000
  after.marks.forEach((marks, index) =>
    metric('fps', 'fps').samples.push((marks.count - before.marks[index]!.count) / elapsed),
  )
  metric('browser_cpu', 'percent').samples.push(
    ((after.browser.cpu - before.browser.cpu) / elapsed) * 100,
  )
  metric('browser_memory', 'MiB').samples.push(after.browser.memoryMiB)
  Object.keys(containers).forEach((name, index) => {
    const used = after.containers[index]!.cpuUs - before.containers[index]!.cpuUs
    metric(name + '_cpu', 'percent').samples.push(used / elapsed / 10000)
    metric(name + '_memory', 'MiB').samples.push(after.containers[index]!.memoryMiB)
  })
}

// 載入目標清單並等到連結可用；與開啟主控台分開，清單載入失敗才不會混進首幀量測。
async function showTarget(page: Page, fixture: OfficialFixture): Promise<void> {
  await page.goto(base + '/targets')
  try {
    await targetLink(page, fixture).waitFor()
  } catch {
    throw new Error('target_list_unavailable')
  }
}
// 清單中本次目標的正式連線入口。
function targetLink(page: Page, fixture: OfficialFixture) {
  return page
    .locator('tbody tr')
    .filter({ hasText: fixture.name })
    .getByRole('link', { name: /^連線到「/ })
}
// 由正式連結開啟主控台；同一帳號的多分頁依序開啟但同時存在。
async function openConsoles(page: Page, fixture: OfficialFixture, count: number): Promise<Page[]> {
  const link = targetLink(page, fixture)
  const opened: Page[] = []
  for (let index = 0; index < count; index++) {
    const popup = page.context().waitForEvent('page')
    await link.click()
    opened.push(await popup)
  }
  return opened
}

// 以正式按鈕結束並確認畫面清空與 Worker 回收；失敗時仍關閉分頁，避免污染下一次。
async function closeConsole(page: Page): Promise<boolean> {
  try {
    await page.getByTestId('console-end').click()
    await assertCanvasEmptyAndWorkersClosed(page)
    return true
  } catch {
    return false
  } finally {
    await page.close()
  }
}

// 量測前先證實鏈路真的具有宣告的延遲與速率，避免把未生效的節流當成結果。
async function verifyLink(): Promise<void> {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  // 經同一條持續連線下載，回傳耗時與位元組數。
  const download = (path: string): Promise<{ ms: number; bytes: number; text: string }> =>
    new Promise((done, reject) => {
      const started = performance.now()
      get({ host: '127.0.0.1', port: 18080, path, agent }, (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          const body = Buffer.concat(chunks)
          done({ ms: performance.now() - started, bytes: body.length, text: body.toString() })
        })
      }).once('error', reject)
    })
  try {
    const page = await download(base + '/')
    for (let index = 0; index < 5; index++)
      metric('link_rtt', 'ms').samples.push((await download(base + '/config.js')).ms)
    const script = page.text.match(/assets\/index-[\w-]+\.js/)![0]
    const asset = await download(base + '/' + script)
    metric('link_rate', 'mbps').samples.push((asset.bytes * 8) / 1000 / asset.ms)
  } finally {
    agent.destroy()
  }
  const rtt = Math.min(...metrics.link_rtt!.samples)
  const rate = metrics.link_rate!.samples[0]!
  if (rtt < rttMs || rtt > rttMs + 50 || (mbps && (rate > mbps * 1.1 || rate < mbps * 0.6)))
    throw new Error('link_not_shaped')
}

// 後端仍登錄的連線數；結束後必須歸零才算釋放。
async function remainingConnections(fixture: OfficialFixture, token: string): Promise<number> {
  const listed = await api<{ items: unknown[] }>(
    fixture.context,
    'connections',
    'GET',
    undefined,
    token,
  )
  return listed.items.length
}

// 以管理員登入取得權杖；長時測試後原權杖已過期，須重新登入。
async function adminToken(fixture: OfficialFixture): Promise<string> {
  const username = process.env.RDWEB_E2E_USERNAME
  return (
    await api<{ access_token: string }>(fixture.context, 'auth/login', 'POST', {
      username,
      password,
    })
  ).access_token
}

// 重複建立與中斷；每批同時開啟指定數量，並由相同起點量測各自首幀。
async function measureAttempts(
  browser: Browser,
  pages: Page[],
  fixture: OfficialFixture,
): Promise<void> {
  const batch = users * tabs
  const latency = metric('first_frame', 'ms', 'timing')
  for (let attempt = 0; attempt < samples; attempt += batch) {
    const started = performance.now()
    // 清單逐一載入，只有連線本身同時開始。
    for (const page of pages) await showTarget(page, fixture)
    const consoles = (
      await Promise.all(pages.map((page) => openConsoles(page, fixture, tabs)))
    ).flat()
    const streaming: Page[] = []
    await Promise.all(
      consoles.map(async (page) => {
        try {
          latency.samples.push(await firstFrame(page))
          streaming.push(page)
        } catch {
          latency.failures++
          notes.add('failure_' + (await safeFailureCode(page)))
        }
      }),
    )
    if (streaming.length) {
      const text = await streaming[0]!.getByTestId('console-stats').textContent()
      environment.codec = text?.match(/^(VP8|VP9|AV1|H264|H265)/)?.[0] ?? 'unknown'
      if (mode === 'first-frame') await measureStream(browser, streaming)
    }
    for (const page of consoles)
      if (!(await closeConsole(page)) && streaming.includes(page)) {
        metric('cleanup', 'count').failures++
        notes.add('cleanup_failed')
      }
    if (mode === 'cycles') {
      // 每次關閉後取樣，才能看出未釋放造成的累積。
      metric('browser_memory', 'MiB').samples.push((await browserUsage(browser)).memoryMiB)
      for (const name of ['backend', 'web', 'target'] as const)
        metric(name + '_memory', 'MiB').samples.push(containerUsage(containers[name]).memoryMiB)
      console.log(`cycle ${attempt + 1}/${samples} failures=${latency.failures}`)
    }
    save('interrupted', 'stopped_early')
    if (attempt + batch < samples)
      await delay(Math.max(0, ATTEMPT_GAP_MS * batch - (performance.now() - started)))
  }
  if (!latency.samples.length) throw new Error('no_valid_sample')
  if (metrics.cleanup?.failures) throw new Error('cleanup_failed')
}

// 單一連線持續到指定時間；完整八小時由正式時間上限結束，並確認資源釋放後可再次連線。
async function measureEndurance(
  browser: Browser,
  page: Page,
  fixture: OfficialFixture,
): Promise<void> {
  await showTarget(page, fixture)
  const [remote] = (await openConsoles(page, fixture, 1)) as [Page]
  metric('first_frame', 'ms', 'timing').samples.push(await firstFrame(remote))
  const started = performance.now()
  const duration = metric('duration', 'seconds')
  // 每分鐘確認仍有新影格；只看連線狀態會漏掉畫面停滯。
  for (let minute = 1; ; minute++) {
    const before = (await readFrameMarks(remote)).count
    const at = performance.now()
    const alert = remote.getByRole('alert')
    const ended = await alert
      .waitFor({ timeout: started + minute * 60000 - performance.now() })
      .then(
        () => true,
        () => false,
      )
    duration.samples = [(performance.now() - started) / 1000]
    if (ended) {
      const code = await alert.getAttribute('data-error-code')
      if (minutes !== FULL_MINUTES || code !== 'time_limit' || minute < FULL_MINUTES)
        throw new Error('ended_' + (await safeFailureCode(remote)))
      break
    }
    if (minute > FULL_MINUTES + 2) throw new Error('time_limit_missing')
    const drawn = (await readFrameMarks(remote)).count - before
    metric('fps', 'fps').samples.push((drawn * 1000) / (performance.now() - at))
    if (!drawn) throw new Error('stream_stalled')
    metric('browser_memory', 'MiB').samples.push((await browserUsage(browser)).memoryMiB)
    for (const name of ['backend', 'web', 'target'] as const)
      metric(name + '_memory', 'MiB').samples.push(containerUsage(containers[name]).memoryMiB)
    if (minute % ACTIVITY_MINUTES === 0)
      await remote.getByTestId('console-canvas').click({ position: { x: 10, y: 10 } })
    save('interrupted', 'stopped_early')
    if (minute % 30 === 0) console.log(`endurance minute ${minute}/${minutes}`)
    if (minutes !== FULL_MINUTES && minute >= minutes) break
  }
  if (minutes === FULL_MINUTES) {
    await assertCanvasEmptyAndWorkersClosed(remote)
    await remote.close()
  } else if (!(await closeConsole(remote))) throw new Error('cleanup_failed')
  // 釋放後短暫沉澱再取一次，供核對用量是否回落。
  await delay(60000)
  metric('browser_memory_after', 'MiB').samples.push((await browserUsage(browser)).memoryMiB)
  metric('backend_memory_after', 'MiB').samples.push(containerUsage(containers.backend).memoryMiB)
  await showTarget(page, fixture)
  const [again] = (await openConsoles(page, fixture, 1)) as [Page]
  metric('reconnect_first_frame', 'ms', 'timing').samples.push(await firstFrame(again))
  if (!(await closeConsole(again))) throw new Error('cleanup_failed')
}

// 原始錯誤文字可能含頁面內容，只有本檔自訂的固定代碼可以進報告。
test('performance ' + mode, async ({ browser }) => {
  environment.browser = browser.version()
  // 先建立限流計數，沒有發生時明確為 0 次而非缺少指標。
  metric('rate_limited', 'count').samples.push(0)
  save('interrupted', 'stopped_early')
  const proxy = await createShapedProxy({ listenPort: 18080, upstreamPort: 18081, rttMs, mbps })
  const contexts: BrowserContext[] = []
  let fixture: OfficialFixture | undefined
  try {
    await verifyLink()
    fixture = await prepareOfficialTarget(env('TRANSPORT') as 'tcp' | 'ws')
    await delay(ATTEMPT_GAP_MS)
    const token = await adminToken(fixture)
    const names = [fixture.username]
    for (let index = 1; index < users; index++) {
      names.push('perf-user-' + index)
      await createUser(fixture.context, token, names[index]!, 'admin')
    }
    const pages: Page[] = []
    for (const name of names) {
      await delay(ATTEMPT_GAP_MS)
      const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } })
      contexts.push(context)
      // 任何頁面操作都有上限，避免單一請求失敗使整次量測無限等待。
      context.setDefaultTimeout(60000)
      // 只累計被限流的次數，不保存網址或標頭。
      context.on('response', (response) => {
        if (response.status() === 429) metric('rate_limited', 'count').failures++
      })
      await installFrameMarks(context)
      const page = await context.newPage()
      await loginUi(page, name)
      pages.push(page)
    }
    if (mode === 'endurance') await measureEndurance(browser, pages[0]!, fixture)
    else await measureAttempts(browser, pages, fixture)
    // 等候後端處理關閉，再確認沒有殘留橋接或正式連線名額。
    await delay(ATTEMPT_GAP_MS)
    const fresh = await adminToken(fixture)
    await expect
      .poll(() => remainingConnections(fixture!, fresh), { timeout: 30000 })
      .toBe(0)
      .catch(() => {
        throw new Error('connections_not_released')
      })
    // 縮短的長時或連斷只供確認流程，不得算完整通過。
    if (
      (mode === 'endurance' && minutes !== FULL_MINUTES) ||
      (mode === 'cycles' && samples !== FULL_CYCLES)
    )
      save('interrupted', 'short_run')
    else save('passed', '')
  } catch (error) {
    const code = (error as Error).message
    save('failed', /^[a-z_]{1,64}$/.test(code) ? code : 'measurement_failed')
    throw new Error('Performance measurement failed', { cause: undefined })
  } finally {
    for (const context of contexts) await context.close()
    await fixture?.context.dispose()
    await proxy.close()
  }
})
