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

// 每個案例使用全新 backend／DB／KV。
test.beforeEach(() => resetStack())

// 建立公開測試伺服器，只用正式管理 API。
async function createServer(context: APIRequestContext, token: string): Promise<string> {
  const server = await api<{ id: string }>(
    context,
    'servers',
    'POST',
    {
      name: 'workspace-server',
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

// 以帳密登入取得指定帳號的 access token，只在測試程序記憶體使用。
async function tokenFor(context: APIRequestContext, username: string): Promise<string> {
  const grant = await api<{ access_token: string }>(context, 'auth/login', 'POST', {
    username,
    password,
  })
  return grant.access_token
}

// 讀取總覽摘要中的數字，只回傳公開計數文字。
async function summary(page: Page, label: string): Promise<string> {
  return (
    (await page
      .getByTestId('workspace-summary')
      .locator('div')
      .filter({ has: page.getByText(label, { exact: true }) })
      .locator('dd')
      .textContent()) ?? ''
  ).trim()
}

// 同帳號兩個隔離瀏覽器環境同步收藏；另一個能看到同目標的帳號沒有收藏；撤權後重讀即排除。
test('favorites sync across devices and stay isolated per account', async ({ page, browser }) => {
  const fixture = await createFixture('operator')
  const second = await browser.newContext({ baseURL: origin, acceptDownloads: false })
  const peerContext = await browser.newContext({ baseURL: origin, acceptDownloads: false })
  try {
    const server = await createServer(fixture.context, fixture.admin.access_token)
    const name = 'workspace-' + randomUUID()
    const target = await api<{ id: string }>(
      fixture.context,
      'targets',
      'POST',
      { name, server_id: server, rustdesk_id: 'workspace-1' },
      fixture.admin.access_token,
    )
    await api(
      fixture.context,
      'targets/' + target.id + '/permissions',
      'PUT',
      {
        version: 1,
        grants: [
          { role: 'operator', can_connect: true, can_view_password: false, can_edit: false },
        ],
      },
      fixture.admin.access_token,
    )
    const peer = await createUser(
      fixture.context,
      fixture.admin.access_token,
      'peer-' + randomUUID().replaceAll('-', ''),
      'operator',
    )
    // 裝置一：在目標頁收藏，成功後星號切換為已收藏。
    await loginUi(page, fixture.user.username)
    await page.goto(base + '/targets')
    const star = page.getByRole('button', { name: `收藏「${name}」`, exact: true })
    await star.click()
    const unstar = page.getByRole('button', { name: `取消收藏「${name}」`, exact: true })
    await expect(unstar).toHaveAttribute('aria-pressed', 'true')
    // 裝置二：同帳號開啟總覽即看到收藏。
    const device = await second.newPage()
    await loginUi(device, fixture.user.username)
    await expect(device.getByTestId('workspace-favorites')).toContainText(name)
    expect(await summary(device, '我的最愛')).toBe('1')
    // 另一帳號看得到同目標，但不會因此有收藏。
    const peerPage = await peerContext.newPage()
    await loginUi(peerPage, peer.username)
    await expect(peerPage.getByTestId('workspace-summary')).toBeVisible()
    await expect.poll(() => summary(peerPage, '可見目標')).toBe('1')
    expect(await summary(peerPage, '我的最愛')).toBe('0')
    await peerPage.goto(base + '/targets')
    await expect(
      peerPage.getByRole('button', { name: `收藏「${name}」`, exact: true }),
    ).toHaveAttribute('aria-pressed', 'false')
    // 撤權後裝置二重新讀取，收藏與可見計數都排除該目標。
    await api(
      fixture.context,
      'targets/' + target.id + '/permissions',
      'PUT',
      { version: 2, grants: [] },
      fixture.admin.access_token,
    )
    await device.reload()
    await expect(device.getByTestId('workspace-favorites')).not.toContainText(name)
    await expect.poll(() => summary(device, '我的最愛')).toBe('0')
    expect(await summary(device, '可見目標')).toBe('0')
  } finally {
    await second.close()
    await peerContext.close()
    await fixture.context.dispose()
  }
})

// `/` 聚焦快速搜尋並導向目標頁，關鍵字不進網址；輸入欄、組字中與主控台頁不攔截；一般帳號不呼叫管理 API。
test('quick search shortcut focuses search without capturing editable input', async ({ page }) => {
  const fixture = await createFixture('operator')
  try {
    const admin: string[] = []
    // 只記錄管理 API 路徑，不擷取內容。
    page.on('request', (request) => {
      if (/\/api\/v1\/(connections|admin\/.*)$/.test(new URL(request.url()).pathname))
        admin.push(request.method())
    })
    await loginUi(page, fixture.user.username)
    await expect(page.getByTestId('workspace-summary')).toBeVisible()
    await expect(page.getByTestId('operations-overview')).toHaveCount(0)
    const search = page.getByLabel('快速搜尋目標', { exact: true })
    await expect(page.locator('#overview-search-hint kbd')).toHaveText('/')
    // 組字中的 `/` 不攔截。
    await page.evaluate(() =>
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: '/', isComposing: true, bubbles: true }),
      ),
    )
    await expect(search).not.toBeFocused()
    await page.keyboard.press('/')
    await expect(search).toBeFocused()
    // 在輸入欄內的 `/` 是一般字元。
    await page.keyboard.type('abc/def')
    await expect(search).toHaveValue('abc/def')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(origin + base + '/targets')
    await expect(page.getByLabel('搜尋', { exact: true })).toHaveValue('abc/def')
    expect(page.url()).not.toContain('abc')
    // 目標頁沒有此快捷鍵：按 `/` 不會跳到總覽搜尋，也不出錯。
    await page.getByRole('heading', { name: '目標主機', exact: true }).click()
    await page.keyboard.press('/')
    await expect(page.getByLabel('搜尋', { exact: true })).not.toBeFocused()
    await page.goto(base + '/console/not-a-uuid')
    await page.keyboard.press('/')
    await expect(page.locator('[data-error-code="connection_failed"]')).toBeVisible()
    expect(admin).toEqual([])
  } finally {
    await fixture.context.dispose()
  }
})

