import { expect, test, type Page } from '@playwright/test'
import { api, base, createFixture, loginUi, resetStack } from './helpers/fixtures'

// 每輪只重建本輪核准的管理fixture，不改正式quota或建立遠端連線。
test.beforeEach(() => resetStack())

// 僅回傳幾何／公開主題狀態，不擷取認證頁DOM或敏感文字。
async function checkLayout(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(
    false,
  )
}

// 八頁沿真正auth／router，在兩語系／深淺／四寬度下檢查布局；主控台僅非法UUID拒絕狀態。
test('all non-streaming pages adapt to both locales themes and four widths', async ({ page }) => {
  const fixture = await createFixture('admin')
  let attempts = 0
  let workers = 0
  let layouts = 0
  // 阻斷所有WS，錯誤匯入連線流程只能讓本案例失敗，不能真的操作受控端。
  await page.routeWebSocket('**', (socket) => {
    attempts++
    socket.close()
  })
  // 只放行本管理矩陣需要的auth、health、server、target列表、本人工作區與作用中連線摘要metadata。
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (
      path.includes('/api/v1/auth/') ||
      (path.endsWith('/api/v1/me/workspace') && route.request().method() === 'GET') ||
      (path.endsWith('/api/v1/connections') && route.request().method() === 'GET') ||
      path.endsWith('/api/v1/health') ||
      path.endsWith('/api/v1/targets') ||
      path.endsWith('/api/v1/servers') ||
      path.endsWith('/api/v1/servers/available')
    )
      await route.continue()
    else {
      attempts++
      await route.abort()
    }
  })
  // 不保留Worker內容或message，只驗零attempt場景沒有意外啟動它。
  page.on('worker', () => {
    workers++
  })
  try {
    await page.goto(base + '/login')
    const appearance = page.getByTestId('appearance-menu')
    await appearance.locator('.appearance-trigger').click()
    await appearance.locator('[data-theme-choice="system"]').click()
    for (const locale of ['zh-TW', 'en']) {
      await appearance.getByLabel(/^(語言|Language)$/).selectOption(locale)
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        for (const width of [375, 768, 1024, 1440]) {
          await page.setViewportSize({ width, height: 900 })
          await checkLayout(page, theme)
          layouts++
        }
      }
    }
    await appearance.getByLabel('Language').selectOption('zh-TW')
    await loginUi(page, fixture.user.username)
    for (const locale of ['zh-TW', 'en']) {
      await page.goto(base + '/preferences')
      await page.getByLabel(/^(語言|Language)$/).selectOption(locale)
      await page.locator('[data-theme-choice="system"]').click()
      for (const path of [
        '/',
        '/targets',
        '/servers',
        '/security',
        '/preferences',
        '/missing-public-route',
        '/console/not-a-uuid',
      ]) {
        await page.goto(base + path)
        for (const theme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: theme })
          for (const width of [375, 768, 1024, 1440]) {
            await page.setViewportSize({ width, height: 900 })
            await checkLayout(page, theme)
            layouts++
            if (path.startsWith('/console/')) {
              await expect(page.locator('[data-error-code="connection_failed"]')).toBeVisible()
              await page.getByTestId('console-focus-mode').click()
              await checkLayout(page, theme)
              layouts++
              await expect(page.locator('.app-header')).not.toBeVisible()
              // 專注模式的浮動工具列收合時仍保留展開與中斷入口。
              await expect(page.getByTestId('console-toolbar-toggle')).toBeVisible()
              await expect(page.getByTestId('console-end')).toBeVisible()
              await page.getByTestId('console-focus-mode').click()
              await expect(page.locator('.app-header')).toBeVisible()
            }
          }
        }
      }
    }
    expect(attempts).toBe(0)
    expect(workers).toBe(0)
    // 唯一矩陣輸出為實際計數，不包含帳號、票證、DOM或遠端內容。
    console.log(
      'workspace_layout_matrix_observed,' +
        JSON.stringify({ layouts, remoteAttempts: attempts, workers }),
    )
  } finally {
    await fixture.context.dispose()
  }
})

// 目標清單在390px改為精簡列表、桌面保留表格；兩語系兩主題下只量幾何與可見性，不擷取DOM內容。
test('target list uses a compact list on narrow screens and a table on desktop', async ({
  page,
}) => {
  const fixture = await createFixture('admin')
  try {
    const server = await api<{ id: string }>(
      fixture.context,
      'servers',
      'POST',
      {
        name: 'layout-server',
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
    await api(
      fixture.context,
      'targets',
      'POST',
      {
        name: 'layout-target-' + 'narrow-'.repeat(6),
        server_id: server.id,
        rustdesk_id: 'layout-123456789',
        group_name: 'layout-group',
      },
      fixture.admin.access_token,
    )
    await loginUi(page, fixture.user.username)
    for (const locale of ['zh-TW', 'en']) {
      await page.goto(base + '/preferences')
      await page.getByLabel(/^(語言|Language)$/).selectOption(locale)
      await page.locator('[data-theme-choice="system"]').click()
      await page.goto(base + '/targets')
      const row = page.locator('tbody tr').filter({ hasText: 'layout-group' })
      await expect(row).toHaveCount(1)
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        await page.setViewportSize({ width: 390, height: 844 })
        await checkLayout(page, theme)
        // 名稱、ID、群組與連線不需橫捲即完整位於視窗寬度內。
        for (const part of [
          row.locator('.target-name'),
          row.locator('.target-id'),
          row.locator('.target-group'),
          row.locator('.row-actions a'),
        ]) {
          await expect(part).toBeVisible()
          const box = (await part.boundingBox())!
          expect(box.x >= 0 && box.x + box.width <= 390).toBe(true)
        }
        await expect(page.locator('.target-table thead')).toBeHidden()
        await expect(row.locator('.target-secondary').first()).toBeHidden()
        // 主要觸控目標至少44×44 CSS px。
        for (const target of [
          row.locator('.row-actions a'),
          row.locator('.row-actions > .favorite-toggle'),
          row.locator('.row-actions > button[popovertarget]'),
          row.locator('.target-check'),
          row.locator('summary'),
          page.locator('.filter-toggle'),
          page.locator('.list-menu-trigger'),
        ]) {
          const box = (await target.boundingBox())!
          expect(box.width >= 44 && box.height >= 44).toBe(true)
        }
        // 篩選預設收合，展開後可見；次要欄位收在詳細資料。
        const toggle = page.locator('.filter-toggle')
        await expect(page.locator('#target-filters')).toBeHidden()
        await toggle.click()
        await expect(toggle).toHaveAttribute('aria-expanded', 'true')
        await expect(page.locator('#target-filters')).toBeVisible()
        await checkLayout(page, theme)
        await toggle.click()
        await row.locator('summary').click()
        await expect(row.locator('.target-detail-list')).toBeVisible()
        await checkLayout(page, theme)
        await row.locator('summary').click()
        // 桌面保留表格欄位，窄版專用控制不呈現。
        await page.setViewportSize({ width: 1024, height: 900 })
        await checkLayout(page, theme)
        await expect(page.locator('.target-table thead')).toBeVisible()
        await expect(row.locator('.target-secondary').first()).toBeVisible()
        await expect(row.locator('.target-more')).toBeHidden()
        await expect(page.locator('.filter-toggle')).toBeHidden()
        await expect(page.locator('#target-filters')).toBeVisible()
      }
    }
  } finally {
    await fixture.context.dispose()
  }
})
