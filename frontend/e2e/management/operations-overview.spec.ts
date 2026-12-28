import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import {
  api,
  base,
  createFixture,
  createUser,
  loginUi,
  logoutUi,
  origin,
  password,
  resetStack,
} from './helpers/fixtures'

const SUMMARY = '/api/v1/admin/operations/summary'

// 每個案例使用全新 backend／DB／KV。
test.beforeEach(() => resetStack())

// 建立公開測試伺服器；端點為保留網域，不會連到真實主機。
async function createServer(context: APIRequestContext, token: string): Promise<string> {
  const server = await api<{ id: string }>(
    context,
    'servers',
    'POST',
    {
      name: 'operations-server',
      id_server: 'server.example:21116',
      relay_server: 'relay.example:21117',
      public_key: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      transport: 'tcp',
      enabled: true,
      allow_private_network: false,
      version: 0,
    },
    token,
  )
  return server.id
}

// 讀取維運區指定標籤的數字，只回傳公開計數文字。
async function figure(page: Page, label: string): Promise<string> {
  return (
    (await page
      .getByTestId('operations-overview')
      .locator('.workspace-summary > div')
      .filter({ hasText: label })
      .locator('dd')
      .textContent()) ?? ''
  ).trim()
}

// 角色差異：操作員不請求也不能直接讀取管理摘要；管理員看到真實統計、歷史測試與入口，且首頁不再下載完整連線清單。
test('operations summary is requested and shown for administrators only', async ({
  page,
  browser,
}) => {
  const fixture = await createFixture('admin')
  const context = await browser.newContext({ baseURL: origin })
  try {
    const token = fixture.admin.access_token
    const other = await createUser(
      fixture.context,
      token,
      'plain-' + randomUUID().replaceAll('-', ''),
      'operator',
    )
    const server = await createServer(fixture.context, token)
    const requested: string[] = []
    // 只記錄路徑，不擷取內容。
    const watch = (target: Page) =>
      target.on('request', (request) => {
        const path = new URL(request.url()).pathname
        if (path.endsWith(SUMMARY) || path.endsWith('/api/v1/connections')) requested.push(path)
      })
    const plain = await context.newPage()
    watch(plain)
    await loginUi(plain, other.username)
    await expect(plain.getByTestId('workspace-favorites')).toContainText('尚未收藏任何目標')
    await expect(plain.getByTestId('workspace-recent')).toBeVisible()
    await expect(plain.getByLabel('快速搜尋目標', { exact: true })).toBeVisible()
    await expect(plain.getByTestId('health-status')).toHaveText('服務正常')
    await expect(plain.getByTestId('operations-overview')).toHaveCount(0)
    expect(requested).toEqual([])
    const grant = await api<{ access_token: string }>(fixture.context, 'auth/login', 'POST', {
      username: other.username,
      password,
    })
    const denied = await fixture.context.get(origin + base + SUMMARY, {
      headers: { Authorization: 'Bearer ' + grant.access_token },
    })
    expect(denied.status()).toBe(403)
    // 產生一筆登入失敗，等稽核背景寫入後才開啟管理員首頁。
    const failed = await fixture.context.post(origin + base + '/api/v1/auth/login', {
      headers: { Origin: origin },
      data: { username: other.username, password: password + '-wrong' },
    })
    expect(failed.status()).toBe(401)
    await expect
      .poll(
        async () =>
          (
            await api<{ login_failures_24h: number }>(
              fixture.context,
              SUMMARY.slice('/api/v1/'.length),
              'GET',
              undefined,
              token,
            )
          ).login_failures_24h,
      )
      .toBe(1)
    watch(page)
    await loginUi(page, fixture.user.username)
    const operations = page.getByTestId('operations-overview')
    await expect.poll(() => figure(page, '使用者')).toBe('3')
    expect(await figure(page, '目標')).toBe('0')
    expect(await figure(page, '作用中連線')).toBe('0')
    expect(await figure(page, '近 24 小時登入失敗')).toBe('1')
    expect(requested.some((path) => path.endsWith(SUMMARY))).toBe(true)
    expect(requested.some((path) => path.endsWith('/api/v1/connections'))).toBe(false)
    // 七個區間都列出，第一列是近 24 小時；空區間顯示零並標明時區與範圍規則。
    const rows = operations.getByTestId('operations-trend').locator('tbody tr')
    await expect(rows).toHaveCount(7)
    await expect(rows.first()).toContainText('近 24 小時')
    await expect(rows.first().locator('td').nth(1)).toHaveText('1')
    await expect(rows.last().locator('td')).toHaveText(['0', '0'])
    await expect(operations.getByTestId('operations-trend').locator('caption')).toContainText(
      'Asia/Taipei',
    )
    await expect(operations.getByTestId('operations-events')).toContainText('登入')
    await expect(operations.getByTestId('operations-events')).toContainText('失敗')
    // 沒測過與測過的伺服器分開；結果標為當時的測試。
    const tests = operations.getByTestId('operations-tests')
    await expect(tests).toContainText('operations-server')
    await expect(tests).toContainText('尚無測試紀錄')
    await api(fixture.context, `servers/${server}/connection-test`, 'GET', undefined, token)
    await expect(async () => {
      await operations.getByRole('button', { name: '重新整理', exact: true }).click()
      await expect(tests).toContainText('當時無法連通', { timeout: 1000 })
    }).toPass()
    await expect(tests).toContainText('不代表目前狀態')
    await expect(tests).not.toContainText('尚無測試紀錄')
    // 窄螢幕不超出畫面，管理入口可用鍵盤操作並保留子路徑。
    await page.setViewportSize({ width: 375, height: 800 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(
      false,
    )
    for (const [name, path] of [
      ['查看稽核', '/audit'],
      ['管理伺服器', '/servers'],
      ['查看作用中連線', '/connections'],
    ] as const) {
      const link = operations.getByRole('link', { name, exact: true })
      await link.focus()
      await page.keyboard.press('Enter')
      await expect(page).toHaveURL(origin + base + path)
      await page.goto(base + '/')
      await expect(operations.getByTestId('operations-as-of')).toBeVisible()
    }
    // 時間依使用者時區呈現。
    await page.goto(base + '/preferences')
    await page.getByLabel('頁面時區').selectOption('UTC')
    await page.goto(base + '/')
    await expect(operations.getByTestId('operations-trend').locator('caption')).toContainText('UTC')
  } finally {
    await context.close()
    await fixture.context.dispose()
  }
})

// 分區失敗：摘要或健康單獨失敗都不影響個人工作區；舊值標明時間，歷史測試不冒充目前健康，晚到回應與登出後不殘留。
test('operations and health fail independently without masking stale data', async ({ page }) => {
  const fixture = await createFixture('admin')
  const errors: string[] = []
  // 只計數執行期錯誤，不收集訊息內容。
  page.on('pageerror', () => errors.push('runtime'))
  try {
    const token = fixture.admin.access_token
    const server = await createServer(fixture.context, token)
    const isSummary = (url: URL) => url.pathname.endsWith(SUMMARY)
    const isHealth = (url: URL) => url.pathname.endsWith('/api/v1/health')
    await page.route(isSummary, (route) => route.fulfill({ status: 503, body: '' }), { times: 1 })
    await loginUi(page, fixture.user.username)
    const operations = page.getByTestId('operations-overview')
    // 首次就失敗：沒有舊資料可顯示，不得出現零；搜尋、收藏與最近仍可用。
    await expect(operations.getByRole('alert')).toBeVisible()
    await expect(operations.locator('.workspace-summary')).toHaveCount(0)
    await expect(operations.getByTestId('operations-trend')).toHaveCount(0)
    await expect(page.getByTestId('workspace-favorites')).toContainText('尚未收藏任何目標')
    await expect(page.getByTestId('workspace-error')).toHaveCount(0)
    await page.keyboard.press('/')
    await expect(page.getByLabel('快速搜尋目標', { exact: true })).toBeFocused()
    await operations.getByRole('button', { name: '重新整理', exact: true }).click()
    await expect(operations.getByRole('alert')).toHaveCount(0)
    await expect.poll(() => figure(page, '使用者')).toBe('2')
    // 測試結果由真實探測產生後，只把結果替換為成功，用來對照目前健康失敗。
    await api(fixture.context, `servers/${server}/connection-test`, 'GET', undefined, token)
    await page.route(
      isSummary,
      async (route) => {
        const response = await route.fetch()
        const body = (await response.json()) as {
          server_tests: { total: number; items: Array<Record<string, unknown>> }
        }
        body.server_tests.total = 11
        for (const item of body.server_tests.items)
          Object.assign(item, { tested_at: '2026-12-01T00:00:00Z', result: 'Success' })
        await route.fulfill({ response, json: body })
      },
      { times: 1 },
    )
    await operations.getByRole('button', { name: '重新整理', exact: true }).click()
    const tests = operations.getByTestId('operations-tests')
    await expect(tests).toContainText('當時可連通')
    await expect(tests).toContainText('2026/12/01 08:00:00')
    await expect(tests).toContainText('共 11 台')
    // 健康服務回 503 分項：指出未就緒的部分，歷史測試維持原樣。
    const health = page.locator('.health-card')
    await expect(page.getByTestId('health-status')).toHaveText('服務正常')
    await expect(health).toContainText(/資料庫\s*正常/)
    await expect(health).toContainText('執行版本')
    await page.route(
      isHealth,
      (route) =>
        route.fulfill({
          status: 503,
          json: {
            status: 'unavailable',
            version: '1.0.0.0',
            timestamp: '2026-12-01T01:00:00Z',
            database: 'ok',
            kv: 'unavailable',
          },
        }),
      { times: 1 },
    )
    await health.getByRole('button', { name: '重新檢查', exact: true }).click()
    await expect(page.getByTestId('health-status')).toHaveText('服務未就緒')
    await expect(health).toContainText(/資料庫\s*正常/)
    await expect(health).toContainText(/暫存服務（KV）\s*無法使用/)
    await expect(tests).toContainText('當時可連通')
    // 完全沒有回應：分項改為未知，時間標為上次取得回應，不沿用舊的正常。
    await page.route(isHealth, (route) => route.abort(), { times: 1 })
    await health.getByRole('button', { name: '重新檢查', exact: true }).click()
    await expect(page.getByTestId('health-status')).toHaveText('無法連線至後端')
    await expect(health).toContainText(/資料庫\s*未知/)
    await expect(health).toContainText(/上次取得回應\s*2026\/12\/01 09:00:00/)
    await expect(health).not.toContainText('正常')
    await health.getByRole('button', { name: '重新檢查', exact: true }).click()
    await expect(page.getByTestId('health-status')).toHaveText('服務正常')
    // 重新整理失敗：保留舊值但標明是舊資料。
    await page.route(isSummary, (route) => route.fulfill({ status: 503, body: '' }), { times: 1 })
    await operations.getByRole('button', { name: '重新整理', exact: true }).click()
    await expect(operations.getByRole('alert')).toContainText('以下為先前取得的資料')
    expect(await figure(page, '使用者')).toBe('2')
    // 較早的查詢晚到時不得覆蓋較新的結果。
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    let held: () => void = () => {}
    const arrived = new Promise<void>((resolve) => (held = resolve))
    await page.route(
      isSummary,
      async (route) => {
        const response = await route.fetch()
        const body = (await response.json()) as Record<string, unknown>
        held()
        await gate
        await route.fulfill({ response, json: { ...body, user_count: 99 } }).catch(() => undefined)
      },
      { times: 1 },
    )
    await operations.getByRole('button', { name: '重新整理', exact: true }).click()
    await arrived
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await expect(operations.getByRole('alert')).toHaveCount(0)
    release()
    await page.unrouteAll({ behavior: 'wait' })
    expect(await figure(page, '使用者')).toBe('2')
    // 登出後不殘留管理統計。
    await logoutUi(page)
    await expect(page.getByTestId('operations-overview')).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {
    await fixture.context.dispose()
  }
})
