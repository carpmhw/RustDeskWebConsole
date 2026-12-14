import { expect, test } from '@playwright/test'
import { api, base, createFixture, loginUi, origin, password, resetStack } from './helpers/fixtures'

const longTargetName = 'public-development-workspace-'.repeat(4)

// 透過正式API建立公開metadata與明確ACL，不連線受控端，密碼僅留測試程序環境。
async function publicTarget(fixture: Awaited<ReturnType<typeof createFixture>>): Promise<void> {
  const server = await api<{ id: string }>(
    fixture.context,
    'servers',
    'POST',
    {
      name: 'public-development-server-'.repeat(4),
      id_server: 'long-public-development-server.example:21116',
      relay_server: 'long-public-development-relay.example:21117',
      public_key: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      transport: 'tcp',
      enabled: true,
      allow_private_network: false,
      version: 0,
    },
    fixture.admin.access_token,
  )
  const target = await api<{ id: string }>(
    fixture.context,
    'targets',
    'POST',
    {
      name: longTargetName,
      server_id: server.id,
      rustdesk_id: 'public-development-target-123456789',
      group_name: 'development-workspace-'.repeat(2),
      password,
    },
    fixture.admin.access_token,
  )
  const acl = await api<{ version: number }>(
    fixture.context,
    'targets/' + target.id + '/permissions',
    'GET',
    undefined,
    fixture.admin.access_token,
  )
  await api(
    fixture.context,
    'targets/' + target.id + '/permissions',
    'PUT',
    {
      version: acl.version,
      grants: [
        {
          role: 'viewer',
          user_id: null,
          can_connect: false,
          can_view_password: false,
          can_edit: false,
        },
        {
          role: 'operator',
          user_id: null,
          can_connect: true,
          can_view_password: true,
          can_edit: true,
        },
      ],
    },
    fixture.admin.access_token,
  )
}

// 真API案例依原正式安全設定重建隔離DB／KV，不以mock登入代替。
test.beforeEach(() => resetStack())

// 匿名頁仍須能調整顯示，但不得暴露管理導覽；已登入後集中到偏好頁。
test('header keeps anonymous restricted appearance access', async ({ page }) => {
  await page.goto(base + '/login')
  await expect(page.locator('.app-nav')).toHaveCount(0)
  // 頁首品牌圖示沿用分頁圖示，在各掛載路徑下都必須實際載入。
  const mark = page.locator('img.brand-mark')
  await expect(mark).toHaveJSProperty('complete', true)
  expect(await mark.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0)
  const disclosure = page.getByTestId('appearance-menu')
  await expect(disclosure).toBeVisible()
  // 原生popover：鍵盤開啟後Esc關閉並把焦點留在觸發鈕，再次開啟供後續調整。
  const trigger = disclosure.locator('.appearance-trigger')
  await trigger.focus()
  await page.keyboard.press('Enter')
  await expect(disclosure.getByLabel('語言')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(disclosure.getByLabel('語言')).toBeHidden()
  await expect(trigger).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(disclosure.getByLabel('語言')).toBeVisible()
  await disclosure.locator('[data-theme-choice="dark"]').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    const rect = await disclosure.locator('.display-preferences').boundingBox()
    expect(rect).not.toBeNull()
    expect(rect!.x).toBeGreaterThanOrEqual(0)
    expect(rect!.x + rect!.width).toBeLessThanOrEqual(width)
  }
})

