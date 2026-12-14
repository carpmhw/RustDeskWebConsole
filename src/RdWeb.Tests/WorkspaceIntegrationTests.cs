using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using RdWeb.Api.Data;
using RdWeb.Api.Data.Entities;

namespace RdWeb.Tests;

public sealed class WorkspaceIntegrationTests
{
    // 收藏只屬於登入者：重複設定不產生重複列，其他帳號讀不到也不能收藏不可見目標，目標列表附本人收藏旗標。
    [Fact]
    public async Task FavoritesAreIdempotentAndIsolatedPerAccount()
    {
        await using var factory = new TestApplicationFactory(); var server = await TargetIntegrationTests.SeedServerAsync(factory);
        using var owner = await TargetIntegrationTests.LoginAsync(factory, "owner", "operator"); using var other = await TargetIntegrationTests.LoginAsync(factory, "other", "operator");
        using var admin = await TargetIntegrationTests.LoginAsync(factory, "admin", "admin");
        var first = await CreateAsync(owner, server, "first"); var second = await CreateAsync(owner, server, "second");
        for (var attempt = 0; attempt < 2; attempt++)
        { using var put = await owner.PutAsJsonAsync($"/api/v1/me/workspace/favorites/{first}", new { }); Assert.Equal(HttpStatusCode.NoContent, put.StatusCode); }
        var mine = await WorkspaceAsync(owner);
        Assert.Equal((2, 1), (mine.GetProperty("visible_count").GetInt32(), mine.GetProperty("favorite_count").GetInt32()));
        Assert.Equal([first], mine.GetProperty("favorites").GetProperty("items").EnumerateArray().Select(item => item.GetProperty("id").GetGuid()));
        using var hidden = await other.PutAsJsonAsync($"/api/v1/me/workspace/favorites/{first}", new { }); Assert.Equal(HttpStatusCode.NotFound, hidden.StatusCode);
        Assert.Equal(0, (await WorkspaceAsync(other)).GetProperty("favorite_count").GetInt32());
        Assert.Equal(0, (await WorkspaceAsync(admin)).GetProperty("favorite_count").GetInt32());
        Assert.Equal([(first, true), (second, false)], await FlagsAsync(owner));
        Assert.Equal([(first, false), (second, false)], await FlagsAsync(admin));
        for (var attempt = 0; attempt < 2; attempt++)
        { using var removed = await owner.DeleteAsync($"/api/v1/me/workspace/favorites/{first}"); Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode); }
        Assert.Equal(0, (await WorkspaceAsync(owner)).GetProperty("favorite_count").GetInt32());
        await using var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync();
        Assert.Equal(0, await database.FavoriteTargets.CountAsync());
    }

    // 撤權後重新讀取：失去連線權仍列出但無連線能力，失去可見權則從列表與計數排除，目標刪除即清除。
    [Fact]
    public async Task FavoritesReapplyCurrentPermissions()
    {
        await using var factory = new TestApplicationFactory(); var server = await TargetIntegrationTests.SeedServerAsync(factory);
        using var admin = await TargetIntegrationTests.LoginAsync(factory, "admin", "admin"); using var peer = await TargetIntegrationTests.LoginAsync(factory, "peer", "operator");
        var target = await CreateAsync(admin, server, "shared");
        Guid peerId;
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
            peerId = (await database.Users.SingleAsync(user => user.Username == "peer")).Id;
        await GrantAsync(admin, target, 1, new { user_id = peerId, can_connect = true, can_view_password = false, can_edit = false });
        using (var put = await peer.PutAsJsonAsync($"/api/v1/me/workspace/favorites/{target}", new { })) Assert.Equal(HttpStatusCode.NoContent, put.StatusCode);
        Assert.True(FirstFavorite(await WorkspaceAsync(peer)).GetProperty("can_connect").GetBoolean());
        await GrantAsync(admin, target, 2, new { user_id = peerId, can_connect = false, can_view_password = false, can_edit = false });
        var limited = await WorkspaceAsync(peer);
        Assert.Equal(1, limited.GetProperty("favorite_count").GetInt32()); Assert.False(FirstFavorite(limited).GetProperty("can_connect").GetBoolean());
        using (var revoked = await admin.PutAsJsonAsync($"/api/v1/targets/{target}/permissions", new { version = 3, grants = Array.Empty<object>() })) Assert.Equal(HttpStatusCode.OK, revoked.StatusCode);
        var gone = await WorkspaceAsync(peer);
        Assert.Equal((0, 0, 0), (gone.GetProperty("visible_count").GetInt32(), gone.GetProperty("favorite_count").GetInt32(), gone.GetProperty("favorites").GetProperty("items").GetArrayLength()));
        using (var deleted = await admin.DeleteAsync($"/api/v1/targets/{target}?version=4")) Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        await using var check = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync();
        Assert.Equal(0, await check.FavoriteTargets.CountAsync());
    }

    // 收藏每頁 20 筆並只計可見目標；未登入 401、未完成 MFA 綁定 403、頁碼超界 400。
    [Fact]
    public async Task FavoritesPageAndRequireFullSession()
    {
        await using var factory = new TestApplicationFactory(); var server = await TargetIntegrationTests.SeedServerAsync(factory);
        using var admin = await TargetIntegrationTests.LoginAsync(factory, "admin", "admin");
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
        {
            var adminId = (await database.Users.SingleAsync(user => user.Username == "admin")).Id;
            for (var index = 0; index < 25; index++)
            {
                var target = new Target { ServerId = server, Name = $"bulk-{index:D2}", RustDeskId = "bulk-" + index, CreatedBy = adminId };
                database.Targets.Add(target); database.FavoriteTargets.Add(new FavoriteTarget { UserId = adminId, TargetId = target.Id });
            }
            await database.SaveChangesAsync();
        }
        var first = await WorkspaceAsync(admin);
        Assert.Equal((25, 20, 20), (first.GetProperty("favorite_count").GetInt32(), first.GetProperty("favorites").GetProperty("page_size").GetInt32(), first.GetProperty("favorites").GetProperty("items").GetArrayLength()));
        Assert.Equal("bulk-00", FirstFavorite(first).GetProperty("name").GetString());
        var second = await WorkspaceAsync(admin, "?favorites_page=2"); Assert.Equal(5, second.GetProperty("favorites").GetProperty("items").GetArrayLength());
        using (var invalid = await admin.GetAsync("/api/v1/me/workspace?favorites_page=0")) Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        using var anonymous = factory.CreateClient(); anonymous.DefaultRequestHeaders.Add("Origin", "http://localhost");
        using (var denied = await anonymous.GetAsync("/api/v1/me/workspace")) Assert.Equal(HttpStatusCode.Unauthorized, denied.StatusCode);
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
        { database.SystemSettings.Add(new SystemSetting { Key = "require_mfa", Value = "\"all\"" }); await database.SaveChangesAsync(); }
        using (var partial = await admin.GetAsync("/api/v1/me/workspace")) Assert.Equal(HttpStatusCode.Forbidden, partial.StatusCode);
        using (var partialPut = await admin.PutAsJsonAsync($"/api/v1/me/workspace/favorites/{Guid.NewGuid()}", new { })) Assert.Equal(HttpStatusCode.Forbidden, partialPut.StatusCode);
    }

    // 最近連線以伺服器 UTC 記錄、同目標去重並保留最新 20 個；無連線權拒絕；清除只影響本人最近紀錄。
    [Fact]
    public async Task RecentConnectionsAreBoundedAndClearable()
    {
        await using var factory = new TestApplicationFactory(); var server = await TargetIntegrationTests.SeedServerAsync(factory);
        using var admin = await TargetIntegrationTests.LoginAsync(factory, "admin", "admin"); using var viewer = await TargetIntegrationTests.LoginAsync(factory, "viewer", "viewer");
        using var other = await TargetIntegrationTests.LoginAsync(factory, "other", "admin");
        var ids = new List<Guid>();
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
        {
            var adminId = (await database.Users.SingleAsync(user => user.Username == "admin")).Id;
            for (var index = 0; index < 21; index++)
            { var target = new Target { ServerId = server, Name = $"recent-{index:D2}", RustDeskId = "recent-" + index, CreatedBy = adminId }; database.Targets.Add(target); ids.Add(target.Id); }
            database.TargetPermissions.Add(new TargetPermission { TargetId = ids[0], Role = "viewer" });
            await database.SaveChangesAsync();
        }
        var before = DateTime.UtcNow;
        foreach (var id in ids) { using var posted = await admin.PostAsJsonAsync($"/api/v1/me/workspace/recent/{id}", new { }); Assert.Equal(HttpStatusCode.NoContent, posted.StatusCode); }
        var recent = (await WorkspaceAsync(admin)).GetProperty("recent").EnumerateArray().ToList();
        Assert.Equal(20, recent.Count); Assert.Equal(ids[20], recent[0].GetProperty("id").GetGuid());
        Assert.DoesNotContain(recent, item => item.GetProperty("id").GetGuid() == ids[0]);
        var stamp = recent[0].GetProperty("connected_at").GetString()!; Assert.EndsWith("Z", stamp); Assert.True(DateTime.Parse(stamp).ToUniversalTime() >= before.AddSeconds(-1));
        using (var again = await admin.PostAsJsonAsync($"/api/v1/me/workspace/recent/{ids[5]}", new { })) Assert.Equal(HttpStatusCode.NoContent, again.StatusCode);
        recent = (await WorkspaceAsync(admin)).GetProperty("recent").EnumerateArray().ToList();
        Assert.Equal(20, recent.Count); Assert.Equal(ids[5], recent[0].GetProperty("id").GetGuid());
        Assert.Single(recent, item => item.GetProperty("id").GetGuid() == ids[5]);
        using (var viewOnly = await viewer.PostAsJsonAsync($"/api/v1/me/workspace/recent/{ids[0]}", new { })) Assert.Equal(HttpStatusCode.Forbidden, viewOnly.StatusCode);
        using (var invisible = await viewer.PostAsJsonAsync($"/api/v1/me/workspace/recent/{ids[1]}", new { })) Assert.Equal(HttpStatusCode.NotFound, invisible.StatusCode);
        using (var favorite = await admin.PutAsJsonAsync($"/api/v1/me/workspace/favorites/{ids[3]}", new { })) Assert.Equal(HttpStatusCode.NoContent, favorite.StatusCode);
        using (var otherRecent = await other.PostAsJsonAsync($"/api/v1/me/workspace/recent/{ids[3]}", new { })) Assert.Equal(HttpStatusCode.NoContent, otherRecent.StatusCode);
        int audits;
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync()) audits = await database.AuditLogs.CountAsync();
        using (var cleared = await admin.DeleteAsync("/api/v1/me/workspace/recent")) Assert.Equal(HttpStatusCode.NoContent, cleared.StatusCode);
        var after = await WorkspaceAsync(admin);
        Assert.Equal(0, after.GetProperty("recent").GetArrayLength()); Assert.Equal(1, after.GetProperty("favorite_count").GetInt32());
        Assert.Equal(1, (await WorkspaceAsync(other)).GetProperty("recent").GetArrayLength());
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync()) Assert.Equal(audits, await database.AuditLogs.CountAsync());
    }

    // 透過正式 API 建立目標並回傳識別碼。
    private static async Task<Guid> CreateAsync(HttpClient client, Guid server, string name)
    {
        using var created = await client.PostAsJsonAsync("/api/v1/targets", new { server_id = server, name, rustdesk_id = name + "-id" });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        return (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
    }
    // 讀取本人工作區摘要並確認成功。
    private static async Task<JsonElement> WorkspaceAsync(HttpClient client, string query = "")
    {
        using var response = await client.GetAsync("/api/v1/me/workspace" + query);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }
    // 目標列表依名稱排序回傳 (識別碼, 本人收藏旗標)。
    private static async Task<(Guid, bool)[]> FlagsAsync(HttpClient client)
    {
        using var response = await client.GetAsync("/api/v1/targets");
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        return body.GetProperty("items").EnumerateArray().Select(item => (item.GetProperty("id").GetGuid(), item.GetProperty("is_favorite").GetBoolean())).ToArray();
    }
    // 以管理員設定單一使用者授權。
    private static async Task GrantAsync(HttpClient admin, Guid target, int version, object grant)
    {
        using var response = await admin.PutAsJsonAsync($"/api/v1/targets/{target}/permissions", new { version, grants = new[] { grant } });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }
    // 收藏第一頁的第一筆。
    private static JsonElement FirstFavorite(JsonElement workspace) => workspace.GetProperty("favorites").GetProperty("items")[0];
}
