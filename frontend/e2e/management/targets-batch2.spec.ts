import { expect, test, type Locator } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import {
  createUser,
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

// 管理矩陣保留真正API與隔離stack，不增加production test bypass。
test.beforeEach(() => resetStack())

// 列管理操作收在具名選單；以鍵盤展開，確保選單項目只在使用者明確開啟後出現。
async function openRowMenu(row: Locator, name: string): Promise<void> {
  const trigger = row.getByRole('button', { name: `「${name}」的更多操作`, exact: true })
  await trigger.focus()
  await trigger.press('Enter')
  await expect(row.locator('.target-menu')).toBeVisible()
}

// 目標表單與metadata CSV／批刪實際呼叫後端，沒有auth mock。
test('operator edits targets and transfers metadata through the UI', async ({ page }) => {
  const fixture = await createFixture()
  const wrong: string[] = []
  const errors: string[] = []
  // 只記HTTP pathname，不能把query／body或任何憑證寫入report。
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (base && url.origin === origin && !url.pathname.startsWith(base + '/'))
      wrong.push(url.pathname)
  })
  // 錯誤僅布林計數，不收集可能含動態內容的message。
  page.on('pageerror', () => errors.push('runtime'))
  // CSP違規只計數，涵蓋動態dialog／下載而不收集事件URL或原始內容。
  await page.addInitScript(() => {
    const state = window as Window & { managementCspErrors: number }
    state.managementCspErrors = 0
    // 標準事件監測不改CSP或production權限。
    document.addEventListener('securitypolicyviolation', () => state.managementCspErrors++)
  })
  try {
    const server = await api<{ id: string }>(
      fixture.context,
      'servers',
      'POST',
      {
        name: 'fixture-server',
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
    await loginUi(page, fixture.user.username)
    const navigation = await page.goto(base + '/targets')
    expect(navigation?.headers()['content-security-policy']).toContain("frame-ancestors 'none'")
    await expect(page.getByRole('heading', { name: '目標主機', exact: true }).first()).toBeVisible()
    await page.getByRole('button', { name: '新增目標', exact: true }).click()
    const name = 'ui-target-' + randomUUID()
    await page.getByLabel('目標名稱', { exact: true }).fill(name)
    await page.getByLabel('伺服器', { exact: true }).selectOption(server.id)
    await page.getByLabel('RustDesk ID', { exact: true }).fill('123456789')
    await page.getByRole('dialog').getByLabel('群組', { exact: true }).fill('work')
    await page.getByLabel('密碼設定', { exact: true }).selectOption('replace')
    await fillPrivate(page.getByLabel('目標固定密碼', { exact: true }), password)
    await page.getByRole('button', { name: '保存目標', exact: true }).click()
    const row = page.locator('tbody tr').filter({ hasText: name })
    await expect(row).toHaveCount(1)
    // 連線入口直接可見，名稱含目標與新分頁提示；管理項目在展開選單前不可見。
    await expect(
      row.getByRole('link', { name: `連線到「${name}」（在新分頁開啟）`, exact: true }),
    ).toHaveAttribute('target', '_blank')
    await expect(row.getByRole('button', { name: '編輯', exact: true })).toHaveCount(0)
    // Escape關閉選單並回焦觸發鈕；從選單開啟的編輯取消後同樣回到觸發鈕。
    const rowMenu = row.getByRole('button', { name: `「${name}」的更多操作`, exact: true })
    await openRowMenu(row, name)
    await page.keyboard.press('Escape')
    await expect(row.locator('.target-menu')).toBeHidden()
    await expect(rowMenu).toBeFocused()
    await openRowMenu(row, name)
    await row.getByRole('button', { name: '編輯', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
    await expect(rowMenu).toBeFocused()
    await openRowMenu(row, name)
    await row.getByRole('button', { name: '編輯', exact: true }).click()
    await page.getByLabel('目標名稱', { exact: true }).fill(name + '-updated')
    await page.getByRole('button', { name: '保存目標', exact: true }).click()
    const updated = page.locator('tbody tr').filter({ hasText: name + '-updated' })
    await expect(updated).toHaveCount(1)
    // 保存後讀到新Version，焦點回到同一目標的選單鈕。
    await expect(
      updated.getByRole('button', { name: `「${name}-updated」的更多操作`, exact: true }),
    ).toBeFocused()
    // Operator不是admin，選單不得出現目標權限。
    await openRowMenu(updated, name + '-updated')
    await expect(updated.getByRole('button', { name: '目標權限', exact: true })).toHaveCount(0)
    // Owner operator的保持密碼更新後仍可reauth，正式TTL真正等待30秒。
    await updated.getByRole('button', { name: '顯示密碼', exact: true }).click()
    await fillPrivate(page.getByLabel('目前密碼', { exact: true }), password)
    const revealed = page.waitForResponse((response) => response.url().endsWith('/password/reveal'))
    await page.getByRole('button', { name: '驗證並顯示', exact: true }).click()
    expect((await revealed).status()).toBe(200)
    // 只檢查布林，不能把真正密碼放入report。
    await page.waitForFunction(() => {
      const input = document.querySelector('[data-testid=revealed-password]')
      return input instanceof HTMLInputElement && input.value.length > 0
    })
    // Production期限沒有測試縮短開關，亦檢查不能提早在較短TTL通過。
    const revealStarted = Date.now()
    await page.waitForFunction(
      () => document.querySelector('[data-testid=revealed-password]') === null,
      {},
      { timeout: 35000 },
    )
    expect(Date.now() - revealStarted >= 29000).toBe(true)
    await expect(page.getByRole('status').filter({ hasText: '已自動遮蔽' })).toBeVisible()
    await page.getByRole('button', { name: '關閉', exact: true }).click()
    // 另一位admin已改資料時，舊editor必須收到409，不可自動覆寫。
    await openRowMenu(updated, name + '-updated')
    await updated.getByRole('button', { name: '編輯', exact: true }).click()
    const current = await api<{ items: Array<{ id: string; version: number }> }>(
      fixture.context,
      'targets',
      'GET',
      undefined,
      fixture.admin.access_token,
    )
    const target = current.items[0]!
    await api(
      fixture.context,
      'targets/' + target.id,
      'PUT',
      {
        name: name + '-updated',
        server_id: server.id,
        rustdesk_id: '123456789',
        group_name: 'work',
        version: target.version,
      },
      fixture.admin.access_token,
    )
    await page.getByRole('button', { name: '保存目標', exact: true }).click()
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('版本')
    await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
    await page.getByRole('button', { name: '搜尋', exact: true }).click()
    await page.setViewportSize({ width: 390, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    // 窄螢幕下篩選收合鈕與CSV工具共用同一左緣。
    const filterX = (await page.getByRole('button', { name: '篩選', exact: true }).boundingBox())!.x
    const csvTools = page.getByRole('button', { name: 'CSV 工具', exact: true })
    expect(Math.abs((await csvTools.boundingBox())!.x - filterX)).toBeLessThanOrEqual(1)
    await csvTools.click()
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: '匯出 CSV', exact: true }).click()
    expect((await download).suggestedFilename()).toBe('targets.csv')
    // 匯入改為按鈕樣式的 label：鍵盤聚焦隱藏的檔案輸入時，按鈕外框必須可見，且與選單內其他按鈕同高。
    await csvTools.click()
    await page.getByLabel('匯入 CSV 檔案', { exact: true }).focus()
    await expect(page.locator('.file-button')).toHaveCSS('outline-style', 'solid')
    const exportHeight = await page
      .getByRole('button', { name: '匯出 CSV', exact: true })
      .evaluate((node) => node.getBoundingClientRect().height)
    expect(
      await page.locator('.file-button').evaluate((node) => node.getBoundingClientRect().height),
    ).toBe(exportHeight)
    await page.getByLabel('匯入 CSV 檔案', { exact: true }).setInputFiles({
      name: 'targets.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(
        'server_id,name,rustdesk_id,group_name,tags,notes\r\n' +
          server.id +
          ',imported-fixture,other-id,work,[],public-note\r\n',
      ),
    })
    await expect(page.getByRole('status').filter({ hasText: '已匯入 1' })).toBeVisible()
    await expect(page.locator('tbody tr').filter({ hasText: 'imported-fixture' })).toHaveCount(1)
    // 沒有選取時不顯示批次列；選取兩筆後顯示數量，取消選取後隱藏。
    const batch = page.getByRole('group', { name: '批次操作', exact: true })
    await expect(batch).toHaveCount(0)
    for (const checkbox of await page.locator('tbody input[type=checkbox]').all())
      await checkbox.check()
    await expect(batch).toContainText('已選取 2 個目標')
    await batch.getByRole('button', { name: '取消選取', exact: true }).click()
    await expect(batch).toHaveCount(0)
    await expect(page.locator('tbody input[type=checkbox]:checked')).toHaveCount(0)
    // 換頁或重新查詢會清空選取，不能對舊Version執行刪除。
    for (const checkbox of await page.locator('tbody input[type=checkbox]').all())
      await checkbox.check()
    await page.getByRole('button', { name: '篩選', exact: true }).click()
    await page.getByRole('button', { name: '搜尋', exact: true }).click()
    await expect(batch).toHaveCount(0)
    // 選取條件只包含安全target名稱，不涉及password或token。
    for (const checkbox of await page.locator('tbody input[type=checkbox]').all())
      await checkbox.check()
    // 選取後遭另一位管理員改版，批刪全拒絕並刷新／清選取，不能沿用舊Version。
    const latest = await api<{ items: Array<{ id: string; version: number; name: string }> }>(
      fixture.context,
      'targets',
      'GET',
      undefined,
      fixture.admin.access_token,
    )
    const edited = latest.items.find((item) => item.id === target.id)!
    await api(
      fixture.context,
      'targets/' + edited.id,
      'PUT',
      {
        name: name + '-updated',
        server_id: server.id,
        rustdesk_id: '123456789',
        group_name: 'work',
        version: edited.version,
      },
      fixture.admin.access_token,
    )
    await page.getByRole('button', { name: '刪除所選', exact: true }).click()
    await page
      .getByRole('dialog', { name: '確認刪除' })
      .getByRole('button', { name: '刪除', exact: true })
      .click()
    await expect(page.getByRole('alert')).toContainText('版本')
    await expect(page.getByRole('button', { name: '刪除所選', exact: true })).toHaveCount(0)
    await expect(page.locator('tbody input[type=checkbox]:checked')).toHaveCount(0)
    await expect(page.locator('tbody tr').filter({ hasText: name })).toHaveCount(1)
    await expect(page.locator('tbody tr').filter({ hasText: 'imported-fixture' })).toHaveCount(1)
    // 重新選取最新版本後才可再次送出，不自動重送破壞性操作。
    for (const checkbox of await page.locator('tbody input[type=checkbox]').all())
      await checkbox.check()
    await page.getByRole('button', { name: '刪除所選', exact: true }).click()
    await page
      .getByRole('dialog', { name: '確認刪除' })
      .getByRole('button', { name: '刪除', exact: true })
      .click()
    await expect(page.locator('tbody tr').filter({ hasText: name })).toHaveCount(0)
    await expect(page.locator('tbody tr').filter({ hasText: 'imported-fixture' })).toHaveCount(0)
    await page.setViewportSize({ width: 390, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(wrong.length).toBe(0)
    expect(errors.length).toBe(0)
    expect(
      await page.evaluate(
        () => (window as Window & { managementCspErrors: number }).managementCspErrors,
      ),
    ).toBe(0)
  } finally {
    await fixture.context.dispose()
  }
})

// Reveal真正30秒消失、關閉清proof；ACL仍由admin與backend角色ceiling限制。
test('administrator grants metadata and reveal clears after thirty seconds', async ({
  page,
  context,
}) => {
  const fixture = await createFixture('admin')
  try {
    const server = await api<{ id: string }>(
      fixture.context,
      'servers',
      'POST',
      {
        name: 'fixture-server',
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
    const target = await api<{ id: string }>(
      fixture.context,
      'targets',
      'POST',
      { name: 'reveal-fixture', server_id: server.id, rustdesk_id: '123456789', password },
      fixture.admin.access_token,
    )
    await loginUi(page, fixture.user.username)
    await page.goto(base + '/targets')
    const row = page.locator('tbody tr').filter({ hasText: 'reveal-fixture' })
    await expect(row).toHaveCount(1)
    // Admin選單含全部獲准項目，敏感顯示仍須重新驗證。
    await openRowMenu(row, 'reveal-fixture')
    for (const action of ['編輯', '顯示密碼', '目標權限', '刪除'])
      await expect(row.getByRole('button', { name: action, exact: true })).toBeVisible()
    await row.getByRole('button', { name: '顯示密碼', exact: true }).click()
    await fillPrivate(page.getByLabel('目前密碼', { exact: true }), password)
    const revealed = page
      .waitForResponse((response) => response.url().endsWith('/password/reveal'), { timeout: 5000 })
      .catch(async () => {
        // 診斷只包含DOM狀態布林，不擷取proof／password／body或header。
        const state = await page.evaluate(() => {
          const input = document.querySelector('#reveal-proof-password')
          return {
            dialog: document.querySelectorAll('dialog[open]').length,
            proofEmpty: input instanceof HTMLInputElement ? input.value.length === 0 : null,
            valid: input instanceof HTMLInputElement ? input.validity.valid : null,
            revealed: document.querySelector('[data-testid=revealed-password]') !== null,
          }
        })
        throw new Error('Reveal response missing: ' + JSON.stringify(state))
      })
    await page.getByRole('button', { name: '驗證並顯示', exact: true }).click()
    expect((await revealed).status()).toBe(200)
    // 只斷言布林，不把真實密碼放入expect的錯誤report。
    await page.waitForFunction(
      () => {
        const value = document.querySelector('[data-testid=revealed-password]')
        return value instanceof HTMLInputElement && value.value.length > 0
      },
      {},
      { timeout: 5000 },
    )
    await test.step('wait for the real reveal deadline', async () => {
      await page.waitForFunction(
        () => document.querySelector('[data-testid=revealed-password]') === null,
        {},
        { timeout: 35000 },
      )
    })
    await expect(page.getByRole('status').filter({ hasText: '已自動遮蔽' })).toBeVisible()
    await page.getByRole('button', { name: '關閉', exact: true }).click()
    await expect(
      row.getByRole('button', { name: '「reveal-fixture」的更多操作', exact: true }),
    ).toBeFocused()
    // 刪除確認取消後不刪除，焦點回到選單鈕。
    await openRowMenu(row, 'reveal-fixture')
    await row.getByRole('button', { name: '刪除', exact: true }).click()
    await page
      .getByRole('dialog', { name: '確認刪除' })
      .getByRole('button', { name: '取消', exact: true })
      .click()
    await expect(row).toHaveCount(1)
    await expect(
      row.getByRole('button', { name: '「reveal-fixture」的更多操作', exact: true }),
    ).toBeFocused()
    await openRowMenu(row, 'reveal-fixture')
    await row.getByRole('button', { name: '目標權限', exact: true }).click()
    await page.getByRole('button', { name: '新增授權', exact: true }).click()
    await page.getByLabel('授權角色', { exact: true }).selectOption('role:viewer')
    await page.getByRole('button', { name: '保存權限', exact: true }).click()
    const reader = await createUser(
      fixture.context,
      fixture.admin.access_token,
      'reader-' + randomUUID().replaceAll('-', ''),
      'viewer',
    )
    const viewer = await context.browser()!.newContext({ baseURL: origin, acceptDownloads: false })
    try {
      const viewerPage = await viewer.newPage()
      await loginUi(viewerPage, reader.username)
      await viewerPage.goto(base + '/targets')
      await expect(
        viewerPage.locator('tbody tr').filter({ hasText: 'reveal-fixture' }),
      ).toHaveCount(1)
      expect(await viewerPage.getByRole('button', { name: '顯示密碼', exact: true }).count()).toBe(
        0,
      )
      expect(await viewerPage.getByRole('button', { name: '新增目標', exact: true }).count()).toBe(
        0,
      )
      expect(await viewerPage.getByRole('button', { name: '目標權限', exact: true }).count()).toBe(
        0,
      )
      // Viewer沒有任何獲准列操作或連線，不呈現空選單。
      expect(await viewerPage.locator('tbody .target-menu').count()).toBe(0)
      expect(await viewerPage.locator('tbody').getByRole('link').count()).toBe(0)
      await viewerPage.goto(base + '/servers')
      await expect(viewerPage.getByRole('heading', { name: '概覽', exact: true })).toBeVisible()
      // 同一viewer session下一次查詢即受撤銷ACL限制，不需要重登入。
      await openRowMenu(row, 'reveal-fixture')
      await row.getByRole('button', { name: '目標權限', exact: true }).click()
      await page.getByRole('dialog').getByRole('button', { name: '刪除', exact: true }).click()
      await page.getByRole('button', { name: '保存權限', exact: true }).click()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await viewerPage.goto(base + '/targets')
      await expect(viewerPage.getByRole('heading', { name: '目標主機', exact: true })).toBeVisible()
      await expect(
        viewerPage.locator('tbody tr').filter({ hasText: 'reveal-fixture' }),
      ).toHaveCount(0)
    } finally {
      await viewer.close()
    }
    expect(target.id.length > 0).toBe(true)
  } finally {
    await fixture.context.dispose()
  }
})

// 跨頁群組建議、已套用條件、零筆分類、失敗重試、反序完成與離頁取消；延遲只用手動放行的閘門，不用固定等待。
test('target list applies group search and keeps query states distinct', async ({ page }) => {
  const fixture = await createFixture('admin')
  const errors: string[] = []
  const wrong: string[] = []
  // 錯誤僅布林計數，不收集可能含動態內容的message。
  page.on('pageerror', () => errors.push('runtime'))
  // 群組建議與列表查詢都必須帶執行期前綴；只記pathname，不記query或body。
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (base && url.origin === origin && !url.pathname.startsWith(base + '/'))
      wrong.push(url.pathname)
  })
  try {
    await loginUi(page, fixture.user.username)
    // 尚未建立任何目標時才是「沒有可見目標」，不與篩選零筆混用。
    await page.goto(base + '/targets')
    await expect(page.getByText('沒有可見目標。', { exact: true })).toBeVisible()
    const server = await api<{ id: string }>(
      fixture.context,
      'servers',
      'POST',
      {
        name: 'fixture-server',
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
    // 21筆common讓清單分成兩頁，far-group只存在於排序最後、第二頁才有的目標。
    for (let index = 0; index < 21; index++)
      await api(
        fixture.context,
        'targets',
        'POST',
        {
          name: 'item-' + String(index).padStart(2, '0'),
          server_id: server.id,
          rustdesk_id: 'item-' + index,
          group_name: 'common',
        },
        fixture.admin.access_token,
      )
    await api(
      fixture.context,
      'targets',
      'POST',
      { name: 'zz-last', server_id: server.id, rustdesk_id: 'zz-last', group_name: 'far-group' },
      fixture.admin.access_token,
    )
    await page.reload()
    await expect(page.locator('tbody tr').filter({ hasText: 'zz-last' })).toHaveCount(0)
    // 群組片段建議來自所有可見目標，不受目前分頁限制。
    const groupInput = page.getByLabel('群組', { exact: true })
    const suggested = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith('/api/v1/targets/groups') &&
        new URL(response.url()).searchParams.get('q') === 'far',
    )
    await groupInput.fill('far')
    expect((await suggested).status()).toBe(200)
    await expect(page.locator('#target-group-options option[value="far-group"]')).toHaveCount(1)
    await groupInput.fill('far-group')
    await page.getByRole('button', { name: '搜尋', exact: true }).click()
    const farRow = page.locator('tbody tr').filter({ hasText: 'zz-last' })
    await expect(farRow).toHaveCount(1)
    await expect(page.getByText('第 1 頁 · 共 1 個目標', { exact: true })).toBeVisible()
    // 連線連結位於執行期前綴下，且不帶任何query。
    const connectHref = new URL(
      (await farRow
        .getByRole('link', { name: '連線到「zz-last」（在新分頁開啟）', exact: true })
        .getAttribute('href'))!,
      page.url(),
    )
    expect(connectHref.pathname.startsWith(base + '/console/')).toBe(true)
    expect(connectHref.search).toBe('')
    // 手動輸入完整群組；換頁與CSV沿用已套用條件，不受尚未送出的草稿影響。
    await groupInput.fill('common')
    await page.getByRole('button', { name: '搜尋', exact: true }).click()
    await expect(page.getByText('第 1 頁 · 共 21 個目標', { exact: true })).toBeVisible()
    await groupInput.fill('draft-only')
    const nextPage = page.waitForRequest((request) =>
      new URL(request.url()).pathname.endsWith('/api/v1/targets'),
    )
    await page.getByRole('button', { name: '下一頁', exact: true }).click()
    const nextQuery = new URL((await nextPage).url()).searchParams
    expect([nextQuery.get('group'), nextQuery.get('page')]).toEqual(['common', '2'])
    await expect(page.locator('tbody tr').filter({ hasText: 'item-20' })).toHaveCount(1)
    await page.getByRole('button', { name: 'CSV 工具', exact: true }).click()
    const exported = page.waitForRequest((request) =>
      new URL(request.url()).pathname.endsWith('/api/v1/targets/export'),
    )
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: '匯出 CSV', exact: true }).click()
    expect(new URL((await exported).url()).searchParams.get('group')).toBe('common')
    await download
    // 有條件但無結果時提示查無符合項目，清除後回到未篩選第一頁並回焦搜尋欄。
    await page.getByLabel('搜尋', { exact: true }).fill('no-such-target')
    await groupInput.fill('')
    await page.getByRole('button', { name: '搜尋', exact: true }).click()
    const filteredEmpty = page.getByRole('cell').filter({ hasText: '沒有符合目前篩選條件的目標。' })
    await expect(filteredEmpty).toBeVisible()
    await expect(page.getByText('沒有可見目標。', { exact: true })).toHaveCount(0)
    await filteredEmpty.getByRole('button', { name: '清除篩選', exact: true }).click()
    await expect(page.getByText('第 1 頁 · 共 22 個目標', { exact: true })).toBeVisible()
    await expect(page.getByLabel('搜尋', { exact: true })).toBeFocused()
    await expect(page.getByLabel('搜尋', { exact: true })).toHaveValue('')
    // 讀取中只報讀載入狀態，不顯示任何零筆訊息；放行後才呈現結果。
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    // 只攔截本頁列表查詢並等待閘門，其餘請求照常。
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/targets'),
      async (route) => {
        await gate
        await route.continue().catch(() => undefined)
      },
    )
    await page.reload()
    await expect(page.getByRole('status').filter({ hasText: '正在載入目標…' })).toBeVisible()
    await expect(page.getByText('沒有可見目標。', { exact: true })).toHaveCount(0)
    await expect(page.locator('.target-state-row')).toHaveCount(0)
    release()
    await expect(page.locator('tbody tr').filter({ hasText: 'item-00' })).toHaveCount(1)
    await page.unrouteAll({ behavior: 'wait' })
    // 失敗時提供重試，不顯示沒有目標；重試成功後恢復列表。
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/targets'),
      (route) => route.fulfill({ status: 503, body: '' }),
      { times: 1 },
    )
    await page.getByRole('button', { name: '搜尋', exact: true }).click()
    const failedRow = page.locator('.target-state-row')
    await expect(failedRow.getByRole('alert')).toBeVisible()
    await expect(page.locator('tbody tr').filter({ hasText: 'item-00' })).toHaveCount(0)
    await expect(page.getByText('沒有可見目標。', { exact: true })).toHaveCount(0)
    await failedRow.getByRole('button', { name: '重試', exact: true }).click()
    await expect(page.locator('tbody tr').filter({ hasText: 'item-00' })).toHaveCount(1)
    // 反序完成：較早送出的查詢晚到時不得覆蓋最新結果。
    let releaseOld: () => void = () => {}
    const oldGate = new Promise<void>((resolve) => (releaseOld = resolve))
    let oldHeld: () => void = () => {}
    const oldArrived = new Promise<void>((resolve) => (oldHeld = resolve))
    // 只拖住q=item的較早查詢，較新的zz查詢直接放行。
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/targets') && url.searchParams.get('q') === 'item',
      async (route) => {
        oldHeld()
        await oldGate
        await route.continue().catch(() => undefined)
      },
    )
    await page.getByLabel('搜尋', { exact: true }).fill('item')
    await page.getByRole('button', { name: '搜尋', exact: true }).click()
    await oldArrived
    await page.getByLabel('搜尋', { exact: true }).fill('zz')
    await page.getByLabel('搜尋', { exact: true }).press('Enter')
    await expect(page.getByText('第 1 頁 · 共 1 個目標', { exact: true })).toBeVisible()
    const oldFinished = page.waitForResponse(
      (response) => new URL(response.url()).searchParams.get('q') === 'item',
    )
    releaseOld()
    await oldFinished
    await expect(page.locator('tbody tr').filter({ hasText: 'zz-last' })).toHaveCount(1)
    await expect(page.locator('tbody tr').filter({ hasText: 'item-00' })).toHaveCount(0)
    await page.unrouteAll({ behavior: 'wait' })
    // 離頁取消：讀取中離開後晚到回應不得恢復舊資料或造成錯誤。
    let releaseLeave: () => void = () => {}
    const leaveGate = new Promise<void>((resolve) => (releaseLeave = resolve))
    let leaveHeld: () => void = () => {}
    const leaveArrived = new Promise<void>((resolve) => (leaveHeld = resolve))
    // 攔住離頁前最後一次列表查詢，離頁後才放行。
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/targets'),
      async (route) => {
        leaveHeld()
        await leaveGate
        await route.continue().catch(() => undefined)
      },
    )
    await page.getByRole('button', { name: '搜尋', exact: true }).click()
    await leaveArrived
    await openAdminPage(page, 'RustDesk 伺服器')
    await expect(
      page.getByRole('heading', { level: 1, name: 'RustDesk 伺服器', exact: true }),
    ).toBeVisible()
    releaseLeave()
    await page.unrouteAll({ behavior: 'wait' })
    await expect(page.locator('.target-table')).toHaveCount(0)
    await expect(page.getByText('正在載入目標…', { exact: true })).toHaveCount(0)
    expect(errors.length).toBe(0)
    expect(wrong.length).toBe(0)
  } finally {
    await fixture.context.dispose()
  }
})