for (const role of ['admin', 'operator', 'viewer'] as const) {
  // 導覽只沿真身分顯示，搬移偏好不得改admin與operator的servers邊界。
  test(`header keeps role gates and centralized preferences: ${role}`, async ({ page }) => {
    const fixture = await createFixture(role)
    try {
      await loginUi(page, fixture.user.username)
      const nav = page.locator('.app-nav')
      await expect(nav.getByRole('link', { name: '目標主機', exact: true })).toBeVisible()
      // 管理頁集中在系統管理選單，只有管理員看得到；展開後四個原有路由皆可用。
      const adminMenu = nav.getByRole('button', { name: '系統管理', exact: true })
      await expect(adminMenu).toHaveCount(role === 'admin' ? 1 : 0)
      if (role === 'admin') {
        await adminMenu.click()
        for (const label of ['RustDesk 伺服器', '使用者', '稽核', '連線'])
          await expect(
            page.locator('#admin-menu').getByRole('link', { name: label, exact: true }),
          ).toBeVisible()
        await page.keyboard.press('Escape')
      }
      await expect(page.locator('.header-actions [data-theme-choice]')).toHaveCount(0)
      await nav.getByRole('link', { name: '顯示偏好', exact: true }).click()
      await expect(page.locator('main .display-preferences')).toBeVisible()
      // 導覽選中項目用中性底與主要文字色，不再以強調色標示。
      await expect(nav.getByRole('link', { name: '顯示偏好', exact: true })).toHaveCSS(
        'color',
        await page.locator('body').evaluate((node) => getComputedStyle(node).color),
      )
      await expect(page.getByLabel('頁面時區')).toHaveCount(1)
      await expect(page.getByLabel('語言')).toHaveCount(1)
      await page.setViewportSize({ width: 1024, height: 900 })
      // 桌面臨界寬度需明確收合，不能把兩行導覽擠成過高header。
      expect(
        await page.locator('.app-header').evaluate((node) => node.getBoundingClientRect().height),
      ).toBeLessThanOrEqual(80)
      const toggle = page.getByTestId('navigation-toggle')
      await expect(toggle).toBeVisible()
      await toggle.click()
      await expect(nav.getByRole('link', { name: '目標主機', exact: true })).toBeVisible()
    } finally {
      await fixture.context.dispose()
    }
  })
}

// 未互動前不標示錯誤；空白送出由原生驗證擋下並聚焦第一欄，aria-invalid與:user-invalid樣式同步，修正後即清除。
test('login fields flag invalid state only after a submit attempt', async ({ page }) => {
  await page.goto(base + '/login')
  const username = page.getByLabel('帳號', { exact: true })
  await username.focus()
  await expect(username).toHaveAttribute('aria-invalid', 'false')
  await expect(username).toHaveCSS('box-shadow', 'none')
  await page.getByRole('button', { name: '登入', exact: true }).click()
  await expect(username).toBeFocused()
  await expect(username).toHaveAttribute('aria-invalid', 'true')
  await expect(username).not.toHaveCSS('box-shadow', 'none')
  await username.fill('someone')
  await expect(username).toHaveAttribute('aria-invalid', 'false')
  await expect(username).toHaveCSS('box-shadow', 'none')
})

// 登入表單需具可辨識的語義名稱，不因改版出現管理nav或第二套假登入。
test('anonymous and MFA surfaces have no management navigation', async ({ page }) => {
  await page.goto(base + '/login')
  await expect(page.getByRole('form', { name: '登入主控台', exact: true })).toBeVisible()
  await expect(page.locator('.app-nav')).toHaveCount(0)
  await expect(page.getByTestId('appearance-menu')).toBeVisible()
  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(
      false,
    )
    await expect(page.getByRole('button', { name: '登入', exact: true })).toBeVisible()
  }
})

for (const role of ['admin', 'operator', 'viewer'] as const) {
  // 總覽入口由真角色決定，不能用草圖假資料或新統計API取代。
  test(`overview links respect current role: ${role}`, async ({ page }) => {
    const fixture = await createFixture(role)
    try {
      await loginUi(page, fixture.user.username)
      const workspace = page.getByRole('navigation', { name: '工作區', exact: true })
      await expect(workspace).toBeVisible()
      for (const label of ['目標主機', '帳號安全', '顯示偏好'])
        await expect(workspace.getByRole('link', { name: label, exact: true })).toBeVisible()
      await expect(
        workspace.getByRole('link', { name: 'RustDesk 伺服器', exact: true }),
      ).toHaveCount(role === 'admin' ? 1 : 0)
      await expect(workspace.getByRole('link', { name: '使用者', exact: true })).toHaveCount(
        role === 'admin' ? 1 : 0,
      )
      for (const width of [375, 768, 1024, 1440]) {
        await page.setViewportSize({ width, height: 900 })
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1),
        ).toBe(false)
      }
      // 入口取得焦點時整列標示，與滑鼠懸停一致。
      await workspace.getByRole('link', { name: '目標主機', exact: true }).focus()
      expect(
        await workspace
          .getByRole('listitem')
          .first()
          .evaluate((node) => getComputedStyle(node).backgroundColor),
      ).not.toBe('rgba(0, 0, 0, 0)')
      await workspace.getByRole('link', { name: '目標主機', exact: true }).click()
      await expect(page).toHaveURL(origin + base + '/targets')
    } finally {
      await fixture.context.dispose()
    }
  })
}

