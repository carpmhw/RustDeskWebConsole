<script setup lang="ts">
defineOptions({ name: 'LoginApp' })
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import AppHeader from '../components/AppHeader.vue'
import { useAuthStore } from '../stores/auth'
import { safeNext } from '../router/policy'
import { consoleUrl } from './navigation'
const { t } = useI18n()
const auth = useAuthStore()
const route = useRoute()
const insecure = !window.isSecureContext
const checking = ref(true)
// 先確認既有工作階段：已登入者直接整頁回主控台，不掛載登入表單也不載入驗證腳本；
// 暫時錯誤時留在登入表單，不自動循環跳轉。
onMounted(async () => {
  try {
    await auth.restore()
  } catch {
    /* 無法確認時視同匿名，留在登入表單。 */
  }
  if (auth.phase === 'authenticated') {
    window.location.replace(
      consoleUrl(auth.user?.mfa_enrollment_required ? 'security' : safeNext(route.query.next)),
    )
    return
  }
  checking.value = false
})
</script>
<template>
  <AppHeader v-if="auth.phase !== 'authenticated'" />
  <p v-if="insecure" class="global-notice notice" role="status">{{ t('insecure') }}</p>
  <p v-if="checking" class="loading" role="status">{{ t('restoring') }}</p>
  <RouterView v-else />
  <footer class="app-footer">
    <span>{{ t('utc') }}</span
    ><a href="https://github.com/carpmhw/RustDeskWebConsole" rel="noopener noreferrer">{{
      t('source')
    }}</a>
  </footer>
</template>
