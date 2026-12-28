using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using RdWeb.Api.Data;
using RdWeb.Api.Data.Entities;
using RdWeb.Api.Endpoints;
using RdWeb.Api.RustDesk;

namespace RdWeb.Tests;

public sealed class OperationsSummaryTests
{
    private const string Path = "/api/v1/admin/operations/summary";

    // 摘要只給完整登入的管理員：匿名 401，操作員、檢視者與 MFA 政策未滿足的管理員 403，且不洩露任何統計欄位。
    [Fact]
    public async Task OnlyFullyAuthenticatedAdministratorsCanRead()
    {
        await using var factory = new TestApplicationFactory();
        await AuthIntegrationTests.SeedAsync(factory);
        await AuthIntegrationTests.SeedAsync(factory, "operator1", "operator"); await AuthIntegrationTests.SeedAsync(factory, "reader", "viewer");
        using var anonymous = factory.CreateClient();
        using (var response = await anonymous.GetAsync(Path)) Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        foreach (var username in new[] { "operator1", "reader" })
        {
            using var client = await AuditIntegrationTests.LoginAsync(factory, username);
            using var response = await client.GetAsync(Path);
            Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode); Assert.DoesNotContain("count", await response.Content.ReadAsStringAsync());
        }
        using var admin = await AuditIntegrationTests.LoginAsync(factory, "admin");
        using (var allowed = await admin.GetAsync(Path))
        {
            Assert.Equal(HttpStatusCode.OK, allowed.StatusCode); Assert.True(allowed.Headers.CacheControl!.NoStore);
        }
        using var policy = await admin.PutAsJsonAsync("/api/v1/settings/security", new { require_mfa = "admins", password = AuthIntegrationTests.Password });
        Assert.Equal(HttpStatusCode.OK, policy.StatusCode);
        using var denied = await admin.GetAsync(Path);
        Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
    }

    // 凍結 UTC 時鐘，讓區間邊界不依賴執行當下；JWT 有效期仍以真實時間附近判斷。
    private sealed class FixedClock(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }

    // 建立使用固定時鐘的主機。
    private static TestApplicationFactory CreateFactory(DateTime now)
        => new(builder => builder.ConfigureTestServices(services => services.AddSingleton<TimeProvider>(new FixedClock(now))));

    // 讀取摘要並確認成功。
    private static async Task<JsonElement> SummaryAsync(HttpClient client)
    {
        using var response = await client.GetAsync(Path); Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    // 建立一筆稽核；預設帶有不得外洩的來源與原因。
    private static AuditLog Audit(string action, string result, DateTime at, Guid? server = null, Guid? id = null) => new()
    {
        Id = id ?? Guid.NewGuid(),
        Timestamp = at,
        Action = action,
        Result = result,
        SourceIp = "198.51.100.77",
        UserAgent = "public-agent",
        ObjectType = server == null ? null : "server",
        ObjectId = server,
        Detail = "{\"reasonCode\":\"Denied\"}"
    };

    // 七個連續 24 小時區間左閉右開：每筆只計一次，空區間為零，MFA 失敗與登入成功（含登出）不計，末區間等於近 24 小時。
    [Fact]
    public async Task BucketsCountEachEventOnceAcrossSevenDays()
    {
        var now = DateTime.UtcNow; now = now.AddTicks(-(now.Ticks % TimeSpan.TicksPerSecond)); var start = now.AddDays(-7);
        await using var factory = CreateFactory(now);
        var owner = await AuthIntegrationTests.SeedAsync(factory); var peer = await AuthIntegrationTests.SeedAsync(factory, "operator1", "operator");
        await AuditIntegrationTests.SeedAuditAsync(factory,
            Audit("Login", "Failure", start.AddTicks(-1)), Audit("Login", "Failure", start), Audit("ConnectionStarted", "Success", start),
            // 第一與第二區間的邊界前後各一筆；第四區間（索引 3）刻意留空。
            Audit("Login", "Failure", start.AddDays(1).AddTicks(-1)), Audit("Login", "Failure", start.AddDays(1)),
            Audit("ConnectionStarted", "Success", start.AddDays(2).AddHours(12)), Audit("ConnectionStarted", "Success", start.AddDays(2).AddHours(13)),
            Audit("Login", "Failure", now.AddDays(-1).AddTicks(-1)), Audit("Login", "Failure", now.AddDays(-1)), Audit("Login", "Failure", now.AddTicks(-1)),
            Audit("ConnectionStarted", "Success", now.AddTicks(-1)),
            Audit("Login", "Failure", now), Audit("ConnectionStarted", "Success", now.AddSeconds(1)),
            Audit("Login", "Success", now.AddHours(-1)), Audit("Mfa", "Failure", now.AddHours(-1)), Audit("ConnectionEnded", "Failure", now.AddHours(-1)));
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
        {
            var server = new RustDeskServer { Name = "fixture", IdServer = "server.example:21116", RelayServer = "relay.example:21117", PublicKey = "public-fixture" };
            database.RustDeskServers.Add(server); database.Targets.Add(new Target { ServerId = server.Id, Name = "one", RustDeskId = "1", CreatedBy = owner });
            await database.SaveChangesAsync();
        }
        var registry = factory.Services.GetRequiredService<ActiveConnectionRegistry>();
        // 登記一條橋接，不需要真實上游。
        ActiveConnectionLease Lease() => registry.Register(new ConnectionGrant(peer, Guid.NewGuid(), new(Guid.NewGuid(), 1, "operator", false)), new("123456789", Convert.ToBase64String(new byte[32])));
        using var first = Lease(); using var second = Lease(); Lease().Dispose();
        using var admin = await AuditIntegrationTests.LoginAsync(factory, "admin");
        var summary = await SummaryAsync(admin);
        Assert.Equal(now, summary.GetProperty("as_of").GetDateTime()); Assert.EndsWith("Z", summary.GetProperty("as_of").GetString());
        Assert.Equal(2, summary.GetProperty("user_count").GetInt32()); Assert.Equal(1, summary.GetProperty("target_count").GetInt32());
        using var listed = await admin.GetAsync("/api/v1/connections");
        Assert.Equal(2, summary.GetProperty("active_count").GetInt32());
        Assert.Equal((await listed.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("items").GetArrayLength(), summary.GetProperty("active_count").GetInt32());
        var buckets = summary.GetProperty("buckets").EnumerateArray().ToList();
        Assert.Equal(Enumerable.Range(0, 7).Select(index => (start.AddDays(index), start.AddDays(index + 1))),
            buckets.Select(bucket => (bucket.GetProperty("from").GetDateTime(), bucket.GetProperty("to").GetDateTime())));
        Assert.Equal([2, 1, 0, 0, 0, 1, 2], buckets.Select(bucket => bucket.GetProperty("login_failures").GetInt32()));
        Assert.Equal([1, 0, 2, 0, 0, 0, 1], buckets.Select(bucket => bucket.GetProperty("connections_started").GetInt32()));
        Assert.Equal(2, summary.GetProperty("login_failures_24h").GetInt32());
    }

    // 事件只取七天內最近五筆重要事件（同時戳以 Id 決定），只有時間、動作與結果；不含來源、代理字串、原因或使用者。
    [Fact]
    public async Task EventsAreLimitedOrderedAndRedacted()
    {
        var now = DateTime.UtcNow; await using var factory = CreateFactory(now); await AuthIntegrationTests.SeedAsync(factory);
        var tied = now.AddHours(-2); var low = Guid.Parse("00000000-0000-4000-8000-000000000001"); var high = Guid.Parse("f0000000-0000-4000-8000-000000000001");
        using var admin = await AuditIntegrationTests.LoginAsync(factory, "admin");
        Assert.Empty((await SummaryAsync(admin)).GetProperty("events").EnumerateArray());
        await AuditIntegrationTests.SeedAuditAsync(factory,
            Audit("SettingsChanged", "Success", now.AddDays(-8)), Audit("Login", "Failure", now.AddHours(-5)), Audit("Login", "Failure", now.AddHours(-4)),
            Audit("SessionRevoked", "Success", now.AddHours(-3)), Audit("ConnectionTerminated", "Success", tied, id: low), Audit("SettingsChanged", "Success", tied, id: high),
            Audit("Login", "Failure", now.AddHours(-1)),
            Audit("Login", "Success", now.AddMinutes(-1)), Audit("Mfa", "Failure", now.AddMinutes(-1)), Audit("TargetChanged", "Success", now.AddMinutes(-1)));
        using var response = await admin.GetAsync(Path); var text = await response.Content.ReadAsStringAsync();
        var events = JsonDocument.Parse(text).RootElement.GetProperty("events").EnumerateArray().ToList();
        Assert.Equal(["Login", "SettingsChanged", "ConnectionTerminated", "SessionRevoked", "Login"], events.Select(item => item.GetProperty("action").GetString()));
        Assert.Equal(now.AddHours(-1), events[0].GetProperty("time").GetDateTime()); Assert.Equal("Failure", events[0].GetProperty("result").GetString());
        Assert.All(events, item => Assert.Equal(["action", "result", "time"], item.EnumerateObject().Select(property => property.Name).Order()));
        foreach (var hidden in new[] { "198.51.100.77", "public-agent", "Denied", "reason", "user_id" }) Assert.DoesNotContain(hidden, text);
    }

    // 伺服器測試依名稱最多十台、各取最新一筆；未測過為 null，已刪除者不出現，不暴露端點；總數供畫面導向完整頁。
    [Fact]
    public async Task ServerTestsShowLatestResultForAtMostTenExistingServers()
    {
        var now = DateTime.UtcNow; await using var factory = CreateFactory(now); await AuthIntegrationTests.SeedAsync(factory);
        var servers = Enumerable.Range(0, 12).Select(index => new RustDeskServer { Name = $"srv-{index:D2}", IdServer = "server.example:21116", RelayServer = "relay.example:21117", PublicKey = "public-fixture" }).ToList();
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
        { database.RustDeskServers.AddRange(Enumerable.Reverse(servers)); await database.SaveChangesAsync(); }
        await AuditIntegrationTests.SeedAuditAsync(factory,
            Audit("ServerTested", "Failure", now.AddDays(-30), servers[0].Id), Audit("ServerTested", "Success", now.AddDays(-20), servers[0].Id),
            Audit("ServerChanged", "Success", now.AddDays(-1), servers[1].Id), Audit("ServerTested", "Failure", now.AddHours(-1), servers[2].Id),
            Audit("ServerTested", "Success", now, Guid.NewGuid()), Audit("ServerTested", "Success", now, servers[11].Id));
        using var admin = await AuditIntegrationTests.LoginAsync(factory, "admin");
        using var response = await admin.GetAsync(Path); var text = await response.Content.ReadAsStringAsync();
        var tests = JsonDocument.Parse(text).RootElement.GetProperty("server_tests"); var items = tests.GetProperty("items").EnumerateArray().ToList();
        Assert.Equal(12, tests.GetProperty("total").GetInt32());
        Assert.Equal(servers.Take(10).Select(server => server.Name), items.Select(item => item.GetProperty("name").GetString()));
        Assert.Equal(["Success", null, "Failure"], items.Take(3).Select(item => item.GetProperty("result").GetString()));
        Assert.Equal(now.AddDays(-20), items[0].GetProperty("tested_at").GetDateTime());
        Assert.All(items.Skip(3).Append(items[1]), item => Assert.Equal(JsonValueKind.Null, item.GetProperty("tested_at").ValueKind));
        Assert.DoesNotContain(".example", text); Assert.DoesNotContain("public-fixture", text);
    }

    // 稽核無法讀取時整份摘要失敗，不得以零代替未知。
    [Fact]
    public async Task UnreadableAuditFailsInsteadOfReportingZero()
    {
        await using var factory = new TestApplicationFactory(); await AuthIntegrationTests.SeedAsync(factory);
        using var admin = await AuditIntegrationTests.LoginAsync(factory, "admin");
        // 先排空登入產生的背景稽核，避免寫入與改名競爭而使主機停止。
        await factory.Services.GetRequiredService<RdWeb.Api.Infrastructure.AuditWriter>().StopAsync(CancellationToken.None);
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
            await database.Database.ExecuteSqlRawAsync("ALTER TABLE audit_logs RENAME TO audit_logs_unavailable");
        using var response = await admin.GetAsync(Path);
        Assert.True((int)response.StatusCode >= 500); Assert.DoesNotContain("login_failures", await response.Content.ReadAsStringAsync());
    }
}