for (const authenticated of [false, true]) {
  // 404入口仍交給原router guard，匿名不應因此直接進總覽。
  test(`not found returns through the original guard: ${authenticated ? 'authenticated' : 'anonymous'}`, async ({
    page,
  }) => {
    const fixture = authenticated ? await createFixture() : undefined
    try {
      if (fixture) await loginUi(page, fixture.user.username)
      await page.goto(base + '/missing-public-route')
      const home = page.getByRole('link', { name: '返回概覽', exact: true })
      await expect(home).toBeVisible()
      await expect(home).toHaveClass(/primary/)
      await home.click()
      if (authenticated) await expect(page).toHaveURL(origin + base + '/')
      // 匿名返回保留原guard的安全next路由，不要求移除既有query。
      else
        await expect(page).toHaveURL(
          (url) => url.pathname === base + '/login' && url.searchParams.get('next') === 'overview',
        )
    } finally {
      await fixture?.context.dispose()
    }
  })
}

// 長資料與文字200%放大只允許表格內捲動，已啟用不得假裝已探測健康。
test('long management rows keep actions reachable', async ({ page }) => {
  const fixture = await createFixture('admin')
  try {
    await publicTarget(fixture)
    await loginUi(page, fixture.user.username)
    await page.goto(base + '/targets')
    const row = page.locator('tbody tr').filter({ hasText: longTargetName })
    await expect(row).toHaveCount(1)
    for (const width of [375, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(
        false,
      )
      await expect(page.locator('.table-scroll')).toHaveCSS('overflow-x', 'auto')
      // 管理操作收在列選單：觸發鈕可捲入視窗，展開後刪除項目位於top layer且在視窗內。
      const menu = row.getByRole('button', { name: `「${longTargetName}」的更多操作`, exact: true })
      await menu.scrollIntoViewIfNeeded()
      await expect(menu).toBeInViewport()
      await menu.click()
      await expect(row.getByRole('button', { name: '刪除', exact: true })).toBeInViewport()
      await page.keyboard.press('Escape')
    }
    await page.goto(base + '/preferences')
    await page.getByLabel('語言').selectOption('en')
    await page.goto(base + '/targets')
    await expect(row).toHaveCount(1)
    await page.setViewportSize({ width: 375, height: 900 })
    // 固定讀完原始字級再放大，避免繼承值連乘或保存DOM內容。
    await page.evaluate(() => {
      const sizes = Array.from(
        document.querySelectorAll<HTMLElement>('main, main *'),
        (element) => ({ element, size: parseFloat(getComputedStyle(element).fontSize) }),
      )
      for (const { element, size } of sizes) element.style.fontSize = size * 2 + 'px'
    })
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(
      false,
    )
    await row.getByRole('link', { name: /^Connect to “/ }).scrollIntoViewIfNeeded()
    await expect(row.getByRole('link', { name: /^Connect to “/ })).toBeInViewport()
    await page.goto(base + '/servers')
    const saved = page.locator('tbody tr').filter({ hasText: 'public-development-server-' })
    await expect(saved.locator('.status-pill--neutral')).toHaveText('Enabled')
    await expect(page.getByTestId('probe-result')).toHaveCount(0)
  } finally {
    await fixture.context.dispose()
  }
})

for (const role of ['admin', 'operator', 'viewer'] as const) {
  // ACL與role ceiling必須保留；主要連線、敏感reveal與危險刪除仍各自可辨識。
  test(`danger actions remain distinct from primary connect: ${role}`, async ({ page }) => {
    const fixture = await createFixture(role)
    try {
      await publicTarget(fixture)
      await loginUi(page, fixture.user.username)
      await page.goto(base + '/targets')
      const row = page.locator('tbody tr').filter({ hasText: longTargetName })
      await expect(row).toHaveCount(1)
      const allowed = role !== 'viewer'
      const connect = row.getByRole('link', {
        name: `連線到「${longTargetName}」（在新分頁開啟）`,
        exact: true,
      })
      await expect(connect).toHaveCount(allowed ? 1 : 0)
      // 次要操作只在列選單內；viewer沒有任何獲准項目時不呈現選單。
      const menu = row.getByRole('button', { name: `「${longTargetName}」的更多操作`, exact: true })
      await expect(menu).toHaveCount(allowed ? 1 : 0)
      if (allowed) await menu.click()
      await expect(row.getByRole('button', { name: '顯示密碼', exact: true })).toHaveCount(
        allowed ? 1 : 0,
      )
      await expect(row.getByRole('button', { name: '目標權限', exact: true })).toHaveCount(
        role === 'admin' ? 1 : 0,
      )
      const remove = row.getByRole('button', { name: '刪除', exact: true })
      await expect(remove).toHaveCount(allowed ? 1 : 0)
      if (allowed) {
        await expect(connect).toHaveClass(/primary/)
        await expect(connect).toHaveAttribute('target', '_blank')
        await expect(connect).toHaveAttribute('rel', 'noopener noreferrer')
        expect(new URL((await connect.getAttribute('href')) ?? '', page.url()).search).toBe('')
        await expect(remove).toHaveClass(/danger/)
        await expect(page.getByRole('button', { name: '刪除所選', exact: true })).toHaveCount(0)
      }
    } finally {
      await fixture.context.dispose()
    }
  })
}

// 尚未啟用MFA不能用成功綠色或勾選圖示誤導已受保護。
test('security state distinguishes disabled protection from success', async ({ page }) => {
  const fixture = await createFixture()
  try {
    await loginUi(page, fixture.user.username)
    await page.goto(base + '/security')
    await expect(page.locator('.page-intro .status-pill')).toHaveText('尚未啟用')
    await expect(page.locator('.page-intro .status-pill')).toHaveClass(/warning/)
  } finally {
    await fixture.context.dispose()
  }
})

// 使用原有非法UUID拒絕路徑驗真正App／Console布局收尾，不建立RustDesk attempt或成功捷徑。
test('console chrome restores navigation without a remote attempt', async ({ page }) => {
  const fixture = await createFixture()
  let attempts = 0
  let workers = 0
  // 任何WS均先攔截，這個管理UI案例不得建立真串流。
  await page.routeWebSocket('**', (socket) => {
    attempts++
    socket.close()
  })
  // 只允許登入與列表頁既有metadata；detail／ticket／assist等都拒絕並只記計數。
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (
      path.includes('/api/v1/auth/') ||
      // 登入後落在總覽會讀取本人工作區摘要；唯讀且不建立遠端連線。
      (path.endsWith('/api/v1/me/workspace') && route.request().method() === 'GET') ||
      path.endsWith('/api/v1/health') ||
      path.endsWith('/api/v1/targets') ||
      path.endsWith('/api/v1/servers/available')
    )
      await route.continue()
    else {
      attempts++
      await route.abort()
    }
  })
  // constructor不應先啟Worker，僅留安全個數。
  page.on('worker', () => {
    workers++
  })
  try {
    await loginUi(page, fixture.user.username)
    await page.goto(base + '/console/not-a-uuid')
    await expect(page.locator('[data-error-code="connection_failed"]')).toBeVisible()
    await expect(page.getByTestId('console-streaming')).toHaveCount(0)
    await expect(page.getByTestId('console-clipboard-send')).toBeDisabled()
    await expect(page.getByTestId('console-clipboard-copy')).toBeDisabled()
    // 僅檢查原本存在但未開啟的空dialog外觀／名稱，不啟動clipboard操作。
    await expect(page.getByTestId('console-clipboard-dialog')).toHaveCSS('border-radius', '14px')
    await expect(page.getByTestId('console-clipboard-dialog')).toHaveAttribute(
      'aria-label',
      '傳送本機文字',
    )
    const canvas = (await page.getByTestId('console-canvas').elementHandle())!
    await page.getByTestId('console-focus-mode').click()
    await expect(page.locator('.app-header')).not.toBeVisible()
    expect(
      await canvas.evaluate(
        (node) => node === document.querySelector('[data-testid="console-canvas"]'),
      ),
    ).toBe(true)
    await page.getByTestId('console-toolbar-toggle').click()
    await expect(page.getByTestId('console-end')).toBeVisible()
    await page.getByRole('link', { name: '目標主機', exact: true }).click()
    await expect(page).toHaveURL(origin + base + '/targets')
    await expect(page.locator('.app-header')).toBeVisible()
    expect(attempts).toBe(0)
    expect(workers).toBe(0)
  } finally {
    await fixture.context.dispose()
  }
})

