import { expect, test, type Page, type Request } from '@playwright/test'
import {
  api,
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

// 管理員從導覽進入稽核頁，看到自己的登入紀錄、可篩選、匯出含兩種時間欄的 CSV，並經再驗證修改保留天數。
test('admin views, filters and exports audit and changes retention', async ({ page }) => {
  const fixture = await createFixture('admin')
  try {
    await loginUi(page, fixture.user.username)
    // 首次載入完成前不得顯示「沒有紀錄」，避免誤導；延遲回應以觀察載入中的畫面。
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    await page.route('**/api/v1/audit?*', async (route) => {
      await held
      await route.continue()
    })
    await openAdminPage(page, '稽核')
    await expect(page.getByRole('heading', { name: '稽核紀錄', exact: true })).toBeVisible()
    await expect(page.getByText('這段期間沒有符合條件的紀錄。', { exact: true })).toHaveCount(0)
    // 放行後之後的查詢不再延遲（held 已完成）。
    release()
    await expect(page).toHaveURL(origin + base + '/audit')
    await expect(page.getByRole('heading', { name: '稽核紀錄', exact: true })).toBeVisible()
    const rows = page.locator('tbody tr')
    const ownLogin = rows.filter({ hasText: fixture.user.username }).filter({ hasText: '登入' })
    // 稽核由背景佇列寫入：以重新查詢等待自己的登入紀錄出現，不用固定等待。
    await expect(async () => {
      await page.getByRole('button', { name: '查詢', exact: true }).click()
      await expect(ownLogin.first()).toBeVisible({ timeout: 1000 })
    }).toPass({ timeout: 15000 })
    await page.getByLabel('動作', { exact: true }).selectOption('ConnectionEnded')
    await page.getByRole('button', { name: '查詢', exact: true }).click()
    await expect(page.getByText('這段期間沒有符合條件的紀錄。', { exact: true })).toBeVisible()
    await page.getByLabel('動作', { exact: true }).selectOption('Login')
    await page.getByRole('button', { name: '查詢', exact: true }).click()
    await expect(ownLogin.first()).toBeVisible()
    await expect(page.getByText(/^第 1 頁 · 共 \d+ 筆$/)).toBeVisible()
    await expect(page.getByRole('button', { name: '下一頁', exact: true })).toBeDisabled()
    // CSV 內容取自回應本身；下載只確認固定檔名。
    const exported = page.waitForResponse((response) =>
      response.url().includes('/api/v1/audit/export'),
    )
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: '匯出 CSV', exact: true }).click()
    const csv = await (await exported).text()
    expect((await download).suggestedFilename()).toBe('audit.csv')
    expect(csv.split('\r\n')[0]).toContain('"time_utc","time_local(Asia/Taipei)"')
    expect(csv).toContain(fixture.user.username)
    // 保留天數：預設 365；延長不出現刪除警告，需再驗證才儲存；縮短時提示不可復原。
    const retention = page.getByTestId('audit-retention')
    const days = retention.getByLabel('保留天數', { exact: true })
    await expect(days).toHaveValue('365')
    // 與其他單欄表單一樣限寬 560px。
    expect((await days.boundingBox())!.width).toBeLessThanOrEqual(560)
    await days.fill('400')
    await retention.getByRole('button', { name: '儲存', exact: true }).click()
    await expect(retention.getByText(/^縮短為/)).toHaveCount(0)
    expect(
      (await retention.getByLabel('目前密碼', { exact: true }).boundingBox())!.width,
    ).toBeLessThanOrEqual(560)
    await fillPrivate(retention.getByLabel('目前密碼', { exact: true }), password)
    const saved = page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/settings/audit'),
    )
    await retention.getByRole('button', { name: '確認', exact: true }).click()
    expect((await saved).status()).toBe(200)
    await expect(retention.getByText('已儲存。', { exact: true })).toBeVisible()
    await page.reload()
    await expect(
      page.getByTestId('audit-retention').getByLabel('保留天數', { exact: true }),
    ).toHaveValue('400')
    await page.getByTestId('audit-retention').getByLabel('保留天數', { exact: true }).fill('200')
    await page
      .getByTestId('audit-retention')
      .getByRole('button', { name: '儲存', exact: true })
      .click()
    await expect(
      page
        .getByTestId('audit-retention')
        .getByText('縮短為 200 天後，下一次自動清除會刪除更舊的紀錄，且無法復原。', {
          exact: true,
        }),
    ).toBeVisible()
    await page
      .getByTestId('audit-retention')
      .getByRole('button', { name: '取消', exact: true })
      .click()
    await expect(
      page.getByTestId('audit-retention').getByLabel('保留天數', { exact: true }),
    ).toHaveValue('400')
    // 窄螢幕下表格在自己的容器捲動，頁面不水平溢出。
    await page.setViewportSize({ width: 390, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    // 列標頭（時間）在表格容器捲到最右側後仍固定於起始側，保留該列識別。
    const scroller = page.locator('.table-scroll').first()
    await scroller.evaluate((node) => node.scrollTo({ left: node.scrollWidth }))
    expect(await scroller.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0)
    const rowHeader = page.locator('tbody tr').first().getByRole('rowheader')
    const scrollerBox = (await scroller.boundingBox())!
    expect(Math.abs((await rowHeader.boundingBox())!.x - scrollerBox.x)).toBeLessThanOrEqual(1)
    await scroller.evaluate((node) => node.scrollTo({ left: 0 }))
    // 窄螢幕的動作欄不逐字折行：單一儲存格維持一行高。
    const action = page.locator('tbody tr').first().locator('th, td').nth(2)
    const lineHeight = parseFloat(
      await action.evaluate((node) => getComputedStyle(node).lineHeight),
    )
    expect(await action.evaluate((node) => node.getBoundingClientRect().height)).toBeLessThan(
      lineHeight * 2 + 2 * 16,
    )
  } finally {
    await fixture.context.dispose()
  }
})

