import { expect, it, vi } from 'vitest'
import samples from './__fixtures__/codec-samples.json'
import { MediaDecoder, type MediaHooks } from './media-decoder'
import type { DecoderCallbacks, DecoderPort } from './decoder'
import { MediaMeter } from './media-meter'
import { ACK_LIMITS, AckPacer, type AckBehavior } from './ack-pacer'
import type { FrameTag, VideoPacket } from './video-types'
// 固定公開frame只用於狀態機，真native解碼另由browser矩陣驗證。
function packet(): VideoPacket {
  const sample = samples.find((value) => value.codec === 'vp9')!
  return {
    display: 0,
    codec: 'vp9',
    frames: sample.frames.map((input) => ({
      codec: 'vp9',
      key: input.key,
      pts: input.pts,
      data: Uint8Array.from(atob(input.data), (c) => c.charCodeAt(0)),
    })),
  }
}
// 可控query／native callback與時間，沒有fakeHTTP／peer成功。
function fixture(behavior: AckBehavior = 'unknown') {
  let now = 0
  let callbacks!: DecoderCallbacks
  const tags: FrameTag[] = []
  const hooks: MediaHooks = {
    revision: 1,
    frame: (_frame, tag) => tags.push(tag),
    format: vi.fn(),
    phase: vi.fn(),
    refresh: vi.fn(),
    ack: vi.fn(),
    failure: vi.fn(),
    stats: vi.fn(),
  }
  const port: DecoderPort = {
    decodeQueueSize: 0,
    configure: vi.fn(),
    decode: vi.fn(),
    close: vi.fn(),
  }
  const meter = new MediaMeter(() => now)
  const engine = new MediaDecoder(
    { profiles: { vp9: ['vp09.00.10.08'] } },
    hooks,
    async (config) => ({ supported: true, config }),
    (value) => {
      callbacks = value
      return port
    },
    () => now,
    meter,
    new AckPacer(() => now, behavior),
  )
  return {
    engine,
    meter,
    hooks,
    port,
    tags,
    callbacks: () => callbacks,
    advance: (value: number) => {
      now = value
    },
  }
}
// 等key的合法delta要歸還boolean ACK，不能讓上游等待阻塞已送出的refresh。
it('acknowledges safely ignored deltas while waiting for the first keyframe', () => {
  const value = fixture()
  value.engine.updateDisplay({ display: 0, width: 320, height: 240 })
  const delta = packet()
  delta.frames = delta.frames.slice(1)
  value.engine.receive(delta)
  value.engine.receive(delta)
  expect(value.hooks.refresh).toHaveBeenCalledOnce()
  expect(value.hooks.ack).toHaveBeenCalledTimes(2)
  expect(value.port.decode).not.toHaveBeenCalled()
  value.engine.dispose()
})
// 即使等待key而不decode，timestamp也不得繞過精確整數檢查。
it('rejects overflowing timestamps in ignored deltas', () => {
  const value = fixture()
  value.engine.updateDisplay({ display: 0, width: 320, height: 240 })
  const delta = packet()
  delta.frames = delta.frames.slice(1)
  delta.frames[0]!.pts = '9007199254741'
  value.engine.receive(delta)
  expect(value.hooks.failure).toHaveBeenCalledWith('protocol_error')
  expect(value.hooks.ack).not.toHaveBeenCalled()
  value.engine.dispose()
})
// 背景恢復時presented可能先於ticker，不能復活已到期的在途frame。
it('rejects a late presentation before the next watchdog tick', async () => {
  const value = fixture()
  value.engine.updateDisplay({ display: 0, width: 320, height: 240 })
  value.engine.receive(packet())
  await Promise.resolve()
  const native = value.callbacks()
  const frame = {
    codedWidth: 320,
    codedHeight: 240,
    displayWidth: 320,
    displayHeight: 240,
    close: vi.fn(),
  }
  native.output(frame)
  value.engine.presented({ ...value.tags[0]!, drawn: true })
  native.output({ ...frame, close: vi.fn() })
  value.advance(30000)
  value.engine.presented({ ...value.tags[1]!, drawn: true })
  expect(value.hooks.failure).toHaveBeenCalledWith('video_timeout')
  expect(value.hooks.phase).toHaveBeenCalledWith('streaming')
  expect(
    vi.mocked(value.hooks.phase).mock.calls.filter(([phase]) => phase === 'streaming'),
  ).toHaveLength(1)
  value.engine.dispose()
})
// 無pending的靜止桌面不是故障，不依賴持續收到影像延長deadline。
it('keeps an idle connected desktop alive when there is no pending work', async () => {
  const value = fixture()
  value.engine.updateDisplay({ display: 0, width: 320, height: 240 })
  value.engine.receive(packet())
  await Promise.resolve()
  value.callbacks().output({
    codedWidth: 320,
    codedHeight: 240,
    displayWidth: 320,
    displayHeight: 240,
    close: vi.fn(),
  })
  value.engine.presented({ ...value.tags[0]!, drawn: true })
  value.advance(60000)
  value.engine.tick()
  expect(value.hooks.failure).not.toHaveBeenCalled()
  value.engine.dispose()
})
// PeerInfo與nativeoutput都不足以成功，只有精確Main draw回覆能streaming。
it('requires a current presented frame before reporting streaming', async () => {
  const value = fixture()
  value.engine.updateDisplay({ display: 0, width: 320, height: 240 })
  value.engine.receive(packet())
  await Promise.resolve()
  await Promise.resolve()
  expect(value.port.decode).toHaveBeenCalledTimes(2)
  expect(value.hooks.phase).not.toHaveBeenCalledWith('streaming')
  const native = value.callbacks()
  native.output({
    codedWidth: 320,
    codedHeight: 240,
    displayWidth: 320,
    displayHeight: 240,
    close: vi.fn(),
  })
  value.engine.presented({ ...value.tags[0]!, drawn: true })
  expect(value.hooks.phase).toHaveBeenCalledWith('streaming')
  value.engine.dispose()
})
// 合法首畫面與Main stall各有固定期限，不能被heartbeat假延長。
it('expires missing first video with a fixed deadline', () => {
  const value = fixture()
  value.engine.updateDisplay({ display: 0, width: 320, height: 240 })
  value.advance(15000)
  value.engine.tick()
  expect(value.hooks.failure).toHaveBeenCalledWith('video_timeout')
  value.engine.dispose()
})

