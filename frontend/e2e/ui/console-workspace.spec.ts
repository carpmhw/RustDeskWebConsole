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
        // 專注模式工具列預設收合：滑鼠懸停展開，調整後移開指標收合，不讓浮動列蓋住畫面。
        if (focused) await page.getByTestId('console-toolbar-toggle').hover()
        await page.getByTestId('console-zoom').selectOption(zoom)
        if (focused) {
          await page.mouse.move(1, (page.viewportSize()?.height ?? 900) - 1)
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

// 工具列與透明感應區都不能覆蓋遠端視窗，否則最上緣的遠端控制項會無法點擊。
async function expectUncoveredViewport(page: Page): Promise<void> {
  const viewport = (await page.getByTestId('console-viewport').boundingBox())!
  for (const id of ['console-toolbar-panel', 'console-toolbar-reveal']) {
    const box = (await page.getByTestId(id).boundingBox())!
    expect(box.y + box.height, id).toBeLessThanOrEqual(viewport.y)
  }
}

// 專注模式浮動列：滑鼠移到頂端展開、離開收合；釘選後不自動收合。收合時仍保留展開與中斷入口。
test('floating toolbar expands on hover and stays open when pinned', async ({ page }) => {
  await page.goto(fixture)
  await page.getByTestId('console-focus-mode').click()
  const toggle = page.getByTestId('console-toolbar-toggle')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByTestId('console-zoom')).toBeHidden()
  await expect(page.getByTestId('console-end')).toBeVisible()
  await expectUncoveredViewport(page)
  // 只移到畫面頂端感應條（遠離工具列水平位置）也能展開。
  const stage = (await page.getByTestId('console-stage').boundingBox())!
  const reveal = (await page.getByTestId('console-toolbar-reveal').boundingBox())!
  await page.mouse.move(stage.x + stage.width - 20, reveal.y + reveal.height / 2)
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByTestId('console-zoom')).toBeVisible()
  await expectUncoveredViewport(page)
  await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height - 20)
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  // 釘選後指標離開仍維持展開；取消釘選才恢復自動收合。
  await toggle.hover()
  await page.getByTestId('console-toolbar-pin').click()
  await expect(page.getByTestId('console-toolbar-pin')).toHaveAttribute('aria-pressed', 'true')
  await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height - 20)
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expectUncoveredViewport(page)
  await page.getByTestId('console-toolbar-pin').click()
  await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height - 20)
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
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
  // 收合時展開鈕仍在 Tab 順序中，中斷入口可直接以鍵盤觸發。
  await page.getByTestId('console-end').focus()
  await page.keyboard.press('Enter')
  expect((await state(page)).ended).toBe(true)
})

// 全螢幕時收合列仍可中斷；釘選展開後閒置警告與繼續按鈕位於工具列之外、不被遮蔽。
test('fullscreen keeps end and idle warning reachable', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 })
  await page.goto(fixture)
  await page.getByTestId('public-warning-toggle').click()
  await page.getByTestId('console-fullscreen').click()
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true)
  // 從工具列按下全螢幕後焦點仍在工具區，依規則維持展開；釘選後即使焦點離開也不收合。
  const toggle = page.getByTestId('console-toolbar-toggle')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await page.getByTestId('console-toolbar-pin').click()
  await expect(page.getByTestId('console-zoom')).toBeVisible()
  await expectUncoveredViewport(page)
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
  // 觸控沒有懸停：點展開鈕展開，點回畫面收合並取得遠端輸入焦點。
  test('floating toolbar expands by tap and collapses when the screen is tapped', async ({
    page,
  }) => {
    await page.goto(fixture)
    await page.getByTestId('console-focus-mode').tap()
    const toggle = page.getByTestId('console-toolbar-toggle')
    await toggle.tap()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByTestId('console-zoom')).toBeVisible()
    expect(await pageOverflows(page)).toBe(false)
    const canvas = (await page.getByTestId('console-canvas').boundingBox())!
    await page.touchscreen.tap(canvas.x + canvas.width / 2, canvas.y + canvas.height - 10)
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByTestId('console-end')).toBeVisible()
  })
})