// 活動欄位：本人時間、管理摘要、無紀錄、零條與讀取失敗各自分開；降級後同一帳號不再看到管理欄位。
test('target list shows activity by role and keeps evidence states distinct', async ({ page }) => {
  const fixture = await createFixture('admin')
  const note = 'public-activity-note'
  try {
    const server = await api<{ id: string }>(
      fixture.context,
      'servers',
      'POST',
      {
        name: 'fixture-server',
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
    const ids: string[] = []
    for (const name of ['act-used', 'act-idle']) {
      const target = await api<{ id: string }>(
        fixture.context,
        'targets',
        'POST',
        { name, server_id: server.id, rustdesk_id: name, notes: note },
        fixture.admin.access_token,
      )
      ids.push(target.id)
      await api(
        fixture.context,
        `targets/${target.id}/permissions`,
        'PUT',
        {
          version: 1,
          grants: [
            { role: 'operator', can_connect: true, can_view_password: false, can_edit: false },
          ],
        },
        fixture.admin.access_token,
      )
    }
    const own = await api<{ access_token: string }>(fixture.context, 'auth/login', 'POST', {
      username: fixture.user.username,
      password,
    })
    await api(fixture.context, 'me/workspace/recent/' + ids[0], 'POST', {}, own.access_token)
    await loginUi(page, fixture.user.username)
    await page.goto(base + '/targets')
    const used = page.locator('tbody tr').filter({ hasText: 'act-used' })
    const idle = page.locator('tbody tr').filter({ hasText: 'act-idle' })
    const asOf = page.getByTestId('target-activity-as-of')
    const stamp = /\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}/
    // 後端真實資料：有本人紀錄、無本人紀錄、零條連線與沒有結束紀錄。
    await expect(used.locator('.target-activity')).toContainText('我的最近連線')
    await expect(used.locator('.target-activity')).toContainText(stamp)
    await expect(idle.locator('.target-activity')).not.toContainText(stamp)
    for (const row of [used, idle]) {
      await expect(row.locator('.target-activity')).toContainText(/作用中連線\s*0 條/)
      await expect(row.locator('.target-activity')).toContainText(/最近橋接結束\s*無紀錄/)
      await expect(row.locator('.target-notes')).toBeVisible()
      await expect(row.locator('.target-notes')).toHaveText(note)
      await expect(row.getByText('fixture-server', { exact: true }).first()).toBeVisible()
    }
    await expect(asOf).toContainText(stamp)
    // 收藏與選取不影響活動欄位；重新查詢仍清除選取。
    await used.locator('.favorite-toggle').click()
    await expect(used.locator('.favorite-toggle')).toHaveAttribute('aria-pressed', 'true')
    await used.locator('input[type=checkbox]').check()
    await expect(used.locator('.target-activity')).toContainText(stamp)
    // 管理測試環境沒有真實橋接，只替換回應中的管理摘要來檢查呈現；其餘欄位保留後端原值。
    const ended = '2026-12-01T00:00:00Z'
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/targets'),
      async (route) => {
        const response = await route.fetch()
        const body = (await response.json()) as {
          items: Array<{ name: string; activity: Record<string, unknown> }>
        }
        for (const item of body.items)
          Object.assign(item.activity, {
            active_count: item.name === 'act-used' ? 2 : 0,
            last_end_at: ended,
            last_end_result: item.name === 'act-used' ? 'Success' : 'Failure',
          })
        await route.fulfill({ response, json: body })
      },
      { times: 1 },
    )
    await page.getByRole('button', { name: '搜尋', exact: true }).click()
    await expect(used.locator('.target-activity')).toContainText(/作用中連線\s*2 條/)
    await expect(used.locator('.target-activity')).toContainText('正常結束')
    await expect(idle.locator('.target-activity')).toContainText(/作用中連線\s*0 條/)
    await expect(idle.locator('.target-activity')).toContainText('中斷或失敗')
    await expect(page.locator('tbody')).not.toContainText(/在線|離線|登入成功/)
    await expect(page.locator('tbody input[type=checkbox]:checked')).toHaveCount(0)
    // 390px：表格欄位收合，詳細資料提供相同資訊且不超出畫面。
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(used.locator('.target-activity')).toBeHidden()
    await expect(asOf).toBeVisible()
    await used.locator('summary').click()
    const details = used.locator('.target-more .target-detail-list')
    for (const text of ['fixture-server', note, '我的最近連線', '2 條', '正常結束'])
      await expect(details).toContainText(text)
    const box = (await details.boundingBox())!
    expect(box.x >= 0 && box.x + box.width <= 390).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.setViewportSize({ width: 1280, height: 900 })
    // 讀取失敗只顯示錯誤，不得被讀成無紀錄或零條。
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/targets'),
      (route) => route.fulfill({ status: 503, body: '' }),
      { times: 1 },
    )
    await page.getByRole('button', { name: '搜尋', exact: true }).click()
    await expect(page.locator('.target-state-row').getByRole('alert')).toBeVisible()
    await expect(page.locator('.target-table')).not.toContainText(/無紀錄|0 條/)
    await expect(asOf).toHaveCount(0)
    await page.locator('.target-state-row').getByRole('button', { name: '重試' }).click()
    await expect(used.locator('.target-activity')).toContainText(/作用中連線\s*0 條/)
    // 較早的查詢晚到時，不得以舊的連線數覆蓋最新結果。
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    let held: () => void = () => {}
    const arrived = new Promise<void>((resolve) => (held = resolve))
    await page.route(
      (url) => url.pathname.endsWith('/api/v1/targets') && url.searchParams.get('q') === 'act',
      async (route) => {
        const response = await route.fetch()
        const body = (await response.json()) as {
          items: Array<{ activity: Record<string, unknown> }>
        }
        for (const item of body.items) item.activity.active_count = 5
        held()
        await gate
        await route.fulfill({ response, json: body }).catch(() => undefined)
      },
    )
    await page.getByLabel('搜尋', { exact: true }).fill('act')
    await page.getByRole('button', { name: '搜尋', exact: true }).click()
    await arrived
    await page.getByLabel('搜尋', { exact: true }).fill('act-used')
    await page.getByLabel('搜尋', { exact: true }).press('Enter')
    await expect(page.getByText('第 1 頁 · 共 1 個目標', { exact: true })).toBeVisible()
    const late = page.waitForResponse(
      (response) => new URL(response.url()).searchParams.get('q') === 'act',
    )
    release()
    await late
    await expect(idle).toHaveCount(0)
    await expect(used.locator('.target-activity')).toContainText(/作用中連線\s*0 條/)
    await page.unrouteAll({ behavior: 'wait' })
    // 降級即撤銷舊 session：畫面不得留下管理摘要；重新登入後回應本身就不含管理欄位。
    await api(
      fixture.context,
      'users/' + fixture.user.id,
      'PATCH',
      { role: 'operator' },
      fixture.admin.access_token,
    )
    await page.getByRole('button', { name: '搜尋', exact: true }).click()
    await expect(page.getByText('作用中連線')).toHaveCount(0)
    await expect(asOf).toHaveCount(0)
    await loginUi(page, fixture.user.username)
    const listed = page.waitForResponse((response) =>
      new URL(response.url()).pathname.endsWith('/api/v1/targets'),
    )
    await page.goto(base + '/targets')
    const rows = ((await (await listed).json()) as { items: object[] }).items
    expect(rows.length === 2 && rows.every((row) => !('activity' in row))).toBe(true)
    await expect(used.locator('.target-activity')).toContainText(stamp)
    await expect(idle.locator('.target-activity')).toContainText(/我的最近連線\s*無紀錄/)
    await expect(page.locator('.target-table')).not.toContainText(/作用中連線|最近橋接結束/)
    await expect(asOf).toHaveCount(0)
  } finally {
    await fixture.context.dispose()
  }
})

