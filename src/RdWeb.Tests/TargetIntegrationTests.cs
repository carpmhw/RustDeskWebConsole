using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using RdWeb.Api.Data;
using RdWeb.Api.Data.Entities;
using RdWeb.Api.Endpoints;
using RdWeb.Api.RustDesk;
using Xunit.Abstractions;

namespace RdWeb.Tests;

public sealed class TargetIntegrationTests(ITestOutputHelper output)
{
    // 建立者可CRUD，DTO僅has_password，替換／清除／刪除與Version均真實生效。
    [Fact]
    public async Task OwnerCrudNeverReturnsPasswordAndProtectsVersion()
    {
        await using var factory = new TestApplicationFactory(); var server = await SeedServerAsync(factory);
        using var client = await LoginAsync(factory, "owner", "operator");
        var payload = new { server_id = server, name = "fixture", rustdesk_id = "123456789", group_name = "work", tags = new[] { "one" }, notes = "public-note", password = "public-target-password-marker", version = 0 };
        using var created = await client.PostAsJsonAsync("/api/v1/targets", payload); Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        var text = await created.Content.ReadAsStringAsync(); Assert.DoesNotContain("public-target-password-marker", text);
        var body = await created.Content.ReadFromJsonAsync<JsonElement>(); var id = body.GetProperty("id").GetGuid();
        Assert.True(body.GetProperty("has_password").GetBoolean()); Assert.False(body.TryGetProperty("password_secret_id", out _));
        using var update = await client.PutAsJsonAsync($"/api/v1/targets/{id}", payload with { name = "updated", version = 1, password = "" }); Assert.Equal(HttpStatusCode.OK, update.StatusCode);
        Assert.False((await update.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("has_password").GetBoolean());
        using var stale = await client.PutAsJsonAsync($"/api/v1/targets/{id}", payload with { version = 1 }); Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        using var deleted = await client.DeleteAsync($"/api/v1/targets/{id}?version=2"); Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        await using var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync();
        Assert.Equal(0, await database.Targets.CountAsync()); Assert.Equal(0, await database.EncryptedSecrets.CountAsync());
    }
    // User／role grant聯集、撤銷即時與viewer ceiling都由後端執行。
    [Fact]
    public async Task ExplicitAclControlsVisibilityWithoutDelegatingAdministration()
    {
        await using var factory = new TestApplicationFactory(); var server = await SeedServerAsync(factory);
        using var owner = await LoginAsync(factory, "owner", "operator"); using var peer = await LoginAsync(factory, "peer", "operator");
        using var viewer = await LoginAsync(factory, "reader", "viewer"); using var admin = await LoginAsync(factory, "admin", "admin");
        using var created = await owner.PostAsJsonAsync("/api/v1/targets", new { server_id = server, name = "fixture", rustdesk_id = "123456789" });
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        using var hidden = await peer.GetAsync($"/api/v1/targets/{id}"); Assert.Equal(HttpStatusCode.NotFound, hidden.StatusCode);
        await using var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync();
        var peerId = (await database.Users.SingleAsync(user => user.Username == "peer")).Id; var viewerId = (await database.Users.SingleAsync(user => user.Username == "reader")).Id;
        using var granted = await admin.PutAsJsonAsync($"/api/v1/targets/{id}/permissions", new
        {
            version = 1,
            grants = new[] {
            new { user_id = peerId, can_connect = true, can_view_password = true, can_edit = false },
            new { user_id = viewerId, can_connect = false, can_view_password = false, can_edit = false } }
        }); Assert.Equal(HttpStatusCode.OK, granted.StatusCode);
        using var visible = await viewer.GetAsync($"/api/v1/targets/{id}"); Assert.Equal(HttpStatusCode.OK, visible.StatusCode);
        var permissions = (await visible.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("permissions"); Assert.False(permissions.GetProperty("can_view_password").GetBoolean());
        using var denied = await peer.PutAsJsonAsync($"/api/v1/targets/{id}", new { server_id = server, name = "unauthorized", rustdesk_id = "123456789", version = 2 }); Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
        using var cannotGrant = await owner.PutAsJsonAsync($"/api/v1/targets/{id}/permissions", new { version = 2, grants = Array.Empty<object>() }); Assert.Equal(HttpStatusCode.Forbidden, cannotGrant.StatusCode);
        using var byRole = await admin.PutAsJsonAsync($"/api/v1/targets/{id}/permissions", new { version = 2, grants = new[] { new { role = "operator", can_connect = true, can_edit = true, can_view_password = false } } }); Assert.Equal(HttpStatusCode.OK, byRole.StatusCode);
        using var roleVisible = await peer.GetAsync($"/api/v1/targets/{id}"); Assert.True((await roleVisible.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("permissions").GetProperty("can_edit").GetBoolean());
        using var revoked = await admin.PutAsJsonAsync($"/api/v1/targets/{id}/permissions", new { version = 3, grants = Array.Empty<object>() }); Assert.Equal(HttpStatusCode.OK, revoked.StatusCode);
        using var nowHidden = await peer.GetAsync($"/api/v1/targets/{id}"); Assert.Equal(HttpStatusCode.NotFound, nowHidden.StatusCode);
        using var available = await peer.GetAsync("/api/v1/servers/available"); var summary = await available.Content.ReadAsStringAsync(); Assert.DoesNotContain("server.example", summary); Assert.DoesNotContain("public_key", summary);
        using var internalDenied = await peer.GetAsync("/api/v1/servers"); Assert.Equal(HttpStatusCode.Forbidden, internalDenied.StatusCode);
    }
    // Target FK阻止刪除使用中的server，列表count也僅計可見資料。
    [Fact]
    public async Task ServerInUseAndVisiblePagingAreEnforced()
    {
        await using var factory = new TestApplicationFactory(); var server = await SeedServerAsync(factory);
        using var owner = await LoginAsync(factory, "owner", "operator"); using var admin = await LoginAsync(factory, "admin", "admin");
        using var created = await owner.PostAsJsonAsync("/api/v1/targets", new { server_id = server, name = "fixture", rustdesk_id = "123456789", group_name = "work" }); Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        using var inUse = await admin.DeleteAsync($"/api/v1/servers/{server}?version=1"); Assert.Equal(HttpStatusCode.Conflict, inUse.StatusCode);
        using var page = await owner.GetAsync("/api/v1/targets?q=fixture&group=work&page_size=1"); var result = await page.Content.ReadFromJsonAsync<JsonElement>(); Assert.Equal(1, result.GetProperty("count").GetInt32()); Assert.Equal(1, result.GetProperty("items").GetArrayLength());
        using var invalid = await owner.GetAsync("/api/v1/targets?page_size=101"); Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
    }
    // 群組建議不受目標分頁限制，去重排序後只含呼叫者可見目標的非空群組，片段搜尋不洩漏他人群組。
    [Fact]
    public async Task GroupSuggestionsCoverVisibleTargetsAcrossPages()
    {
        await using var factory = new TestApplicationFactory(); var server = await SeedServerAsync(factory);
        using var owner = await LoginAsync(factory, "owner", "operator"); using var other = await LoginAsync(factory, "other", "operator");
        foreach (var (name, id, group) in new[] { ("a-first", "id-1", "alpha"), ("b-second", "id-2", "alpha"), ("c-blank", "id-3", (string?)null), ("z-last", "id-4", "zeta-ops") })
        { using var created = await owner.PostAsJsonAsync("/api/v1/targets", new { server_id = server, name, rustdesk_id = id, group_name = group }); Assert.Equal(HttpStatusCode.Created, created.StatusCode); }
        using var hidden = await other.PostAsJsonAsync("/api/v1/targets", new { server_id = server, name = "hidden", rustdesk_id = "id-5", group_name = "secret-ops" }); Assert.Equal(HttpStatusCode.Created, hidden.StatusCode);
        using var firstPage = await owner.GetAsync("/api/v1/targets?page_size=1"); Assert.DoesNotContain("zeta-ops", await firstPage.Content.ReadAsStringAsync());
        using var all = await owner.GetAsync("/api/v1/targets/groups"); Assert.Equal(HttpStatusCode.OK, all.StatusCode);
        var body = await all.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(["alpha", "zeta-ops"], body.GetProperty("items").EnumerateArray().Select(item => item.GetString()));
        Assert.False(body.GetProperty("truncated").GetBoolean());
        using var fragment = await owner.GetAsync("/api/v1/targets/groups?q=ops");
        Assert.Equal(["zeta-ops"], (await fragment.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("items").EnumerateArray().Select(item => item.GetString()));
    }
    // 建議最多50項並標示截斷；超長輸入400、未登入401，皆不回傳任何群組。
    [Fact]
    public async Task GroupSuggestionsAreBoundedAndRequireSession()
    {
        await using var factory = new TestApplicationFactory(); var server = await SeedServerAsync(factory);
        using var admin = await LoginAsync(factory, "admin", "admin");
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
        {
            var creator = (await database.Users.SingleAsync(user => user.Username == "admin")).Id;
            for (var index = 0; index < 55; index++) database.Targets.Add(new Target { ServerId = server, Name = "bulk-" + index, RustDeskId = "bulk-" + index, GroupName = $"group-{index:D2}", CreatedBy = creator });
            await database.SaveChangesAsync();
        }
        using var bounded = await admin.GetAsync("/api/v1/targets/groups?q=group"); Assert.Equal(HttpStatusCode.OK, bounded.StatusCode);
        var body = await bounded.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(50, body.GetProperty("items").GetArrayLength()); Assert.True(body.GetProperty("truncated").GetBoolean());
        Assert.Equal("group-00", body.GetProperty("items")[0].GetString());
        using var tooLong = await admin.GetAsync("/api/v1/targets/groups?q=" + new string('x', 65)); Assert.Equal(HttpStatusCode.BadRequest, tooLong.StatusCode);
        using var anonymous = factory.CreateClient(); anonymous.DefaultRequestHeaders.Add("Origin", "http://localhost");
        using var denied = await anonymous.GetAsync("/api/v1/targets/groups"); Assert.Equal(HttpStatusCode.Unauthorized, denied.StatusCode);
    }
    // 只替換密碼也必須增加TargetVersion，避免舊DTO覆蓋較新的密碼。
    [Fact]
    public async Task PasswordOnlyUpdateAdvancesTargetVersion()
    {
        await using var factory = new TestApplicationFactory(); var server = await SeedServerAsync(factory); using var owner = await LoginAsync(factory, "owner", "operator");
        var payload = new { name = "fixture", server_id = server, rustdesk_id = "123456789", password = "first-public-marker", version = 0 };
        using var created = await owner.PostAsJsonAsync("/api/v1/targets", payload); var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        using var changed = await owner.PutAsJsonAsync($"/api/v1/targets/{id}", payload with { password = "second-public-marker", version = 1 }); Assert.Equal(HttpStatusCode.OK, changed.StatusCode);
        Assert.Equal(2, (await changed.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("version").GetInt32());
        using var stale = await owner.PutAsJsonAsync($"/api/v1/targets/{id}", payload with { version = 1 }); Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
    }
    // 本人最近時間只取自己的紀錄：他人用過不借用，清除與超過 20 筆後為 null；失去可見權或刪除的目標整列消失。
    [Fact]
    public async Task ListShowsOnlyOwnRecentConnection()
    {
        await using var factory = new TestApplicationFactory(); var server = await SeedServerAsync(factory);
        using var admin = await LoginAsync(factory, "admin", "admin"); using var peer = await LoginAsync(factory, "peer", "operator");
        var ids = new List<Guid>(); Guid peerId;
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
        {
            var adminId = (await database.Users.SingleAsync(user => user.Username == "admin")).Id; peerId = (await database.Users.SingleAsync(user => user.Username == "peer")).Id;
            for (var index = 0; index < 21; index++)
            {
                var target = new Target { ServerId = server, Name = $"recent-{index:D2}", RustDeskId = "recent-" + index, Notes = "note-" + index, CreatedBy = adminId };
                database.Targets.Add(target); ids.Add(target.Id);
                if (index < 2) database.TargetPermissions.Add(new TargetPermission { TargetId = target.Id, UserId = peerId, CanConnect = true });
            }
            await database.SaveChangesAsync();
        }
        using (var touched = await admin.PostAsJsonAsync($"/api/v1/me/workspace/recent/{ids[0]}", new { })) Assert.Equal(HttpStatusCode.NoContent, touched.StatusCode);
        var adminTime = (await ItemsAsync(admin))[0].GetProperty("my_recent_at").GetString()!; Assert.EndsWith("Z", adminTime);
        // 管理員用過而本人沒有：本人欄位仍是 null，但名稱、備註與伺服器照常提供。
        var before = await ItemsAsync(peer);
        Assert.Equal(["recent-00", "recent-01"], before.Select(item => item.GetProperty("name").GetString()));
        Assert.All(before, item => Assert.Equal(JsonValueKind.Null, item.GetProperty("my_recent_at").ValueKind));
        Assert.Equal("note-0", before[0].GetProperty("notes").GetString()); Assert.Equal(server, before[0].GetProperty("server_id").GetGuid());
        using (var touched = await peer.PostAsJsonAsync($"/api/v1/me/workspace/recent/{ids[1]}", new { })) Assert.Equal(HttpStatusCode.NoContent, touched.StatusCode);
        var mine = await ItemsAsync(peer);
        Assert.Equal(JsonValueKind.Null, mine[0].GetProperty("my_recent_at").ValueKind); Assert.Equal(JsonValueKind.String, mine[1].GetProperty("my_recent_at").ValueKind);
        // 第 21 個目標擠掉最舊的一筆，清單不聲稱仍有紀錄；其他帳號的紀錄不受影響。
        foreach (var id in ids.Skip(1)) { using var touched = await admin.PostAsJsonAsync($"/api/v1/me/workspace/recent/{id}", new { }); Assert.Equal(HttpStatusCode.NoContent, touched.StatusCode); }
        var full = await ItemsAsync(admin, "?page_size=100");
        Assert.Equal(ids, full.Select(item => item.GetProperty("id").GetGuid()));
        Assert.Equal(ids[0], Assert.Single(full, item => item.GetProperty("my_recent_at").ValueKind == JsonValueKind.Null).GetProperty("id").GetGuid());
        using (var cleared = await admin.DeleteAsync("/api/v1/me/workspace/recent")) Assert.Equal(HttpStatusCode.NoContent, cleared.StatusCode);
        Assert.All(await ItemsAsync(admin), item => Assert.Equal(JsonValueKind.Null, item.GetProperty("my_recent_at").ValueKind));
        Assert.Equal(JsonValueKind.String, (await ItemsAsync(peer))[1].GetProperty("my_recent_at").ValueKind);
        using (var revoked = await admin.PutAsJsonAsync($"/api/v1/targets/{ids[1]}/permissions", new { version = 1, grants = Array.Empty<object>() })) Assert.Equal(HttpStatusCode.OK, revoked.StatusCode);
        Assert.Equal([ids[0]], (await ItemsAsync(peer)).Select(item => item.GetProperty("id").GetGuid()));
        using (var deleted = await admin.DeleteAsync($"/api/v1/targets/{ids[0]}?version=1")) Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        Assert.Empty(await ItemsAsync(peer));
    }
    // 管理員摘要：只計登錄中仍有效的連線，並取保存期內最新一筆橋接結束（同時戳以 Id 決定）；其他角色的回應完全沒有管理欄位。
    [Fact]
    public async Task ListActivityIsAdministratorOnly()
    {
        await using var factory = new TestApplicationFactory(); var server = await SeedServerAsync(factory);
        using var admin = await LoginAsync(factory, "admin", "admin"); using var peer = await LoginAsync(factory, "peer", "operator"); using var viewer = await LoginAsync(factory, "reader", "viewer");
        var now = DateTime.UtcNow; var tied = now.AddHours(-1); var ids = new List<Guid>(); Guid peerId;
        var low = Guid.Parse("00000000-0000-4000-8000-000000000001"); var high = Guid.Parse("f0000000-0000-4000-8000-000000000001");
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
        {
            var adminId = (await database.Users.SingleAsync(user => user.Username == "admin")).Id; peerId = (await database.Users.SingleAsync(user => user.Username == "peer")).Id;
            foreach (var name in new[] { "a-active", "b-tied", "c-expired", "d-none" })
            {
                var target = new Target { ServerId = server, Name = name, RustDeskId = name, CreatedBy = adminId }; database.Targets.Add(target); ids.Add(target.Id);
                foreach (var role in new[] { "operator", "viewer" }) database.TargetPermissions.Add(new TargetPermission { TargetId = target.Id, Role = role });
            }
            // 建立結束紀錄；識別碼只用於同時戳排序。
            AuditLog Ended(Guid target, DateTime at, string result, Guid? id = null) => new() { Id = id ?? Guid.NewGuid(), Timestamp = at, UserId = peerId, Action = "ConnectionEnded", ObjectType = "target", ObjectId = target, Result = result, SourceIp = "192.0.2.77", Detail = "{\"reasonCode\":\"Completed\"}" };
            database.AuditLogs.AddRange(
                Ended(ids[0], now.AddHours(-3), "Failure"), Ended(ids[0], now.AddHours(-2), "Success"),
                new AuditLog { Timestamp = now, UserId = peerId, Action = "ConnectionStarted", ObjectType = "target", ObjectId = ids[0], Result = "Failure" },
                new AuditLog { Timestamp = now, UserId = peerId, Action = "ConnectionEnded", ObjectType = "connection", ObjectId = ids[0], Result = "Failure" },
                Ended(ids[1], tied, "Failure", high), Ended(ids[1], tied, "Success", low),
                Ended(ids[2], now.AddDays(-366), "Success"));
            await database.SaveChangesAsync();
        }
        var registry = factory.Services.GetRequiredService<ActiveConnectionRegistry>();
        // 登記一條屬於 peer 的橋接，不需要真實上游。
        ActiveConnectionLease Lease(Guid target) => registry.Register(new ConnectionGrant(peerId, target, new(Guid.NewGuid(), 1, "operator", false)), new("123456789", Convert.ToBase64String(new byte[32])));
        using var first = Lease(ids[0]); using var second = Lease(ids[0]); using var other = Lease(Guid.NewGuid()); var ended = Lease(ids[0]);
        registry.Terminate(grant => ReferenceEquals(grant, ended.Grant)); ended.Dispose();

        using var response = await admin.GetAsync("/api/v1/targets"); var text = await response.Content.ReadAsStringAsync();
        foreach (var hidden in new[] { "192.0.2.77", peerId.ToString(), "server.example", "relay.example", "reasonCode" }) Assert.DoesNotContain(hidden, text);
        var activity = JsonDocument.Parse(text).RootElement.GetProperty("items").EnumerateArray().Select(item => item.GetProperty("activity")).ToList();
        Assert.All(activity, item => Assert.Equal(["active_count", "as_of", "last_end_at", "last_end_result"], item.EnumerateObject().Select(property => property.Name).Order()));
        Assert.All(activity, item => Assert.InRange(item.GetProperty("as_of").GetDateTime(), now.AddSeconds(-1), DateTime.UtcNow));
        Assert.Equal([2, 0, 0, 0], activity.Select(item => item.GetProperty("active_count").GetInt32()));
        Assert.Equal(["Success", "Failure", null, null], activity.Select(item => item.GetProperty("last_end_result").GetString()));
        Assert.Equal(now.AddHours(-2), activity[0].GetProperty("last_end_at").GetDateTime()); Assert.Equal(tied, activity[1].GetProperty("last_end_at").GetDateTime());
        Assert.EndsWith("Z", activity[0].GetProperty("last_end_at").GetString());
        Assert.All(activity.Skip(2), item => Assert.Equal(JsonValueKind.Null, item.GetProperty("last_end_at").ValueKind));
        foreach (var client in new[] { peer, viewer })
        {
            using var limited = await client.GetAsync("/api/v1/targets"); var body = await limited.Content.ReadAsStringAsync();
            Assert.Equal(4, JsonDocument.Parse(body).RootElement.GetProperty("items").GetArrayLength());
            foreach (var field in new[] { "activity", "active_count", "as_of", "last_end" }) Assert.DoesNotContain(field, body);
        }
    }
    // 單列與滿頁的活動 SQL 次數必須相同，且稽核走既有 action＋時間索引，不掃整張表。
    [Fact]
    public async Task ListActivityUsesFixedIndexedQueries()
    {
        var accessor = new HttpContextAccessor(); var recorder = new CommandRecorder(accessor);
        await using var factory = new TestApplicationFactory(builder => builder.ConfigureServices(services => services.AddSingleton<IHttpContextAccessor>(accessor).ConfigureDbContext<AppDbContext>(options => options.AddInterceptors(recorder))));
        var server = await SeedServerAsync(factory); using var admin = await LoginAsync(factory, "admin", "admin");
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
        {
            var adminId = (await database.Users.SingleAsync(user => user.Username == "admin")).Id;
            for (var index = 0; index < 100; index++)
            {
                var target = new Target { ServerId = server, Name = $"bulk-{index:D3}", RustDeskId = "bulk-" + index, CreatedBy = adminId }; database.Targets.Add(target);
                if (index < 20) database.RecentTargets.Add(new RecentTarget { UserId = adminId, TargetId = target.Id, ConnectedAt = DateTime.UtcNow });
                for (var ended = 0; ended < 3; ended++) database.AuditLogs.Add(new AuditLog { Timestamp = DateTime.UtcNow.AddMinutes(-ended), Action = "ConnectionEnded", ObjectType = "target", ObjectId = target.Id, Result = "Success" });
            }
            await database.SaveChangesAsync();
        }
        // 讀取一頁並回傳該次請求中與活動來源有關的 SQL。
        async Task<List<(string Sql, (string, object?)[] Parameters)>> ReadAsync(int size)
        {
            recorder.Commands.Clear();
            var items = await ItemsAsync(admin, "?page_size=" + size); Assert.Equal(size, items.Count);
            Assert.All(items, item => Assert.Equal("Success", item.GetProperty("activity").GetProperty("last_end_result").GetString()));
            return recorder.Commands.Where(command => new[] { "recent_targets", "audit_logs", "audit_retention_days" }.Any(name => command.Sql.Contains(name) || command.Parameters.Any(item => Equals(item.Item2, name)))).ToList();
        }
        var single = await ReadAsync(1); var page = await ReadAsync(100);
        Assert.Equal(3, single.Count); Assert.Equal(3, page.Count);
        await using var connection = new Microsoft.Data.Sqlite.SqliteConnection("Data Source=" + factory.DatabasePath + ";Pooling=False"); await connection.OpenAsync();
        var plan = new List<string>();
        foreach (var (sql, parameters) in page.Where(command => command.Sql.StartsWith("SELECT", StringComparison.Ordinal)))
        {
            await using var command = connection.CreateCommand(); command.CommandText = "EXPLAIN QUERY PLAN " + sql;
            foreach (var (name, value) in parameters) command.Parameters.AddWithValue(name, value ?? DBNull.Value);
            await using var reader = await command.ExecuteReaderAsync(); while (await reader.ReadAsync()) plan.Add(reader.GetString(3));
        }
        output.WriteLine(string.Join('\n', plan));
        Assert.Contains(plan, step => step.Contains("IX_audit_logs_action_ts (action=? AND ts>?)"));
        Assert.Contains(plan, step => step.Contains("IX_recent_targets_user_id_target_id (user_id=? AND target_id=?)"));
        // a1／a2 是已依目標彙總的中間結果；只有原始資料表（r、s、a、a0）不得整表掃描。
        Assert.DoesNotContain(plan, step => System.Text.RegularExpressions.Regex.IsMatch(step, "^SCAN (r|s|a|a0)( |$)"));
    }
    // 讀取目標清單的列並確認成功。
    private static async Task<List<JsonElement>> ItemsAsync(HttpClient client, string query = "")
    {
        using var response = await client.GetAsync("/api/v1/targets" + query); Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return [.. (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("items").EnumerateArray()];
    }
    // 測試只建立已知公開server設定，不透過任何繞過production endpoint。
    internal static async Task<Guid> SeedServerAsync(TestApplicationFactory factory)
    {
        await using var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync();
        var server = new RustDeskServer { Name = "fixture", IdServer = "server.example:21116", RelayServer = "relay.example:21117", PublicKey = Convert.ToBase64String(new byte[32]) };
        database.RustDeskServers.Add(server); await database.SaveChangesAsync(); return server.Id;
    }
    // 真正Argon2id帳密登入，token只RAM，不寫入snapshot。
    internal static async Task<HttpClient> LoginAsync(TestApplicationFactory factory, string username, string role)
    {
        await AuthIntegrationTests.SeedAsync(factory, username, role);
        var client = factory.CreateClient(); client.DefaultRequestHeaders.Add("Origin", "http://localhost");
        using var login = await client.PostAsJsonAsync("/api/v1/auth/login", new { username, password = AuthIntegrationTests.Password });
        Assert.Equal(HttpStatusCode.OK, login.StatusCode);
        client.DefaultRequestHeaders.Authorization = new("Bearer", (await login.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("access_token").GetString()); return client;
    }

    // 記錄 EF 在 HTTP 請求內實際送出的查詢與參數，供核對次數與查詢計畫；只看公開 fixture。
    // 登入稽核等背景寫入的時間點不固定，可能落在受測請求期間，因此沒有 HttpContext 的命令不計入。
    private sealed class CommandRecorder(IHttpContextAccessor accessor) : DbCommandInterceptor
    {
        public System.Collections.Concurrent.ConcurrentQueue<(string Sql, (string, object?)[] Parameters)> Commands { get; } = new();
        // 執行前複製內容，不改變查詢行為。
        public override ValueTask<InterceptionResult<System.Data.Common.DbDataReader>> ReaderExecutingAsync(System.Data.Common.DbCommand command, CommandEventData eventData,
            InterceptionResult<System.Data.Common.DbDataReader> result, CancellationToken cancellationToken = default)
        {
            if (accessor.HttpContext != null) Commands.Enqueue((command.CommandText, command.Parameters.Cast<System.Data.Common.DbParameter>().Select(item => (item.ParameterName, item.Value)).ToArray()));
            return ValueTask.FromResult(result);
        }
    }
}