// 最近連線：在此瀏覽器隱藏後重開仍隱藏且不刪除；清除需確認，只清本人最近、不影響收藏；部分失敗可重試。
test('recent connections can be hidden locally and cleared explicitly', async ({ page }) => {
  const fixture = await createFixture('operator')
  try {
    const server = await createServer(fixture.context, fixture.admin.access_token)
    const token = await tokenFor(fixture.context, fixture.user.username)
    const names = ['recent-a', 'recent-b'].map((value) => value + '-' + randomUUID().slice(0, 8))
    for (const name of names) {
      const target = await api<{ id: string }>(
        fixture.context,
        'targets',
        'POST',
        { name, server_id: server, rustdesk_id: name },
        token,
      )
      // 以正式 API 模擬首次呈現後的回報；真實主控台另由影像 runner 驗證。
      await api(fixture.context, 'me/workspace/recent/' + target.id, 'POST', {}, token)
      await api(fixture.context, 'me/workspace/favorites/' + target.id, 'PUT', {}, token)
    }
    await loginUi(page, fixture.user.username)
    const recent = page.getByTestId('workspace-recent')
    await expect(recent).toContainText(names[1]!)
    await expect(recent).toContainText(names[0]!)
    // 偏好只存此瀏覽器的布林值，不含任何目標資料。
    await page.goto(base + '/preferences')
    await page.getByTestId('show-recent').uncheck()
    expect(
      await page.evaluate(() =>
        Object.keys(localStorage)
          .filter((key) => key === 'rdweb.showRecent')
          .map((key) => localStorage.getItem(key)),
      ),
    ).toEqual(['0'])
    expect(
      await page.evaluate(
        (values) =>
          Object.keys(localStorage).every(
            (key) => !values.some((value) => (localStorage.getItem(key) ?? '').includes(value)),
          ),
        names,
      ),
    ).toBe(true)
    await page.goto(base + '/')
    await expect(page.getByTestId('workspace-recent-hidden')).toBeVisible()
    await page.reload()
    await expect(page.getByTestId('workspace-recent-hidden')).toBeVisible()
    // 隱藏不刪除：伺服器仍保有紀錄。
    const kept = await api<{ recent: unknown[] }>(
      fixture.context,
      'me/workspace',
      'GET',
      undefined,
      token,
    )
    expect(kept.recent.length).toBe(2)
    await page.goto(base + '/preferences')
    await page.getByTestId('show-recent').check()
    await page.goto(base + '/')
    // 清除需確認；取消不刪，確認後清空但收藏保留。
    await recent.getByRole('button', { name: '清除最近連線', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
    await expect(recent).toContainText(names[0]!)
    await recent.getByRole('button', { name: '清除最近連線', exact: true }).click()
    await page
      .getByRole('dialog')
      .getByRole('button', { name: '清除最近連線', exact: true })
      .click()
    await expect(recent).toContainText('尚無最近連線。')
    await expect(page.getByTestId('workspace-favorites')).toContainText(names[0]!)
    // 工作區讀取失敗時顯示可重試錯誤，角色入口與目標頁仍可使用。
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/me/workspace'),
      (route) => route.fulfill({ status: 503, json: { code: 'service_unavailable' } }),
      { times: 1 },
    )
    await page.reload()
    await expect(page.getByTestId('workspace-error')).toBeVisible()
    await page
      .getByTestId('workspace-error')
      .getByRole('button', { name: '重試', exact: true })
      .click()
    await expect(page.getByTestId('workspace-error')).toHaveCount(0)
    await expect(page.getByTestId('workspace-favorites')).toContainText(names[1]!)
    await page
      .getByRole('navigation', { name: '工作區', exact: true })
      .getByRole('link', { name: '目標主機', exact: true })
      .click()
    await expect(page).toHaveURL(origin + base + '/targets')
    // 收藏同步失敗時星號維持原狀並提示。
    await page.route(
      (url) => url.pathname.includes('/api/v1/me/workspace/favorites/'),
      (route) => route.fulfill({ status: 503, json: { code: 'service_unavailable' } }),
      { times: 1 },
    )
    const unstar = page.getByRole('button', { name: `取消收藏「${names[0]}」`, exact: true })
    await unstar.click()
    await expect(page.getByRole('alert')).toBeVisible()
    await expect(unstar).toHaveAttribute('aria-pressed', 'true')
  } finally {
    await fixture.context.dispose()
  }
})

// 讀取中離頁：晚到的工作區回應不得造成錯誤；同頁登出換帳號後只顯示新帳號的個人資料。
test('workspace reads are cancelled on leave and follow the signed-in account', async ({
  page,
}) => {
  const fixture = await createFixture('operator')
  const errors: string[] = []
  // 只計數執行期錯誤，不收集訊息內容。
  page.on('pageerror', () => errors.push('runtime'))
  try {
    const server = await createServer(fixture.context, fixture.admin.access_token)
    const token = await tokenFor(fixture.context, fixture.user.username)
    const name = 'switch-' + randomUUID().slice(0, 8)
    const target = await api<{ id: string }>(
      fixture.context,
      'targets',
      'POST',
      { name, server_id: server, rustdesk_id: name },
      token,
    )
    await api(fixture.context, 'me/workspace/favorites/' + target.id, 'PUT', {}, token)
    const other = await createUser(
      fixture.context,
      fixture.admin.access_token,
      'switch-' + randomUUID().replaceAll('-', ''),
      'operator',
    )
    await loginUi(page, fixture.user.username)
    await expect(page.getByTestId('workspace-favorites')).toContainText(name)
    // 暫留下一次工作區讀取，離頁後才放行。
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    let held: () => void = () => {}
    const arrived = new Promise<void>((resolve) => (held = resolve))
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/me/workspace'),
      async (route) => {
        held()
        await gate
        await route.continue().catch(() => undefined)
      },
      { times: 1 },
    )
    await page.reload()
    await arrived
    await page
      .getByRole('navigation', { name: '導覽', exact: true })
      .getByRole('link', { name: '目標主機', exact: true })
      .click()
    await expect(page.getByRole('heading', { name: '目標主機', exact: true })).toBeVisible()
    release()
    await page.unrouteAll({ behavior: 'wait' })
    await expect(page.getByTestId('workspace-favorites')).toHaveCount(0)
    // 同頁登出換帳號：只看到新帳號自己的（空）收藏。
    await logoutUi(page)
    await loginUi(page, other.username)
    await expect(page.getByTestId('workspace-summary')).toBeVisible()
    await expect(page.getByTestId('workspace-favorites')).toContainText('尚未收藏任何目標')
    await expect(page.getByTestId('workspace-favorites')).not.toContainText(name)
    expect(errors).toEqual([])
  } finally {
    await fixture.context.dispose()
  }
})
