using System.Security.Claims;
using RdWeb.Api.Infrastructure;

namespace RdWeb.Api.Endpoints;

public static class OperationsSummaryEndpoints
{
    // 管理員維運摘要；只讀，與其他管理群組共用 Bearer 驗證與限流。
    public static void Map(WebApplication app)
    {
        var group = app.MapGroup("/api/v1/admin/operations").AddEndpointFilter<AuthApiFilter>().RequireRateLimiting("auth-work").RequireAuthorization();
        group.MapGet("/summary", GetAsync);
    }
    // 讀取摘要；取消交由請求中止傳遞。
    private static async Task<IResult> GetAsync(ClaimsPrincipal principal, OperationsSummaryService operations, CancellationToken ct)
        => Results.Ok(await operations.GetAsync(principal, ct));
}
