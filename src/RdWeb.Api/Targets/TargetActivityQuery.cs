using Microsoft.EntityFrameworkCore;
using RdWeb.Api.Data;
using RdWeb.Api.Data.Entities;
using RdWeb.Api.Infrastructure;
using RdWeb.Api.RustDesk;

namespace RdWeb.Api.Targets;

// 當頁目標的活動摘要；呼叫端必須先完成登入驗證與可見性篩選，本類別只依傳入的識別碼批次讀取，不自行擴大範圍。
public sealed class TargetActivityQuery(AppDbContext database, ActiveConnectionRegistry connections, TimeProvider clock)
{
    // 本人最近一次呈現畫面的時間；只保存最近 20 個目標且可自行清除，查無紀錄不代表從未連線。
    public Task<Dictionary<Guid, DateTime>> MyRecentAsync(User actor, IReadOnlyCollection<Guid> targets, CancellationToken ct)
        => database.RecentTargets.AsNoTracking().Where(recent => recent.UserId == actor.Id && targets.Contains(recent.TargetId))
            .ToDictionaryAsync(recent => recent.TargetId, recent => recent.ConnectedAt, ct);

    // 管理摘要：作用中連線取自記憶體登錄，最近結束取自保存期內的稽核；兩者不是同一交易，as_of 標示查詢當時。
    // 只有管理員可呼叫的資料，不含使用者身分、來源位址或結束原因；結果只代表橋接如何結束，不代表目標在線或登入成功。
    public async Task<Dictionary<Guid, object>> AdministratorAsync(IReadOnlyCollection<Guid> targets, CancellationToken ct)
    {
        var now = clock.GetUtcNow().UtcDateTime;
        // 每日清除前仍可能留有逾期紀錄，查詢自行套用保存期，也藉此限制掃描範圍。
        var cutoff = now.AddDays(-await AuditRetention.ReadAsync(database, ct));
        var ended = await database.AuditLogs.AsNoTracking()
            .Where(audit => audit.Action == nameof(AuditAction.ConnectionEnded) && audit.Timestamp >= cutoff
                && audit.ObjectType == "target" && audit.ObjectId != null && targets.Contains(audit.ObjectId.Value))
            .GroupBy(audit => audit.ObjectId!.Value)
            .Select(group => group.OrderByDescending(audit => audit.Timestamp).ThenByDescending(audit => audit.Id)
                .Select(audit => new { TargetId = audit.ObjectId!.Value, audit.Timestamp, audit.Result }).First())
            .ToDictionaryAsync(audit => audit.TargetId, ct);
        var active = connections.Snapshot().Where(lease => lease.IsActive).CountBy(lease => lease.Grant.TargetId).ToDictionary();
        return targets.ToDictionary(id => id, id =>
        {
            var last = ended.GetValueOrDefault(id);
            return (object)new { as_of = now, active_count = active.GetValueOrDefault(id), last_end_at = last?.Timestamp, last_end_result = last?.Result };
        });
    }
}