// Render credit與RustDesk ACK各自限制，duplicate presented不能重複ACK。
it('coalesces ACKs while the main thread is blocked', async () => {
  const value = fixture()
  value.engine.updateDisplay({ display: 0, width: 320, height: 240 })
  value.engine.receive(packet())
  await Promise.resolve()
  await Promise.resolve()
  const native = value.callbacks()
  native.output({
    codedWidth: 320,
    codedHeight: 240,
    displayWidth: 320,
    displayHeight: 240,
    close: vi.fn(),
  })
  value.engine.receive(packet())
  value.engine.receive(packet())
  expect(value.hooks.ack).toHaveBeenCalledTimes(1)
  value.engine.presented({ ...value.tags[0]!, drawn: true })
  expect(value.hooks.ack).toHaveBeenCalledTimes(2)
  value.engine.presented({ ...value.tags[0]!, drawn: true })
  expect(value.hooks.ack).toHaveBeenCalledTimes(2)
  value.engine.dispose()
})
// 新output仍持續時，Main單張30秒不回覆也必須失敗。
it('does not let fresh native output extend in-flight presentation timeout', async () => {
  const value = fixture()
  value.engine.updateDisplay({ display: 0, width: 320, height: 240 })
  value.engine.receive(packet())
  await Promise.resolve()
  await Promise.resolve()
  const native = value.callbacks()
  const output = {
    codedWidth: 320,
    codedHeight: 240,
    displayWidth: 320,
    displayHeight: 240,
    close: vi.fn(),
  }
  native.output(output)
  value.engine.presented({ ...value.tags[0]!, drawn: true })
  native.output({ ...output, close: vi.fn() })
  value.advance(30000)
  native.output({ ...output, close: vi.fn() })
  value.engine.tick()
  expect(value.hooks.failure).toHaveBeenCalledWith('video_timeout')
  value.engine.dispose()
})
// 舊query晚完成不可清掉新generation的key／queue或建立舊decoder。
it('serializes queries without destroying newer-generation inputs', async () => {
  const completions: ((value: VideoDecoderSupport) => void)[] = []
  const configs: VideoDecoderConfig[] = []
  const hooks: MediaHooks = {
    revision: 1,
    frame: vi.fn(),
    format: vi.fn(),
    phase: vi.fn(),
    refresh: vi.fn(),
    ack: vi.fn(),
    failure: vi.fn(),
    stats: vi.fn(),
  }
  const port: DecoderPort = {
    decodeQueueSize: 0,
    configure: vi.fn(),
    decode: vi.fn(),
    close: vi.fn(),
  }
  const factory = vi.fn(() => port)
  const engine = new MediaDecoder(
    { profiles: { vp9: ['vp09.00.10.08'] } },
    hooks,
    // 每次query可由測試獨立完成，驗證同時只有一個。
    (config) => {
      configs.push(config)
      return new Promise((resolve) => completions.push(resolve))
    },
    factory,
    () => 0,
  )
  engine.updateDisplay({ display: 0, width: 320, height: 240 })
  engine.receive(packet())
  engine.updateDisplay({ display: 1, width: 320, height: 240 })
  engine.receive({ ...packet(), display: 1 })
  expect(completions).toHaveLength(1)
  completions[0]!({ supported: true, config: configs[0]! })
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(factory).not.toHaveBeenCalled()
  expect(completions).toHaveLength(2)
  completions[1]!({ supported: true, config: configs[1]! })
  await Promise.resolve()
  await Promise.resolve()
  expect(factory).toHaveBeenCalledOnce()
  expect(port.decode).toHaveBeenCalledTimes(2)
  expect(hooks.failure).not.toHaveBeenCalled()
  engine.dispose()
})
// 新世代的首批影像須立即補送編碼資訊；否則靜止畫面在節流窗內切換後會一直沒有資料。
it('reports video information again for a new generation inside the throttle window', () => {
  const value = fixture()
  value.engine.updateDisplay({ display: 0, width: 320, height: 240 })
  value.engine.receive(packet())
  value.advance(200)
  value.engine.receive(packet())
  expect(value.hooks.stats).toHaveBeenCalledOnce()
  value.engine.updateDisplay({ display: 1, width: 320, height: 240 })
  value.engine.receive({ ...packet(), display: 1 })
  expect(value.hooks.stats).toHaveBeenCalledTimes(2)
  value.engine.dispose()
})
// 固定公開VP9的兩個影格以時間戳配對；呈現端仍有一張在途時，被較新影格取代者計為丟棄。
it('measures paired decode time, replaced frames and the queue peak', async () => {
  const value = fixture()
  const meter = value.meter
  value.engine.updateDisplay({ display: 0, width: 320, height: 240 })
  value.engine.receive(packet())
  // 尚未完成配置，兩個影格都還在自有佇列。
  await Promise.resolve()
  await Promise.resolve()
  expect(value.port.decode).toHaveBeenCalledTimes(2)
  const output = (pts: string) => ({
    codedWidth: 320,
    codedHeight: 240,
    displayWidth: 320,
    displayHeight: 240,
    timestamp: Number(pts) * 1000,
    close: vi.fn(),
  })
  const [first, second] = packet().frames
  const native = value.callbacks()
  value.advance(12)
  native.output(output(first!.pts))
  value.advance(20)
  native.output(output(second!.pts))
  // 沒有對應提交的輸出不影響平均，但仍會取代等待中的舊影格。
  value.advance(500)
  native.output(output('900000'))
  value.advance(1000)
  expect(meter.take()).toEqual({ mbps: 0, decodeMs: 16, dropped: 1, queuePeak: 2 })
  // 世代切換釋放的影格不算呈現端丟棄，舊世代未完成的提交也不再配對。
  value.engine.receive(packet())
  value.engine.updateDisplay({ display: 1, width: 320, height: 240 })
  expect(meter.pending).toBe(0)
  value.advance(2000)
  expect(meter.take()).toEqual({ mbps: 0, decodeMs: null, dropped: 0, queuePeak: 0 })
  value.engine.dispose()
})

