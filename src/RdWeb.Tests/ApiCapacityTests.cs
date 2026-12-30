using System.Diagnostics.Metrics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using RdWeb.Api.Infrastructure;

namespace RdWeb.Tests;

public sealed class ApiCapacityTests
{
    private const int Permits = 4;
    private const int Queue = 16;
    private static readonly TimeSpan Limit = TimeSpan.FromSeconds(10);

    // 驗證短暫尖峰在有限排隊後全部完成、排滿才拒絕，且取消的等待者不執行並釋放位置。
    [Fact]
    public async Task GeneralRequestsQueueUpToLimitAndReleaseCancelledWaiters()
    {
        await using var factory = new TestApplicationFactory();
        using var client = Client(factory);
        using var usage = new LimiterUsage(factory);
        var gate = factory.Services.GetRequiredService<AuthMutationGate>().Semaphore;
        await gate.WaitAsync();
        List<Task<HttpResponseMessage>> running, waiting;
        using var cancellation = new CancellationTokenSource();
        try
        {
            running = await FillPermitsAsync(client, usage);
            var abandoned = client.GetAsync("/api/v1/auth/login-config", cancellation.Token);
            waiting = Enumerable.Range(1, Queue - 1).Select(_ => client.GetAsync("/api/v1/auth/login-config")).ToList();
            await usage.WaitAsync(() => usage.Queued == Queue);
            using (var rejected = await client.GetAsync("/api/v1/auth/login-config").WaitAsync(Limit))
                await AssertRejectedAsync(rejected);

            await cancellation.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => abandoned);
            await usage.WaitAsync(() => usage.Queued == Queue - 1);
            waiting.Add(client.GetAsync("/api/v1/auth/login-config"));
            await usage.WaitAsync(() => usage.Queued == Queue);
            Assert.All(running.Concat(waiting), request => Assert.False(request.IsCompleted));
        }
        finally { gate.Release(); }
        foreach (var request in waiting) { using var response = await request.WaitAsync(Limit); Assert.Equal(HttpStatusCode.OK, response.StatusCode); }
        // 佔用者未附 CSRF 憑證，取得寫入鎖後才由原有檢查拒絕，證明排隊沒有繞過防護。
        foreach (var request in running) { using var response = await request.WaitAsync(Limit); Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode); }
        await usage.WaitAsync(() => usage.Active == 0);
        Assert.Equal(Permits + Queue, usage.Acquired);
    }

    // 驗證容量用盡時各組回應一致：只含穩定錯誤碼且不可快取，前端不會誤判為服務無法使用。
    [Fact]
    public async Task RejectedGeneralRequestsShareSafeResponse()
    {
        await using var factory = new TestApplicationFactory();
        using var client = Client(factory);
        using var usage = new LimiterUsage(factory);
        var gate = factory.Services.GetRequiredService<AuthMutationGate>().Semaphore;
        await gate.WaitAsync();
        var pending = new List<Task<HttpResponseMessage>>();
        try
        {
            pending.AddRange(await FillPermitsAsync(client, usage));
            pending.AddRange(Enumerable.Range(0, Queue).Select(_ => client.GetAsync("/api/v1/auth/login-config")));
            await usage.WaitAsync(() => usage.Queued == Queue);
            foreach (var path in new[] { "auth/me", "users", "settings/connections/idle", "servers", "targets", "audit", "me/workspace", "admin/operations/summary", "connections" })
            {
                using var rejected = await client.GetAsync("/api/v1/" + path).WaitAsync(Limit);
                await AssertRejectedAsync(rejected);
            }
        }
        finally { gate.Release(); }
        foreach (var request in pending) (await request.WaitAsync(Limit)).Dispose();
    }

    // 驗證每個正式 API 恰有一個容量規則，且只有提交帳密或驗證碼的操作使用登入容量；新增端點漏設時在此失敗。
    [Fact]
    public async Task EveryApiEndpointHasExactlyOneCapacityRule()
    {
        await using var factory = new TestApplicationFactory();
        var policies = factory.Services.GetRequiredService<EndpointDataSource>().Endpoints.OfType<RouteEndpoint>()
            .Select(endpoint => (Path: "/" + endpoint.RoutePattern.RawText!.Trim('/'), Rules: endpoint.Metadata.OfType<EnableRateLimitingAttribute>().Select(rule => rule.PolicyName).ToArray()))
            .Where(endpoint => endpoint.Path.StartsWith("/api/v1/", StringComparison.Ordinal) && !endpoint.Path.StartsWith("/api/v1/spikes/", StringComparison.Ordinal))
            .ToArray();
        Assert.Equal(["/api/v1/health", "/api/v1/targets/{id:guid}/connect"],
            policies.Where(endpoint => endpoint.Rules.Length == 0).Select(endpoint => endpoint.Path).Order(StringComparer.Ordinal));
        Assert.All(policies.Where(endpoint => endpoint.Rules.Length > 0), endpoint => Assert.Contains(Assert.Single(endpoint.Rules), new[] { "credential-work", "api-work" }));
        Assert.Equal(["login", "mfa/verify", "password", "recovery-codes", "totp/confirm", "totp/disable", "totp/enroll"],
            policies.Where(endpoint => endpoint.Rules.Contains("credential-work")).Select(endpoint => endpoint.Path["/api/v1/auth/".Length..]).Order(StringComparer.Ordinal));
    }

    // 建立帶同源 Origin 的用戶端，讓寫入請求能抵達寫入鎖。
    private static HttpClient Client(TestApplicationFactory factory)
    {
        var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("Origin", "http://localhost");
        return client;
    }

    // 以等待寫入鎖的登出佔滿處理名額；呼叫端須先持有寫入鎖。
    private static async Task<List<Task<HttpResponseMessage>>> FillPermitsAsync(HttpClient client, LimiterUsage usage)
    {
        var running = Enumerable.Range(0, Permits).Select(_ => client.PostAsJsonAsync("/api/v1/auth/logout", new { })).ToList();
        await usage.WaitAsync(() => usage.Active == Permits);
        return running;
    }

    // 核對拒絕回應的狀態、唯一欄位與快取標頭。
    private static async Task AssertRejectedAsync(HttpResponseMessage response)
    {
        Assert.Equal(HttpStatusCode.TooManyRequests, response.StatusCode);
        Assert.Equal("{\"code\":\"rate_limited\"}", await response.Content.ReadAsStringAsync());
        Assert.True(response.Headers.CacheControl?.NoStore);
    }

    // 讀取框架內建限流指標，讓測試依實際名額與排隊狀態等待，不以固定時間猜測。
    private sealed class LimiterUsage : IDisposable
    {
        private readonly MeterListener _listener = new();
        private long _active, _queued, _acquired;
        public long Active => Interlocked.Read(ref _active);
        public long Queued => Interlocked.Read(ref _queued);
        public long Acquired => Interlocked.Read(ref _acquired);

        // 只訂閱指定主機的指標，避免平行測試互相影響。
        public LimiterUsage(TestApplicationFactory factory)
        {
            var scope = factory.Services.GetRequiredService<IMeterFactory>();
            _listener.InstrumentPublished = (instrument, listener) =>
            {
                if (instrument.Meter.Name == "Microsoft.AspNetCore.RateLimiting" && ReferenceEquals(instrument.Meter.Scope, scope)) listener.EnableMeasurementEvents(instrument);
            };
            _listener.SetMeasurementEventCallback<long>((instrument, change, _, _) =>
            {
                if (instrument.Name == "aspnetcore.rate_limiting.queued_requests") Interlocked.Add(ref _queued, change);
                if (instrument.Name != "aspnetcore.rate_limiting.active_request_leases") return;
                Interlocked.Add(ref _active, change);
                if (change > 0) Interlocked.Add(ref _acquired, change);
            });
            _listener.Start();
        }

        // 條件等待；逾時代表名額或排隊未達預期。
        public async Task WaitAsync(Func<bool> condition)
        {
            var deadline = DateTime.UtcNow + Limit;
            while (!condition()) { Assert.True(DateTime.UtcNow < deadline, $"等待容量狀態逾時：處理中 {Active}、排隊 {Queued}"); await Task.Delay(10); }
        }

        // 停止訂閱指標。
        public void Dispose() => _listener.Dispose();
    }
}
