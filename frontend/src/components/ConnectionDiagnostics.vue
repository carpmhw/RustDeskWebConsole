<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { adviceFor, summaryText, type ConnectionDiagnosis } from '../rdweb/connection-diagnostics'
const props = defineProps<{ diagnosis: ConnectionDiagnosis }>()
const emit = defineEmits<{ retry: [] }>()
const { t } = useI18n()
const root = ref<HTMLElement | null>(null)
const result = ref<'none' | 'copied' | 'copyFailed'>('none')
// 複製結果只屬於當時那一次失敗，換成新的診斷即歸零。
watch(
  () => props.diagnosis,
  () => {
    result.value = 'none'
  },
)
// 只在使用者按下時寫入本機剪貼簿，不經遠端剪貼簿流程；拒絕時不呈現原始例外。
async function copy(): Promise<void> {
  const current = props.diagnosis
  let outcome: 'copied' | 'copyFailed' = 'copied'
  try {
    await navigator.clipboard.writeText(summaryText(current))
  } catch {
    // 非安全來源沒有 clipboard API，同樣改為提示手動選取。
    outcome = 'copyFailed'
  }
  if (props.diagnosis === current) result.value = outcome
}
// 按鈕會隨診斷卸載；先把焦點交給狀態列，鍵盤使用者不會被送回頁首，也不會誤入遠端輸入。
function retry(): void {
  root.value
    ?.closest('.console-stage')
    ?.querySelector<HTMLElement>('.console-workspace-status')
    ?.focus()
  emit('retry')
}
</script>
<template>
  <section
    ref="root"
    class="console-diagnostics"
    aria-labelledby="console-diagnostics-title"
    data-testid="console-diagnostics"
    :data-stage="diagnosis.stage"
  >
    <h2 id="console-diagnostics-title">{{ t('consoleUI.diagnostics.title') }}</h2>
    <dl>
      <dt>{{ t('consoleUI.diagnostics.stage') }}</dt>
      <dd>{{ t('consoleUI.diagnostics.stages.' + diagnosis.stage) }}</dd>
      <dt>{{ t('consoleUI.diagnostics.reason') }}</dt>
      <dd>
        {{
          diagnosis.code === 'unknown'
            ? t('consoleUI.diagnostics.unknownReason')
            : t('consoleUI.errors.' + diagnosis.code)
        }}
      </dd>
      <dt>{{ t('consoleUI.diagnostics.next') }}</dt>
      <dd>{{ t('consoleUI.diagnostics.advice.' + adviceFor(diagnosis)) }}</dd>
    </dl>
    <p id="console-diagnostics-share">{{ t('consoleUI.diagnostics.share') }}</p>
    <pre data-testid="console-diagnostics-preview" v-text="summaryText(diagnosis)"></pre>
    <div class="button-row">
      <button type="button" class="primary" data-testid="console-retry" @click="retry">
        {{ t('consoleUI.retry') }}
      </button>
      <button
        type="button"
        aria-describedby="console-diagnostics-share"
        data-testid="console-diagnostics-copy"
        @click="copy"
      >
        {{ t('consoleUI.diagnostics.copy') }}
      </button>
      <!-- 常駐的狀態區，結果文字改變時才會被報讀。 -->
      <p role="status" data-testid="console-diagnostics-result">
        {{ result === 'none' ? '' : t('consoleUI.diagnostics.' + result) }}
      </p>
    </div>
  </section>
</template>
