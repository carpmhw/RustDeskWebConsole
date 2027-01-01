import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { resetStack } from '../management/helpers/fixtures'
import { openOfficialConsole, observeConsole, clockChanges } from './fixtures'
import {
  clickRemote,
  remotePagePoint,
  assertCanvasEmptyAndWorkersClosed,
  clipboardMatches,
  assertPublicClipboard,
  prepareLinuxInputTarget,
  prepareLinuxInputTargets,
  prepareInputTarget,
  openConsoleLink,
  startReceiving,
  waitForInputVideo,
} from './input-fixtures'
import { WINDOWS_CHORD_GAP_MS, windowsClickAnchor, windowsTitleBarAnchor } from './windows-timing'
import { inputPlatforms } from './windows-runtime'
import { prepareWindowsTargets } from './windows-fixtures'
import { installInputDiagnostics } from './input-diagnostics'
import { pacedTextBudgetMs } from './text-pacing-budget'
import { createClipboardTextLogger, type ClipboardTextRecord } from './clipboard-text-log'
import type { ClipboardOracleStage } from './clipboard-oracle'
const platforms = inputPlatforms()
const textLogger = platforms.includes('windows') ? createClipboardTextLogger(process.env) : null

// 原oracle結束後只取短命診斷；檔案延至整案finally，避免在兩階段中間插入disk等待。
async function assertWindowsClipboard(
  page: Page,
  expected: string,
  sentinel: string,
  stage: ClipboardOracleStage,
  transport: 'tcp' | 'ws',
  records: ClipboardTextRecord[],
): Promise<void> {
  try {
    await assertPublicClipboard(page, expected, sentinel, stage)
  } finally {
    if (textLogger) {
      try {
        const snapshot = await page.evaluate(
          // 只有顯式opt-in測試可傳回短命文字，取出後清除browser端引用。
          () => {
            const port = window.__rdwebInputDiagnostics
            if (!port) throw new Error('clipboard_text_log_unavailable')
            const readback = port.takeReadback()
            return {
              nativeWrite: port.takeText(),
              readback: readback.value,
              source: readback.source,
            }
          },
        )
        records.push({ transport, stage, expected, ...snapshot })
      } catch {
        console.warn('clipboard_text_log_unavailable')
      }
    }
  }
}

