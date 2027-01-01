<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { InputState } from '../rdweb/interaction-types'
import type { Quality } from '../rdweb/video-types'

// 只呈現控制項並轉發操作；連線、焦點、Canvas、IME與Worker一律由主控台頁持有。
defineProps<{
  input: InputState | null
  // 已含連線、權限與忙碌判定，工具列不重算。
  clipboardAvailable: boolean
  socketOpen: boolean
  inputBusy: boolean
  // 取得受控端影像資訊後才可改畫質。
  hasVideo: boolean
  autoReconnect: boolean
}>()
const emit = defineEmits<{
  clipboardSend: []
  clipboardCopy: []
  qualityChange: []
  fullscreen: []
  cad: []
  'update:autoReconnect': [value: boolean]
}>()
const zoom = defineModel<string>('zoom', { required: true })
const quality = defineModel<Quality>('quality', { required: true })
const infoOpen = defineModel<boolean>('infoOpen', { required: true })
const { t } = useI18n()
</script>
<template>
  <section class="console-toolbar" :aria-label="t('consoleUI.controls')">
    <div class="console-toolgroup" role="group" :aria-label="t('consoleUI.textControls')">
      <button
        type="button"
        data-testid="console-clipboard-send"
        :disabled="!clipboardAvailable"
        @click="emit('clipboardSend')"
      >
        {{ t('consoleUI.clipboardSend') }}
      </button>
      <button
        type="button"
        data-testid="console-clipboard-copy"
        aria-describedby="console-clipboard-help"
        :title="t('consoleUI.clipboardHelp')"
        :disabled="!clipboardAvailable || !input?.keyboard"
        @click="emit('clipboardCopy')"
      >
        {{ t('consoleUI.clipboardCopy') }}
      </button>
      <p id="console-clipboard-help" class="sr-only" data-testid="console-clipboard-help">
        {{ t('consoleUI.clipboardHelp') }}
      </p>
    </div>
    <div class="console-toolgroup" role="group" :aria-label="t('consoleUI.displayControls')">
      <label
        >{{ t('consoleUI.zoom')
        }}<select v-model="zoom" data-testid="console-zoom">
          <option value="fit">{{ t('consoleUI.fit') }}</option>
          <option value="original">{{ t('consoleUI.original') }}</option>
          <option value="0.5">50%</option>
          <option value="1">100%</option>
          <option value="1.5">150%</option>
          <option value="2">200%</option>
        </select></label
      >
      <label
        >{{ t('consoleUI.quality')
        }}<select
          v-model="quality"
          data-testid="console-quality"
          :disabled="!hasVideo"
          @change="emit('qualityChange')"
        >
          <option value="low">{{ t('consoleUI.low') }}</option>
          <option value="balanced">{{ t('consoleUI.balanced') }}</option>
          <option value="high">{{ t('consoleUI.high') }}</option>
        </select></label
      >
      <button type="button" data-testid="console-fullscreen" @click="emit('fullscreen')">
        {{ t('consoleUI.fullscreen') }}
      </button>
      <button
        type="button"
        data-testid="console-info-toggle"
        aria-controls="console-info-panel"
        :aria-expanded="infoOpen"
        @click="infoOpen = !infoOpen"
      >
        {{ t('consoleUI.info.title') }}
      </button>
    </div>
    <div
      v-if="input?.platform === 'windows'"
      class="console-toolgroup"
      role="group"
      :aria-label="t('consoleUI.keyboardControls')"
    >
      <button
        type="button"
        data-testid="console-cad"
        :disabled="!socketOpen || !input.ready || !input.keyboard || !input.sas || inputBusy"
        @click="emit('cad')"
      >
        {{ t('consoleUI.cad') }}
      </button>
    </div>
    <div class="console-toolgroup" role="group" :aria-label="t('consoleUI.connectionControls')">
      <label class="check-label"
        ><input
          type="checkbox"
          data-testid="console-auto-reconnect"
          :checked="autoReconnect"
          @change="emit('update:autoReconnect', ($event.target as HTMLInputElement).checked)"
        />{{ t('consoleUI.autoReconnect') }}</label
      >
    </div>
  </section>
</template>