// 翻頁、快速連續篩選、晚到的舊分頁與權限撤銷都不得留下可批次操作的舊選取；全程使用真實後端與ACL。
test('target selection never survives paging, late responses or revoked edit access', async ({
  page,
}) => {
  const fixture = await createFixture()
  try {
    const server = await api<{ id: string }>(
      fixture.context,
      'servers',
      'POST',
      {
        name: 'fixture-server',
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
    const own = await api<{ access_token: string }>(fixture.context, 'auth/login', 'POST', {
      username: fixture.user.username,
      password,
    })
    // 21筆由operator擁有，另一筆由admin擁有並只授權編輯，後段可單獨撤銷。
    for (let index = 0; index < 21; index++)
      await api(
        fixture.context,
        'targets',
        'POST',
        {
          name: 'own-' + String(index).padStart(2, '0'),
          server_id: server.id,
          rustdesk_id: 'own-' + index,
        },
        own.access_token,
      )
    const shared = await api<{ id: string; version: number }>(
      fixture.context,
      'targets',
      'POST',
      { name: 'granted-target', server_id: server.id, rustdesk_id: 'granted' },
      fixture.admin.access_token,
    )
    // 以目前版本改寫唯一一筆operator授權，讀取權保留，只切換編輯權。
    const grant = async (canEdit: boolean): Promise<void> => {
      const { items } = await api<{ items: Array<{ id: string; version: number }> }>(
        fixture.context,
        'targets?q=granted-target',
        'GET',
        undefined,
        fixture.admin.access_token,
      )
      await api(
        fixture.context,
        `targets/${shared.id}/permissions`,
        'PUT',
        {
          version: items[0]!.version,
          grants: [
            { role: 'operator', can_connect: true, can_view_password: false, can_edit: canEdit },
          ],
        },
        fixture.admin.access_token,
      )
    }
    await grant(true)
    await loginUi(page, fixture.user.username)
    await page.goto(base + '/targets')
    const batch = page.getByRole('group', { name: '批次操作', exact: true })
    const checked = page.locator('tbody input[type=checkbox]:checked')
    const search = page.getByLabel('搜尋', { exact: true })
    // 以目標名稱定位列上的選取框，不依賴列的順序。
    const pick = (name: string) => page.getByRole('checkbox', { name: `選取 ${name}`, exact: true })
    // 只攔清單查詢，不影響單筆目標與群組端點。
    const isList = (url: URL) => url.pathname.endsWith('/api/v1/targets')
    // 翻到下一頁再翻回，第一頁的選取不得復活。
    await pick('own-00').check()
    await expect(batch).toContainText('已選取 1 個目標')
    await page.getByRole('button', { name: '下一頁', exact: true }).click()
    await expect(page.getByText('第 2 頁 · 共 22 個目標', { exact: true })).toBeVisible()
    await expect(pick('own-20')).toBeVisible()
    await expect(batch).toHaveCount(0)
    await page.getByRole('button', { name: '上一頁', exact: true }).click()
    await expect(pick('own-00')).toBeVisible()
    await expect(checked).toHaveCount(0)
    await expect(batch).toHaveCount(0)
    // 第二頁的回應被拖住時連續送出兩次篩選；舊列在讀取中不可選取，最後一次篩選不受舊分頁影響。
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    let held: () => void = () => {}
    const arrived = new Promise<void>((resolve) => (held = resolve))
    await page.route(
      (url) => isList(url) && url.searchParams.get('page') === '2',
      async (route) => {
        held()
        await gate
        await route.continue().catch(() => undefined)
      },
    )
    await pick('own-00').check()
    await page.getByRole('button', { name: '下一頁', exact: true }).click()
    await arrived
    await expect(batch).toHaveCount(0)
    await expect(pick('own-00')).toBeDisabled()
    await search.fill('own-1')
    await search.press('Enter')
    await search.fill('own-05')
    await search.press('Enter')
    await expect(page.getByText('第 1 頁 · 共 1 個目標', { exact: true })).toBeVisible()
    await pick('own-05').check()
    const late = page.waitForResponse(
      (response) =>
        isList(new URL(response.url())) && new URL(response.url()).searchParams.get('page') === '2',
    )
    release()
    await (await late).finished()
    await page.unrouteAll({ behavior: 'wait' })
    await expect(page.locator('tbody tr')).toHaveCount(1)
    await expect(page.getByText('第 1 頁 · 共 1 個目標', { exact: true })).toBeVisible()
    await expect(batch).toContainText('已選取 1 個目標')
    // 選取後編輯權被撤銷：送出時整批拒絕並重讀，該列只剩檢視與連線，不再可選取或批次刪除。
    await search.fill('granted-target')
    await search.press('Enter')
    await pick('granted-target').check()
    await grant(false)
    await page.getByRole('button', { name: '刪除所選', exact: true }).click()
    await page
      .getByRole('dialog', { name: '確認刪除' })
      .getByRole('button', { name: '刪除', exact: true })
      .click()
    await expect(page.locator('p.error-message')).toBeVisible()
    const row = page.locator('tbody tr').filter({ hasText: 'granted-target' })
    await expect(row).toHaveCount(1)
    await expect(row.getByRole('link')).toHaveCount(1)
    await expect(pick('granted-target')).toHaveCount(0)
    await expect(row.locator('.target-menu')).toHaveCount(0)
    await expect(batch).toHaveCount(0)
  } finally {
    await fixture.context.dispose()
  }
})