// 公開xev記錄只取按鍵／滑鈕事件的種類、button或keysym與視窗內座標，不輸出其他內容。
type NativeEvent = {
  kind: 'ButtonPress' | 'ButtonRelease' | 'KeyPress' | 'KeyRelease'
  detail: string
  x: number
  y: number
}
function publicNativeEvents(): NativeEvent[] {
  let raw: string
  try {
    raw = execFileSync(
      'docker',
      [
        'compose',
        '-f',
        'frontend/e2e/docker/docker-compose.rustdesk-test.yml',
        'exec',
        '-T',
        'target',
        'sh',
        '-c',
        "grep -E -A4 '^(ButtonPress|ButtonRelease|KeyPress|KeyRelease) event' /test-state/public-input-events || true",
      ],
      {
        cwd: '..',
        encoding: 'utf8',
        timeout: 10000,
        maxBuffer: 1 << 20,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
  } catch {
    throw new Error('Public input events unavailable')
  }
  const events: NativeEvent[] = []
  let current: NativeEvent | null = null
  for (const line of raw.split('\n')) {
    const head = /^(ButtonPress|ButtonRelease|KeyPress|KeyRelease) event/.exec(line)
    if (head) {
      current = { kind: head[1] as NativeEvent['kind'], detail: '', x: -1, y: -1 }
      events.push(current)
      continue
    }
    if (!current) continue
    const point = /\((-?\d+),(-?\d+)\), root:/.exec(line)
    if (point) {
      current.x = Number(point[1])
      current.y = Number(point[2])
    }
    const button = /, button (\d+),/.exec(line)
    if (button) current.detail = 'button' + button[1]
    const keysym = /\(keysym 0x[0-9a-f]+, ([A-Za-z0-9_]+)\)/.exec(line)
    if (keysym) current.detail = keysym[1]!
  }
  return events
}

// 以官方選項重建本輪owned受控端：disable時關閉鍵鼠控制權限；身分與密碼保存在volume不變。
function recreateTarget(disableKeyboard: boolean): void {
  const options = {
    cwd: '..',
    timeout: 180000,
    stdio: 'ignore' as const,
    env: { ...process.env, RDWEB_TARGET_DISABLE_KEYBOARD: disableKeyboard ? '1' : '' },
  }
  try {
    execFileSync(
      'docker',
      [
        'compose',
        '-f',
        'frontend/e2e/docker/docker-compose.rustdesk-test.yml',
        'up',
        '-d',
        '--force-recreate',
        '--wait',
        '--wait-timeout',
        '90',
        'target',
      ],
      options,
    )
    execFileSync(process.execPath, ['frontend/e2e/scripts/wait-rustdesk-online.mjs'], options)
  } catch {
    throw new Error('Public target recreation failed')
  }
}

// 真auth／Redis配額保持正式設定，每case只隔離自己的測試stack。
test.beforeEach(() => resetStack())
// 公開observer只回傳事件數量，原始按鍵與座標不離開owned target。
function publicEventCounts(): { keyPress: number; keyRelease: number; mousePress: number } {
  try {
    const counts = execFileSync(
      'docker',
      [
        'compose',
        '-f',
        'frontend/e2e/docker/docker-compose.rustdesk-test.yml',
        'exec',
        '-T',
        'target',
        'sh',
        '-c',
        'awk \'/^KeyPress / { kp++ } /^KeyRelease / { kr++ } /^ButtonPress / { mp++ } END { printf "%d %d %d\\n", kp, kr, mp }\' /test-state/public-input-events',
      ],
      {
        cwd: '..',
        encoding: 'utf8',
        timeout: 10000,
        maxBuffer: 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
      .trim()
      .split(' ')
      .map(Number)
    if (
      counts.length !== 3 ||
      counts.some(/* 計數只接受有界非負整數。 */ (n) => !Number.isSafeInteger(n) || n < 0)
    )
      throw new Error()
    return { keyPress: counts[0]!, keyRelease: counts[1]!, mousePress: counts[2]! }
  } catch {
    throw new Error('Public input event counts unavailable')
  }
}
if (platforms.includes('linux')) {
  // 使用真formal admin API但只存public synthetic Windows資料，不登入／控制任何Windows。
  test('public saved input fixture API contract', async () => {
    const pairs = [await prepareLinuxInputTargets()]
    try {
      pairs.push(
        await prepareWindowsTargets({
          RDWEB_WINDOWS_ID_TCP: 'fixture.example:21116',
          RDWEB_WINDOWS_RELAY_TCP: 'fixture.example:21117',
          RDWEB_WINDOWS_ID_WS: 'fixture.example:21118',
          RDWEB_WINDOWS_RELAY_WS: 'fixture.example:21119',
          RDWEB_WINDOWS_PUBLIC_KEY: 'cHVibGljLWZpeHR1cmUta2V5LTEyMzQ1Njc4OTAxMjM=',
          RDWEB_WINDOWS_TARGET_ID: '123456789',
          RDWEB_WINDOWS_PASSWORD: 'public-fixture-password',
          RDWEB_WINDOWS_EDITOR_X: '0',
          RDWEB_WINDOWS_EDITOR_Y: '61',
          RDWEB_WINDOWS_EDITOR_WIDTH: '1398',
          RDWEB_WINDOWS_EDITOR_HEIGHT: '894',
        }),
      )
      for (const [index, pair] of pairs.entries()) {
        expect(pair.length).toBe(2)
        expect(
          pair[0]!.username === pair[1]!.username && pair[0]!.context === pair[1]!.context,
        ).toBe(true)
        expect(pair[0]!.targetId !== pair[1]!.targetId).toBe(true)
        expect(pair[0]!.name !== pair[1]!.name).toBe(true)
        for (const fixture of pair) {
          expect(fixture.platform).toBe(index === 0 ? 'linux' : 'windows')
          expect(Object.keys(fixture).sort()).toEqual(
            index === 0
              ? ['context', 'editor', 'name', 'observer', 'platform', 'targetId', 'username']
              : ['context', 'editor', 'name', 'platform', 'targetId', 'username'],
          )
          expect(/^[0-9a-f-]{36}$/.test(fixture.targetId)).toBe(true)
        }
        if (index === 1) expect(pair[0]!.editor).toEqual({ x: 0, y: 61, width: 1398, height: 894 })
      }
    } finally {
      for (const pair of pairs) await pair[0]!.context.dispose()
    }
  })
}
if (platforms.includes('linux')) {
  // 受控端關閉鍵鼠權限時，主控台不得取得輸入焦點、不得送出任何鍵鼠事件，接收遠端複製亦停用。
  test('public Linux target keyboard permission denial blocks input', async ({ page }) => {
    recreateTarget(true)
    try {
      const fixture = await prepareLinuxInputTarget('tcp')
      try {
        const consolePage = await openOfficialConsole(page, fixture)
        await waitForInputVideo(consolePage, fixture)
        // 傳送本機文字可用代表受控端權限狀態已送達；接收遠端複製需鍵鼠權限，故此時必須停用。
        await expect(consolePage.getByTestId('console-clipboard-send')).toBeEnabled()
        await expect(consolePage.getByTestId('console-clipboard-copy')).toBeDisabled()
        const before = publicEventCounts()
        // 權限狀態已知後，未取得鍵鼠權限即不會取得焦點，也不送出點擊或按鍵。
        await clickRemote(consolePage, fixture.observer!.x + 120, fixture.observer!.y + 120)
        await consolePage.keyboard.press('F8')
        await expect(consolePage.getByTestId('console-input-active')).toHaveCount(0)
        // 權限不足明示僅供檢視，不顯示控制中或等待控制。
        await expect(consolePage.locator('[data-control-state]')).toHaveAttribute(
          'data-control-state',
          'view_only',
        )
        expect(publicEventCounts()).toEqual(before)
        await consolePage.getByTestId('console-end').click()
        await consolePage.close()
      } finally {
        await fixture.context.dispose()
      }
    } finally {
      recreateTarget(false)
    }
  })
}
for (const transport of platforms.includes('linux') ? (['tcp', 'ws'] as const) : []) {
  // 捕捉UI有焦點但native鍵鼠未送達的真邊界回歸，功能鍵不含文字。
  test('public Linux native event delivery over ' + transport, async ({ page }) => {
    const fixture = await prepareLinuxInputTarget(transport)
    try {
      const consolePage = await openOfficialConsole(page, fixture)
      await waitForInputVideo(consolePage, fixture)
      const before = publicEventCounts()
      // 尚未點畫面前是等待控制；點擊後才是控制中。
      const control = consolePage.locator('[data-control-state]')
      await expect(control).toHaveAttribute('data-control-state', 'waiting')
      await clickRemote(consolePage, fixture.observer!.x + 120, fixture.observer!.y + 120)
      await expect(consolePage.getByTestId('console-input-active')).toBeVisible()
      await expect(control).toHaveAttribute('data-control-state', 'active')
      await consolePage.keyboard.press('F8')
      await expect
        .poll(
          /* 只輸出公開事件計數差。 */ () => {
            const after = publicEventCounts()
            return {
              keyPress: after.keyPress - before.keyPress,
              keyRelease: after.keyRelease - before.keyRelease,
              mousePress: after.mousePress - before.mousePress,
            }
          },
          { timeout: 10000 },
        )
        .toEqual({ keyPress: 1, keyRelease: 1, mousePress: 1 })
      // 移焦到本機工具即暫停並釋放，工具上的按鍵不送往遠端。
      const paused = publicEventCounts()
      await consolePage.getByTestId('console-zoom').focus()
      await expect(control).toHaveAttribute('data-control-state', 'paused')
      await consolePage.keyboard.press('F8')
      expect(publicEventCounts().keyPress).toBe(paused.keyPress)
      await consolePage.getByTestId('console-end').click()
      await consolePage.close()
    } finally {
      await fixture.context.dispose()
    }
  })
  // 切到其他分頁再切回：隱藏期間不執行RAF仍持續呈現，切回後同一連線可繼續操作而不被視為重播。
  test('public Linux console survives hiding the tab over ' + transport, async ({ page }) => {
    // headless分頁恆為可見；以可見狀態與暫停RAF重現瀏覽器對背景分頁的行為，不改產品計時。
    await page.context().addInitScript(() => {
      const frame = window.requestAnimationFrame.bind(window)
      const held: FrameRequestCallback[] = []
      let hidden = false
      window.requestAnimationFrame = (callback) => (hidden ? -held.push(callback) : frame(callback))
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => (hidden ? 'hidden' : 'visible'),
      })
      window.addEventListener('rdweb-test-visibility', (event) => {
        hidden = (event as CustomEvent<boolean>).detail
        document.dispatchEvent(new Event('visibilitychange'))
        if (!hidden) for (const callback of held.splice(0)) frame(callback)
      })
    })
    const fixture = await prepareLinuxInputTarget(transport)
    try {
      const consolePage = await openOfficialConsole(page, fixture)
      await waitForInputVideo(consolePage, fixture)
      // 只切換測試端的可見狀態，不觸碰連線或輸入元件。
      const setHidden = (hidden: boolean): Promise<void> =>
        consolePage.evaluate((detail) => {
          window.dispatchEvent(new CustomEvent('rdweb-test-visibility', { detail }))
        }, hidden)
      // 點擊取得焦點並按一次F8，等公開事件計數確認已送達受控端。
      const operate = async (): Promise<void> => {
        const before = publicEventCounts()
        await clickRemote(consolePage, fixture.observer!.x + 120, fixture.observer!.y + 120)
        await expect(consolePage.getByTestId('console-input-active')).toBeVisible()
        await consolePage.keyboard.press('F8')
        await expect
          .poll(
            /* 只比較公開按下次數。 */ () => {
              const after = publicEventCounts()
              return [after.keyPress - before.keyPress, after.mousePress - before.mousePress]
            },
            { timeout: 10000 },
          )
          .toEqual([1, 1])
      }
      await operate()
      await setHidden(true)
      expect(await clockChanges(consolePage)).toBe(true)
      await setHidden(false)
      await expect(consolePage.getByTestId('console-input-active')).toHaveCount(0)
      await operate()
      await expect(consolePage.getByTestId('console-streaming')).toBeVisible()
      await consolePage.getByTestId('console-end').click()
      await consolePage.close()
    } finally {
      await fixture.context.dispose()
    }
  })
  // 真受控端滑鼠語意：縮放後左／右／中鍵、拖曳、滾輪方向與座標，及失焦時放開已按住的修飾鍵。
  test('public Linux native pointer semantics over ' + transport, async ({ page }) => {
    const fixture = await prepareLinuxInputTarget(transport)
    try {
      const consolePage = await openOfficialConsole(page, fixture)
      await waitForInputVideo(consolePage, fixture)
      await consolePage.getByTestId('console-zoom').selectOption('0.5')
      const o = fixture.observer!
      const at = (dx: number, dy: number) => remotePagePoint(consolePage, o.x + dx, o.y + dy)
      const before = publicNativeEvents().length
      const since = () => publicNativeEvents().slice(before)
      await clickRemote(consolePage, o.x + 40, o.y + 40)
      await expect(consolePage.getByTestId('console-input-active')).toBeVisible()
      for (const [button, d] of [
        ['right', 60],
        ['middle', 80],
      ] as const) {
        const p = await at(d, d)
        await consolePage.mouse.click(p.x, p.y, { button })
      }
      const from = await at(100, 100),
        to = await at(150, 140)
      await consolePage.mouse.move(from.x, from.y)
      await consolePage.mouse.down()
      await consolePage.mouse.move(to.x, to.y, { steps: 5 })
      await consolePage.mouse.up()
      // 縮放後一個遠端畫素約0.5本機px，座標容許±2遠端畫素。
      const near = (e: NativeEvent | undefined, x: number, y: number) =>
        !!e && Math.abs(e.x - x) <= 2 && Math.abs(e.y - y) <= 2
      await expect
        .poll(
          () => {
            const b = since().filter((e) => e.kind.startsWith('Button'))
            return [
              b.length,
              b.map((e) => e.kind + ':' + e.detail).join(','),
              near(b[0], 40, 40) && near(b[2], 60, 60) && near(b[4], 80, 80),
              near(b[6], 100, 100) && near(b[7], 150, 140),
            ]
          },
          { timeout: 10000 },
        )
        .toEqual([
          8,
          'ButtonPress:button1,ButtonRelease:button1,ButtonPress:button3,ButtonRelease:button3,ButtonPress:button2,ButtonRelease:button2,ButtonPress:button1,ButtonRelease:button1',
          true,
          true,
        ])
      // 滾輪方向：向上為X11 button4、向下為button5，各至少一次且不混入反向。
      const wheelStart = since().length
      await consolePage.mouse.wheel(0, -120)
      await expect
        .poll(() =>
          since()
            .slice(wheelStart)
            .filter((e) => e.kind === 'ButtonPress')
            .map((e) => e.detail),
        )
        .toContain('button4')
      expect(
        since()
          .slice(wheelStart)
          .some((e) => e.detail === 'button5'),
      ).toBe(false)
      const downStart = since().length
      await consolePage.mouse.wheel(0, 120)
      await expect
        .poll(() =>
          since()
            .slice(downStart)
            .filter((e) => e.kind === 'ButtonPress')
            .map((e) => e.detail),
        )
        .toContain('button5')
      expect(
        since()
          .slice(downStart)
          .some((e) => e.detail === 'button4'),
      ).toBe(false)
      // 按住Ctrl後焦點移到工具列：遠端須收到恰好一次Control_L放開，之後放開本機鍵不再送。
      const keyStart = since().length
      await consolePage.keyboard.down('Control')
      await expect
        .poll(() =>
          since()
            .slice(keyStart)
            .filter((e) => e.detail === 'Control_L')
            .map((e) => e.kind),
        )
        .toEqual(['KeyPress'])
      await consolePage.getByTestId('console-zoom').focus()
      await expect(consolePage.getByTestId('console-input-active')).toHaveCount(0)
      await expect
        .poll(() =>
          since()
            .slice(keyStart)
            .filter((e) => e.detail === 'Control_L')
            .map((e) => e.kind),
        )
        .toEqual(['KeyPress', 'KeyRelease'])
      await consolePage.keyboard.up('Control')
      await consolePage.getByTestId('console-end').click()
      expect(
        since()
          .slice(keyStart)
          .filter((e) => e.detail === 'Control_L'),
      ).toHaveLength(2)
      await consolePage.close()
    } finally {
      await fixture.context.dispose()
    }
  })
  // 點擊文字child後普通文字必須改變native文字區，避免鍵盤仍落在filename欄位。
  test('public Linux native editor text effect over ' + transport, async ({ page }) => {
    const fixture = await prepareLinuxInputTarget(transport)
    try {
      const consolePage = await openOfficialConsole(page, fixture)
      await waitForInputVideo(consolePage, fixture)
      await clickRemote(consolePage, fixture.editor.x + 80, fixture.editor.y + 30)
      const changed = consolePage.evaluate(
        /* 影像只在browser closure比較，回布林且不把像素或hash放全域。 */ async (r) => {
          const canvas = document.querySelector<HTMLCanvasElement>(
            '[data-testid="console-canvas"]',
          )!
          const ctx = canvas.getContext('2d')!
          const before = ctx.getImageData(r.x + 20, r.y + 2, r.width - 40, 20).data
          for (let i = 0; i < 50; i++) {
            await new Promise(
              /* 有界取樣不替代native文字回讀。 */ (resolve) => setTimeout(resolve, 100),
            )
            const after = ctx.getImageData(r.x + 20, r.y + 2, r.width - 40, 20).data
            let difference = 0
            for (let p = 0; p < before.length; p += 4)
              if (Math.abs(before[p]! - after[p]!) > 50) difference++
            if (difference > 100) return true
          }
          return false
        },
        fixture.editor,
      )
      await consolePage.keyboard.insertText('Public native editor effect')
      expect(await changed).toBe(true)
      await consolePage.getByTestId('console-end').click()
      await consolePage.close()
    } finally {
      await fixture.context.dispose()
    }
  })
  // native editor回讀才算輸入有效，wire已送或UI streaming都不能代替。
  test('public Linux text and clipboard oracle over ' + transport, async ({ page, browser }) => {
    const fixture = await prepareLinuxInputTarget(transport)
    const resources = observeConsole(page.context())
    const sample = 'Public RustDesk input oracle ' + randomUUID()
    const outboundSample = 'Public local RustDesk '.repeat(32) + randomUUID()
    try {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      const consolePage = await openOfficialConsole(page, fixture)
      await waitForInputVideo(consolePage, fixture)
      await clickRemote(consolePage, fixture.editor.x + 80, fixture.editor.y + 30)
      await expect(consolePage.getByTestId('console-input-active')).toBeVisible()
      await consolePage.keyboard.press('Control+a')
      // Xaw不像一般editor自動以insert取代selection；Ctrl+W為其已文件化刪除選取。
      await consolePage.keyboard.press('Control+w')
      await consolePage.keyboard.insertText(sample)
      // 本機sentinel確保不能以舊localclipboard冒充remote讀取。
      await consolePage.evaluate(
        /* 公開sentinel，內容不進report。 */ () =>
          navigator.clipboard.writeText('Public local sentinel'),
      )
      await startReceiving(consolePage)
      await clickRemote(consolePage, fixture.editor.x + 80, fixture.editor.y + 30)
      await consolePage.keyboard.press('Control+a')
      await consolePage.keyboard.press('Control+c')
      await assertPublicClipboard(consolePage, sample, 'Public local sentinel', 'remote_input')
      await expect(consolePage.getByTestId('console-clipboard-waiting')).toHaveCount(0)
      // 本機寫入完成才標示遠端→本機成功，提示只含固定文案，不含剪貼簿內容。
      const clipboardStatus = consolePage.getByTestId('console-clipboard-status')
      await expect(clipboardStatus).toHaveAttribute('data-clipboard-state', 'copied')
      expect(
        await clipboardStatus.evaluate(
          /* 只回布林，不把內容帶到report。 */ (node, value) => !node.textContent?.includes(value),
          sample,
        ),
      ).toBe(true)
      await consolePage.evaluate(
        /* 本機公開文字僅於顯式send動作交給原Main port。 */ (publicSample) =>
          navigator.clipboard.writeText(publicSample),
        outboundSample,
      )
      await consolePage.getByTestId('console-clipboard-send').click()
      await expect(consolePage.getByTestId('console-clipboard-send')).toBeEnabled()
      await expect(consolePage.getByTestId('console-operation-error')).toHaveCount(0)
      // 送出只標示已交給遠端剪貼簿，不宣稱已貼上，也不含送出內容。
      await expect(clipboardStatus).toHaveAttribute('data-clipboard-state', 'sent')
      expect(
        await clipboardStatus.evaluate(
          /* 只回布林，不把內容帶到report。 */ (node, value) => !node.textContent?.includes(value),
          outboundSample,
        ),
      ).toBe(true)
      await clickRemote(consolePage, fixture.editor.x + 80, fixture.editor.y + 30)
      await consolePage.keyboard.press('Control+a')
      await consolePage.keyboard.press('Control+w')
      await consolePage.keyboard.press('Control+v')
      await consolePage.evaluate(
        /* sent本機內容先清成另一sentinel，不能以本機同字冒充nativepaste。 */ () =>
          navigator.clipboard.writeText('Public local sentinel after send'),
      )
      await startReceiving(consolePage)
      await clickRemote(consolePage, fixture.editor.x + 80, fixture.editor.y + 30)
      await consolePage.keyboard.press('Control+a')
      await consolePage.keyboard.press('Control+c')
      await assertPublicClipboard(
        consolePage,
        outboundSample,
        'Public local sentinel after send',
        'outbound_roundtrip',
      )
      await expect(consolePage.getByTestId('console-clipboard-waiting')).toHaveCount(0)
      expect(resources.wrongPrefix).toBe(0)
      await consolePage.getByTestId('console-end').click()
      await assertCanvasEmptyAndWorkersClosed(consolePage)
      await expect
        .poll(/* Worker cleanup不能以handle promise代替。 */ () => resources.closed)
        .toBe(resources.opened)
      await consolePage.close()
      const reopened = await openConsoleLink(page, fixture)
      await waitForInputVideo(reopened, fixture)
      await reopened.getByTestId('console-end').click()
      await assertCanvasEmptyAndWorkersClosed(reopened)
      await expect
        .poll(/* 同family新console也必須釋放本次Worker。 */ () => resources.closed)
        .toBe(resources.opened)
      await reopened.close()
      console.log('Public Linux input oracle: ' + browser.version() + '/' + transport + '/PASS')
    } finally {
      await fixture.context.dispose()
    }
  })
  // 已核准限制：只有既有clipboard無新事件時安全逾時，不擅取舊內容或中斷影像。
  test('public Linux settled clipboard times out safely over ' + transport, async ({ page }) => {
    const fixture = await prepareLinuxInputTarget(transport)
    const resources = observeConsole(page.context())
    try {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      const consolePage = await openOfficialConsole(page, fixture)
      await waitForInputVideo(consolePage, fixture)
      await clickRemote(consolePage, fixture.editor.x + 80, fixture.editor.y + 30)
      await consolePage.keyboard.press('Control+a')
      await consolePage.keyboard.press('Control+w')
      await consolePage.keyboard.insertText('Public settled clipboard oracle')
      await consolePage.keyboard.press('Control+a')
      await consolePage.keyboard.press('Control+c')
      expect(await clockChanges(consolePage)).toBe(true)
      await consolePage.evaluate(
        /* 公開sentinel不能冒充遠端既有clipboard。 */ () =>
          navigator.clipboard.writeText('Public local sentinel'),
      )
      await startReceiving(consolePage)
      await expect(consolePage.getByTestId('console-operation-error')).toHaveAttribute(
        'data-operation-code',
        'clipboard_timeout',
        { timeout: 7000 },
      )
      await expect(consolePage.getByTestId('console-clipboard-waiting')).toHaveCount(0)
      // 逾時不得顯示成功，也不自動重送或改寫本機剪貼簿。
      await expect(consolePage.getByTestId('console-clipboard-status')).toHaveCount(0)
      expect(await clipboardMatches(consolePage, 'Public local sentinel')).toBe(true)
      await expect(consolePage.getByTestId('console-streaming')).toBeVisible()
      expect(await clockChanges(consolePage)).toBe(true)
      await consolePage.getByTestId('console-end').click()
      await expect
        .poll(/* 真Worker收尾與正常operation相同。 */ () => resources.closed)
        .toBe(resources.opened)
      await consolePage.close()
    } finally {
      await fixture.context.dispose()
    }
  })
  // live事件必須取得本次文字，不能以settled預期逾時降低成功門檻。
  test('public Linux live clipboard event over ' + transport, async ({ page, browser }) => {
    const fixture = await prepareLinuxInputTarget(transport)
    try {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      const consolePage = await openOfficialConsole(page, fixture)
      await waitForInputVideo(consolePage, fixture)
      await clickRemote(consolePage, fixture.editor.x + 80, fixture.editor.y + 30)
      await expect(consolePage.getByTestId('console-input-active')).toBeVisible()
      await consolePage.keyboard.press('Control+a')
      await consolePage.keyboard.press('Control+w')
      await consolePage.keyboard.insertText('Public live clipboard oracle')
      await consolePage.evaluate(
        /* 公開sentinel防本機假成功。 */ () =>
          navigator.clipboard.writeText('Public local sentinel'),
      )
      await startReceiving(consolePage)
      // 再點同一pixel也是IME透明surface的真回歸，不得force繞過遮擋。
      await clickRemote(consolePage, fixture.editor.x + 80, fixture.editor.y + 30)
      await expect(consolePage.getByTestId('console-input-active')).toBeVisible()
      await consolePage.keyboard.press('Control+a')
      await consolePage.keyboard.press('Control+c')
      await expect
        .poll(
          /* remote文字只在RAM比較。 */ () =>
            clipboardMatches(consolePage, 'Public live clipboard oracle'),
          { timeout: 10000 },
        )
        .toBe(true)
      await expect(consolePage.getByTestId('console-clipboard-waiting')).toHaveCount(0)
      console.log('Public live clipboard: ' + browser.version() + '/' + transport + '/PASS')
      await consolePage.getByTestId('console-end').click()
      await consolePage.close()
    } finally {
      await fixture.context.dispose()
    }
  })
  // 英文locale同樣呈現可操作的先接收流程，而非僅比對message字串。
  test('public Linux English receive UI over ' + transport, async ({ page }) => {
    const fixture = await prepareLinuxInputTarget(transport)
    try {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      const consolePage = await openOfficialConsole(page, fixture)
      await waitForInputVideo(consolePage, fixture)
      await consolePage.evaluate(
        /* 只設定既有公開語言偏好。 */ () => localStorage.setItem('rdweb.locale', 'en'),
      )
      await consolePage.reload()
      await waitForInputVideo(consolePage, fixture)
      await clickRemote(consolePage, fixture.editor.x + 80, fixture.editor.y + 30)
      await consolePage.keyboard.press('Control+a')
      await consolePage.keyboard.press('Control+w')
      await consolePage.keyboard.insertText('Public English receive oracle')
      await consolePage.evaluate(
        /* 已有local內容不能冒充新remote結果。 */ () =>
          navigator.clipboard.writeText('Public local sentinel'),
      )
      await startReceiving(consolePage, 'en')
      await clickRemote(consolePage, fixture.editor.x + 80, fixture.editor.y + 30)
      await consolePage.keyboard.press('Control+a')
      await consolePage.keyboard.press('Control+c')
      await expect
        .poll(
          /* 真native內容只回布林。 */ () =>
            clipboardMatches(consolePage, 'Public English receive oracle'),
          { timeout: 10000 },
        )
        .toBe(true)
      await expect(consolePage.getByTestId('console-clipboard-waiting')).toHaveCount(0)
      await consolePage.getByTestId('console-end').click()
      await consolePage.close()
    } finally {
      await fixture.context.dispose()
    }
  })
  for (const locale of ['zh-TW', 'en'] as const) {
    // 只有本機native port拒絕被替換；remote事件、加密wire及私有fallback仍走真production。
    test(
      'public Linux receive fallback label over ' + transport + '/' + locale,
      async ({ page }) => {
        const fixture = await prepareLinuxInputTarget(transport)
        try {
          await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
          const consolePage = await openOfficialConsole(page, fixture)
          await waitForInputVideo(consolePage, fixture)
          if (locale === 'en') {
            await consolePage.evaluate(
              /* 沿正式公開偏好載入英文，不直接改Vue內部state。 */ () =>
                localStorage.setItem('rdweb.locale', 'en'),
            )
            await consolePage.reload()
            await waitForInputVideo(consolePage, fixture)
          }
          await clickRemote(consolePage, fixture.editor.x + 80, fixture.editor.y + 30)
          await consolePage.keyboard.press('Control+a')
          await consolePage.keyboard.press('Control+w')
          await consolePage.keyboard.insertText('Public receive fallback oracle ' + locale)
          await consolePage.evaluate(
            /* native拒絕測試不mockremote clipboard或成功結果。 */ async () => {
              await navigator.clipboard.writeText('Public local sentinel')
              Object.defineProperty(navigator.clipboard, 'writeText', {
                configurable: true,
                // 模擬瀏覽器拒絕單次native寫入，不讀或保存參數。
                value: async () => {
                  throw new DOMException('public denial', 'NotAllowedError')
                },
              })
            },
          )
          await startReceiving(consolePage, locale)
          await clickRemote(consolePage, fixture.editor.x + 80, fixture.editor.y + 30)
          await consolePage.keyboard.press('Control+a')
          await consolePage.keyboard.press('Control+c')
          await expect(consolePage.getByTestId('console-clipboard-dialog')).toBeVisible()
          await expect(consolePage.getByTestId('console-clipboard-waiting')).toHaveCount(0)
          await expect(consolePage.getByTestId('console-operation-error')).toHaveAttribute(
            'data-operation-code',
            'clipboard_permission_denied',
          )
          expect(
            await clipboardMatches(consolePage, 'Public receive fallback oracle ' + locale),
          ).toBe(true)
          await expect(
            consolePage.getByTestId('console-clipboard-retry-copy'),
          ).toHaveAccessibleName(locale === 'zh-TW' ? '複製遠端文字' : 'Copy remote text')
          await consolePage.getByTestId('console-clipboard-retry-copy').click()
          await expect(consolePage.getByTestId('console-clipboard-retry-copy')).toBeEnabled()
          await expect(consolePage.getByTestId('console-clipboard-waiting')).toHaveCount(0)
          expect(
            await clipboardMatches(consolePage, 'Public receive fallback oracle ' + locale),
          ).toBe(true)
          await consolePage.getByTestId('console-clipboard-close').click()
          await expect(consolePage.getByTestId('console-clipboard-dialog')).not.toBeVisible()
          await consolePage.getByTestId('console-end').click()
          await consolePage.close()
        } finally {
          await fixture.context.dispose()
        }
      },
    )
  }
}
if (platforms.includes('windows')) {
  for (const transport of ['tcp', 'ws'] as const) {
    // 真Windows文字與雙向manual clipboard先receive才copy，不能用wire送出或本機sentinel冒充。
    test(
      'public Windows text and clipboard oracle over ' + transport,
      async ({ page, browser }) => {
        const fixture = await prepareInputTarget('windows', transport)
        const resources = observeConsole(page.context())
        const sample = 'Public 中文 RdWeb ' + randomUUID()
        const outboundSample = 'Public local 中文 '.repeat(32) + randomUUID()
        const textRecords: ClipboardTextRecord[] = []
        try {
          await page.context().addInitScript(installInputDiagnostics)
          await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
            origin: 'http://127.0.0.1:18080',
          })
          const consolePage = await openOfficialConsole(page, fixture)
          // 接收／貼上前點標題列空白處（錨點錯開避免雙擊），不讓點擊取消記事本全選（見windows-timing）。
          const clickWindowsTitleBar = (n: number) => {
            const a = windowsTitleBarAnchor(fixture.editor, n)
            return clickRemote(consolePage, a.x, a.y)
          }
          await waitForInputVideo(consolePage, fixture)
          await consolePage.evaluate(
            /* 首次驗Main→Worker全文／完整chord；顯式本機log才捕捉文字，操作順序不變。 */ ({
              publicExpected,
              capture,
            }) => {
              if (!window.__rdwebInputDiagnostics)
                throw new Error('input_clipboard_diagnostics_unavailable')
              window.__rdwebInputDiagnostics.begin(publicExpected, capture, true)
            },
            { publicExpected: sample, capture: textLogger !== null },
          )
          await clickRemote(
            consolePage,
            windowsClickAnchor(fixture.editor, 0).x,
            windowsClickAnchor(fixture.editor, 0).y,
          )
          await expect(consolePage.getByTestId('console-input-active')).toBeVisible()
          await consolePage.keyboard.press('Control+a')
          await consolePage.keyboard.insertText(sample)
          // Windows控速逐字送出：先以條件等待整段文字已提交，再開始接收剪貼簿（非固定sleep）。
          await consolePage.waitForFunction(
            () => window.__rdwebInputDiagnostics?.snapshot().textExactSubmitted === true,
            undefined,
            { timeout: pacedTextBudgetMs(sample) },
          )
          await consolePage.evaluate(
            // 本機公開sentinel避免舊localclipboard冒充native輸入結果。
            () => navigator.clipboard.writeText('Public local sentinel'),
          )
          await startReceiving(consolePage)
          await clickWindowsTitleBar(0)
          await consolePage.keyboard.press('Control+a')
          // 記事本點擊後全選較慢，組合鍵間隔模擬真人節奏（見windows-timing）。
          await consolePage.waitForTimeout(WINDOWS_CHORD_GAP_MS)
          await consolePage.keyboard.press('Control+c')
          await assertWindowsClipboard(
            consolePage,
            sample,
            'Public local sentinel',
            'remote_input',
            transport,
            textRecords,
          )
          await expect(consolePage.getByTestId('console-clipboard-waiting')).toHaveCount(0)
          // Shift＋extended鍵須真的選取：End→Shift+Home選整行、Home→Shift+→×7選開頭「Public 」，複製回讀驗證。
          // diagnostics僅接受以「Public 」開頭的公開預期，故方向鍵段選取開頭而非結尾。
          for (const [n, expected, sentinel, keys] of [
            [3, sample, 'Public local sentinel select', ['End', 'Shift+Home']],
            [
              4,
              'Public ',
              'Public local sentinel head',
              ['Home', ...Array(7).fill('Shift+ArrowRight')],
            ],
          ] as [number, string, string, string[]][]) {
            await consolePage.evaluate(
              /* 每段選取獨立public expected，不沿用前段複製證據。 */ ({
                publicExpected,
                capture,
              }) => {
                if (!window.__rdwebInputDiagnostics)
                  throw new Error('input_clipboard_diagnostics_unavailable')
                window.__rdwebInputDiagnostics.begin(publicExpected, capture)
              },
              { publicExpected: expected, capture: textLogger !== null },
            )
            await consolePage.evaluate(
              // 本機公開sentinel避免前段剪貼簿冒充選取結果。
              (value) => navigator.clipboard.writeText(value),
              sentinel,
            )
            await startReceiving(consolePage)
            await clickWindowsTitleBar(n)
            for (const key of keys) {
              // 組合鍵間隔模擬真人節奏（見windows-timing）。
              await consolePage.waitForTimeout(WINDOWS_CHORD_GAP_MS)
              await consolePage.keyboard.press(key)
            }
            await consolePage.waitForTimeout(WINDOWS_CHORD_GAP_MS)
            await consolePage.keyboard.press('Control+c')
            await assertWindowsClipboard(
              consolePage,
              expected,
              sentinel,
              'remote_input',
              transport,
              textRecords,
            )
            await expect(consolePage.getByTestId('console-clipboard-waiting')).toHaveCount(0)
          }
          await consolePage.evaluate(
            /* outbound獨立public expected，不沿用首次複製證據。 */ ({
              publicExpected,
              capture,
            }) => {
              if (!window.__rdwebInputDiagnostics)
                throw new Error('input_clipboard_diagnostics_unavailable')
              window.__rdwebInputDiagnostics.begin(publicExpected, capture)
            },
            { publicExpected: outboundSample, capture: textLogger !== null },
          )
          await consolePage.evaluate(
            // 本機public文字僅由使用者顯式send動作交到遠端，不自動Ctrl+V。
            (publicSample) => navigator.clipboard.writeText(publicSample),
            outboundSample,
          )
          await consolePage.getByTestId('console-clipboard-send').click()
          await expect(consolePage.getByTestId('console-clipboard-send')).toBeEnabled()
          await expect(consolePage.getByTestId('console-operation-error')).toHaveCount(0)
          await clickWindowsTitleBar(1)
          await consolePage.keyboard.press('Control+a')
          // 記事本點擊後全選較慢，組合鍵間隔模擬真人節奏（見windows-timing）。
          await consolePage.waitForTimeout(WINDOWS_CHORD_GAP_MS)
          await consolePage.keyboard.press('Control+v')
          await consolePage.evaluate(
            // 先清本機已送文字，確保回讀真的來自Windows貼上結果。
            () => navigator.clipboard.writeText('Public local sentinel after send'),
          )
          await startReceiving(consolePage)
          await clickWindowsTitleBar(2)
          await consolePage.keyboard.press('Control+a')
          // 記事本點擊後全選較慢，組合鍵間隔模擬真人節奏（見windows-timing）。
          await consolePage.waitForTimeout(WINDOWS_CHORD_GAP_MS)
          await consolePage.keyboard.press('Control+c')
          await assertWindowsClipboard(
            consolePage,
            outboundSample,
            'Public local sentinel after send',
            'outbound_roundtrip',
            transport,
            textRecords,
          )
          expect(resources.wrongPrefix).toBe(0)
          await consolePage.getByTestId('console-end').click()
          await expect(consolePage.getByTestId('console-phase')).toHaveText('連線已取消／關閉')
          await assertCanvasEmptyAndWorkersClosed(consolePage)
          await expect
            .poll(/* 真Worker事件closed數須追上opened。 */ () => resources.closed)
            .toBe(resources.opened)
          console.log(
            'Public Windows input oracle: ' + browser.version() + '/' + transport + '/PASS',
          )
          await consolePage.close()
        } finally {
          // 整案結束才寫有限兩筆本機檔；清除Node引用，不讓保存失敗覆寫原oracle。
          for (const record of textRecords.splice(0)) {
            try {
              textLogger?.write(record)
            } catch {
              console.warn('clipboard_text_log_unavailable')
            }
          }
          await fixture.context.dispose()
        }
      },
    )
  }
}
