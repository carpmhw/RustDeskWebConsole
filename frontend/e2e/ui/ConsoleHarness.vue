<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import ConsoleToolbar from '../../src/components/ConsoleToolbar.vue'
import ConsoleWorkspace from '../../src/components/ConsoleWorkspace.vue'
import SessionQuality from '../../src/components/SessionQuality.vue'
import ConnectionDiagnostics from '../../src/components/ConnectionDiagnostics.vue'
import { QualityTracker } from '../../src/rdweb/session-quality'
import { diagnose, type ConnectionDiagnosis } from '../../src/rdweb/connection-diagnostics'
import { usePreferencesStore } from '../../src/stores/preferences'
import type { MeterSample } from '../../src/rdweb/media-meter'
import type { MediaStats } from '../../src/rdweb/video-types'
import { InputController } from '../../src/rdweb/input-controller'
import { InputChannel } from '../../src/rdweb/input-channel'
import { imageScale } from '../../src/rdweb/renderer'
import type { Quality, Zoom } from '../../src/rdweb/video-types'
import type { InputState } from '../../src/rdweb/interaction-types'

const focused = ref(false)
const zoom = ref('fit')
const canvas = ref<HTMLCanvasElement | null>(null)
const viewport = ref<HTMLElement | null>(null)
const ime = ref<HTMLTextAreaElement | null>(null)
const dialog = ref<HTMLDialogElement | null>(null)
const state = reactive({
  lastPoint: { x: -1, y: -1 },
  points: 0,
  keys: 0,
  releases: 0,
  issues: 0,
  ended: false,
  fullscreenUnavailable: false,
})
// 公開閒置警告只驗版面遮蔽，不啟動真正的閒置計時或結束連線。
const warning = ref(false)
// 連線資訊沿用正式元件與追蹤器，只以公開按鈕推進狀態，不代表真連線量測。
const infoOpen = ref(false)
// 推進按鈕只在資訊案例顯示，避免撐高標題列而改變其他案例的畫面幾何。
const infoControls = new URLSearchParams(location.search).has('info')
// 合成失敗只經正式診斷入口產生；private 模擬含識別資料的原始例外，不得出現在畫面或剪貼簿。
const failureControls = new URLSearchParams(location.search).has('diagnostics')
const diagnosis = ref<ConnectionDiagnosis | null>(null)
const restarts = ref(0)
const publicFailures = {
  video: ['awaiting_video', 'video_timeout', 1],
  channel: ['channel', 'connection_failed', 1],
  exhausted: ['channel', 'connection_timeout', 4],
  revoked: ['streaming', 'access_revoked', 2],
  private: ['unknown', 'Error: 192.0.2.10 public-target 123456789', 1],
} as const
// 固定時間，讓預覽可逐字比對。
function publicFail(name: keyof typeof publicFailures): void {
  const [stage, code, attempts] = publicFailures[name]
  diagnosis.value = diagnose(stage, code, attempts, new Date('2026-12-25T01:02:03Z'))
}
// 重新連線只計次並清空診斷，不建立任何連線。
function publicRestart(): void {
  restarts.value++
  diagnosis.value = null
}
// 套用語系偏好，沿用正式store而不另設測試語系。
usePreferencesStore()
const stats = ref<MediaStats | null>(null)
const meter = ref<MeterSample | null>(null)
let skipped = 0
let revision = 1
const tracker = new QualityTracker(() => performance.now() + skipped)
tracker.attempt(false)
tracker.opened(revision)
// 呈現公開首幀；FPS 尚未滿一個量測窗，維持無值。
function publicFrame(): void {
  tracker.presented(revision)
  stats.value = { codec: 'vp9', width: 320, height: 240, fps: null, drawMs: null }
}
// 靜止畫面的實測零值，與尚未量測分開。
function publicFps(): void {
  if (stats.value) stats.value = { ...stats.value, fps: 0 }
  meter.value = { mbps: 0, decodeMs: null, dropped: 0, queuePeak: 0 }
}
// 固定公開負載值，只驗顯示與單位。
function publicLoad(): void {
  if (stats.value) stats.value = { ...stats.value, fps: 24, drawMs: 0.4 }
  meter.value = { mbps: 1.25, decodeMs: 3.5, dropped: 2, queuePeak: 4 }
}
// 模擬一次網路中斷後的自動嘗試，只改本機狀態。
function publicRetry(): void {
  tracker.failed('connection_failed')
  tracker.attempt(true)
  tracker.opened(++revision)
  stats.value = null
  meter.value = null
}
// 前進公開時鐘一分鐘，驗證恢復顯示後重算而不是續數。
function publicMinute(): void {
  skipped += 60000
}
// 工具列案例只換公開的權限與連線旗標；未指定時沿用可控制的 Linux 狀態。
const publicInput: InputState = {
  revision: 1,
  input_generation: 1,
  display: { display: 0, width: 320, height: 240 },
  platform: 'linux',
  sas: false,
  ready: true,
  keyboard: true,
  clipboard: true,
}
const windowsInput: InputState = { ...publicInput, platform: 'windows', sas: true }
const toolbarCases: Record<string, { input: InputState | null; online: boolean; busy: boolean }> = {
  windows: { input: windowsInput, online: true, busy: false },
  'windows-busy': { input: windowsInput, online: true, busy: true },
  linux: { input: publicInput, online: true, busy: false },
  'view-only': { input: { ...publicInput, keyboard: false }, online: true, busy: false },
  offline: { input: null, online: false, busy: false },
}
const toolbarName = new URLSearchParams(location.search).get('toolbar')
const toolbar = toolbarCases[toolbarName ?? 'linux']!
const quality = ref<Quality>('balanced')
const autoReconnect = ref(true)
// 只記固定操作名稱與選項值，不執行剪貼簿、按鍵或連線。
const toolbarEvents = ref<string[]>([])
// 開關值由外層持有，與正式view相同地回寫。
function publicReconnect(value: boolean): void {
  autoReconnect.value = value
  toolbarEvents.value.push('reconnect:' + value)
}
let controller: InputController | null = null
let channel: InputChannel | null = null
let observer: ResizeObserver | null = null
let ticker: ReturnType<typeof setInterval> | null = null
let alive = true

