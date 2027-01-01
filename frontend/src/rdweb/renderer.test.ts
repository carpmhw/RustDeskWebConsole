import { afterEach, expect, it, vi } from 'vitest'
import { CanvasRenderer, imageScale } from './renderer'
// 假時鐘只屬使用它的案例，不影響其他真排程測試。
afterEach(() => {
  vi.useRealTimers()
})
// 本機比例不改遠端pixel幾何，fit保持比例。
it('calculates fit and fixed zoom without changing image geometry', () => {
  expect(imageScale(1280, 720, 640, 500, 'fit')).toBe(0.5)
  expect(imageScale(1280, 720, 640, 500, 'original')).toBe(1)
  expect(imageScale(1280, 720, 640, 500, 1.5)).toBe(1.5)
})
// DOM量測或外部zoom值不合法時固定拒絕，不得產生NaN／Infinity比例。
it('rejects non-positive or non-finite sizes and unknown zoom', () => {
  for (const size of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => imageScale(size, 720, 640, 500, 'fit')).toThrow('protocol_error')
    expect(() => imageScale(1280, size, 640, 500, 'fit')).toThrow('protocol_error')
    expect(() => imageScale(1280, 720, size, 500, 'fit')).toThrow('protocol_error')
    expect(() => imageScale(1280, 720, 640, size, 'fit')).toThrow('protocol_error')
  }
  for (const zoom of [0, Number.NaN, 0.75, 3, 'cover'])
    expect(() => imageScale(1280, 720, 640, 500, zoom as never)).toThrow('protocol_error')
})
// 已有一張待draw時第二張立即close並回背壓，不排第二個RAF也不替換原pending。
it('closes a second in-flight frame and reports video backpressure', () => {
  let render!: FrameRequestCallback
  const context = { drawImage: vi.fn(), clearRect: vi.fn() }
  const canvas = {
    width: 320,
    height: 240,
    getContext: () => context,
  } as unknown as HTMLCanvasElement
  const ack = vi.fn(),
    fail = vi.fn()
  const schedule = vi.fn((callback: FrameRequestCallback) => {
    render = callback
    return 1
  })
  const renderer = new CanvasRenderer(canvas, ack, fail, schedule, vi.fn())
  renderer.setFormat(1, 1, { display: 0, width: 320, height: 240 })
  const frame = () => ({
    codedWidth: 320,
    codedHeight: 240,
    displayWidth: 320,
    displayHeight: 240,
    close: vi.fn(),
  })
  const first = frame(),
    second = frame()
  renderer.accept(first as unknown as VideoFrame, { revision: 1, generation: 1, frame_id: 1 })
  renderer.accept(second as unknown as VideoFrame, { revision: 1, generation: 1, frame_id: 2 })
  expect(second.close).toHaveBeenCalledOnce()
  expect(fail).toHaveBeenCalledExactlyOnceWith('video_backpressure')
  expect(first.close).not.toHaveBeenCalled()
  expect(schedule).toHaveBeenCalledOnce()
  expect(ack).not.toHaveBeenCalled()
  render(0)
  expect(first.close).toHaveBeenCalledOnce()
  expect(ack).toHaveBeenCalledExactlyOnceWith({
    revision: 1,
    generation: 1,
    frame_id: 1,
    drawn: true,
  })
  renderer.dispose()
})
// Main每draw一張finally close並精確ack，不依賴mockDOM套件。
it('closes a rendered frame and clears ownership on disposal', () => {
  let render!: FrameRequestCallback
  const context = { drawImage: vi.fn(), clearRect: vi.fn() }
  const canvas = {
    width: 320,
    height: 240,
    getContext: () => context,
  } as unknown as HTMLCanvasElement
  const ack = vi.fn(),
    fail = vi.fn(),
    cancel = vi.fn()
  const schedule = vi.fn((callback: FrameRequestCallback) => {
    render = callback
    return 1
  })
  const renderer = new CanvasRenderer(canvas, ack, fail, schedule, cancel)
  renderer.setFormat(2, 1, { display: 0, width: 320, height: 240 })
  const frame = {
    codedWidth: 320,
    codedHeight: 240,
    displayWidth: 320,
    displayHeight: 240,
    close: vi.fn(),
  }
  renderer.accept(frame as unknown as VideoFrame, { revision: 2, generation: 1, frame_id: 1 })
  expect(ack).not.toHaveBeenCalled()
  expect(schedule).toHaveBeenCalledOnce()
  render(0)
  expect(frame.close).toHaveBeenCalledOnce()
  expect(ack).toHaveBeenCalledWith({ revision: 2, generation: 1, frame_id: 1, drawn: true })
  renderer.dispose()
  renderer.dispose()
  expect(context.clearRect).toHaveBeenCalled()
  expect(fail).not.toHaveBeenCalled()
})