// 真實Console.vue在1920×1080：工具列單列、畫面用滿；專注模式隱藏頁尾但保留h1、目標主機與結束。
test('console surface fills 1920x1080 and focus mode hides the footer', async ({ page }) => {
  const fixture = await createFixture()
  let attempts = 0
  let workers = 0
  // 任何WS均先攔截，版面案例不得建立真串流。
  await page.routeWebSocket('**', (socket) => {
    attempts++
    socket.close()
  })
  // 只允許登入與列表metadata，其餘API拒絕並計數。
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (
      path.includes('/api/v1/auth/') ||
      // 登入後落在總覽會讀取本人工作區摘要；唯讀且不建立遠端連線。
      (path.endsWith('/api/v1/me/workspace') && route.request().method() === 'GET') ||
      path.endsWith('/api/v1/health') ||
      path.endsWith('/api/v1/targets') ||
      path.endsWith('/api/v1/servers/available')
    )
      await route.continue()
    else {
      attempts++
      await route.abort()
    }
  })
  // 只留Worker個數，不讀內容。
  page.on('worker', () => {
    workers++
  })
  try {
    await page.setViewportSize({ width: 1920, height: 1080 })
    await loginUi(page, fixture.user.username)
    await page.goto(base + '/console/not-a-uuid')
    await expect(page.locator('[data-error-code="connection_failed"]')).toBeVisible()
    const viewport = page.getByTestId('console-viewport')
    expect((await viewport.boundingBox())!.width).toBeGreaterThanOrEqual(1860)
    expect(
      (await page.locator('.console-workspace-toolbar').boundingBox())!.height,
    ).toBeLessThanOrEqual(64)
    // 錯誤狀態含錯誤框與重試列，門檻依2026-11-03實測（623）校準；串流狀態門檻由UI harness驗。
    const normal = (await viewport.boundingBox())!.height
    expect(normal).toBeGreaterThanOrEqual(600)
    await expect(page.locator('.app-footer')).toBeVisible()
    await page.getByTestId('console-focus-mode').click()
    await expect(page.locator('.app-footer')).not.toBeVisible()
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1)
    expect(
      (await page.getByRole('heading', { level: 1 }).boundingBox())!.width,
    ).toBeLessThanOrEqual(1)
    await expect(page.getByRole('link', { name: '目標主機', exact: true })).toBeVisible()
    await page.getByTestId('console-toolbar-toggle').click()
    await expect(page.getByTestId('console-end')).toBeVisible()
    await expect
      .poll(async () => (await viewport.boundingBox())!.height)
      .toBeGreaterThanOrEqual(normal + 150)
    expect(attempts).toBe(0)
    expect(workers).toBe(0)
  } finally {
    await fixture.context.dispose()
  }
})