// 只重算固定公開320×240畫面的CSS幾何，沿正式imageScale，不模擬串流或ACK。
function resize(): void {
  if (!alive || !canvas.value || !viewport.value) return
  const value = zoom.value === 'fit' || zoom.value === 'original' ? zoom.value : Number(zoom.value)
  const scale = imageScale(
    320,
    240,
    Math.max(1, viewport.value.clientWidth),
    Math.max(1, viewport.value.clientHeight),
    value as Zoom,
  )
  canvas.value.style.width = 320 * scale + 'px'
  canvas.value.style.height = 240 * scale + 'px'
}

// 本地專注模式只等待layout，不重新建立任何controller或自動取得輸入焦點。
async function focusMode(value: boolean): Promise<void> {
  focused.value = value
  await nextTick()
  resize()
}

// 公開原生dialog只驗焦點，不接ClipboardController或系統clipboard。
function openDialog(): void {
  dialog.value?.showModal()
}

// 公開fixture可結束本機controller，不能建立真正遠端session。
function end(): void {
  controller?.dispose()
  channel?.dispose()
  tracker.stop()
  state.ended = true
  if (ticker !== null) clearInterval(ticker)
  ticker = null
}

// 與正式view相同對共同容器請求全螢幕，只用布林記錄成功／拒絕而不回傳exception。
async function fullscreen(): Promise<void> {
  try {
    await viewport.value!.closest<HTMLElement>('.console-stage')!.requestFullscreen()
    state.fullscreenUnavailable = false
  } catch {
    state.fullscreenUnavailable = true
  }
}

// zoom變更在Vue更新後重算，同值不重建surface。
watch(zoom, () => {
  void nextTick(resize)
})

// 真InputController只接RAM batch port，不啟Host／Worker／WS或任何系統clipboard。
onMounted(() => {
  channel = new InputChannel(
    // 只保存固定事件計數與公開座標，忽略所有文字payload。
    (batch) => {
      for (const event of batch.events) {
        if (event.kind === 'button' && event.down) {
          state.lastPoint = { x: event.x, y: event.y }
          state.points++
        }
        if (event.kind === 'key' || event.kind === 'shortcut' || event.kind === 'text') state.keys++
      }
      // 本地測試credit只餵回原tag，不宣稱遠端收到或已執行。
      queueMicrotask(() =>
        channel?.ack({
          revision: batch.revision,
          input_generation: batch.input_generation,
          batch_id: batch.batch_id,
          sent: true,
        }),
      )
    },
    // 原controller失焦的release只記次數，不送往外部程序。
    () => {
      state.releases++
    },
    // 原channel背壓例外只留安全計數。
    () => {
      state.issues++
    },
    // 使用真單調時鐘，不放寬原deadline。
    () => performance.now(),
  )
  controller = new InputController(
    canvas.value!,
    ime.value!,
    channel,
    /* 固定錯誤只留計數。 */ () => {
      state.issues++
    },
  )
  controller.setState(publicInput)
  controller.bind()
  // 與正式view一樣以有界ticker推進原channel的move節流與deadline。
  ticker = setInterval(() => {
    channel?.tick()
  }, 100)
  const context = canvas.value!.getContext('2d')!
  context.fillStyle = '#1d2424'
  context.fillRect(0, 0, 320, 240)
  context.fillStyle = '#ffffff'
  context.fillText('PUBLIC FIXTURE - NO REMOTE CONNECTION', 16, 24)
  observer = new ResizeObserver(resize)
  observer.observe(viewport.value!)
  document.addEventListener('fullscreenchange', resize)
  resize()
})

