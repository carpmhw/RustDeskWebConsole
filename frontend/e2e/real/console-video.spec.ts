import { expect, test } from '@playwright/test'
import { api, password, resetStack } from '../management/helpers/fixtures'
import {
  prepareOfficialTarget,
  openOfficialConsole,
  waitForClock,
  clockChanges,
  observeConsole,
} from './fixtures'
// 每案重建隔離DB/KV，真正配額及auth不調低。
test.beforeEach(() => resetStack())
for (const transport of ['tcp', 'ws'] as const) {
  // 真Canvas時計背景與變化才是成功，不以PeerInfo或streaming文字作唯一oracle。
  test('official video controls and lifecycle over ' + transport, async ({ page, browser }) => {
    const resources = observeConsole(page.context())
    const operations = { tickets: 0, assists: 0 }
    let socketsClosed = 0
    // 只累計真正WS close事件，不保存連線URL或加密payload。
    page.context().on('page', (opened) => {
      opened.on('websocket', (socket) => {
        socket.on('close', () => {
          socketsClosed++
        })
      })
    })
    // 只計正式attempt相關HTTP次數，不保存URL、認證headers、票證或proof。
    page.context().on('request', (request) => {
      const path = new URL(request.url()).pathname
      if (path.endsWith('/connect-ticket')) operations.tickets++
      if (path.endsWith('/login-assist')) operations.assists++
    })
    // 在新主控台載入前拒絕所有系統clipboard入口；只測公開fallback取消，絕不交換內容。
    await page.context().addInitScript(() => {
      // 每個入口都直接拒絕，不能讀取或覆寫瀏覽器／宿主剪貼簿。
      const denied = async (): Promise<never> => {
        throw new Error('public-native-denial')
      }
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { read: denied, readText: denied, write: denied, writeText: denied },
      })
    })
    // 只記錄取得目標的請求與首次影格繪製時間，供核對面板首幀；不保存URL、標頭或像素。
    await page.context().addInitScript(() => {
      const marks = { started: 0, drawn: 0 }
      Object.assign(window, { publicFrameMarks: marks })
      const request = window.fetch.bind(window)
      // 每次嘗試都先取得目標；新嘗試清掉上一次的繪製時間。
      window.fetch = (input, init) => {
        const path = new URL(input instanceof Request ? input.url : String(input), location.href)
          .pathname
        if (/\/api\/v1\/targets\/[a-f0-9-]{36}$/.test(path))
          Object.assign(marks, { started: performance.now(), drawn: 0 })
        return request(input, init)
      }
      const draw = CanvasRenderingContext2D.prototype.drawImage
      // 只觀察正式renderer交來的VideoFrame，仍呼叫原生繪製。
      CanvasRenderingContext2D.prototype.drawImage = function (
        this: CanvasRenderingContext2D,
        ...args: unknown[]
      ) {
        Reflect.apply(draw, this, args)
        if (args[0] instanceof VideoFrame && !marks.drawn) marks.drawn = performance.now()
      } as typeof draw
    })
    const fixture = await prepareOfficialTarget(transport)
    try {
      // 本人最近連線只以正式 API 讀取目標識別，不保存名稱或其他內容。
      const token = (
        await api<{ access_token: string }>(fixture.context, 'auth/login', 'POST', {
          username: fixture.username,
          password,
        })
      ).access_token
      // 讀取本人最近連線的目標識別清單。
      const recentIds = async (): Promise<string[]> =>
        (
          await api<{ recent: Array<{ id: string }> }>(
            fixture.context,
            'me/workspace',
            'GET',
            undefined,
            token,
          )
        ).recent.map((item) => item.id)
      expect(await recentIds()).toEqual([])
      const consolePage = await openOfficialConsole(page, fixture)
      await waitForClock(consolePage)
      await expect(consolePage.getByTestId('console-streaming')).toBeVisible()
      // 真實首張畫面呈現後才產生最近紀錄，且同一目標只有一筆。
      await expect.poll(recentIds).toEqual([fixture.targetId])
      await expect(consolePage.getByTestId('console-recent-failed')).toHaveCount(0)
      // 「畫面已連線」只顯示一次：phase僅留給報讀器，可見提示不重複朗讀。
      await expect(consolePage.getByTestId('console-phase')).toHaveText('畫面已連線。')
      expect(
        (await consolePage.getByTestId('console-phase').boundingBox())!.width,
      ).toBeLessThanOrEqual(1)
      await expect(consolePage.getByTestId('console-streaming')).toHaveAttribute(
        'aria-hidden',
        'true',
      )
      expect(await clockChanges(consolePage)).toBe(true)
      // 面板首幀須與頁內實際繪製時間一致；容許一次Worker往返與0.1秒顯示精度。
      const info = (id: string) => consolePage.getByTestId(`console-info-${id}`)
      const expectFirstFrame = async (): Promise<string> => {
        const measured = await consolePage.evaluate(() => {
          const marks = (
            window as unknown as { publicFrameMarks: { started: number; drawn: number } }
          ).publicFrameMarks
          return (marks.drawn - marks.started) / 1000
        })
        expect(measured).toBeGreaterThan(0)
        await expect(info('first-frame')).toHaveText(/^\d+\.\d 秒$/)
        const shown = (await info('first-frame').textContent())!
        expect(Math.abs(parseFloat(shown) - measured)).toBeLessThanOrEqual(0.3)
        console.log(`First frame: ${transport}/${shown}/${measured.toFixed(3)}`)
        return shown
      }
      await consolePage.getByTestId('console-info-toggle').click()
      const firstFrame = await expectFirstFrame()
      await expect(info('fps')).toHaveText(/^\d+(\.\d)? FPS$/)
      await expect(info('resolution')).toHaveText('1280×720')
      await expect(info('codec')).toHaveText(/^(VP8|VP9|AV1|H264)$/)
      await expect(info('traffic')).toHaveText(/^\d+(\.\d+)? Mbps$/)
      await expect(info('decode')).toHaveText(/^\d+(\.\d)? 毫秒$/)
      await expect(info('retries')).toHaveText('0 次')
      await expect(info('reason')).toHaveText('無')
      for (const value of ['低', '平衡']) {
        await consolePage.getByTestId('console-quality').selectOption({ label: value })
        await expect(info('quality')).toHaveText(value)
      }
      // Task12主控台接線回歸：真正MAC／Canvas之後才接管native DOM輸入。
      await expect(consolePage.getByTestId('console-auto-reconnect')).toBeChecked()
      await expect(consolePage.getByTestId('console-cad')).toHaveCount(0)
      const canvas = (await consolePage.getByTestId('console-canvas').elementHandle())!
      const ime = (await consolePage.getByTestId('console-ime').elementHandle())!
      const beforeFocus = { ...operations, ...resources }
      const viewportHeight = (await consolePage.getByTestId('console-viewport').boundingBox())!
        .height
      await consolePage.getByTestId('console-canvas').click({ position: { x: 10, y: 10 } })
      await expect(consolePage.getByTestId('console-input-active')).toBeVisible()
      await consolePage.getByTestId('console-focus-mode').click()
      await expect(consolePage.getByTestId('console-focus-mode')).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      await expect(consolePage.locator('.app-header')).not.toBeVisible()
      await expect(consolePage.getByTestId('console-input-active')).toHaveCount(0)
      await expect(consolePage.getByTestId('console-ime')).not.toBeFocused()
      await expect
        .poll(async () => (await consolePage.getByTestId('console-viewport').boundingBox())!.height)
        .toBeGreaterThan(viewportHeight)
      await consolePage.getByTestId('console-toolbar-toggle').click()
      await expect(consolePage.getByTestId('console-end')).toBeVisible()
      expect(await clockChanges(consolePage)).toBe(true)
      // 顯示模式切換不重算首幀，面板仍在。
      await expect(info('first-frame')).toHaveText(firstFrame)
      expect({ ...operations, ...resources }).toEqual(beforeFocus)
      await consolePage.getByTestId('console-focus-mode').click()
      await expect(consolePage.getByTestId('console-focus-mode')).toHaveAttribute(
        'aria-pressed',
        'false',
      )
      await expect(consolePage.locator('.app-header')).toBeVisible()
      // native節點仍是同一個，不能靠重掛route或Canvas維持看似成功的畫面。
      expect(
        await canvas.evaluate(
          (node) => node === document.querySelector('[data-testid="console-canvas"]'),
        ),
      ).toBe(true)
      expect(
        await ime.evaluate(
          (node) => node === document.querySelector('[data-testid="console-ime"]'),
        ),
      ).toBe(true)
      expect({ ...operations, ...resources }).toEqual(beforeFocus)
      await consolePage.getByTestId('console-canvas').click({ position: { x: 10, y: 10 } })
      await expect(consolePage.getByTestId('console-input-active')).toBeVisible()
      await consolePage.getByTestId('console-zoom').focus()
      await expect(consolePage.getByTestId('console-input-active')).toHaveCount(0)
      // 曾控制後移焦到本機工具顯示已暫停，不自動恢復控制。
      await expect(consolePage.locator('[data-control-state]')).toHaveAttribute(
        'data-control-state',
        'paused',
      )
      // 只在test端模擬browser拒絕native read，auth／WS／crypto沿正式API。
      await consolePage.evaluate(() => {
        navigator.clipboard.readText = async () => {
          throw new Error('public-native-denial')
        }
      })
      await consolePage.getByTestId('console-canvas').click({ position: { x: 10, y: 10 } })
      await expect(consolePage.getByTestId('console-input-active')).toBeVisible()
      await consolePage.getByTestId('console-clipboard-send').click()
      await expect(consolePage.getByTestId('console-clipboard-dialog')).toBeVisible()
      await expect(consolePage.getByTestId('console-input-active')).toHaveCount(0)
      await expect(consolePage.getByTestId('console-ime')).not.toBeFocused()
      await expect(consolePage.getByTestId('console-clipboard-waiting')).toHaveCount(0)
      await consolePage.getByTestId('console-clipboard-text').fill('Public transient fallback')
      await consolePage.getByTestId('console-clipboard-close').click()
      expect(
        await consolePage
          .getByTestId('console-clipboard-text')
          .evaluate(
            /* 不把DOM內容帶到report。 */ (element) =>
              (element as HTMLTextAreaElement).value === '',
          ),
      ).toBe(true)
      await consolePage.getByTestId('console-clipboard-send').click()
      await expect(consolePage.getByTestId('console-clipboard-dialog')).toBeVisible()
      await consolePage.getByTestId('console-clipboard-text').fill('Public expiring fallback')
      await expect(consolePage.getByTestId('console-clipboard-dialog')).not.toBeVisible({
        timeout: 35000,
      })
      expect(
        await consolePage
          .getByTestId('console-clipboard-text')
          .evaluate(
            /* 30秒清除只回布林。 */ (element) => (element as HTMLTextAreaElement).value === '',
          ),
      ).toBe(true)
      expect(await clockChanges(consolePage)).toBe(true)
      for (const value of ['fit', 'original', '0.5', '1', '1.5', '2']) {
        await consolePage.getByTestId('console-zoom').selectOption(value)
        expect(
          await consolePage.getByTestId('console-canvas').evaluate((element, zoom) => {
            const canvas = element as HTMLCanvasElement
            const viewport = canvas.parentElement!
            const scale =
              zoom === 'fit'
                ? Math.min(viewport.clientWidth / 1280, viewport.clientHeight / 720)
                : zoom === 'original'
                  ? 1
                  : Number(zoom)
            return (
              canvas.width === 1280 &&
              canvas.height === 720 &&
              Math.abs(parseFloat(canvas.style.width) - 1280 * scale) < 1 &&
              Math.abs(parseFloat(canvas.style.height) - 720 * scale) < 1
            )
          }, value),
        ).toBe(true)
      }
      for (const value of ['low', 'balanced', 'high'])
        await consolePage.getByTestId('console-quality').selectOption(value)
      await consolePage.getByTestId('console-fullscreen').click()
      await expect
        .poll(() => consolePage.evaluate(() => document.fullscreenElement !== null))
        .toBe(true)
      await expect(info('first-frame')).toHaveText(firstFrame)
      await consolePage.evaluate(() => document.exitFullscreen())
      await consolePage.getByTestId('console-zoom').selectOption('fit')
      // 拒絕路徑是test端browser行為，production不增加flag或降級。
      await consolePage.evaluate(() => {
        HTMLElement.prototype.requestFullscreen = async () => {
          throw new Error('public-denial')
        }
      })
      await consolePage.getByTestId('console-fullscreen').click()
      await expect(consolePage.getByTestId('console-fullscreen-unavailable')).toBeVisible()
      await expect(consolePage.getByTestId('console-streaming')).toBeVisible()
      expect(await clockChanges(consolePage)).toBe(true)
      await consolePage.reload()
      await waitForClock(consolePage)
      const closedBeforeCancel = socketsClosed
      await consolePage.getByTestId('console-end').click()
      await expect(consolePage.getByTestId('console-phase')).toHaveText('連線已取消／關閉')
      expect(
        await consolePage.getByTestId('console-canvas').evaluate((element) => {
          const canvas = element as HTMLCanvasElement
          return canvas
            .getContext('2d')!
            .getImageData(0, 0, canvas.width, canvas.height)
            .data.every((value) => value === 0)
        }),
      ).toBe(true)
      await expect.poll(() => resources.closed).toBe(resources.opened)
      // reload會銷毀舊Worker的CDP scope；明確取消以當前scope的原生WS close增量驗證。
      await expect.poll(() => socketsClosed).toBe(closedBeforeCancel + 1)
      await consolePage.getByTestId('console-retry').click()
      await waitForClock(consolePage)
      // 手動重開是新操作：首幀重新量測，不計為自動重試。
      await consolePage.getByTestId('console-info-toggle').click()
      await expectFirstFrame()
      await expect(info('retries')).toHaveText('0 次')
      expect(resources.wrongPrefix).toBe(0)
      expect(resources.workerAssets >= 3 && resources.opened >= 3 && resources.sockets >= 3).toBe(
        true,
      )
      // FPS 持續更新但不在任何即時報讀區內，避免每秒報讀。
      expect(
        await consolePage
          .getByTestId('console-stats')
          .evaluate(
            (node) =>
              node.getAttribute('aria-live') === 'off' &&
              !node.parentElement?.closest(
                '[role=status],[role=alert],[role=log],[aria-live]:not([aria-live=off])',
              ),
          ),
      ).toBe(true)
      const codec = await consolePage.getByTestId('console-stats').textContent()
      expect(/^(VP8|VP9|AV1|H264)/.test(codec ?? '')).toBe(true)
      console.log(
        'Official video: ' +
          browser.version() +
          '/' +
          transport +
          '/' +
          codec?.match(/^(VP8|VP9|AV1|H264)/)?.[0],
      )
      expect(
        await consolePage.evaluate(
          () =>
            Object.keys(localStorage).every((key) =>
              ['rdweb.colorMode', 'rdweb.locale', 'rdweb.displayTimeZone'].includes(key),
            ) && sessionStorage.length === 0,
        ),
      ).toBe(true)
      // 真影像後的離頁必須收回專注外觀並關閉Worker／WS，不留下舊scope。
      const closedBeforeExit = socketsClosed
      await consolePage.getByTestId('console-focus-mode').click()
      await expect(consolePage.locator('.app-header')).not.toBeVisible()
      await consolePage.getByRole('link', { name: '目標主機', exact: true }).click()
      await expect(
        consolePage.getByRole('heading', { name: '目標主機', exact: true }),
      ).toBeVisible()
      await expect(consolePage.locator('.app-header')).toBeVisible()
      await expect(consolePage.getByTestId('console-canvas')).toHaveCount(0)
      await expect.poll(() => resources.closed).toBe(resources.opened)
      await expect.poll(() => socketsClosed).toBe(closedBeforeExit + 1)
      await consolePage.close()
    } finally {
      await fixture.context.dispose()
    }
  })
  // Main停頓仍有真加密影像，30秒inflight timeout必须清資源及Canvas。
  test('official slow presentation remains bounded over ' + transport, async ({ page }) => {
    const resources = observeConsole(page.context())
    // 在renderer捕捉native方法之前加入test端wrapper，production沒有測試flag。
    await page.context().addInitScript(() => {
      let paused = false
      const original = window.requestAnimationFrame.bind(window)
      window.addEventListener('rdweb-public-test-pause', () => {
        paused = true
      })
      window.requestAnimationFrame = (callback) =>
        original((time) => {
          if (!paused) callback(time)
        })
    })
    const fixture = await prepareOfficialTarget(transport)
    try {
      const consolePage = await openOfficialConsole(page, fixture)
      await waitForClock(consolePage)
      expect(await clockChanges(consolePage)).toBe(true)
      const cdp = await consolePage.context().newCDPSession(consolePage)
      await cdp.send('Performance.enable')
      // CDP只讀Main JS heap數字，沒有像素或native/GPU總bytes的宣稱。
      const heap = async (): Promise<number> => {
        const result = await cdp.send('Performance.getMetrics')
        const value = result.metrics.find((metric) => metric.name === 'JSHeapUsedSize')?.value
        if (value === undefined || !Number.isFinite(value))
          throw new Error('Safe heap metric unavailable')
        return Math.round(value / 1024)
      }
      const before = await heap()
      await consolePage.evaluate(() => window.dispatchEvent(new Event('rdweb-public-test-pause')))
      // 固定觀察間隔用來取趨勢，不修改production期限或等待假的成功訊號。
      await consolePage.waitForTimeout(12000)
      const during = await heap()
      await expect(consolePage.getByRole('alert')).toHaveAttribute(
        'data-error-code',
        'video_timeout',
        { timeout: 45000 },
      )
      expect(
        await consolePage.getByTestId('console-canvas').evaluate((element) => {
          const canvas = element as HTMLCanvasElement
          return canvas
            .getContext('2d')!
            .getImageData(0, 0, canvas.width, canvas.height)
            .data.every((value) => value === 0)
        }),
      ).toBe(true)
      await expect.poll(() => resources.closed).toBe(resources.opened)
      expect(resources.wrongPrefix).toBe(0)
      console.log(
        'Main JS heap KiB: ' + transport + '/' + before + '/' + during + '/' + (await heap()),
      )
      await cdp.detach()
      await consolePage.close()
    } finally {
      await fixture.context.dispose()
    }
  })
}
