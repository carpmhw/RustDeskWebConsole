<script setup lang="ts">
defineOptions({ name: 'LoginView' })
import {
  computed,
  defineAsyncComponent,
  inject,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { safeNext } from '../router/policy'
import type { LoginConfig } from '../api/types'
import type { WidgetState } from '../login/turnstile'
import { attemptWithVerification } from '../login/attempt'
import { LOGIN_DOCUMENT, consoleDocument, consoleUrl, loginDocumentUrl } from '../login/navigation'
const { t, te } = useI18n()
const auth = useAuthStore()
const route = useRoute()
const router = useRouter()
const loginDocument = inject(LOGIN_DOCUMENT, false)
// 動態載入：驗證元件與第三方腳本載入程式只會出現在實際掛載它的登入文件。
const TurnstileWidget = defineAsyncComponent(() => import('../components/TurnstileWidget.vue'))
const username = ref('')
const password = ref('')
const code = ref('')
const method = ref<'totp' | 'recovery'>('totp')
const busy = ref(false)
const error = ref<string | null>(null)
const codeInput = ref<HTMLInputElement | null>(null)
const config = ref<LoginConfig | null>(null)
const configFailed = ref(false)
const redirecting = ref(false)
const widget = ref<{ take(): string | undefined; reset(): void } | null>(null)
const widgetState = ref<WidgetState>('loading')
const controller = new AbortController()
const errorText = computed(() =>
  t(te('errors.' + error.value) ? 'errors.' + error.value : 'errors.service_unavailable'),
)
// 驗證元件只在獨立登入文件的帳密階段存在；主控台文件與 MFA 階段絕不掛載。
const verificationActive = computed(
  () => loginDocument && config.value?.enabled === true && auth.phase !== 'mfa',
)
// 帳密階段必須先取得有效設定；啟用但不在登入文件時一律禁止送出。
const credentialsBlocked = computed(
  () =>
    auth.phase !== 'mfa' &&
    (config.value === null || (config.value.enabled && !loginDocument) || redirecting.value),
)
const idleNotice = computed(
  () => auth.phase !== 'mfa' && (auth.ended === 'idle' || route.query.message === 'idle'),
)
// 讀取匿名設定；失敗時提供重新讀取，不自行當作停用。主控台文件遇到啟用設定時整頁前往登入文件，
// 首次就落在 /login 的主控台文件代表代理未對應登入入口，改顯示錯誤以免循環跳轉。
async function loadConfig(): Promise<void> {
  configFailed.value = false
  try {
    config.value = await auth.loginConfig(controller.signal)
  } catch {
    if (!controller.signal.aborted) configFailed.value = true
    return
  }
  enterLoginDocument()
}
// 主控台文件遇到啟用設定時整頁前往登入文件；遠端登出尚未成功時留在原處，保留重試入口。
function enterLoginDocument(): void {
  if (!config.value?.enabled || loginDocument || auth.logoutPending || redirecting.value) return
  if (consoleDocument.loginMisrouted) {
    error.value = 'login_document_unavailable'
    return
  }
  redirecting.value = true
  window.location.replace(
    loginDocumentUrl({
      next: route.query.next,
      message: auth.ended ?? route.query.message,
    }),
  )
}
// 登入完成：登入文件以整頁導覽進入新的主控台文件，主控台文件沿用 SPA 導向。
async function finish(): Promise<void> {
  const target = auth.user?.mfa_enrollment_required ? 'security' : safeNext(route.query.next)
  if (loginDocument) {
    redirecting.value = true
    window.location.replace(consoleUrl(target))
    return
  }
  await router.replace({ name: target })
}
// 按鈕與 Enter 共用此入口與 busy 防重送；提交後立即清密碼或碼，HTTP錯誤只顯示翻譯分類。
async function submit(): Promise<void> {
  if (busy.value || credentialsBlocked.value) return
  if (verificationActive.value && !widget.value) return
  busy.value = true
  error.value = null
  try {
    if (auth.phase === 'mfa') await auth.verifyMfa(code.value)
    else
      await attemptWithVerification(
        verificationActive.value ? widget.value : null,
        (token) => auth.login(username.value, password.value, controller.signal, token),
        () => !controller.signal.aborted && auth.phase === 'anonymous',
      )
    if (controller.signal.aborted) return
    if (auth.phase === 'authenticated') await finish()
    else {
      await nextTick()
      codeInput.value?.focus()
    }
  } catch (failure) {
    if (!controller.signal.aborted) error.value = auth.errorCode(failure)
  } finally {
    password.value = ''
    code.value = ''
    busy.value = false
  }
}
// 返回第一步時清所有第二因素輸入與票證；驗證元件隨帳密階段重新掛載，必須重新驗證。
function back(): void {
  auth.cancelMfa()
  code.value = ''
  error.value = null
}
// 切換第二因素時清除舊碼與上一種方法的錯誤，DOM 更新後聚焦新輸入欄；送出中不得切換。
// 只改本頁輸入方式，沿用同一張 MFA 票證，不重新登入。
async function selectMethod(value: 'totp' | 'recovery'): Promise<void> {
  if (busy.value) return
  method.value = value
  code.value = ''
  error.value = null
  await nextTick()
  codeInput.value?.focus()
}
// 掛載後讀取登入設定。
onMounted(() => {
  void loadConfig()
})
// 重試登出成功後才前往登入文件。
watch(
  () => auth.logoutPending,
  (pending) => {
    if (!pending) enterLoginDocument()
  },
)
// 離開登入頁會取消未完成request，避免舊回應恢復敏感狀態；驗證元件隨卸載移除。
onBeforeUnmount(() => {
  controller.abort()
  password.value = ''
  code.value = ''
  auth.cancelMfa()
})
</script>
<template>
  <main class="login-main">
    <section class="card login-card">
      <h1 id="login-title">{{ t(auth.phase === 'mfa' ? 'mfaTitle' : 'login') }}</h1>
      <p class="intro-copy">{{ t(auth.phase === 'mfa' ? 'mfaHint' : 'loginHint') }}</p>
      <p v-if="route.query.message === 'disabledDone'" class="success-message" role="status">
        {{ t('disabledDone') }}
      </p>
      <p v-if="idleNotice" class="notice" role="status" data-testid="login-idle-notice">
        {{ t('sessionIdle') }}
      </p>
      <p v-if="error" class="error-message" role="alert">{{ errorText }}</p>
      <template v-if="auth.phase !== 'mfa'">
        <p v-if="redirecting" class="loading" role="status">{{ t('loginRedirecting') }}</p>
        <p v-else-if="configFailed" class="error-message" role="alert">
          {{ t('errors.login_config_unavailable') }}
        </p>
        <p v-else-if="config === null" class="loading" role="status">
          {{ t('loginConfigLoading') }}
        </p>
        <button
          v-if="configFailed"
          type="button"
          class="text-button full"
          data-testid="login-config-retry"
          @click="loadConfig"
        >
          {{ t('loginConfigRetry') }}
        </button>
      </template>
      <form :aria-label="t(auth.phase === 'mfa' ? 'mfaTitle' : 'login')" @submit.prevent="submit">
        <template v-if="auth.phase !== 'mfa'"
          ><label for="username">{{ t('username') }}</label
          ><input
            id="username"
            v-model="username"
            name="username"
            autocomplete="username"
            required
            minlength="3"
            maxlength="128"
            :disabled="busy" /><label for="password">{{ t('password') }}</label
          ><input
            id="password"
            v-model="password"
            name="password"
            type="password"
            autocomplete="current-password"
            required
            minlength="12"
            maxlength="1024"
            :disabled="busy" />
          <TurnstileWidget
            v-if="verificationActive && config?.enabled"
            ref="widget"
            :site-key="config.siteKey"
            :theme="config.theme"
            :disabled="busy"
            @state="widgetState = $event"
        /></template>
        <template v-else
          ><div class="choice-buttons">
            <button
              type="button"
              :aria-pressed="method === 'totp'"
              :disabled="busy"
              @click="selectMethod('totp')"
            >
              {{ t('totp') }}</button
            ><button
              type="button"
              :aria-pressed="method === 'recovery'"
              :disabled="busy"
              @click="selectMethod('recovery')"
            >
              {{ t('recovery') }}
            </button>
          </div>
          <label for="mfa-code">{{ t(method === 'totp' ? 'totp' : 'recovery') }}</label
          ><input
            id="mfa-code"
            ref="codeInput"
            v-model="code"
            :inputmode="method === 'totp' ? 'numeric' : 'text'"
            :autocomplete="method === 'totp' ? 'one-time-code' : 'off'"
            :pattern="method === 'totp' ? '[0-9]{6}' : '[A-Fa-f0-9-]{32,64}'"
            :maxlength="method === 'totp' ? 6 : 64"
            required
            :disabled="busy"
            spellcheck="false"
        /></template>
        <button
          class="primary full"
          type="submit"
          :disabled="busy || credentialsBlocked"
          :data-verification="verificationActive ? widgetState : undefined"
        >
          {{ t(busy ? 'busy' : auth.phase === 'mfa' ? 'verify' : 'submitLogin') }}
        </button>
        <button
          v-if="auth.phase === 'mfa'"
          type="button"
          class="text-button full"
          :disabled="busy"
          @click="back"
        >
          {{ t('back') }}
        </button>
      </form>
    </section>
  </main>
</template>
