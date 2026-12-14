import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  base,
  createFixture,
  fillPrivate,
  loginUi,
  origin,
  password,
  resetStack,
  openAdminPage,
} from './helpers/fixtures'

// 每個案例使用全新 backend／DB／KV。
test.beforeEach(() => resetStack())

// 管理員從導覽進入「連線」頁：沒有連線時顯示空狀態；連線管控設定需再驗證才儲存，0 表示關閉。
test('admin views active connections and changes connection limits', async ({ page }) => {
  const fixture = await createFixture('admin')
  try {
    await loginUi(page, fixture.user.username)
    await openAdminPage(page, '連線')
    await expect(page).toHaveURL(origin + base + '/connections')
    await expect(page.getByRole('heading', { name: '作用中連線', exact: true })).toBeVisible()
    await expect(page.getByText('目前沒有作用中的連線。', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '重新整理', exact: true }).click()
    await expect(page.getByText('目前沒有作用中的連線。', { exact: true })).toBeVisible()
    const settings = page.getByTestId('connection-settings')
    const idle = settings.getByLabel('閒置逾時（分鐘）', { exact: true })
    const hours = settings.getByLabel('單次連線上限（小時）', { exact: true })
    await expect(idle).toHaveValue('30')
    await expect(hours).toHaveValue('8')
    expect((await idle.boundingBox())!.width).toBeLessThanOrEqual(560)
    // 範圍外不可送出。
    await idle.fill('3')
    await expect(settings.getByRole('button', { name: '儲存', exact: true })).toBeDisabled()
    await idle.fill('0')
    await hours.fill('2')
    await settings.getByRole('button', { name: '儲存', exact: true }).click()
    await fillPrivate(settings.getByLabel('目前密碼', { exact: true }), password)
    const saved = page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/settings/connections'),
    )
    await settings.getByRole('button', { name: '確認', exact: true }).click()
    expect((await saved).status()).toBe(200)
    await expect(settings.getByText('已儲存。', { exact: true })).toBeVisible()
    await page.reload()
    await expect(
      page.getByTestId('connection-settings').getByLabel('閒置逾時（分鐘）', { exact: true }),
    ).toHaveValue('0')
    await expect(
      page.getByTestId('connection-settings').getByLabel('單次連線上限（小時）', { exact: true }),
    ).toHaveValue('2')
    // 窄螢幕下頁面不水平溢出。
    await page.setViewportSize({ width: 390, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  } finally {
    await fixture.context.dispose()
  }
})

// 非管理員看不到「連線」導覽，直接開網址也被導回概覽。
test('non-admins cannot reach the connections page', async ({ page }) => {
  const fixture = await createFixture('operator')
  try {
    await loginUi(page, fixture.user.username)
    await expect(
      page.locator('.app-nav').getByRole('link', { name: '目標主機', exact: true }),
    ).toBeVisible()
    await expect(
      page.locator('.app-nav').getByRole('link', { name: '連線', exact: true }),
    ).toHaveCount(0)
    await page.goto(base + '/connections')
    await expect(page).toHaveURL(origin + base + '/')
  } finally {
    await fixture.context.dispose()
  }
})

// 公開假列只模擬列表 GET；中斷 POST 仍送真實後端，對不存在的連線會真的回 404。
function fakeConnection(id: string, user: string): Record<string, unknown> {
  return {
    id,
    user_id: randomUUID(),
    user_name: user,
    target_id: randomUUID(),
    target_name: 'public-target',
    started_at: new Date(Date.now() - 60_000).toISOString(),
    source_ip: '192.0.2.10',
    bytes_sent: 1024,
    bytes_received: 2048,
  }
}

// 模擬時鐘驗證：預設不自動更新；開啟後每 30 秒一次；網路失敗保留舊資料並標示過期；
// 背景 401 清空並停止、不續期；確認中斷期間不更新且仍對應原連線；離頁後不再請求。
test('active connections show freshness and optional non-renewing refresh', async ({ page }) => {
  const fixture = await createFixture('admin')
  try {
    await page.clock.install()
    await loginUi(page, fixture.user.username)
    const first = randomUUID()
    let items = [fakeConnection(first, 'public-alpha')]
    let mode: 'ok' | 'fail' | 'deny' = 'ok'
    let lists = 0
    let refreshes = 0
    // 列表回應由測試控制；其餘請求照常送真實後端。
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/connections'),
      async (route) => {
        lists++
        if (mode === 'fail')
          await route.fulfill({ status: 503, json: { code: 'service_unavailable' } })
        else if (mode === 'deny')
          await route.fulfill({ status: 401, json: { code: 'unauthorized' } })
        else await route.fulfill({ json: { items } })
      },
    )
    // 診斷只記錄失敗請求的方法、路徑與原因，不含 query、body 或 header。
    const failedRequests: string[] = []
    page.on('requestfailed', (request) =>
      failedRequests.push(
        request.method() +
          ' ' +
          new URL(request.url()).pathname +
          ' ' +
          request.failure()?.errorText,
      ),
    )
    // 只計數續期請求，不攔截或讀取內容。
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/api/v1/auth/refresh')) refreshes++
    })
    // 等連線管控設定的請求真正完成；表單初始值與預設值相同，不能用欄位值判斷。
    const settingsLoaded = page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/settings/connections'),
    )
    await openAdminPage(page, '連線')
    await settingsLoaded
    const row = page.locator('tbody tr').filter({ hasText: 'public-alpha' })
    await expect(row).toHaveCount(1)
    const updated = page.getByTestId('connections-updated')
    await expect(updated).toContainText('最後更新：')
    const firstUpdate = await updated.textContent()
    const auto = page.getByTestId('connections-auto')
    await expect(auto).not.toBeChecked()
    // 預設關閉：時間前進也不發背景請求，已連線時間仍以本機時鐘增加。
    const loaded = lists
    const elapsed = await row.locator('td').nth(2).textContent()
    await page.clock.fastForward('01:00')
    expect(lists).toBe(loaded)
    await expect(row.locator('td').nth(2)).not.toHaveText(elapsed!)
    await expect(updated).toHaveText(firstUpdate!)
    // 開啟後 30 秒才更新一次。
    await auto.check()
    await page.clock.fastForward('00:29')
    expect(lists).toBe(loaded)
    items = [fakeConnection(first, 'public-alpha'), fakeConnection(randomUUID(), 'public-beta')]
    await page.clock.fastForward('00:01')
    await expect(page.locator('tbody tr').filter({ hasText: 'public-beta' })).toHaveCount(1)
    expect(lists).toBe(loaded + 1)
    // 網路失敗：保留舊資料、最後更新時間不變並標示可能過期。
    const goodUpdate = await updated.textContent()
    mode = 'fail'
    await page.clock.fastForward('00:30')
    await expect(page.getByTestId('connections-stale')).toBeVisible()
    await expect(row).toHaveCount(1)
    await expect(updated).toHaveText(goodUpdate!)
    mode = 'ok'
    // 確認中斷期間不發背景請求；中斷仍送原連線識別，已結束時不誤中斷其他列。
    await row.getByRole('button', { name: '中斷', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '中斷連線' })
    await expect(dialog).toBeVisible()
    items = [fakeConnection(randomUUID(), 'public-gamma')]
    const duringConfirm = lists
    await page.clock.fastForward('01:30')
    expect(lists).toBe(duringConfirm)
    const terminate = page.waitForRequest((request) => request.method() === 'POST')
    await dialog.getByRole('button', { name: '中斷', exact: true }).click()
    expect(new URL((await terminate).url()).pathname).toBe(
      base + '/api/v1/connections/' + first + '/terminate',
    )
    await expect(page.getByRole('alert'), failedRequests.join(' | ')).toContainText(
      '這個連線已經結束',
    )
    await expect(page.locator('tbody tr').filter({ hasText: 'public-gamma' })).toHaveCount(1)
    // 背景 401：停止自動更新、清空列表、不發續期，提示手動恢復。
    mode = 'deny'
    const beforeDeny = refreshes
    await page.clock.fastForward('00:30')
    await expect(page.getByTestId('connections-auth-lost')).toBeVisible()
    await expect(page.locator('tbody tr').filter({ hasText: 'public-gamma' })).toHaveCount(0)
    await expect(auto).not.toBeChecked()
    expect(refreshes).toBe(beforeDeny)
    const afterDeny = lists
    await page.clock.fastForward('02:00')
    expect(lists).toBe(afterDeny)
    // 手動重新整理是使用者明確操作，可恢復列表。
    mode = 'ok'
    await page
      .getByTestId('connections-auth-lost')
      .getByRole('button', { name: '重新整理', exact: true })
      .click()
    await expect(page.locator('tbody tr').filter({ hasText: 'public-gamma' })).toHaveCount(1)
    await expect(page.getByTestId('connections-auth-lost')).toHaveCount(0)
    // 開啟自動更新後離頁：排程停止，不再請求。
    await auto.check()
    await openAdminPage(page, '稽核')
    const afterLeave = lists
    await page.clock.fastForward('02:00')
    expect(lists).toBe(afterLeave)
  } finally {
    await fixture.context.dispose()
  }
})
