<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { usePreferencesStore } from '../stores/preferences'
import { formatTimestamp } from '../utils/dateTime'
import type { TargetListRow } from '../api/management'
defineProps<{ row: TargetListRow }>()
const { t } = useI18n()
const preferences = usePreferencesStore()
// 沒有紀錄時明說「無紀錄」，不以破折號或零代替，避免被讀成從未連線或離線。
function when(value: string | null): string {
  return value
    ? formatTimestamp(value, preferences.timeZone, preferences.locale)
    : t('targetUI.noRecord')
}
</script>
<template>
  <div>
    <dt>{{ t('targetUI.myRecent') }}</dt>
    <dd>{{ when(row.my_recent_at) }}</dd>
  </div>
  <template v-if="row.activity">
    <div>
      <dt>{{ t('targetUI.activeCount') }}</dt>
      <dd>{{ t('targetUI.activeCountValue', { count: row.activity.active_count }) }}</dd>
    </div>
    <div>
      <dt>{{ t('targetUI.lastEnd') }}</dt>
      <dd>
        {{ when(row.activity.last_end_at)
        }}<template v-if="row.activity.last_end_result">
          ·
          {{
            t(
              row.activity.last_end_result === 'Success'
                ? 'targetUI.endedNormally'
                : 'targetUI.endedOtherwise',
            )
          }}</template
        >
      </dd>
    </div>
  </template>
</template>