// 新format或離頁釋放未draw影格，不讓晚RAF更新已清空畫面。
it('releases a pending old generation without claiming a draw', () => {
  const context = { drawImage: vi.fn(), clearRect: vi.fn() }
  const canvas = {
    width: 320,
    height: 240,
    getContext: () => context,
  } as unknown as HTMLCanvasElement
  const ack = vi.fn(),
    cancel = vi.fn()
  const renderer = new CanvasRenderer(canvas, ack, vi.fn(), () => 1, cancel)
  renderer.setFormat(1, 1, { display: 0, width: 320, height: 240 })
  const frame = {
    codedWidth: 320,
    codedHeight: 240,
    displayWidth: 320,
    displayHeight: 240,
    close: vi.fn(),
  }
  renderer.accept(frame as unknown as VideoFrame, { revision: 1, generation: 1, frame_id: 1 })
  renderer.setFormat(1, 2, { display: 0, width: 320, height: 240 })
  expect(frame.close).toHaveBeenCalledOnce()
  expect(ack).toHaveBeenCalledWith({ revision: 1, generation: 1, frame_id: 1, drawn: false })
  expect(cancel).toHaveBeenCalledWith(1)
  expect(context.drawImage).not.toHaveBeenCalled()
  renderer.dispose()
})

// Native Window方法不能綁成renderer的this，否則browser會Illegal invocation。
it('does not bind the frame scheduler to the renderer instance', () => {
  const context = { drawImage: vi.fn(), clearRect: vi.fn() }
  const canvas = {
    width: 320,
    height: 240,
    getContext: () => context,
  } as unknown as HTMLCanvasElement
  // 以spy的呼叫接收者驗證native receiver限制，不mock解碼成功。
  const schedule = vi.fn(() => 1)
  const renderer = new CanvasRenderer(canvas, vi.fn(), vi.fn(), schedule, vi.fn())
  renderer.setFormat(1, 1, { display: 0, width: 320, height: 240 })
  const frame = {
    codedWidth: 320,
    codedHeight: 240,
    displayWidth: 320,
    displayHeight: 240,
    close: vi.fn(),
  }
  renderer.accept(frame as unknown as VideoFrame, { revision: 1, generation: 1, frame_id: 1 })
  expect(schedule.mock.contexts).toEqual([undefined])
  renderer.dispose()
})
// Worker message含frame欄位，但presented只可回primitive tag，closed frame不可clone。
it('does not echo transferred resource fields in presentation acknowledgements', () => {
  let draw!: FrameRequestCallback
  const context = { drawImage: vi.fn(), clearRect: vi.fn() }
  const canvas = {
    width: 320,
    height: 240,
    getContext: () => context,
  } as unknown as HTMLCanvasElement
  const ack = vi.fn()
  const renderer = new CanvasRenderer(
    canvas,
    ack,
    vi.fn(),
    (callback) => {
      draw = callback
      return 1
    },
    vi.fn(),
  )
  renderer.setFormat(1, 1, { display: 0, width: 320, height: 240 })
  const frame = {
    codedWidth: 320,
    codedHeight: 240,
    displayWidth: 320,
    displayHeight: 240,
    close: vi.fn(),
  }
  const message = { revision: 1, generation: 1, frame_id: 1, frame }
  renderer.accept(frame as unknown as VideoFrame, message)
  draw(0)
  expect(Object.keys(ack.mock.calls[0]![0]).sort()).toEqual([
    'drawn',
    'frame_id',
    'generation',
    'revision',
  ])
  renderer.dispose()
})

