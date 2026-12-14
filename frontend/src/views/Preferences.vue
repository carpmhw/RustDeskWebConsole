<script setup lang="ts">
defineOptions({ name: 'PreferencesView' })
import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { usePreferencesStore } from '../stores/preferences'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import HealthPanel from '../components/HealthPanel.vue'
import DisplayPreferences from '../components/DisplayPreferences.vue'
const { t, te } = useI18n()
const auth = useAuthStore()
const preferences = usePreferencesStore()
const confirmDialog = ref<InstanceType<typeof ConfirmDialog> | null>(null)
const busy = ref(false)
const cleared = ref(false)
const error = ref<string | null>(null)
const controller = new AbortController()
let alive = true
// 顯示開關只寫此瀏覽器偏好，不呼叫帳號 API。
function changeShowRecent(event: Event): void {
  preferences.setShowRecent((event.target as HTMLInputElement).checked)
}
// 清除帳號最近連線需確認；收藏與稽核不受影響。
async function clearRecent(): Promise<void> {
  if (
    busy.value ||
    !(await confirmDialog.value?.ask(t('workspaceUI.clearRecentConfirm'))) ||
    !alive
  )
    return
  busy.value = true
  cleared.value = false
  error.value = null
  try {
    await auth.request('api/v1/me/workspace/recent', 'DELETE', {}, controller.signal)
    if (alive) cleared.value = true
  } catch (failure) {
    if (alive) error.value = auth.errorCode(failure)
  } finally {
    if (alive) busy.value = false
  }
}
// 離頁取消清除請求，晚到結果不更新畫面。
onBeforeUnmount(() => {
  alive = false
  controller.abort()
})
</script>
<template>
  <main class="app-main">
    <div class="page-intro">
      <div>
        <h1>{{ t('preferences') }}</h1>
        <p>{{ t('preferencesHint') }}</p>
      </div>
    </div>
    <div class="preferences-grid">
      <section class="card">
        <div class="card-header">
          <h2>{{ t('appearance') }}</h2>
        </div>
        <div class="card-body"><DisplayPreferences /></div>
      </section>
      <section class="card" data-testid="workspace-preferences">
        <div class="card-header">
          <h2>{{ t('workspaceUI.prefsTitle') }}</h2>
        </div>
        <div class="card-body">
          <label class="check-label"
            ><input
              type="checkbox"
              data-testid="show-recent"
              :checked="preferences.showRecent"
              aria-describedby="show-recent-hint"
              @change="changeShowRecent"
            />{{ t('workspaceUI.showRecentLabel') }}</label
          >
          <p id="show-recent-hint" class="field-hint">{{ t('workspaceUI.showRecentHint') }}</p>
          <p v-if="cleared" class="success-message" role="status">
            {{ t('workspaceUI.cleared') }}
          </p>
          <p v-if="error" class="error-message" role="alert">
            {{ t(te('errors.' + error) ? 'errors.' + error : 'errors.service_unavailable') }}
          </p>
          <div class="button-row">
            <button type="button" class="danger" :disabled="busy" @click="clearRecent">
              {{ t('workspaceUI.clearRecent') }}
            </button>
          </div>
        </div>
      </section>
      <HealthPanel />
    </div>
    <ConfirmDialog
      ref="confirmDialog"
      :title="t('workspaceUI.clearRecent')"
      :confirm-label="t('workspaceUI.clearRecent')"
    />
  </main>
</template>
