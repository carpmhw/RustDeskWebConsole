<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
const props = defineProps<{ focused: boolean }>()
const emit = defineEmits<{ 'update:focused': [value: boolean] }>()
const { t } = useI18n()
const stage = ref<HTMLElement | null>(null)
const toggleButton = ref<HTMLButtonElement | null>(null)
const fullscreen = ref(false)
const floating = computed(() => props.focused || fullscreen.value)
const open = ref(false)
const toggleLabel = computed(() =>
  t(open.value ? 'consoleUI.collapseToolbar' : 'consoleUI.expandToolbar'),
)

// 只在本機工具區處理 Escape，遠端畫面的按鍵仍由輸入控制器接收。
function escape(event: KeyboardEvent): void {
  if (!floating.value || !open.value) return
  event.preventDefault()
  toggleButton.value?.focus()
  open.value = false
}
// 只跟隨本工作區的全螢幕狀態，避免其他元素切換時改變工具列。
function fullscreenChanged(): void {
  fullscreen.value = !!stage.value && document.fullscreenElement === stage.value
}
// 每次進入專注或全螢幕都先讓出完整畫面。
watch([() => props.focused, fullscreen], () => {
  open.value = false
})
// 由瀏覽器事件同步透過系統快捷鍵退出全螢幕的情況。
onMounted(() => document.addEventListener('fullscreenchange', fullscreenChanged))
// 只移除本元件註冊的監聽，不觸碰 Canvas、IME 或連線資源。
onBeforeUnmount(() => document.removeEventListener('fullscreenchange', fullscreenChanged))
</script>
<template>
  <main class="app-main console-workspace" :class="{ 'console-workspace--focused': focused }">
    <div class="console-workspace-heading">
      <slot name="heading" />
      <button
        type="button"
        data-testid="console-focus-mode"
        :aria-pressed="focused"
        @click="emit('update:focused', !focused)"
      >
        {{ t(focused ? 'consoleUI.exitFocusMode' : 'consoleUI.focusMode') }}
      </button>
    </div>
    <section class="card console-workspace-panel">
      <!-- 共用全螢幕容器，切換工具列時保留原本的 Canvas 與 IME。 -->
      <div
        ref="stage"
        class="console-stage"
        :class="{ 'console-stage--floating': floating }"
        data-testid="console-stage"
      >
        <div class="console-toolbar-dock" @keydown.esc="escape">
          <button
            v-if="floating"
            ref="toggleButton"
            type="button"
            class="console-toolbar-handle"
            data-testid="console-toolbar-toggle"
            aria-controls="console-toolbar-panel"
            :aria-expanded="open"
            :aria-label="toggleLabel"
            :title="toggleLabel"
            @click="open = !open"
          >
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18">
              <path d="m6 3 6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" />
            </svg>
          </button>
          <div
            v-show="!floating || open"
            id="console-toolbar-panel"
            class="console-workspace-toolbar"
            data-testid="console-toolbar-panel"
          >
            <div class="console-toolbar-tools"><slot name="toolbar" /></div>
            <div class="console-toolbar-essential"><slot name="essential" /></div>
          </div>
        </div>
        <!-- 可由程式聚焦但不進入 Tab 順序，供畫面內的按鈕消失時承接焦點。 -->
        <div class="console-workspace-status" tabindex="-1"><slot name="status" /></div>
        <div class="console-workspace-surface"><slot /></div>
      </div>
    </section>
  </main>
</template>
