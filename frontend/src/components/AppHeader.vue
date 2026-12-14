<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import DisplayPreferences from './DisplayPreferences.vue'
import { placePopover } from '../utils/popover'
const { t } = useI18n()
const auth = useAuthStore()
const router = useRouter()
const navigationOpen = ref(false)
const adminMenu = ref<HTMLElement | null>(null)
// 系統管理入口只給完整登入的管理員；路由守衛仍是實際授權邊界。
const isAdmin = computed(
  () =>
    auth.user?.role === 'admin' &&
    !auth.user.mfa_enrollment_required &&
    !auth.user.password_change_required,
)
const adminRoutes = ['servers', 'users', 'audit', 'connections'] as const
// 目前頁面屬於系統管理時標示觸發鈕，選單收合時仍能辨識所在位置。
const adminCurrent = computed(() =>
  (adminRoutes as readonly string[]).includes(String(router.currentRoute.value.name)),
)
// 品牌圖示與分頁圖示同檔（public/favicon.svg）；以執行期相對路徑經 <base href> 解析以支援掛載路徑，
// 綁定常數避免模板編譯器把靜態 src 改寫成模組匯入（public 檔案不可匯入）。
const brandMarkUrl = 'favicon.svg'
// 換頁後收合本機導覽，不改認證或路由守衛。
watch(
  () => router.currentRoute.value.fullPath,
  () => {
    navigationOpen.value = false
    if (adminMenu.value?.matches(':popover-open')) adminMenu.value.hidePopover()
  },
)
// 本機先匿名，遠端失敗由notice與重試入口回報。
async function logout(): Promise<void> {
  await auth.logout()
  await router.replace({ name: 'login' })
}
// 窄螢幕明確開關導覽，不能靠橫向溢出顯示被擠掉的入口。
function toggleNavigation(): void {
  navigationOpen.value = !navigationOpen.value
}
</script>

<template>
  <header class="app-header">
    <div class="header-inner">
      <div class="brand">
        <img class="brand-mark" :src="brandMarkUrl" alt="" width="40" height="40" />
        <div>
          <strong>{{ t('brand') }}</strong>
        </div>
      </div>
      <button
        v-if="auth.phase === 'authenticated'"
        type="button"
        class="navigation-toggle"
        data-testid="navigation-toggle"
        :aria-expanded="navigationOpen"
        aria-controls="app-navigation"
        @click="toggleNavigation"
      >
        {{ t('navigation') }}
      </button>
      <nav
        v-if="auth.phase === 'authenticated'"
        id="app-navigation"
        class="app-nav"
        :class="{ 'is-open': navigationOpen }"
        :aria-label="t('navigation')"
      >
        <template v-if="!auth.user?.password_change_required">
          <RouterLink v-if="!auth.user?.mfa_enrollment_required" :to="{ name: 'overview' }">{{
            t('overview')
          }}</RouterLink>
          <RouterLink :to="{ name: 'security' }">{{ t('security') }}</RouterLink>
          <RouterLink v-if="!auth.user?.mfa_enrollment_required" :to="{ name: 'targets' }">{{
            t('targets')
          }}</RouterLink>
          <!-- 系統管理以原生 popover 收納：Escape 關閉並回焦觸發鈕，點外部關閉，換頁時收起。 -->
          <template v-if="isAdmin">
            <button
              type="button"
              class="admin-menu-trigger"
              :class="{ 'is-current': adminCurrent }"
              popovertarget="admin-menu"
              aria-controls="admin-menu"
              data-testid="admin-menu-trigger"
            >
              {{ t('adminMenu') }}
            </button>
            <div
              id="admin-menu"
              ref="adminMenu"
              class="admin-menu"
              popover="auto"
              :aria-label="t('adminMenu')"
              @toggle="placePopover"
            >
              <RouterLink :to="{ name: 'servers' }">{{ t('servers') }}</RouterLink>
              <RouterLink :to="{ name: 'users' }">{{ t('usersUI.nav') }}</RouterLink>
              <RouterLink :to="{ name: 'audit' }">{{ t('auditUI.nav') }}</RouterLink>
              <RouterLink :to="{ name: 'connections' }">{{ t('connectionsUI.nav') }}</RouterLink>
            </div>
          </template>
          <RouterLink v-if="!auth.user?.mfa_enrollment_required" :to="{ name: 'preferences' }">{{
            t('preferences')
          }}</RouterLink>
        </template>
      </nav>
      <div class="header-actions">
        <!-- 原生 auto popover：Esc／點外部關閉並由 top layer 呈現；敏感 modal 開啟時瀏覽器會先關閉它。 -->
        <div
          v-if="
            auth.phase !== 'authenticated' ||
            auth.user?.mfa_enrollment_required ||
            auth.user?.password_change_required
          "
          class="appearance-menu"
          data-testid="appearance-menu"
        >
          <button
            type="button"
            class="appearance-trigger"
            popovertarget="appearance-panel"
            aria-controls="appearance-panel"
          >
            {{ t('appearance') }}
          </button>
          <div id="appearance-panel" class="appearance-panel" popover="auto">
            <DisplayPreferences />
          </div>
        </div>
        <button
          v-if="auth.phase === 'authenticated' || auth.logoutPending"
          type="button"
          class="text-button"
          data-testid="logout"
          @click="logout"
        >
          {{ t('logout') }}
        </button>
      </div>
    </div>
  </header>
</template>