// 窄版管理員以鍵盤展開導覽與系統管理：Escape 回焦觸發鈕，切頁後選單收合並標示目前所在區塊。
test('administration menu is keyboard operable on narrow screens', async ({ page }) => {
  const fixture = await createFixture('admin')
  try {
    await page.setViewportSize({ width: 375, height: 800 })
    await loginUi(page, fixture.user.username)
    await page.getByTestId('navigation-toggle').click()
    const trigger = page.getByRole('button', { name: '系統管理', exact: true })
    const menu = page.locator('#admin-menu')
    await trigger.focus()
    await page.keyboard.press('Enter')
    await expect(menu).toBeVisible()
    await page.keyboard.press('Tab')
    await expect(menu.getByRole('link', { name: 'RustDesk 伺服器', exact: true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await expect(trigger).toBeFocused()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await expect(menu.getByRole('link', { name: '使用者', exact: true })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(origin + base + '/users')
    await expect(menu).toBeHidden()
    // 窄版切頁後導覽收合；重新展開時系統管理鈕標示目前位於管理區。
    await expect(trigger).toBeHidden()
    await page.getByTestId('navigation-toggle').click()
    await expect(trigger).toHaveClass(/is-current/)
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(
      false,
    )
  } finally {
    await fixture.context.dispose()
  }
})
