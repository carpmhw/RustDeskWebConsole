import { expect, test, type Page } from '@playwright/test'
import { pageOverflows } from './helpers'
// 只在Node測試端呼叫公開座標helper，不執行其fixture／API／Docker函數或匯入瀏覽器bundle。
import { clickRemote } from '../real/input-fixtures'

const fixture = '/e2e/ui/index.html?scene=console'

// 隱藏IME不得繼承一般textarea的95px最小高度而擠壓或撐大串流viewport。
test('IME surface remains one pixel without changing ownership', async ({ page }) => {
  await page.goto(fixture)
  const box = (await page.getByTestId('console-ime').boundingBox())!
  expect(box.width).toBeLessThanOrEqual(1)
  expect(box.height).toBeLessThanOrEqual(1)
})

// 僅讀公開計數與固定座標，不擷取普通文字或真實遠端資料。
async function state(page: Page): Promise<{
  lastPoint: { x: number; y: number }
  points: number
  keys: number
  releases: number
  issues: number
  ended: boolean
  fullscreenUnavailable: boolean
}> {
  return JSON.parse((await page.getByTestId('public-input-state').textContent())!)
}

// 點擊helper必須先等原生surface穩定才取比例，不能把等待前的rect用於等待後的點擊。
test('remote click uses settled surface geometry instead of a stale scale', async ({ page }) => {
  await page.goto(fixture)
  await page.getByTestId('console-zoom').selectOption('original')
  await expect(page.getByTestId('console-canvas')).toHaveCSS('width', '320px')
  // 公開fixture刻意以原生CSS轉場重現actionability等待前後尺寸不同，不改產品動效。
  await page.addStyleTag({
    content:
      '[data-testid="console-canvas"] { transition: width 400ms linear, height 400ms linear; }',
  })
  await page.getByTestId('console-zoom').selectOption('2')
  await clickRemote(page, 80, 120)
  await expect.poll(async () => (await state(page)).lastPoint).toEqual({ x: 80, y: 120 })
  expect((await state(page)).points).toBe(1)
})

// 使用真DOM點擊公開畫面中心，座標預期由固定320×240 fixture獨立手算。
async function center(page: Page): Promise<void> {
  const points = (await state(page)).points
  const canvas = page.getByTestId('console-canvas')
  // fullscreen標記生效早於ResizeObserver；先等公開固定畫面的尺寸符合目前viewport再取中心。
  await expect
    .poll(() =>
      page.evaluate(() => {
        const surface = document.querySelector<HTMLCanvasElement>('[data-testid="console-canvas"]')!
        const viewport = document.querySelector<HTMLElement>('[data-testid="console-viewport"]')!
        const value = document.querySelector<HTMLSelectElement>(
          '[data-testid="console-zoom"]',
        )!.value
        const scale =
          value === 'fit'
            ? Math.min(viewport.clientWidth / 320, viewport.clientHeight / 240)
            : value === 'original'
              ? 1
              : Number(value)
        const rect = surface.getBoundingClientRect()
        return Math.abs(rect.width - 320 * scale) < 0.5 && Math.abs(rect.height - 240 * scale) < 0.5
      }),
    )
    .toBe(true)
  const box = (await canvas.boundingBox())!
  await canvas.click({ position: { x: box.width / 2 + 0.1, y: box.height / 2 + 0.1 } })
  await expect.poll(async () => (await state(page)).points).toBeGreaterThan(points)
  await expect.poll(async () => (await state(page)).lastPoint).toEqual({ x: 160, y: 120 })
}

// 切模式必須保留node、釋放原輸入且讓退出／結束入口可達，不能靠重掛畫布完成。
test('focus mode retains surface ownership and releases input', async ({ page }) => {
  await page.goto(fixture)
  const canvas = (await page.getByTestId('console-canvas').elementHandle())!
  const ime = (await page.getByTestId('console-ime').elementHandle())!
  await center(page)
  await page.keyboard.down('Control')
  const before = await state(page)
  const originalHeight = (await page.getByTestId('console-viewport').boundingBox())!.height
  await page.getByTestId('console-focus-mode').click()
  await expect(page.getByTestId('console-focus-mode')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('public-app-header')).not.toBeVisible()
  expect((await page.getByTestId('console-viewport').boundingBox())!.height).toBeGreaterThan(
    originalHeight,
  )
  expect(
    await canvas.evaluate(
      (node) => node === document.querySelector('[data-testid="console-canvas"]'),
    ),
  ).toBe(true)
  expect(
    await ime.evaluate((node) => node === document.querySelector('[data-testid="console-ime"]')),
  ).toBe(true)
  await expect.poll(async () => (await state(page)).releases).toBeGreaterThan(before.releases)
  await expect(page.getByTestId('console-ime')).not.toBeFocused()
  const keys = (await state(page)).keys
  // 晚到的公開composition必須被真controller忽略，不使工具列重獲遠端焦點。
  await ime.evaluate((node) =>
    node.dispatchEvent(new CompositionEvent('compositionend', { data: '公開測試', bubbles: true })),
  )
  await page.keyboard.up('Control')
  expect((await state(page)).keys).toBe(keys)
  await page.getByTestId('console-focus-mode').click()
  await expect(page.getByTestId('public-app-header')).toBeVisible()
  await expect(page.getByTestId('console-end')).toBeVisible()
  await page.getByTestId('console-end').click()
  expect((await state(page)).ended).toBe(true)
})

