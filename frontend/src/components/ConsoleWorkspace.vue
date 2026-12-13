<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
const props = defineProps<{ focused: boolean }>()
const emit = defineEmits<{ 'update:focused': [value: boolean] }>()
const { t } = useI18n()
const stage = ref<HTMLElement | null>(null)
const toolbar = ref<HTMLElement | null>(null)
const toggleButton = ref<HTMLButtonElement | null>(null)
const fullscreen = ref(false)
// 釘選只存在本頁記憶體，離開主控台即回到預設未釘選。
const pinned = ref(false)
// 浮動列的展開來源：滑鼠／筆懸停、焦點在工具區、或使用者按下展開鈕（觸控與鍵盤）。
const hovering = ref(false)
const focusInTools = ref(false)
const requested = ref(false)
// 使用者剛以點擊收合時，指標仍停在列上；離開前不讓懸停立刻重新展開。
let hoverSuppressed = false
// 一般模式沿用原排版；只有專注或全螢幕時工具列才浮在畫面上。
const floating = computed(() => props.focused || fullscreen.value)
const expanded = computed(
  () => !floating.value || pinned.value || hovering.value || focusInTools.value || requested.value,
)

// 只發布局意圖，外層保留Canvas、IME、連線與資源所有權。
function toggleFocus(): void {
  emit('update:focused', !props.focused)
}
// 觸控沒有懸停，避免 touch 的 pointerenter 讓展開鈕第一次點擊反而收合。
function pointerEnter(event: PointerEvent): void {
  if (event.pointerType !== 'touch' && !hoverSuppressed) hovering.value = true
}
// 觸控的 pointerleave 在手指抬起時就觸發，改由點擊工具列外部收合；離開即解除收合後的懸停抑制。
function pointerLeave(event: PointerEvent): void {
  if (event.pointerType === 'touch') return
  hovering.value = false
  hoverSuppressed = false
}
// 焦點只有進入工具區才算展開理由；展開鈕與釘選鈕本身不讓工具列重新打開。
function focusIn(event: FocusEvent): void {
  focusInTools.value = !!(event.target as Element).closest('.console-toolbar-tools')
}
// 焦點離開整個工具列（例如回到畫面）時撤銷展開要求。
function focusOut(event: FocusEvent): void {
  const next = event.relatedTarget
  if (next instanceof Node && toolbar.value?.contains(next)) return
  focusInTools.value = false
  requested.value = false
}
// 指標按在工具列外即視為離開，涵蓋觸控點回畫面的情況。
function pointerOutside(event: PointerEvent): void {
  if (!floating.value || !(event.target instanceof Node) || toolbar.value?.contains(event.target))
    return
  requested.value = false
  hovering.value = false
}
// 收合時清除所有暫時展開理由；釘選中收合視同取消釘選，讓按鈕語意一致。
function collapse(): void {
  pinned.value = false
  requested.value = false
  hovering.value = false
  focusInTools.value = false
}
// 展開鈕是鍵盤與觸控的主要入口，切換結果以 aria-expanded 公告。
function toggleToolbar(): void {
  if (!expanded.value) {
    requested.value = true
    return
  }
  collapse()
  hoverSuppressed = hovering.value || hoverSuppressed
  hovering.value = false
}
// Escape 收合並把焦點送回展開鈕；先移焦再清旗標，避免 focusin 重新展開。
function escape(event: KeyboardEvent): void {
  if (!floating.value || !expanded.value) return
  event.preventDefault()
  toggleButton.value?.focus()
  collapse()
}
// 全螢幕元素是否為本工作區的共同容器；其他元素全螢幕不視為主控台全螢幕。
function fullscreenChanged(): void {
  fullscreen.value = !!stage.value && document.fullscreenElement === stage.value
}
// 離開浮動模式時重設暫時狀態，下次進入仍從收合開始。
watch(floating, (value) => {
  if (!value) {
    requested.value = false
    hovering.value = false
    focusInTools.value = false
    hoverSuppressed = false
  }
})
onMounted(() => {
  document.addEventListener('fullscreenchange', fullscreenChanged)
  document.addEventListener('pointerdown', pointerOutside, { capture: true })
})
// 只移除本元件註冊的監聽，不觸碰 Canvas、IME 或連線資源。
onBeforeUnmount(() => {
  document.removeEventListener('fullscreenchange', fullscreenChanged)
  document.removeEventListener('pointerdown', pointerOutside, { capture: true })
})
</script>
<template>
  <main class="app-main console-workspace" :class="{ 'console-workspace--focused': focused }">
    <div class="console-workspace-heading">
      <slot name="heading" />
      <button
        type="button"
        data-testid="console-focus-mode"
        :aria-pressed="focused"
        @click="toggleFocus"
      >
        {{ t(focused ? 'consoleUI.exitFocusMode' : 'consoleUI.focusMode') }}
      </button>
    </div>
    <section class="card console-workspace-panel">
      <!-- 全螢幕對象是共同容器：工具、狀態與畫面一起進入，Canvas 與 IME 節點不重掛。 -->
      <div
        ref="stage"
        class="console-stage"
        :class="{
          'console-stage--floating': floating,
          'console-stage--collapsed': !expanded,
        }"
        data-testid="console-stage"
      >
        <div
          v-if="floating"
          class="console-toolbar-reveal"
          aria-hidden="true"
          data-testid="console-toolbar-reveal"
          @pointerenter="pointerEnter"
          @pointerleave="pointerLeave"
        ></div>
        <div
          ref="toolbar"
          class="console-workspace-toolbar"
          data-testid="console-toolbar-panel"
          @pointerenter="pointerEnter"
          @pointerleave="pointerLeave"
          @focusin="focusIn"
          @focusout="focusOut"
          @keydown.esc="escape"
        >
          <div v-if="floating" class="console-toolbar-handle">
            <button
              ref="toggleButton"
              type="button"
              data-testid="console-toolbar-toggle"
              aria-controls="console-toolbar-tools"
              :aria-expanded="expanded"
              @click="toggleToolbar"
            >
              {{ t(expanded ? 'consoleUI.collapseToolbar' : 'consoleUI.expandToolbar') }}</button
            ><button
              type="button"
              data-testid="console-toolbar-pin"
              :aria-pressed="pinned"
              @click="pinned = !pinned"
            >
              {{ t('consoleUI.pinToolbar') }}
            </button>
          </div>
          <div v-show="expanded" id="console-toolbar-tools" class="console-toolbar-tools">
            <slot name="toolbar" />
          </div>
          <div class="console-toolbar-essential"><slot name="essential" /></div>
        </div>
        <div class="console-workspace-status"><slot name="status" /></div>
        <div class="console-workspace-surface"><slot /></div>
      </div>
    </section>
  </main>
</template>
