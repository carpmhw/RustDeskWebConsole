using System.Security.Claims;
using RdWeb.Api.Infrastructure;
using RdWeb.Api.Targets;

namespace RdWeb.Api.Endpoints;

public static class WorkspaceEndpoints
{
    // 本人工作區沿用完整登入、Origin／JSON 檢查與限流；路由不接受使用者識別，所有者由登入身分決定。
    public static void Map(WebApplication app)
    {
        var group = app.MapGroup("/api/v1/me/workspace").AddEndpointFilter<AuthApiFilter>().RequireAuthorization().RequireRateLimiting("auth-work");
        group.MapGet("/", GetAsync);
        group.MapPut("/favorites/{id:guid}", AddFavoriteAsync); group.MapDelete("/favorites/{id:guid}", RemoveFavoriteAsync);
        group.MapPost("/recent/{id:guid}", TouchRecentAsync); group.MapDelete("/recent", ClearRecentAsync);
    }
    // 收藏分頁與最近摘要；頁碼只影響收藏。
    private static async Task<IResult> GetAsync(ClaimsPrincipal principal, WorkspaceService service, CancellationToken ct, int favorites_page = 1) => Results.Ok(await service.GetAsync(principal, favorites_page, ct));
    // 冪等設定收藏。
    private static async Task<IResult> AddFavoriteAsync(Guid id, ClaimsPrincipal principal, WorkspaceService service, CancellationToken ct) { await service.AddFavoriteAsync(principal, id, ct); return Results.NoContent(); }
    // 冪等取消收藏。
    private static async Task<IResult> RemoveFavoriteAsync(Guid id, ClaimsPrincipal principal, WorkspaceService service, CancellationToken ct) { await service.RemoveFavoriteAsync(principal, id, ct); return Results.NoContent(); }
    // 首次呈現後更新最近連線。
    private static async Task<IResult> TouchRecentAsync(Guid id, ClaimsPrincipal principal, WorkspaceService service, CancellationToken ct) { await service.TouchRecentAsync(principal, id, ct); return Results.NoContent(); }
    // 清除本人最近連線。
    private static async Task<IResult> ClearRecentAsync(ClaimsPrincipal principal, WorkspaceService service, CancellationToken ct) { await service.ClearRecentAsync(principal, ct); return Results.NoContent(); }
}
