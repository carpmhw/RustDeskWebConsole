<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { QualitySnapshot } from '../rdweb/session-quality'
import type { MediaStats, Quality } from '../rdweb/video-types'
import type { MeterSample } from '../rdweb/media-meter'
const props = defineProps<{
  // 由連線擁有者交出當次快照；本元件只讀取，不保存歷史。
  read: () => QualitySnapshot
  stats: MediaStats | null
  // Worker 每秒彙總；世代切換或重試時由擁有者清空。
  meter: MeterSample | null
  quality: Quality
  // 操作是否仍在進行；結束後未量到的首幀不再是「等待中」。
  active: boolean
}>()
const { t } = useI18n()
const snapshot = ref(props.read())
let timer: ReturnType<typeof setInterval> | undefined
const elapsed = computed(() => {
  const total = Math.floor(snapshot.value.elapsedMs / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const seconds = String(total % 60).padStart(2, '0')
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`
})
const firstFrame = computed(() => {
  const value = snapshot.value.firstFrameMs
  if (value !== null) return t('consoleUI.info.seconds', { value: (value / 1000).toFixed(1) })
  return t(props.active ? 'consoleUI.info.waiting' : 'consoleUI.info.noData')
})
// 沒有編碼資訊、尚未滿一個量測窗與實際 0 FPS 是三種不同狀態。
const fps = computed(() => {
  if (!props.stats) return t('consoleUI.info.noData')
  if (props.stats.fps === null) return t('consoleUI.info.measuring')
  return `${props.stats.fps} FPS`
})
// 沒有樣本的時間不能顯示成 0 毫秒，靜止畫面維持無資料。
function millis(value: number | null | undefined): string {
  return value == null ? t('consoleUI.info.noData') : t('consoleUI.info.millis', { value })
}
// 張數為 0 是實際量到的結果，只有尚無彙總才是無資料。
function frames(count: number | undefined): string {
  return count === undefined ? t('consoleUI.info.noData') : t('consoleUI.info.frames', { count })
}
// 恢復顯示時立即重算；背景分頁停表，避免為看不見的面板持續喚醒。
function sync(): void {
  clearInterval(timer)
  timer = undefined
  if (document.visibilityState === 'hidden') return
  snapshot.value = props.read()
  timer = setInterval(() => {
    snapshot.value = props.read()
  }, 1000)
}
onMounted(() => {
  sync()
  document.addEventListener('visibilitychange', sync)
})
// 收合即卸載，計時器與監聽一併移除。
onBeforeUnmount(() => {
  clearInterval(timer)
  document.removeEventListener('visibilitychange', sync)
})
</script>
<template>
  <section
    id="console-info-panel"
    class="console-info"
    :aria-label="t('consoleUI.info.title')"
    data-testid="console-info"
  >
    <dl>
      <dt>{{ t('consoleUI.info.elapsed') }}</dt>
      <dd data-testid="console-info-elapsed">{{ elapsed }}</dd>
      <dt>{{ t('consoleUI.info.firstFrame') }}</dt>
      <dd data-testid="console-info-first-frame">{{ firstFrame }}</dd>
      <dt>{{ t('consoleUI.info.fps') }}</dt>
      <dd data-testid="console-info-fps">{{ fps }}</dd>
      <dt>{{ t('consoleUI.info.resolution') }}</dt>
      <dd data-testid="console-info-resolution">
        {{ stats ? `${stats.width}×${stats.height}` : t('consoleUI.info.noData') }}
      </dd>
      <dt>{{ t('consoleUI.info.codec') }}</dt>
      <dd data-testid="console-info-codec">
        {{ stats ? stats.codec.toUpperCase() : t('consoleUI.info.noData') }}
      </dd>
      <dt>{{ t('consoleUI.info.quality') }}</dt>
      <dd data-testid="console-info-quality">{{ t('consoleUI.' + quality) }}</dd>
      <dt>{{ t('consoleUI.info.retries') }}</dt>
      <dd data-testid="console-info-retries">
        {{ t('consoleUI.info.times', { count: snapshot.retryCount }) }}
      </dd>
      <dt>{{ t('consoleUI.info.reason') }}</dt>
      <dd data-testid="console-info-reason">
        {{
          snapshot.lastReason
            ? t('consoleUI.errors.' + snapshot.lastReason)
            : t('consoleUI.info.none')
        }}
      </dd>
    </dl>
    <p>{{ t('consoleUI.info.window') }}</p>
    <dl>
      <dt>{{ t('consoleUI.info.traffic') }}</dt>
      <dd data-testid="console-info-traffic">
        {{ meter ? `${meter.mbps} Mbps` : t('consoleUI.info.noData') }}
      </dd>
      <dt>{{ t('consoleUI.info.decode') }}</dt>
      <dd data-testid="console-info-decode">{{ millis(meter?.decodeMs) }}</dd>
      <dt>{{ t('consoleUI.info.draw') }}</dt>
      <dd data-testid="console-info-draw">{{ millis(stats?.drawMs) }}</dd>
      <dt>{{ t('consoleUI.info.dropped') }}</dt>
      <dd data-testid="console-info-dropped">{{ frames(meter?.dropped) }}</dd>
      <dt>{{ t('consoleUI.info.queue') }}</dt>
      <dd data-testid="console-info-queue">{{ frames(meter?.queuePeak) }}</dd>
    </dl>
  </section>
</template>
