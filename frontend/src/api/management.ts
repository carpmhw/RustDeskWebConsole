export interface ServerRow {
  id: string
  name: string
  id_server: string
  relay_server: string
  public_key: string
  transport: 'tcp' | 'ws'
  enabled: boolean
  allow_private_network: boolean
  notes: string | null
  version: number
  created_at: string
  updated_at: string
}

export interface ServerProbe {
  check: 'tcp_socket'
  protocol_verified: boolean
  public_key_valid: boolean
  id_server: { status: string; latency_ms: number }
  relay_server: { status: string; latency_ms: number }
}

export interface AvailableServer {
  id: string
  name: string
}
export interface TargetRights {
  can_connect: boolean
  can_view_password: boolean
  can_edit: boolean
}
export interface TargetRow {
  id: string
  server_id: string
  name: string
  rustdesk_id: string
  group_name: string | null
  tags: string[]
  notes: string | null
  created_by: string
  has_password: boolean
  permissions: TargetRights
  // 僅反映目前登入者本人的收藏。
  is_favorite: boolean
  version: number
  created_at: string
  updated_at: string
}
// 管理員摘要：as_of 是查詢當時的快照；結果只代表橋接如何結束，不代表目標在線或登入成功。
export interface TargetActivitySummary {
  as_of: string
  active_count: number
  last_end_at: string | null
  last_end_result: 'Success' | 'Failure' | null
}
// 活動欄位只在清單回應提供；activity 僅管理員收到，其他角色整個欄位不存在。
export interface TargetListRow extends TargetRow {
  my_recent_at: string | null
  activity?: TargetActivitySummary
}
export interface TargetPage {
  count: number
  page: number
  page_size: number
  items: TargetListRow[]
}
// 管理員維運摘要：時間皆為 UTC；server_tests 是過去的手動測試，不代表目前狀態。
export interface OperationsSummary {
  as_of: string
  user_count: number
  target_count: number
  active_count: number
  login_failures_24h: number
  buckets: Array<{
    from: string
    to: string
    connections_started: number
    login_failures: number
  }>
  events: Array<{ time: string; action: string; result: 'Success' | 'Failure' }>
  server_tests: {
    total: number
    items: Array<{
      id: string
      name: string
      tested_at: string | null
      result: 'Success' | 'Failure' | null
    }>
  }
}
// 本人工作區摘要：只含可見目標的顯示欄位與目前連線能力，不含名稱快照以外的資料。
export interface WorkspaceTarget {
  id: string
  name: string
  rustdesk_id: string
  group_name: string | null
  can_connect: boolean
  connected_at: string | null
}
export interface Workspace {
  visible_count: number
  favorite_count: number
  favorites: { page: number; page_size: number; items: WorkspaceTarget[] }
  recent: WorkspaceTarget[]
}
export interface TargetGroups {
  items: string[]
  truncated: boolean
}
export interface TargetGrant {
  user_id: string | null
  role: 'operator' | 'viewer' | null
  can_connect: boolean
  can_view_password: boolean
  can_edit: boolean
}
export interface TargetPermissions {
  version: number
  grants: TargetGrant[]
}
export interface AvailableUser {
  id: string
  username: string
  role: 'admin' | 'operator' | 'viewer'
  is_active: boolean
}

export interface UserRow {
  id: string
  username: string
  email: string | null
  role: 'admin' | 'operator' | 'viewer'
  is_active: boolean
  totp_enabled: boolean
  password_change_required: boolean
}

// 稽核查詢的一筆紀錄；名稱由後端解析，已刪除對象保留識別碼。
export interface AuditRow {
  id: string
  time: string
  user_id: string | null
  user_name: string | null
  user_deleted: boolean
  action: string
  result: 'Success' | 'Failure'
  object_type: string | null
  object_id: string | null
  object_name: string | null
  object_deleted: boolean
  source_ip: string | null
  user_agent: string | null
  reason: string | null
  duration_ms: number | null
  bytes_sent: number | null
  bytes_received: number | null
}
export interface AuditPage {
  items: AuditRow[]
  page: number
  page_size: number
  total: number
}

// 作用中連線的一列；名稱由後端解析，流量為目前累計位元組。
export interface ActiveConnection {
  id: string
  user_id: string
  user_name: string | null
  target_id: string
  target_name: string | null
  started_at: string
  source_ip: string | null
  bytes_sent: number
  bytes_received: number
}

// 一個登入 session（一次登入）；裝置名稱由後端辨識，時間為 UTC ISO 字串。
export interface SessionRow {
  id: string
  browser: string | null
  os: string | null
  ip: string | null
  signed_in_at: string
  last_used_at: string
  current: boolean
}