for (const width of [375, 768, 1024, 1440]) {
  // 真InputController座標必須跟目前client rect，不可在縮放／模式切換後沿用舊offset。
  test(`coordinates remain valid after layout changes: ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(fixture)
    for (const focused of [false, true]) {
      if (focused) await page.getByTestId('console-focus-mode').click()
      await expect(page.getByTestId('console-focus-mode')).toHaveAttribute(
        'aria-pressed',
        String(focused),
      )
      for (const zoom of ['fit', 'original', '0.5', '1', '1.5', '2']) {
        // 每次調整後收回側欄，確認把手開關不會讓遠端座標偏移。
        if (focused) await page.getByTestId('console-toolbar-toggle').click()
        await page.getByTestId('console-zoom').selectOption(zoom)
        if (focused) {
          await page.getByTestId('console-toolbar-toggle').click()
          await expect(page.getByTestId('console-zoom')).toBeHidden()
        }
        await center(page)
        expect(await pageOverflows(page)).toBe(false)
      }
    }
    await expect(page.getByTestId('console-canvas')).toHaveCSS('filter', 'none')
    expect((await state(page)).issues).toBe(0)
  })
}

// 原生fullscreen成功路徑及dialog焦點釋放均不允許更換surface。
test('fullscreen and dialog preserve input scope', async ({ page }) => {
  await page.goto(fixture)
  await center(page)
  const before = (await state(page)).releases
  await page.getByTestId('public-dialog-open').click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect.poll(async () => (await state(page)).releases).toBeGreaterThan(before)
  await expect(page.getByTestId('console-ime')).not.toBeFocused()
  await page.keyboard.press('Escape')
  const canvas = (await page.getByTestId('console-canvas').elementHandle())!
  const ime = (await page.getByTestId('console-ime').elementHandle())!
  await page.getByTestId('console-fullscreen').click()
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.getAttribute('data-testid')))
    .toBe('console-stage')
  await center(page)
  await page.evaluate(() => document.exitFullscreen())
  await center(page)
  expect((await state(page)).fullscreenUnavailable).toBe(false)
  // 進出全螢幕仍是同一個Canvas與IME節點，不靠重掛維持畫面。
  expect(
    await canvas.evaluate(
      (node) => node === document.querySelector('[data-testid="console-canvas"]'),
    ),
  ).toBe(true)
  expect(
    await ime.evaluate((node) => node === document.querySelector('[data-testid="console-ime"]')),
  ).toBe(true)
})

// 依序走過一般、專注與全螢幕：座標精確、Esc只在懸浮工具列回焦，且同一個Canvas與IME節點貫穿全程。
test('mode cycle keeps one surface with Escape focus return', async ({ page }) => {
  await page.goto(fixture)
  const surfaces = ['console-canvas', 'console-ime', 'console-viewport']
  const nodes = await Promise.all(
    surfaces.map(async (id) => (await page.getByTestId(id).elementHandle())!),
  )
  // 以節點身分比對，重掛後外觀相同的新節點也算失敗。
  const retained = () =>
    Promise.all(
      nodes.map((node, index) =>
        node.evaluate(
          (item, id) => item === document.querySelector(`[data-testid="${id}"]`),
          surfaces[index],
        ),
      ),
    )
  const zoom = page.getByTestId('console-zoom')
  const toggle = page.getByTestId('console-toolbar-toggle')
  // 工具列固定顯示時Esc沒有可收合的對象，焦點留在原控制項。
  await center(page)
  await zoom.focus()
  await page.keyboard.press('Escape')
  await expect(zoom).toBeVisible()
  await expect(zoom).toBeFocused()
  await center(page)
  for (const mode of ['focus', 'fullscreen'] as const) {
    if (mode === 'focus') await page.getByTestId('console-focus-mode').click()
    else {
      await toggle.click()
      await page.getByTestId('console-fullscreen').click()
      await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true)
    }
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await center(page)
    const keys = (await state(page)).keys
    await toggle.click()
    await zoom.focus()
    await page.keyboard.press('Escape')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(toggle).toBeFocused()
    await expect(page.getByTestId('console-ime')).not.toBeFocused()
    expect((await state(page)).keys).toBe(keys)
    await center(page)
    expect(await retained()).toEqual([true, true, true])
  }
  await page.evaluate(() => document.exitFullscreen())
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true)
  await page.getByTestId('console-focus-mode').click()
  await expect(zoom).toBeVisible()
  await center(page)
  expect(await retained()).toEqual([true, true, true])
  expect((await state(page)).issues).toBe(0)
})

// 全螢幕必須包住工具列與中斷入口；只讓畫面全螢幕會使這些控制項無法操作。
test('fullscreen keeps console tools reachable', async ({ page }) => {
  await page.goto(fixture)
  await page.getByTestId('console-fullscreen').click()
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true)
  // 只回傳布林，確認各控制項位於全螢幕元素之內。
  const inside = await page.evaluate(() =>
    ['console-end', 'console-zoom', 'console-fullscreen'].map(
      (id) =>
        document.fullscreenElement?.contains(document.querySelector(`[data-testid="${id}"]`)) ??
        false,
    ),
  )
  expect(inside).toEqual([true, true, true])
  await page.evaluate(() => document.exitFullscreen())
})

// 拒絕只在公開fixture注入，不放寬正式API或把失敗偽裝成已全螢幕。
test('fullscreen rejection stays a local recoverable state', async ({ page }) => {
  await page.addInitScript(() => {
    // 只拒絕此頁的瀏覽器入口，不呼叫OS視窗或遠端session。
    HTMLElement.prototype.requestFullscreen = () =>
      Promise.reject(new Error('Public fixture rejection'))
  })
  await page.goto(fixture)
  await page.getByTestId('console-fullscreen').click()
  await expect.poll(async () => (await state(page)).fullscreenUnavailable).toBe(true)
  await center(page)
  expect((await state(page)).ended).toBe(false)
})

// 公開幾何fixture不可偷偷啟Worker／網路連線或觸碰系統clipboard。
test('console fixture has no network or system clipboard operations', async ({ page }) => {
  let attempts = 0
  // 拒絕所有WS，避免未來誤匯入Host時真的建立連線。
  await page.routeWebSocket('**', (socket) => {
    attempts++
    socket.close()
  })
  // 只提供同來源靜態fixture，任何API或外站均拒絕且只記次數。
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== 'http://127.0.0.1:18083' || url.pathname.includes('/api/')) {
      attempts++
      await route.abort()
    } else await route.continue()
  })
  // 在應用載入前阻斷clipboard，計數不包含實際內容。
  await page.addInitScript(() => {
    const state = window as Window & { clipboardCalls?: number }
    state.clipboardCalls = 0
    // 每個入口只記次數並拒絕，不讀寫宿主資料。
    const denied = () => {
      state.clipboardCalls = (state.clipboardCalls ?? 0) + 1
      return Promise.reject(new Error('Clipboard disabled'))
    }
    Object.defineProperty(navigator, 'clipboard', {
      value: { read: denied, write: denied, readText: denied, writeText: denied },
    })
  })
  await page.goto(fixture)
  await center(page)
  await page.getByTestId('console-focus-mode').click()
  expect(attempts).toBe(0)
  expect(
    await page.evaluate(() => (window as Window & { clipboardCalls?: number }).clipboardCalls),
  ).toBe(0)
})

// 合成組字事件只驗本機組字列可見與夾限，不代表真 IME 已驗收。
test('composition strip becomes visible inside the viewport and hides after commit', async ({
  page,
}) => {
  await page.goto(fixture)
  await center(page)
  const ime = page.getByTestId('console-ime')
  await expect(ime).toBeFocused()
  await ime.evaluate((node) => node.dispatchEvent(new CompositionEvent('compositionstart')))
  await expect(ime).toHaveClass(/console-ime--composing/)
  const box = (await ime.boundingBox())!
  const viewport = (await page.getByTestId('console-viewport').boundingBox())!
  expect(box.width).toBeGreaterThan(1)
  // 組字列為單行，不佔兩行高度遮住遠端畫面。
  expect(box.height).toBeLessThanOrEqual(40)
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.x + viewport.width)
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.y + viewport.height)
  await ime.evaluate((node) =>
    node.dispatchEvent(new CompositionEvent('compositionend', { data: '' })),
  )
  await expect(ime).not.toHaveClass(/console-ime--composing/)
  expect((await ime.boundingBox())!.width).toBeLessThanOrEqual(1)
})

// 1920×1080 下畫面用滿寬度，專注模式取得大部分高度。
test('console surface fills the available space at 1920x1080', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.goto(fixture)
  const viewport = page.getByTestId('console-viewport')
  expect((await viewport.boundingBox())!.width).toBeGreaterThanOrEqual(1860)
  await page.getByTestId('console-focus-mode').click()
  await expect.poll(async () => (await viewport.boundingBox())!.height).toBeGreaterThanOrEqual(930)
})

// 放大並捲動後點可見區右下角組字，真實 offsetParent 與尺寸下組字列仍完整落在 viewport 內。
test('composition strip stays inside a scrolled zoomed viewport near its corner', async ({
  page,
}) => {
  // 窄頁面讓 200% 公開畫面在兩個方向都可捲動。
  await page.setViewportSize({ width: 560, height: 700 })
  await page.goto(fixture)
  await page.getByTestId('console-zoom').selectOption('2')
  const viewport = page.getByTestId('console-viewport')
  await expect
    .poll(() =>
      viewport.evaluate(
        (node) =>
          node.scrollWidth > node.clientWidth + 60 && node.scrollHeight > node.clientHeight + 30,
      ),
    )
    .toBe(true)
  await viewport.evaluate((node) => {
    node.scrollLeft = 60
    node.scrollTop = 30
  })
  const box = (await viewport.boundingBox())!
  const size = await viewport.evaluate((node) => ({ w: node.clientWidth, h: node.clientHeight }))
  await page.mouse.click(box.x + size.w - 5, box.y + size.h - 5)
  const ime = page.getByTestId('console-ime')
  await expect(ime).toBeFocused()
  await ime.evaluate((node) => node.dispatchEvent(new CompositionEvent('compositionstart')))
  await expect(ime).toHaveClass(/console-ime--composing/)
  const strip = (await ime.boundingBox())!
  expect(strip.width).toBeGreaterThan(1)
  expect(strip.x).toBeGreaterThanOrEqual(box.x)
  expect(strip.y).toBeGreaterThanOrEqual(box.y)
  expect(strip.x + strip.width).toBeLessThanOrEqual(box.x + size.w)
  expect(strip.y + strip.height).toBeLessThanOrEqual(box.y + size.h)
})

// 左側把手只接受明確切換，工具操作不得送出遠端點擊或改變畫面幾何。
test('left toolbar toggles by click without moving or resizing the remote screen', async ({
  page,
}) => {
  await page.goto(fixture)
  await page.getByTestId('console-focus-mode').click()
  await center(page)
  const before = await state(page)
  const viewport = page.getByTestId('console-viewport')
  const canvas = page.getByTestId('console-canvas')
  const view = (await viewport.boundingBox())!
  const screen = await canvas.boundingBox()
  const toggle = page.getByTestId('console-toolbar-toggle')
  await toggle.hover()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  const handle = (await toggle.boundingBox())!
  expect(handle.x).toBe(view.x)
  expect(handle.y + handle.height / 2).toBeCloseTo(view.y + view.height / 2, 0)
  await toggle.click()
  await page.mouse.move(view.x + view.width - 10, view.y + 5)
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  const panel = (await page.getByTestId('console-toolbar-panel').boundingBox())!
  expect(panel.x).toBe(view.x)
  expect(panel.y).toBeGreaterThanOrEqual(view.y)
  expect(panel.width).toBeLessThan(view.width)
  expect(await viewport.boundingBox()).toEqual(view)
  expect(await canvas.boundingBox()).toEqual(screen)
  expect((await state(page)).points).toBe(before.points)
  await center(page)
  await expect(page.getByTestId('console-zoom')).toBeVisible()
  await toggle.click()
  await expect(page.getByTestId('console-zoom')).toBeHidden()
  expect(await viewport.boundingBox()).toEqual(view)
  expect(await canvas.boundingBox()).toEqual(screen)
  expect((await state(page)).issues).toBe(0)
})

// 鍵盤可展開並進入工具，Escape收合後回焦展開鈕；離開工具列回到畫面不會自動開始控制以外的操作。
test('floating toolbar is operable by keyboard with focus return', async ({ page }) => {
  await page.goto(fixture)
  await page.getByTestId('console-focus-mode').click()
  const toggle = page.getByTestId('console-toolbar-toggle')
  await toggle.focus()
  await page.keyboard.press('Enter')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await page.getByTestId('console-zoom').focus()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Escape')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(toggle).toBeFocused()
  await expect(page.getByTestId('console-zoom')).toBeHidden()
  // 再次展開後可用鍵盤從第一個工具開始操作，並可中斷連線。
  await page.keyboard.press('Enter')
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('console-clipboard-send')).toBeFocused()
  await page.getByTestId('console-end').focus()
  await page.keyboard.press('Enter')
  expect((await state(page)).ended).toBe(true)
})

// 全螢幕展開側欄時保留遠端視窗大小，閒置警告與繼續按鈕不被遮蔽。
test('fullscreen keeps end and idle warning reachable', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 })
  await page.goto(fixture)
  await page.getByTestId('public-warning-toggle').click()
  await page.getByTestId('console-fullscreen').click()
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true)
  const toggle = page.getByTestId('console-toolbar-toggle')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  const viewport = page.getByTestId('console-viewport')
  const view = await viewport.boundingBox()
  await toggle.click()
  await expect(page.getByTestId('console-zoom')).toBeVisible()
  expect(await viewport.boundingBox()).toEqual(view)
  // 以畫面中心命中測試確認繼續按鈕最上層就是它本身。
  const covered = await page.getByTestId('public-warning-continue').evaluate((node) => {
    const rect = node.getBoundingClientRect()
    return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === node
  })
  expect(covered).toBe(true)
  expect(await pageOverflows(page)).toBe(false)
  await page.getByTestId('console-end').click()
  expect((await state(page)).ended).toBe(true)
  await page.evaluate(() => document.exitFullscreen())
})

test.describe('touch', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })
  // 觸控點擊畫面不改變工具列狀態，只有再次點擊把手才收合。
  test('touch toggles the toolbar only through the handle', async ({ page }) => {
    await page.goto(fixture)
    await page.getByTestId('console-focus-mode').tap()
    const toggle = page.getByTestId('console-toolbar-toggle')
    await toggle.tap()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByTestId('console-zoom')).toBeVisible()
    expect(await pageOverflows(page)).toBe(false)
    const canvas = (await page.getByTestId('console-canvas').boundingBox())!
    await page.touchscreen.tap(canvas.x + canvas.width / 2, canvas.y + canvas.height - 10)
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByTestId('console-end')).toBeVisible()
    await toggle.tap()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  })
})

// 收合狀態由公開fixture的開關控制；面板內容只讀公開固定值，沒有真連線。
async function openInfo(page: Page): Promise<void> {
  const toggle = page.getByTestId('console-info-toggle')
  await toggle.focus()
  await page.keyboard.press('Enter')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByTestId('console-info')).toBeVisible()
}

for (const mode of ['normal', 'focus', 'fullscreen'] as const) {
  // 三種模式都能以鍵盤開關資訊；遠端幾何與座標不變，按鍵不送往遠端，焦點留在開關。
  test(`session information keeps remote geometry and focus: ${mode}`, async ({ page }) => {
    await page.goto(fixture)
    if (mode === 'focus') await page.getByTestId('console-focus-mode').click()
    if (mode === 'fullscreen') {
      await page.getByTestId('console-fullscreen').click()
      await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true)
    }
    await center(page)
    if (mode !== 'normal') await page.getByTestId('console-toolbar-toggle').click()
    const before = await state(page)
    const view = await page.getByTestId('console-viewport').boundingBox()
    const screen = await page.getByTestId('console-canvas').boundingBox()
    await openInfo(page)
    await expect(page.getByTestId('console-info-toggle')).toBeFocused()
    expect(await page.getByTestId('console-viewport').boundingBox()).toEqual(view)
    expect(await page.getByTestId('console-canvas').boundingBox()).toEqual(screen)
    expect((await state(page)).keys).toBe(before.keys)
    // 收合懸浮工具列後面板仍留在畫面上，操作遠端時可持續查看。
    if (mode !== 'normal') await page.getByTestId('console-toolbar-toggle').click()
    await expect(page.getByTestId('console-info')).toBeVisible()
    await center(page)
    if (mode !== 'normal') await page.getByTestId('console-toolbar-toggle').click()
    await page.getByTestId('console-info-toggle').focus()
    await page.keyboard.press('Space')
    await expect(page.getByTestId('console-info')).toHaveCount(0)
    await expect(page.getByTestId('console-info-toggle')).toBeFocused()
    expect((await state(page)).keys).toBe(before.keys)
    expect((await state(page)).issues).toBe(0)
    await page.getByTestId('console-end').click()
    expect((await state(page)).ended).toBe(true)
  })
}

// 等待、量測中、實際0與重試各有不同文字，舊影像數值在重試時清除，歷時與次數延續。
test('session information separates pending, measured and retried values', async ({ page }) => {
  await page.goto(fixture + '&info')
  await openInfo(page)
  const value = (id: string) => page.getByTestId(`console-info-${id}`)
  await expect(value('first-frame')).toHaveText('等待中')
  const advanced = ['traffic', 'decode', 'draw', 'dropped', 'queue']
  for (const id of ['codec', 'resolution', 'fps', ...advanced])
    await expect(value(id)).toHaveText('無資料')
  await expect(value('retries')).toHaveText('0 次')
  await expect(value('reason')).toHaveText('無')
  await expect(value('quality')).toHaveText('平衡')
  await page.getByTestId('public-frame').click()
  await expect(value('first-frame')).toHaveText(/^\d+\.\d 秒$/)
  await expect(value('codec')).toHaveText('VP9')
  await expect(value('resolution')).toHaveText('320×240')
  await expect(value('fps')).toHaveText('量測中')
  await page.getByTestId('public-fps').click()
  await expect(value('fps')).toHaveText('0 FPS')
  // 進階值標明區間與路徑；靜止時流量與丟棄可為實際0，沒有樣本的時間仍是無資料。
  await expect(page.getByTestId('console-info')).toContainText('近 1 秒，瀏覽器端量測')
  await expect(page.getByTestId('console-info')).toContainText('接收流量（後端 → 瀏覽器）')
  await expect(value('traffic')).toHaveText('0 Mbps')
  await expect(value('dropped')).toHaveText('0 張')
  await expect(value('queue')).toHaveText('0 張')
  for (const id of ['decode', 'draw']) await expect(value(id)).toHaveText('無資料')
  await page.getByTestId('public-load').click()
  await expect(value('traffic')).toHaveText('1.25 Mbps')
  await expect(value('decode')).toHaveText('3.5 毫秒')
  await expect(value('draw')).toHaveText('0.4 毫秒')
  await expect(value('dropped')).toHaveText('2 張')
  await expect(value('queue')).toHaveText('4 張')
  const first = await value('first-frame').textContent()
  await expect(value('elapsed')).toHaveText('0:03', { timeout: 6000 })
  await expect(value('first-frame')).toHaveText(first!)
  await page.getByTestId('public-retry').click()
  await expect(value('retries')).toHaveText('1 次')
  await expect(value('first-frame')).toHaveText('等待中')
  for (const id of ['fps', ...advanced]) await expect(value(id)).toHaveText('無資料')
  await expect(value('reason')).toHaveText('連線失敗，請檢查目標、權限與伺服器設定。')
  await expect(value('elapsed')).not.toHaveText('0:00')
  await page.getByTestId('console-end').click()
  await expect(value('first-frame')).toHaveText('無資料')
})

// 只有顯示中才每秒更新；背景與收合都停表，恢復後依單調時鐘重算而不是續數。
test('session information timer runs only while visible', async ({ page }) => {
  await page.addInitScript(() => {
    const active = new Set<number>()
    const start = window.setInterval.bind(window)
    const stop = window.clearInterval.bind(window)
    // 只追蹤一秒計時器；同頁100ms ticker屬輸入通道，不在此案例範圍。
    window.setInterval = ((handler: TimerHandler, delay?: number) => {
      const id = start(handler, delay)
      if (delay === 1000) active.add(id)
      return id
    }) as typeof window.setInterval
    window.clearInterval = ((id?: number) => {
      if (id !== undefined) active.delete(id)
      stop(id)
    }) as typeof window.clearInterval
    Object.assign(window, { publicTimers: active })
    let hidden = false
    Object.defineProperty(document, 'visibilityState', {
      get: () => (hidden ? 'hidden' : 'visible'),
    })
    // 只切換公開頁面的可見性訊號，不依賴作業系統視窗狀態。
    Object.assign(window, {
      publicHidden: (value: boolean) => {
        hidden = value
        document.dispatchEvent(new Event('visibilitychange'))
      },
    })
  })
  await page.goto(fixture + '&info')
  const timers = () =>
    page.evaluate(() => (window as unknown as { publicTimers: Set<number> }).publicTimers.size)
  const hide = (value: boolean) =>
    page.evaluate(
      (hidden) =>
        (window as unknown as { publicHidden: (value: boolean) => void }).publicHidden(hidden),
      value,
    )
  expect(await timers()).toBe(0)
  await openInfo(page)
  expect(await timers()).toBe(1)
  await hide(true)
  expect(await timers()).toBe(0)
  const elapsed = page.getByTestId('console-info-elapsed')
  const frozen = await elapsed.textContent()
  // 用公開fixture的單調時鐘前進一分鐘，不需真的等待。
  await page.getByTestId('public-minute').click()
  expect(await elapsed.textContent()).toBe(frozen)
  await hide(false)
  await expect(elapsed).toHaveText(/^1:\d\d$/)
  expect(await timers()).toBe(1)
  await page.getByTestId('console-info-toggle').click()
  await expect(page.getByTestId('console-info')).toHaveCount(0)
  expect(await timers()).toBe(0)
  await hide(true)
  await hide(false)
  expect(await timers()).toBe(0)
})

for (const locale of ['zh-TW', 'en'] as const) {
  // 窄螢幕全螢幕下面板不溢出、不遮住閒置警告與中斷入口，中英文都有完整標籤。
  test(`session information fits a narrow screen with idle warning: ${locale}`, async ({
    page,
  }) => {
    await page.addInitScript((value) => localStorage.setItem('rdweb.locale', value), locale)
    await page.setViewportSize({ width: 375, height: 700 })
    await page.goto(fixture + '&info')
    await openInfo(page)
    await page.getByTestId('public-retry').click()
    await expect(page.getByTestId('console-info')).toContainText(
      locale === 'en' ? 'Time to first frame' : '首幀耗時',
    )
    await expect(page.getByTestId('console-info')).not.toContainText('consoleUI.')
    await page.getByTestId('public-warning-toggle').click()
    await page.getByTestId('console-fullscreen').click()
    await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true)
    const covered = (id: string) =>
      page.getByTestId(id).evaluate((node) => {
        const rect = node.getBoundingClientRect()
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) !== node
      })
    expect(await covered('public-warning-continue')).toBe(false)
    const info = (await page.getByTestId('console-info').boundingBox())!
    const view = (await page.getByTestId('console-viewport').boundingBox())!
    expect(info.x).toBeGreaterThanOrEqual(view.x)
    expect(info.y).toBeGreaterThanOrEqual(view.y)
    expect(info.x + info.width).toBeLessThanOrEqual(view.x + view.width)
    expect(info.y + info.height).toBeLessThanOrEqual(view.y + view.height)
    // 面板不可捲動，內容必須完整容納而非被高度上限裁掉。
    expect(
      await page
        .getByTestId('console-info')
        .evaluate((node) => node.scrollHeight <= node.clientHeight),
    ).toBe(true)
    await page.getByTestId('console-toolbar-toggle').click()
    expect(await covered('console-end')).toBe(false)
    expect(await pageOverflows(page)).toBe(false)
    // 面板不攔截點擊，畫面中心座標仍精確。
    await page.getByTestId('console-toolbar-toggle').click()
    await center(page)
  })
}

// 以公開替身取代系統剪貼簿，只記錄寫入內容；reject 模擬瀏覽器拒絕且例外帶有識別資料。
async function stubClipboard(page: Page, reject: boolean): Promise<void> {
  await page.addInitScript((fail) => {
    const writes: string[] = []
    Object.assign(window, { publicWrites: writes })
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: (value: string) => {
          if (fail) return Promise.reject(new Error('192.0.2.10 public-target'))
          writes.push(value)
          return Promise.resolve()
        },
        readText: () => Promise.reject(new Error('unexpected read')),
      },
    })
  }, reject)
}
// 只讀公開替身的寫入紀錄。
function writes(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { publicWrites: string[] }).publicWrites)
}

for (const locale of ['zh-TW', 'en'] as const) {
  // 等待畫面逾時指向桌面與擷取權限，通道失敗不指認伺服器；兩者都不得歸咎密碼。
  test(`connection diagnosis explains the stage and next step: ${locale}`, async ({ page }) => {
    await page.addInitScript((value) => localStorage.setItem('rdweb.locale', value), locale)
    await page.goto(fixture + '&diagnostics')
    const panel = page.getByTestId('console-diagnostics')
    await expect(panel).toHaveCount(0)
    const text = {
      'zh-TW': {
        video: ['已完成登入，停在等待受控端影像', '影像或呈現等待逾時', '擷取權限'],
        channel: ['建立通道失敗', '目前無法確定'],
        exhausted: ['建立通道失敗', '建立安全連線逾時'],
        revoked: ['存取權限已變更', '管理員'],
        password: /密碼/,
      },
      en: {
        video: ['Signed in, then stopped waiting for peer video', 'timed out', 'capture'],
        channel: ['Could not set up the channel', 'cannot be determined'],
        exhausted: ['Could not set up the channel', 'timed out'],
        revoked: ['Access changed', 'administrator'],
        password: /password/i,
      },
    }[locale]
    for (const name of ['video', 'channel', 'exhausted', 'revoked'] as const) {
      await page.getByTestId(`public-fail-${name}`).click()
      for (const expected of text[name]) await expect(panel).toContainText(expected)
      await expect(panel).not.toContainText(text.password)
      await expect(panel).not.toContainText('consoleUI.')
    }
  })
}

// 鍵盤可完成複製與重新連線；複製與預覽逐字相同，不送出遠端按鍵，重連後焦點不遺失且內容清空。
test('connection diagnosis copies the exact preview and restores focus', async ({ page }) => {
  await stubClipboard(page, false)
  await page.goto(fixture + '&diagnostics')
  await page.getByTestId('public-fail-exhausted').click()
  const preview = page.getByTestId('console-diagnostics-preview')
  const summary =
    'stage: channel\ncode: connection_timeout\nattempts: 4\nat_utc: 2026-12-25T01:02:03.000Z'
  expect(await preview.textContent()).toBe(summary)
  expect(await writes(page)).toEqual([])
  const copy = page.getByTestId('console-diagnostics-copy')
  await copy.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('console-diagnostics-result')).toHaveText('已複製到本機剪貼簿。')
  expect(await writes(page)).toEqual([summary])
  await expect(copy).toBeFocused()
  // 換成另一次失敗後，上一次的複製結果不得沿用。
  await page.getByTestId('public-fail-video').click()
  await expect(page.getByTestId('console-diagnostics-result')).toHaveText('')
  await page.getByTestId('console-retry').focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('public-restarts')).toHaveText('1')
  await expect(page.getByTestId('console-diagnostics')).toHaveCount(0)
  expect(
    await page.evaluate(() => document.activeElement?.closest('.console-stage') !== null),
  ).toBe(true)
  expect((await state(page)).keys).toBe(0)
  expect(await writes(page)).toHaveLength(1)
})

// 未知例外與拒絕寫入：預覽只剩固定分類，明說失敗並保留可手動選取的文字，不洩漏原始例外。
test('connection diagnosis hides unknown errors and reports a rejected copy', async ({ page }) => {
  await stubClipboard(page, true)
  await page.goto(fixture + '&diagnostics')
  await page.getByTestId('public-fail-private').click()
  await page.getByTestId('console-diagnostics-copy').click()
  await expect(page.getByTestId('console-diagnostics-result')).toHaveText(
    '複製失敗，請手動選取上方文字。',
  )
  expect(await page.getByTestId('console-diagnostics-preview').textContent()).toBe(
    'stage: unknown\ncode: unknown\nattempts: 1\nat_utc: 2026-12-25T01:02:03.000Z',
  )
  const body = await page.locator('body').textContent()
  for (const secret of ['192.0.2.10', '123456789']) expect(body).not.toContain(secret)
})

// 複製結果晚於重新連線才回來時，不得在新的失敗上顯示成功。
test('connection diagnosis ignores a copy that settles after a restart', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: () =>
          new Promise<void>((resolve) => Object.assign(window, { publicSettle: resolve })),
      },
    })
  })
  await page.goto(fixture + '&diagnostics')
  await page.getByTestId('public-fail-channel').click()
  await page.getByTestId('console-diagnostics-copy').click()
  await page.getByTestId('public-fail-video').click()
  await page.evaluate(() => (window as unknown as { publicSettle: () => void }).publicSettle())
  await expect(page.getByTestId('console-diagnostics-preview')).toContainText('video_timeout')
  await expect(page.getByTestId('console-diagnostics-result')).toHaveText('')
})

for (const locale of ['zh-TW', 'en'] as const) {
  // 窄螢幕全螢幕仍可讀到完整內容並操作複製、重連與中斷入口，不造成頁面橫向溢出。
  test(`connection diagnosis stays reachable on a narrow fullscreen: ${locale}`, async ({
    page,
  }) => {
    await stubClipboard(page, false)
    await page.addInitScript((value) => localStorage.setItem('rdweb.locale', value), locale)
    await page.setViewportSize({ width: 375, height: 600 })
    await page.goto(fixture + '&diagnostics')
    // 診斷疊在畫面上，不得擠動遠端畫面；懸浮把手也不得壓住內容。
    const viewport = page.getByTestId('console-viewport')
    const before = await viewport.boundingBox()
    await page.getByTestId('public-fail-video').click()
    const panel = page.getByTestId('console-diagnostics')
    await expect(panel).toBeVisible()
    expect(await viewport.boundingBox()).toEqual(before)
    await page.getByTestId('console-fullscreen').click()
    await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true)
    const handle = (await page.getByTestId('console-toolbar-toggle').boundingBox())!
    const box = (await panel.boundingBox())!
    const view = (await viewport.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(handle.x + handle.width)
    expect(box.y).toBeGreaterThanOrEqual(view.y)
    expect(box.y + box.height).toBeLessThanOrEqual(view.y + view.height)
    await page.getByTestId('console-diagnostics-copy').click()
    expect(await writes(page)).toHaveLength(1)
    expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    expect(await pageOverflows(page)).toBe(false)
    await page.getByTestId('console-retry').click()
    await expect(panel).toHaveCount(0)
  })
}

// 正式工具列依公開狀態停用操作；每種狀態列出可用的操作，其餘必須停用或不顯示。
for (const [name, enabled, hasCad] of [
  ['windows', ['send', 'copy', 'quality', 'cad'], true],
  ['windows-busy', ['send', 'copy', 'quality'], true],
  ['linux', ['send', 'copy', 'quality'], false],
  ['view-only', ['send', 'quality'], false],
  ['offline', [], false],
] as const) {
  // 權限與連線狀態只決定可否操作，不影響顯示比例與全螢幕等本機功能。
  test(`toolbar availability follows the session state: ${name}`, async ({ page }) => {
    await page.goto(fixture + '&toolbar=' + name)
    const controls = {
      send: page.getByTestId('console-clipboard-send'),
      copy: page.getByTestId('console-clipboard-copy'),
      quality: page.getByTestId('console-quality'),
      cad: page.getByTestId('console-cad'),
    }
    await expect(controls.cad).toHaveCount(hasCad ? 1 : 0)
    for (const [id, control] of Object.entries(controls)) {
      if (id === 'cad' && !hasCad) continue
      if ((enabled as readonly string[]).includes(id)) await expect(control).toBeEnabled()
      else await expect(control).toBeDisabled()
    }
    for (const id of ['console-zoom', 'console-fullscreen', 'console-info-toggle'])
      await expect(page.getByTestId(id)).toBeEnabled()
    await expect(page.locator('.console-toolbar')).not.toContainText('consoleUI.')
  })
}

// 每個操作只通知一次且帶原值；工具列本身不改連線狀態，也不把按鍵送往遠端。
test('toolbar forwards each operation once', async ({ page }) => {
  await page.goto(fixture + '&toolbar=windows')
  // 讀取公開 fixture 記錄的操作順序，確認沒有遺漏或重複通知。
  const events = async () =>
    JSON.parse((await page.getByTestId('public-toolbar-events').textContent())!)
  await page.getByTestId('console-clipboard-send').click()
  await page.getByTestId('console-clipboard-copy').click()
  await page.getByTestId('console-quality').selectOption('high')
  await page.getByTestId('console-cad').click()
  await page.getByTestId('console-auto-reconnect').uncheck()
  expect(await events()).toEqual(['send', 'copy', 'quality:high', 'cad', 'reconnect:false'])
  await expect(page.getByTestId('console-quality')).toHaveValue('high')
  expect((await state(page)).keys).toBe(0)
})