// 非管理員看不到稽核導覽，直接開網址也被導回概覽。
test('non-admins cannot reach the audit page', async ({ page }) => {
  const fixture = await createFixture('operator')
  try {
    await loginUi(page, fixture.user.username)
    await expect(
      page.locator('.app-nav').getByRole('link', { name: '目標主機', exact: true }),
    ).toBeVisible()
    await expect(
      page.locator('.app-nav').getByRole('link', { name: '稽核', exact: true }),
    ).toHaveCount(0)
    await page.goto(base + '/audit')
    await expect(page).toHaveURL(origin + base + '/')
  } finally {
    await fixture.context.dispose()
  }
})

// 只取稽核列表或匯出請求的公開查詢參數，不保存回應內容。
function auditQuery(request: Request): URLSearchParams {
  return new URL(request.url()).searchParams
}

// 等待下一個稽核列表請求並回傳其查詢參數。
async function nextList(page: Page, action: () => Promise<void>): Promise<URLSearchParams> {
  const request = page.waitForRequest((value) =>
    new URL(value.url()).pathname.endsWith('/api/v1/audit'),
  )
  await action()
  return auditQuery(await request)
}

// 以與畫面相同的 Intl 設定格式化 UTC 時間，比對摘要是否使用顯示時區與語系。
async function formatted(page: Page, value: string, zone: string, locale: string): Promise<string> {
  return page.evaluate(
    ([iso, timeZone, lang]) =>
      new Intl.DateTimeFormat(lang, {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      })
        .format(new Date(iso!))
        .replace(/\s+/g, ' '),
    [value, zone, locale],
  )
}

// 建立超過一頁的目標變更紀錄，讓翻頁可實際驗證；只用正式 API。
async function seedTargetChanges(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  count: number,
): Promise<void> {
  const server = await api<{ id: string }>(
    fixture.context,
    'servers',
    'POST',
    {
      name: 'audit-server',
      id_server: 'server.example:21116',
      relay_server: 'relay.example:21117',
      public_key: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      transport: 'tcp',
      enabled: true,
      allow_private_network: false,
      version: 0,
    },
    fixture.admin.access_token,
  )
  for (let index = 0; index < count; index++)
    await api(
      fixture.context,
      'targets',
      'POST',
      { name: 'audit-' + index, server_id: server.id, rustdesk_id: 'audit-' + index },
      fixture.admin.access_token,
    )
}

