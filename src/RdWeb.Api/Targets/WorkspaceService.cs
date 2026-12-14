using System.Security.Claims;
using Microsoft.EntityFrameworkCore;
using RdWeb.Api.Data;
using RdWeb.Api.Data.Entities;
using RdWeb.Api.Security;

namespace RdWeb.Api.Targets;

public sealed class WorkspaceService(AppDbContext database, SessionValidator sessions, TargetPolicy policy)
{
    private const int PageSize = 20;
    private const int RecentLimit = 20;

    // 所有者一律取自登入身分；先套用目前可見性再計數與分頁，不可見或已刪除的個人紀錄不出現也不計入。
    public async Task<object> GetAsync(ClaimsPrincipal principal, int favoritesPage, CancellationToken ct)
    {
        var actor = await sessions.RequireAsync(principal, cancellationToken: ct);
        if (favoritesPage is < 1 or > 10000) throw new AuthException("invalid_request", 400);
        var visible = policy.VisibleTargets(actor);
        var favorites = visible.Where(target => database.FavoriteTargets.Any(favorite => favorite.UserId == actor.Id && favorite.TargetId == target.Id));
        var favoriteCount = await favorites.CountAsync(ct);
        var page = await favorites.AsNoTracking().OrderBy(target => target.Name).ThenBy(target => target.Id)
            .Skip((favoritesPage - 1) * PageSize).Take(PageSize).ToListAsync(ct);
        var recentRows = await database.RecentTargets.AsNoTracking().Where(recent => recent.UserId == actor.Id)
            .Join(visible, recent => recent.TargetId, target => target.Id, (recent, target) => new { recent.ConnectedAt, Target = target })
            .OrderByDescending(item => item.ConnectedAt).ThenBy(item => item.Target.Id).Take(RecentLimit).ToListAsync(ct);
        var favoriteItems = new List<object>(); foreach (var target in page) favoriteItems.Add(await SummaryAsync(actor, target, null, ct));
        var recentItems = new List<object>(); foreach (var item in recentRows) recentItems.Add(await SummaryAsync(actor, item.Target, item.ConnectedAt, ct));
        return new
        {
            visible_count = await visible.CountAsync(ct),
            favorite_count = favoriteCount,
            favorites = new { page = favoritesPage, page_size = PageSize, items = favoriteItems },
            recent = recentItems
        };
    }
    // 只能收藏目前可見的目標；不可見與不存在同為 404，重複收藏維持單一列。
    public async Task AddFavoriteAsync(ClaimsPrincipal principal, Guid id, CancellationToken ct)
    {
        var actor = await sessions.RequireAsync(principal, cancellationToken: ct);
        var target = await policy.FindVisibleAsync(actor, id, ct);
        // 以唯一索引衝突直接略過，重複或同時收藏都收斂為同一列，不需先查再寫。
        var now = DateTime.UtcNow;
        await database.Database.ExecuteSqlInterpolatedAsync(
            $"INSERT INTO favorite_targets (id, user_id, target_id, created_at, updated_at, version) VALUES ({Guid.NewGuid()}, {actor.Id}, {target.Id}, {now}, {now}, {1}) ON CONFLICT (user_id, target_id) DO NOTHING", ct);
    }
    // 取消收藏只刪本人資料，不檢查目前可見性，也不透露目標是否存在。
    public async Task RemoveFavoriteAsync(ClaimsPrincipal principal, Guid id, CancellationToken ct)
    {
        var actor = await sessions.RequireAsync(principal, cancellationToken: ct);
        await database.FavoriteTargets.Where(favorite => favorite.UserId == actor.Id && favorite.TargetId == id).ExecuteDeleteAsync(ct);
    }
    // 首次畫面呈現後的個人排序回報：須仍可見且有連線權；時間取伺服器 UTC，短交易內裁成最新 20 筆。
    // 這只是個人便利資料，不作為稽核或成功連線的證據。
    public async Task TouchRecentAsync(ClaimsPrincipal principal, Guid id, CancellationToken ct)
    {
        var actor = await sessions.RequireAsync(principal, cancellationToken: ct);
        var target = await policy.FindVisibleAsync(actor, id, ct);
        if (!(await policy.RightsAsync(actor, target, ct)).CanConnect) throw new AuthException("forbidden", 403);
        await using var transaction = await database.Database.BeginTransactionAsync(ct);
        var row = await database.RecentTargets.SingleOrDefaultAsync(recent => recent.UserId == actor.Id && recent.TargetId == target.Id, ct);
        if (row == null) database.RecentTargets.Add(new RecentTarget { UserId = actor.Id, TargetId = target.Id, ConnectedAt = DateTime.UtcNow });
        else row.ConnectedAt = DateTime.UtcNow;
        await database.SaveChangesAsync(ct);
        var stale = await database.RecentTargets.Where(recent => recent.UserId == actor.Id)
            .OrderByDescending(recent => recent.ConnectedAt).ThenBy(recent => recent.TargetId).Skip(RecentLimit).Select(recent => recent.Id).ToListAsync(ct);
        if (stale.Count > 0) await database.RecentTargets.Where(recent => stale.Contains(recent.Id)).ExecuteDeleteAsync(ct);
        await transaction.CommitAsync(ct);
    }
    // 清除只刪本人最近紀錄，收藏、稽核與其他帳號不受影響，之後的連線仍會再記錄。
    public async Task ClearRecentAsync(ClaimsPrincipal principal, CancellationToken ct)
    {
        var actor = await sessions.RequireAsync(principal, cancellationToken: ct);
        await database.RecentTargets.Where(recent => recent.UserId == actor.Id).ExecuteDeleteAsync(ct);
    }
    // 摘要只含顯示與連線入口所需欄位；連線能力依目前權限即時計算。
    private async Task<object> SummaryAsync(User actor, Target target, DateTime? connectedAt, CancellationToken ct)
    {
        var rights = await policy.RightsAsync(actor, target, ct);
        return new { id = target.Id, name = target.Name, rustdesk_id = target.RustDeskId, group_name = target.GroupName, can_connect = rights.CanConnect, connected_at = connectedAt };
    }
}