// 清理本元件擁有的DOM listener／observer與RAM channel，不操作真遠端資源。
onBeforeUnmount(() => {
  alive = false
  if (ticker !== null) clearInterval(ticker)
  ticker = null
  controller?.dispose()
  channel?.dispose()
  observer?.disconnect()
  document.removeEventListener('fullscreenchange', resize)
})
</script>
<template>
  <header v-show="!focused" class="app-header" data-testid="public-app-header">
    <div class="header-inner">公開管理導覽</div>
  </header>
  <ConsoleWorkspace :focused="focused" @update:focused="focusMode">
    <template #heading
      ><div>
        <h1>公開主控台fixture</h1>
        <p>public-target · 非真連線</p>
        <template v-if="infoControls">
          <button type="button" data-testid="public-frame" @click="publicFrame">首幀</button>
          <button type="button" data-testid="public-fps" @click="publicFps">零值</button>
          <button type="button" data-testid="public-load" @click="publicLoad">負載</button>
          <button type="button" data-testid="public-retry" @click="publicRetry">重試</button>
          <button type="button" data-testid="public-minute" @click="publicMinute">一分鐘</button>
        </template>
        <output v-if="toolbarName" data-testid="public-toolbar-events">{{
          JSON.stringify(toolbarEvents)
        }}</output>
        <template v-if="failureControls">
          <button
            v-for="(_, name) in publicFailures"
            :key="name"
            type="button"
            :data-testid="`public-fail-${name}`"
            @click="publicFail(name)"
          >
            {{ name }}
          </button>
          <output data-testid="public-restarts">{{ restarts }}</output>
        </template>
      </div></template
    >
    <template #toolbar>
      <ConsoleToolbar
        v-model:zoom="zoom"
        v-model:quality="quality"
        v-model:info-open="infoOpen"
        :input="toolbar.input"
        :clipboard-available="toolbar.online"
        :socket-open="toolbar.online"
        :input-busy="toolbar.busy"
        :has-video="toolbar.online"
        :auto-reconnect="autoReconnect"
        @clipboard-send="toolbarEvents.push('send')"
        @clipboard-copy="toolbarEvents.push('copy')"
        @quality-change="toolbarEvents.push('quality:' + quality)"
        @fullscreen="fullscreen"
        @cad="toolbarEvents.push('cad')"
        @update:auto-reconnect="publicReconnect"
      />
      <button type="button" data-testid="public-dialog-open" @click="openDialog">公開文字框</button>
      <button type="button" data-testid="public-warning-toggle" @click="warning = !warning">
        公開閒置警告
      </button>
    </template>
    <template #essential>
      <button type="button" data-testid="console-end" @click="end">結束</button>
    </template>
    <template #status
      ><output data-testid="public-input-state">{{ JSON.stringify(state) }}</output>
      <div v-if="warning" class="notice" role="alertdialog" aria-label="公開閒置警告">
        <p>公開閒置警告，非真連線。</p>
        <button type="button" class="primary" data-testid="public-warning-continue">
          繼續使用
        </button>
      </div></template
    >
    <section ref="viewport" class="console-viewport" data-testid="console-viewport">
      <canvas ref="canvas" width="320" height="240" data-testid="console-canvas"></canvas>
      <textarea
        ref="ime"
        class="console-ime"
        aria-label="公開遠端文字輸入"
        data-testid="console-ime"
      ></textarea>
    </section>
    <SessionQuality
      v-if="infoOpen"
      :read="() => tracker.snapshot()"
      :stats="stats"
      :meter="meter"
      quality="balanced"
      :active="!state.ended"
    />
    <ConnectionDiagnostics v-if="diagnosis" :diagnosis="diagnosis" @retry="publicRestart" />
    <dialog ref="dialog" class="management-dialog" aria-label="公開文字框">
      <label>公開文字<textarea></textarea></label>
    </dialog>
  </ConsoleWorkspace>
</template>