// 翻頁與匯出沿用已成功查詢的 UTC 起訖與條件；未送出的草稿只提示，不影響匯出，匯出不帶頁碼。
test('audit paging and export reuse the applied query', async ({ page }) => {
  const fixture = await createFixture('admin')
  try {
    await seedTargetChanges(fixture, 55)
    await loginUi(page, fixture.user.username)
    await openAdminPage(page, '稽核')
    await page.getByLabel('動作', { exact: true }).selectOption('TargetChanged')
    // 稽核由背景佇列寫入：重新查詢直到超過一頁，不用固定等待。
    let applied = new URLSearchParams()
    await expect(async () => {
      applied = await nextList(page, () =>
        page.getByRole('button', { name: '查詢', exact: true }).click(),
      )
      await expect(page.getByRole('button', { name: '下一頁', exact: true })).toBeEnabled({
        timeout: 1000,
      })
    }).toPass({ timeout: 20000 })
    expect(applied.get('action')).toBe('TargetChanged')
    const next = await nextList(page, () =>
      page.getByRole('button', { name: '下一頁', exact: true }).click(),
    )
    expect([next.get('from'), next.get('to'), next.get('action'), next.get('page')]).toEqual([
      applied.get('from'),
      applied.get('to'),
      'TargetChanged',
      '2',
    ])
    await expect(page.getByText(/^第 2 頁 · 共 \d+ 筆$/)).toBeVisible()
    // 草稿改成失敗但未查詢：提示有未套用變更，匯出仍是原條件且不帶頁碼。
    await page.getByLabel('結果', { exact: true }).selectOption('Failure')
    await expect(page.getByTestId('audit-pending')).toBeVisible()
    const exported = page.waitForRequest((value) =>
      new URL(value.url()).pathname.endsWith('/api/v1/audit/export'),
    )
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: '匯出 CSV', exact: true }).click()
    const query = auditQuery(await exported)
    await download
    expect([query.get('from'), query.get('to'), query.get('action')]).toEqual([
      applied.get('from'),
      applied.get('to'),
      'TargetChanged',
    ])
    expect(query.has('result')).toBe(false)
    expect(query.has('page')).toBe(false)
    expect(query.get('time_zone')).toBe('Asia/Taipei')
    // 摘要以顯示時區與語系呈現已套用的起訖。
    await expect(page.getByTestId('audit-applied')).toContainText(
      await formatted(page, applied.get('to')!, 'Asia/Taipei', 'zh-TW'),
    )
  } finally {
    await fixture.context.dispose()
  }
})

// 使用者選項與列表錯誤分開：選項失敗可單獨重試；列表首次失敗不可匯出，之後失敗保留上次結果。
test('audit separates option and list failures with retry', async ({ page }) => {
  const fixture = await createFixture('admin')
  try {
    await loginUi(page, fixture.user.username)
    // 使用者選項第一次讀取失敗，列表首次查詢也失敗；只攔截各自一次。
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/users'),
      (route) => route.fulfill({ status: 503, json: { code: 'service_unavailable' } }),
      { times: 1 },
    )
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/audit'),
      (route) => route.fulfill({ status: 503, json: { code: 'service_unavailable' } }),
      { times: 1 },
    )
    await openAdminPage(page, '稽核')
    await expect(page.getByTestId('audit-users-error')).toBeVisible()
    await expect(page.getByRole('button', { name: '匯出 CSV', exact: true })).toBeDisabled()
    await expect(page.getByText('這段期間沒有符合條件的紀錄。', { exact: true })).toHaveCount(0)
    await page.getByTestId('audit-retry').click()
    const rows = page.locator('tbody tr')
    await expect(rows.first()).toBeVisible()
    await expect(page.getByRole('button', { name: '匯出 CSV', exact: true })).toBeEnabled()
    // 重試選項不清空列表，也不改變已套用條件。
    const summary = await page.getByTestId('audit-summary').textContent()
    await page
      .getByTestId('audit-users-error')
      .getByRole('button', { name: '重試', exact: true })
      .click()
    await expect(page.getByTestId('audit-users-error')).toHaveCount(0)
    await expect(
      page
        .getByLabel('使用者', { exact: true })
        .locator('option', { hasText: fixture.user.username }),
    ).toHaveCount(1)
    await expect(page.getByTestId('audit-summary')).toHaveText(summary!)
    const before = await rows.count()
    // 之後的查詢失敗：保留上次成功的列表與條件並提示重試。
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/audit'),
      (route) => route.fulfill({ status: 503, json: { code: 'service_unavailable' } }),
      { times: 1 },
    )
    await page.getByLabel('結果', { exact: true }).selectOption('Failure')
    await page.getByRole('button', { name: '查詢', exact: true }).click()
    await expect(page.getByTestId('audit-retry')).toBeVisible()
    await expect(rows).toHaveCount(before)
    await expect(page.getByTestId('audit-summary')).toHaveText(summary!)
    await expect(page.getByTestId('audit-pending')).toBeVisible()
    // 英文介面與 UTC 時區下摘要同樣依偏好呈現。
    await page.goto(base + '/preferences')
    await page.getByLabel('語言', { exact: true }).selectOption('en')
    await page.getByLabel('Display time zone', { exact: true }).selectOption('UTC')
    const applied = await nextList(page, () => page.goto(base + '/audit').then(() => undefined))
    await expect(page.getByTestId('audit-applied')).toContainText(
      await formatted(page, applied.get('to')!, 'UTC', 'en'),
    )
    await expect(page.getByTestId('audit-applied')).toContainText('Showing:')
  } finally {
    await fixture.context.dispose()
  }
})