// 建立已呈現首張、且延遲穩定 100 ms 而放寬到 8 張的狀態；時間停在第 3 秒。
async function openFixture(behavior: AckBehavior = 'merge') {
  const value = fixture(behavior)
  const native = {
    codedWidth: 320,
    codedHeight: 240,
    displayWidth: 320,
    displayHeight: 240,
  }
  // 收到一張純 delta，不觸發重新配置。
  const delta = () => {
    const next = packet()
    next.frames = [next.frames[1]!]
    value.engine.receive(next)
  }
  // 解碼輸出一張並立即由 Main 呈現。
  const present = () => {
    value.callbacks().output({ ...native, close: vi.fn() })
    value.engine.presented({ ...value.tags.at(-1)!, drawn: true })
  }
  value.engine.updateDisplay({ display: 0, width: 320, height: 240 })
  value.engine.receive(packet())
  await Promise.resolve()
  present()
  for (const second of [1000, 2000, 3000]) {
    value.advance(second)
    value.engine.delay(100)
  }
  const ack = vi.mocked(value.hooks.ack)
  ack.mockClear()
  return {
    ...value,
    ack,
    delta,
    present,
    output: () => value.callbacks().output({ ...native, close: vi.fn() }),
  }
}
// 放寬後由固定節奏確認，收到畫面本身不再觸發，避免確認擠在一起被受控端合併。
it('paces acknowledgements independently of arrivals once latency is known', async () => {
  const value = await openFixture()
  value.delta()
  expect(value.ack).not.toHaveBeenCalled()
  value.engine.pace()
  value.engine.pace()
  expect(value.ack).toHaveBeenCalledTimes(2)
  value.engine.dispose()
})
// 沒有延遲回報時，節奏計時器不得改變逐張確認。
it('does not acknowledge from the pacing timer without latency reports', async () => {
  const value = fixture('merge')
  value.engine.updateDisplay({ display: 0, width: 320, height: 240 })
  value.engine.receive(packet())
  await Promise.resolve()
  expect(value.hooks.ack).toHaveBeenCalledTimes(1)
  for (let index = 0; index < 5; index++) value.engine.pace()
  expect(value.hooks.ack).toHaveBeenCalledTimes(1)
  value.engine.dispose()
})
// 靜止畫面只補清欠下的一次確認，之後不持續送出；畫面再動時恢復。
it('stays quiet on a static screen and resumes on the next frame', async () => {
  const value = await openFixture()
  value.delta()
  value.present()
  for (let now = 3200; now <= 3900; now += ACK_LIMITS.intervalMs) {
    value.advance(now)
    value.engine.pace()
  }
  expect(value.ack).toHaveBeenCalledTimes(1)
  value.delta()
  value.engine.pace()
  expect(value.ack).toHaveBeenCalledTimes(2)
  value.engine.dispose()
})
// Main 未呈現超過期限（例如分頁在背景）即停止；返回後只補一次，不補送累積數量。
it('stops while the main thread is behind and resumes with one acknowledgement', async () => {
  const value = await openFixture()
  value.output()
  for (let now = 3010; now <= 3140; now += 10) {
    value.advance(now)
    value.delta()
  }
  value.engine.pace()
  expect(value.ack).toHaveBeenCalledTimes(1)
  for (let now = 3151; now <= 3900; now += 10) {
    value.advance(now)
    value.delta()
    value.engine.pace()
  }
  expect(value.ack).toHaveBeenCalledTimes(1)
  value.advance(4300)
  value.engine.presented({ ...value.tags.at(-1)!, drawn: true })
  expect(value.ack).toHaveBeenCalledTimes(2)
  value.engine.dispose()
})
// 解碼或待處理超過既有門檻時停止提前確認。
it('stops early acknowledgements while decoding is behind', async () => {
  const value = await openFixture()
  Object.assign(value.port, { decodeQueueSize: 5 })
  value.delta()
  value.engine.pace()
  expect(value.ack).not.toHaveBeenCalled()
  Object.assign(value.port, { decodeQueueSize: 8 })
  for (let index = 0; index < 9; index++) value.delta()
  Object.assign(value.port, { decodeQueueSize: 4 })
  value.engine.pace()
  expect(value.ack).not.toHaveBeenCalled()
  value.callbacks().dequeue()
  value.engine.pace()
  expect(value.ack).toHaveBeenCalledTimes(1)
  value.engine.dispose()
})
// 網路停頓後最多 16 張同時到達，既有佇列須能容納。
it('accepts a full window of frames arriving together', async () => {
  const value = await openFixture()
  Object.assign(value.port, { decodeQueueSize: 8 })
  for (let index = 0; index < ACK_LIMITS.max; index++) value.delta()
  expect(value.hooks.failure).not.toHaveBeenCalled()
  value.engine.dispose()
})
// 回報中斷而收回時，已收到但未確認的畫面由計時器補送，不必等受控端逾時。
it('settles an owed acknowledgement when falling back to one-by-one', async () => {
  const value = await openFixture()
  value.delta()
  value.present()
  expect(value.ack).not.toHaveBeenCalled()
  value.advance(3000 + ACK_LIMITS.staleMs + 1)
  value.engine.pace()
  value.engine.pace()
  expect(value.ack).toHaveBeenCalledTimes(1)
  value.engine.dispose()
})
// 串流中換解析度會重新配置；等待期間不提前確認，完成後不得停住。
it.each(['merge', 'queue'] as const)(
  'continues after reconfiguration on a %s peer',
  async (kind) => {
    const value = await openFixture(kind)
    value.engine.updateDisplay({ display: 1, width: 320, height: 240 })
    const next = { ...packet(), display: 1 }
    value.engine.receive(next)
    value.engine.pace()
    expect(value.ack).not.toHaveBeenCalled()
    await Promise.resolve()
    await Promise.resolve()
    value.engine.pace()
    expect(value.ack).toHaveBeenCalledTimes(1)
    value.engine.dispose()
    value.engine.pace()
    expect(value.ack).toHaveBeenCalledTimes(1)
  },
)
