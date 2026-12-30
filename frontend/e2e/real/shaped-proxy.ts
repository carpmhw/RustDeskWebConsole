import { connect, createServer, type AddressInfo, type Socket } from 'node:net'

export interface ShapedProxy {
  port: number
  close(): Promise<void>
}
// 分段上限讓限速期間平滑送出；佇列上限避免慢速鏈路無界堆積，效果接近小型路由器緩衝。
const SEGMENT = 8192
const LIMITED_QUEUE = 65536
const OPEN_QUEUE = 4194304

// 只供量測的 loopback TCP 節流：往返延遲由兩個方向各承擔一半，速率以每方向整條鏈路計算。
// 刻意在 TCP 層處理，不解析 HTTP 或 WebSocket，Protocol Worker 的連線也會經過同一條鏈路。
export async function createShapedProxy(options: {
  listenPort: number
  upstreamPort: number
  rttMs: number
  mbps: number
}): Promise<ShapedProxy> {
  const sockets = new Set<Socket>()
  const links = { up: { freeAt: 0 }, down: { freeAt: 0 } }
  const limit = options.mbps ? LIMITED_QUEUE : OPEN_QUEUE

  // 單一佇列依序送出，不用各自的計時器，避免毫秒進位使位元組重排。
  function shape(from: Socket, to: Socket, link: { freeAt: number }): void {
    const queue: Array<{ at: number; chunk: Buffer | null }> = []
    let queued = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    // 送出所有已到時間的分段；null 代表來源已正常結束。
    const drain = (): void => {
      timer = undefined
      while (queue.length && queue[0]!.at <= performance.now()) {
        const { chunk } = queue.shift()!
        if (to.destroyed) return
        if (chunk === null) {
          to.end()
          return
        }
        to.write(chunk)
        queued -= chunk.length
      }
      if (queued < limit / 2) from.resume()
      if (queue.length) timer = setTimeout(drain, Math.max(1, queue[0]!.at - performance.now()))
    }
    // 依鏈路可用時間與單向延遲排定送出時間。
    const push = (chunk: Buffer | null): void => {
      const bits = (chunk?.length ?? 0) * 8
      link.freeAt =
        Math.max(performance.now(), link.freeAt) + (options.mbps ? bits / (options.mbps * 1000) : 0)
      queue.push({ at: link.freeAt + options.rttMs / 2, chunk })
      timer ??= setTimeout(drain, Math.max(1, queue[0]!.at - performance.now()))
    }
    from.on('data', (data: Buffer) => {
      for (let offset = 0; offset < data.length; offset += SEGMENT)
        push(data.subarray(offset, offset + SEGMENT))
      queued += data.length
      if (queued >= limit) from.pause()
    })
    from.on('end', () => push(null))
    // 任一端異常關閉時，另一端也立即釋放。
    from.on('close', (failed) => {
      sockets.delete(from)
      if (!failed && queue.length) return
      clearTimeout(timer)
      to.destroy()
    })
    from.on('error', () => {})
  }

  const server = createServer({ allowHalfOpen: true, noDelay: true }, (client) => {
    const upstream = connect({
      host: '127.0.0.1',
      port: options.upstreamPort,
      allowHalfOpen: true,
      noDelay: true,
    })
    sockets.add(client).add(upstream)
    shape(client, upstream, links.up)
    shape(upstream, client, links.down)
  })
  await new Promise<void>((done, reject) => {
    server.once('error', reject)
    server.listen(options.listenPort, '127.0.0.1', done)
  })
  return {
    port: (server.address() as AddressInfo).port,
    // 停止監聽並中斷所有仍在途的連線。
    close: () =>
      new Promise((done) => {
        server.close(() => done())
        for (const socket of sockets) socket.destroy()
      }),
  }
}
