<script setup lang="ts">
defineOptions({ name: 'TurnstileWidget' })
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { TurnstileController, type WidgetState } from '../login/turnstile'
const props = defineProps<{
  siteKey: string
  theme: 'auto' | 'light' | 'dark'
  disabled: boolean
}>()
const emit = defineEmits<{ state: [value: WidgetState] }>()
const { t, locale } = useI18n()
const host = ref<HTMLElement | null>(null)
const state = ref<WidgetState>('loading')
// 語系只在 render 時決定；token 留在控制器私有欄位，畫面只看到狀態。
const controller = new TurnstileController(
  {
    siteKey: props.siteKey,
    theme: props.theme,
    language: locale.value === 'en' ? 'en' : 'zh-tw',
  },
  (value) => {
    state.value = value
    emit('state', value)
  },
)
// 掛載後才載入第三方腳本，停用或 MFA 階段不會建立此元件。
onMounted(() => {
  if (host.value) void controller.mount(host.value)
})
// 離開帳密階段即移除元件並作廢舊回呼。
onBeforeUnmount(() => controller.dispose())
defineExpose({
  // 取出即消耗 token，供當次登入使用。
  take: () => controller.take(),
  // 登入失敗後要求重新驗證。
  reset: () => controller.reset(),
})
</script>
<template>
  <div class="turnstile-field" role="group" :aria-label="t('turnstile.label')">
    <div ref="host" class="turnstile-host" data-testid="turnstile-host"></div>
    <p class="turnstile-status" role="status" aria-live="polite" data-testid="turnstile-status">
      {{ t('turnstile.' + state) }}
    </p>
    <button
      v-if="state === 'expired' || state === 'error' || state === 'unavailable'"
      type="button"
      class="text-button"
      :disabled="props.disabled"
      @click="controller.retry()"
    >
      {{ t('turnstile.retry') }}
    </button>
  </div>
</template>
