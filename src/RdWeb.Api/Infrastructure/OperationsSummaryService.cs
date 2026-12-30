using System.Security.Claims;
using System.Text.Json.Serialization;
using Microsoft.EntityFrameworkCore;
using RdWeb.Api.Data;
using RdWeb.Api.RustDesk;
using RdWeb.Api.Security;

namespace RdWeb.Api.Infrastructure;

public sealed class OperationsSummaryService(AppDbContext database, SessionValidator sessions, ActiveConnectionRegistry connections, TimeProvider clock)
{
    private const int Days = 7;
    private const int EventLimit = 5;
    private const int ServerLimit = 10;

    // 僅完整登入的管理員可讀。所有時間範圍以同一個 as_of 計算；任何查詢失敗即整份失敗，不以零代替未知。
    // 計數、事件與歷史測試分別取自資料庫與記憶體登錄，不是同一交易，只作查詢當時的參考。
    public async Task<object> GetAsync(ClaimsPrincipal principal, CancellationToken ct)
    {
        _ = await sessions.RequireAsync(principal, admin: true, cancellationToken: ct);
        var now = clock.GetUtcNow().UtcDateTime;
        var buckets = await BucketsAsync(now, ct);
        return new
        {
            as_of = now,
            user_count = await database.Users.CountAsync(ct),
            target_count = await database.Targets.CountAsync(ct),
            // 與「作用中連線」管理頁同一判準。
            active_count = connections.Snapshot().Count(lease => lease.IsActive),
            login_failures_24h = buckets[^1].LoginFailures,
            buckets,
            events = await EventsAsync(now, ct),
            server_tests = await ServerTestsAsync(ct)
        };
    }

    // 七個連續 24 小時區間，左閉右開；滾動區間避免「今日」因時區不同而有歧義。
    // 只計連線開始與登入失敗：登出也記為登入成功，故不提供登入成功數；雙重驗證失敗屬另一種動作，不併入。
    private async Task<List<Bucket>> BucketsAsync(DateTime now, CancellationToken ct)
    {
        var edges = Enumerable.Range(0, Days + 1).Select(index => now.AddDays(index - Days)).ToArray();
        var (first, last, e1, e2, e3, e4, e5, e6) = (edges[0], edges[Days], edges[1], edges[2], edges[3], edges[4], edges[5], edges[6]);
        // 由資料庫分組計數，只取回最多 14 列；action＋時間條件可使用既有索引。
        var counts = await database.AuditLogs.AsNoTracking()
            .Where(audit => (audit.Action == nameof(AuditAction.ConnectionStarted) || audit.Action == nameof(AuditAction.Login))
                && audit.Timestamp >= first && audit.Timestamp < last
                && (audit.Action == nameof(AuditAction.ConnectionStarted) || audit.Result == nameof(AuditResult.Failure)))
            .GroupBy(audit => new
            {
                audit.Action,
                Index = audit.Timestamp < e1 ? 0 : audit.Timestamp < e2 ? 1 : audit.Timestamp < e3 ? 2 : audit.Timestamp < e4 ? 3 : audit.Timestamp < e5 ? 4 : audit.Timestamp < e6 ? 5 : 6
            })
            .Select(group => new { group.Key.Action, group.Key.Index, Count = group.Count() })
            .ToDictionaryAsync(group => (group.Action, group.Index), group => group.Count, ct);
        return [.. Enumerable.Range(0, Days).Select(index => new Bucket(edges[index], edges[index + 1],
            counts.GetValueOrDefault((nameof(AuditAction.ConnectionStarted), index)), counts.GetValueOrDefault((nameof(AuditAction.Login), index))))];
    }

    // 最近七天的登入失敗、設定變更、登出裝置與強制中斷；只回時間、動作與結果，身分與來源須到稽核頁查看。
    private async Task<object> EventsAsync(DateTime now, CancellationToken ct)
    {
        var since = now.AddDays(-Days);
        string[] actions = [nameof(AuditAction.Login), nameof(AuditAction.SettingsChanged), nameof(AuditAction.SessionRevoked), nameof(AuditAction.ConnectionTerminated)];
        return await database.AuditLogs.AsNoTracking()
            .Where(audit => actions.Contains(audit.Action) && audit.Timestamp >= since && audit.Timestamp < now
                && (audit.Action != nameof(AuditAction.Login) || audit.Result == nameof(AuditResult.Failure)))
            .OrderByDescending(audit => audit.Timestamp).ThenByDescending(audit => audit.Id).Take(EventLimit)
            .Select(audit => new { time = audit.Timestamp, action = audit.Action, result = audit.Result }).ToListAsync(ct);
    }

    // 現存伺服器各自最近一次手動 TCP 測試，是過去的結果而非目前狀態；沒有紀錄為 null，不推測。
    private async Task<object> ServerTestsAsync(CancellationToken ct) => new
    {
        total = await database.RustDeskServers.CountAsync(ct),
        items = (await database.RustDeskServers.AsNoTracking().OrderBy(server => server.Name).ThenBy(server => server.Id).Take(ServerLimit)
            .Select(server => new
            {
                server.Id,
                server.Name,
                Last = database.AuditLogs
                    .Where(audit => audit.Action == nameof(AuditAction.ServerTested) && audit.ObjectType == "server" && audit.ObjectId == server.Id)
                    .OrderByDescending(audit => audit.Timestamp).ThenByDescending(audit => audit.Id)
                    .Select(audit => new { audit.Timestamp, audit.Result }).FirstOrDefault()
            }).ToListAsync(ct))
            .Select(server => new { id = server.Id, name = server.Name, tested_at = server.Last?.Timestamp, result = server.Last?.Result })
    };

    // 單一區間的對外欄位。
    private sealed record Bucket(
        [property: JsonPropertyName("from")] DateTime From,
        [property: JsonPropertyName("to")] DateTime To,
        [property: JsonPropertyName("connections_started")] int ConnectionsStarted,
        [property: JsonPropertyName("login_failures")] int LoginFailures);
}