// 以假時鐘直接呈現公開尺寸影格，只驗FPS統計窗，不代表原生解碼。
function fpsFixture() {
  vi.useFakeTimers()
  const context = { drawImage: vi.fn(), clearRect: vi.fn() }
  const canvas = {
    width: 320,
    height: 240,
    getContext: () => context,
  } as unknown as HTMLCanvasElement
  const samples: Array<number | null> = []
  const draws: Array<number | null> = []
  let sequence = 0
  const renderer = new CanvasRenderer(
    canvas,
    vi.fn(),
    vi.fn(),
    /* 立即排入微任務，避免依賴真畫面更新。 */ (callback) => {
      queueMicrotask(() => callback(0))
      return 1
    },
    vi.fn(),
    (value, drawMs) => {
      samples.push(value)
      draws.push(drawMs)
    },
  )
  return {
    renderer,
    context,
    samples,
    draws,
    // 每次只呈現一張，等待draw完成才交下一張以符合單張在途限制。
    draw: async (generation: number, count: number) => {
      for (let i = 0; i < count; i++) {
        renderer.accept(
          {
            codedWidth: 320,
            codedHeight: 240,
            displayWidth: 320,
            displayHeight: 240,
            close: vi.fn(),
          } as unknown as VideoFrame,
          { revision: 1, generation, frame_id: ++sequence },
        )
        await Promise.resolve()
      }
    },
  }
}
// 取得影像格式前沒有可量測的畫面，不得先回報 0 FPS。
it('reports no FPS before the first video format', () => {
  const f = fpsFixture()
  vi.advanceTimersByTime(3000)
  expect(f.samples).toEqual([])
  f.renderer.dispose()
})
// 靜止畫面在完整量測窗內沒有新繪製，實測值就是 0。
it('reports a measured zero for a static screen', async () => {
  const f = fpsFixture()
  f.renderer.setFormat(1, 1, { display: 0, width: 320, height: 240 })
  await f.draw(1, 10)
  vi.advanceTimersByTime(1000)
  vi.advanceTimersByTime(1000)
  expect(f.samples).toEqual([10, 0])
  f.renderer.dispose()
})
// 新世代重新開始完整一秒的量測窗，不把舊世代繪製或極短時間換算成 FPS。
it('starts a full measurement window for each new generation', async () => {
  const f = fpsFixture()
  f.renderer.setFormat(1, 1, { display: 0, width: 320, height: 240 })
  await f.draw(1, 20)
  vi.advanceTimersByTime(990)
  f.renderer.setFormat(1, 2, { display: 0, width: 320, height: 240 })
  await f.draw(2, 5)
  vi.advanceTimersByTime(999)
  expect(f.samples).toEqual([])
  vi.advanceTimersByTime(1)
  expect(f.samples).toEqual([5])
  f.renderer.dispose()
})
// 背景分頁節流會延後統計；恢復後以實際經過時間平均，下一窗即回到目前速率。
it('averages a throttled background window over its real duration', async () => {
  const f = fpsFixture()
  f.renderer.setFormat(1, 1, { display: 0, width: 320, height: 240 })
  await f.draw(1, 10)
  const started = performance.now()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(started + 20000)
  vi.advanceTimersByTime(1000)
  expect(f.samples).toEqual([0.5])
  clock.mockReturnValue(started + 21000)
  await f.draw(1, 30)
  vi.advanceTimersByTime(1000)
  expect(f.samples).toEqual([0.5, 30])
  clock.mockRestore()
  f.renderer.dispose()
})
// 收尾後不再發布統計，離頁或重連不會留下計時器。
it('stops reporting FPS after disposal', () => {
  const f = fpsFixture()
  f.renderer.setFormat(1, 1, { display: 0, width: 320, height: 240 })
  f.renderer.dispose()
  vi.advanceTimersByTime(5000)
  expect(f.samples).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
})
// 繪製時間只平均成功的繪製；靜止窗沒有樣本時是無資料，不得顯示為零毫秒。
it('averages successful draw time and reports no sample for a static window', async () => {
  const f = fpsFixture()
  f.renderer.setFormat(1, 1, { display: 0, width: 320, height: 240 })
  for (const cost of [4, 8]) {
    f.context.drawImage.mockImplementationOnce(() => vi.advanceTimersByTime(cost))
    await f.draw(1, 1)
  }
  f.context.drawImage.mockImplementationOnce(() => {
    vi.advanceTimersByTime(300)
    throw new Error('public_draw_fault')
  })
  await f.draw(1, 1)
  vi.advanceTimersByTime(700)
  vi.advanceTimersByTime(1000)
  expect(f.draws).toEqual([6, null])
  f.renderer.dispose()
})
// 背景案例共用：排程永不執行，與瀏覽器隱藏分頁時停止畫面更新相同。
function hiddenFixture() {
  const context = { drawImage: vi.fn(), clearRect: vi.fn() }
  const canvas = { width: 320, height: 240, getContext: () => context }
  const ack = vi.fn(),
    fail = vi.fn(),
    cancel = vi.fn(),
    schedule = vi.fn(() => 7)
  const renderer = new CanvasRenderer(
    canvas as unknown as HTMLCanvasElement,
    ack,
    fail,
    schedule,
    cancel,
  )
  renderer.setFormat(1, 1, { display: 0, width: 320, height: 240 })
  // 每張影格各自記錄釋放次數，確認沒有重複或遺漏。
  const accept = (frame_id: number) => {
    const close = vi.fn()
    renderer.accept(
      { codedWidth: 320, codedHeight: 240, displayWidth: 320, displayHeight: 240, close } as never,
      { revision: 1, generation: 1, frame_id },
    )
    return close
  }
  return { renderer, context, ack, fail, cancel, schedule, accept }
}
// 隱藏時不等畫面更新即繪製並歸還名額，背景分頁不會因影格滯留而被判定逾時。
it('draws and acknowledges frames immediately while hidden', () => {
  const f = hiddenFixture()
  f.renderer.setVisible(false)
  const closes = [f.accept(1), f.accept(2)]
  expect(f.schedule).not.toHaveBeenCalled()
  expect(f.context.drawImage).toHaveBeenCalledTimes(2)
  expect(f.ack.mock.calls.map(([value]) => [value.frame_id, value.drawn])).toEqual([
    [1, true],
    [2, true],
  ])
  for (const close of closes) expect(close).toHaveBeenCalledOnce()
  expect(f.fail).not.toHaveBeenCalled()
  f.renderer.dispose()
})
// 切走當下已排定的影格不會再等到畫面更新，必須立即完成且不重複繪製。
it('finishes the scheduled frame when the page becomes hidden', () => {
  const f = hiddenFixture()
  const close = f.accept(1)
  expect(f.ack).not.toHaveBeenCalled()
  f.renderer.setVisible(false)
  expect(f.cancel).toHaveBeenCalledExactlyOnceWith(7)
  expect(f.context.drawImage).toHaveBeenCalledOnce()
  expect(f.ack).toHaveBeenCalledExactlyOnceWith({
    revision: 1,
    generation: 1,
    frame_id: 1,
    drawn: true,
  })
  expect(close).toHaveBeenCalledOnce()
  f.renderer.dispose()
})
// 回到頁面後恢復依畫面更新節奏繪製。
it('returns to scheduled drawing once visible again', () => {
  const f = hiddenFixture()
  f.renderer.setVisible(false)
  f.renderer.setVisible(true)
  f.accept(1)
  expect(f.schedule).toHaveBeenCalledOnce()
  expect(f.context.drawImage).not.toHaveBeenCalled()
  f.renderer.dispose()
})
