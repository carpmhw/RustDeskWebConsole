using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using OtpNet;
using RdWeb.Api.Data;
using RdWeb.Api.Infrastructure;
using RdWeb.Api.Security;

namespace RdWeb.Tests;

public sealed class TurnstileLoginTests
{
    private const string SiteKey = "1x00000000000000000000AA";
    private const string Secret = "public-turnstile-secret-marker";
    private const string Hostname = "console.example.test";
    private const string Token = "public-turnstile-token-marker";

    // 建立隔離主機；以測試 handler 取代 Siteverify 的主要 handler，不連外也不設成功捷徑。
    private static TestApplicationFactory Create(SiteverifyHandler handler, bool enabled = true, string basePath = "/", string publicUrl = "http://localhost")
        => new(builder =>
        {
            builder.ConfigureAppConfiguration((_, configuration) => configuration.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["TURNSTILE_ENABLED"] = enabled ? "true" : "false",
                ["TURNSTILE_SITE_KEY"] = SiteKey,
                ["TURNSTILE_SECRET_KEY"] = Secret,
                ["TURNSTILE_EXPECTED_HOSTNAME"] = Hostname,
                ["APP_BASE_PATH"] = basePath,
                ["APP_PUBLIC_URL"] = publicUrl,
            }));
            builder.ConfigureTestServices(services => services.AddHttpClient(TurnstileVerifier.ClientName).ConfigurePrimaryHttpMessageHandler(() => handler));
        });

    // 建立帶同源 Origin 的用戶端，不自動保存 Cookie 以便檢查回應。
    private static HttpClient Client(TestApplicationFactory factory, string origin = "http://localhost")
    {
        var client = factory.CreateClient(new() { HandleCookies = false });
        client.DefaultRequestHeaders.Add("Origin", origin);
        return client;
    }

    // 以指定 token 送出帳密登入；token 為 null 時省略欄位，模擬舊客戶端。
    private static Task<HttpResponseMessage> LoginAsync(HttpClient client, string? token = Token, string password = AuthIntegrationTests.Password, string username = "admin",
        CancellationToken cancellationToken = default)
        => client.PostAsJsonAsync("/api/v1/auth/login", token == null ? new Dictionary<string, string> { ["username"] = username, ["password"] = password }
            : new Dictionary<string, string> { ["username"] = username, ["password"] = password, ["turnstile_token"] = token }, cancellationToken);

    // 讀取錯誤回應的安全分類碼。
    private static async Task<string?> CodeAsync(HttpResponseMessage response)
        => (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString();

    // 停止背景稽核寫入器後讀取資料庫，確保所有稽核已落庫。
    private static async Task<AppDbContext> ReadAsync(TestApplicationFactory factory)
    {
        await factory.Services.GetRequiredService<AuditWriter>().StopAsync(default);
        return await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync();
    }

    // 驗證停用時設定端點只回 enabled:false，且保留 no-store 與 API 安全標頭。
    [Fact]
    public async Task LoginConfigDisabledExposesOnlyFlag()
    {
        var handler = new SiteverifyHandler();
        await using var factory = Create(handler, enabled: false);
        using var client = factory.CreateClient();
        using var response = await client.GetAsync("/api/v1/auth/login-config");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("{\"turnstile\":{\"enabled\":false}}", await response.Content.ReadAsStringAsync());
        Assert.Contains("no-store", response.Headers.CacheControl!.ToString());
        Assert.Equal("nosniff", response.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Contains("default-src 'none'", response.Headers.GetValues("Content-Security-Policy").Single());
    }

    // 驗證啟用時各種執行期前綴只公開 site key、主題與固定動作，不含秘密或預期主機。
    [Theory]
    [InlineData("")]
    [InlineData("/rdweb")]
    public async Task LoginConfigEnabledExposesPublicFieldsOnly(string prefix)
    {
        var handler = new SiteverifyHandler();
        await using var factory = Create(handler, basePath: prefix.Length == 0 ? "/" : prefix, publicUrl: "https://tools.example.test" + prefix);
        using var client = factory.CreateClient();
        using var response = await client.GetAsync(prefix + "/api/v1/auth/login-config");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await response.Content.ReadAsStringAsync();
        Assert.Equal("{\"turnstile\":{\"enabled\":true,\"site_key\":\"" + SiteKey + "\",\"theme\":\"auto\",\"action\":\"login\"}}", body);
        Assert.DoesNotContain(Secret, body);
        Assert.DoesNotContain(Hostname, body);
        Assert.Contains("no-store", response.Headers.CacheControl!.ToString());
        Assert.Equal(0, handler.Count);
    }

    // 驗證停用時舊客戶端不帶 token、或多帶 token 皆可登入，且完全不外呼。
    [Fact]
    public async Task DisabledKeepsLegacyLoginAndNeverCallsOut()
    {
        var handler = new SiteverifyHandler();
        await using var factory = Create(handler, enabled: false);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        using var legacy = await LoginAsync(client, token: null);
        Assert.Equal(HttpStatusCode.OK, legacy.StatusCode);
        using var extra = await LoginAsync(client);
        Assert.Equal(HttpStatusCode.OK, extra.StatusCode);
        Assert.Equal(0, handler.Count);
    }

    // 驗證停用時仍保留 IP／帳號限流，超額回 429。
    [Fact]
    public async Task DisabledStillRateLimits()
    {
        var handler = new SiteverifyHandler();
        await using var factory = Create(handler, enabled: false);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        for (var attempt = 0; attempt < 5; attempt++) { using var failed = await LoginAsync(client, null, "incorrect-public-password"); Assert.Equal(HttpStatusCode.Unauthorized, failed.StatusCode); }
        using var limited = await LoginAsync(client, null);
        Assert.Equal(HttpStatusCode.TooManyRequests, limited.StatusCode);
    }

    // 驗證缺漏、空字串、空白及超長 token 就地拒絕，不外呼、不驗密也不累計帳密失敗；偽造標頭不能豁免。
    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("2049")]
    public async Task UnusableTokenIsRejectedLocally(string? token)
    {
        var handler = new SiteverifyHandler();
        await using var factory = Create(handler);
        using var client = Client(factory);
        client.DefaultRequestHeaders.UserAgent.ParseAdd("Googlebot/2.1");
        client.DefaultRequestHeaders.Add("X-Turnstile-Bypass", "1");
        client.DefaultRequestHeaders.Add("CF-Turnstile-Response", Token);
        await AuthIntegrationTests.SeedAsync(factory);
        using var response = await LoginAsync(client, token == "2049" ? new string('a', 2049) : token, "incorrect-public-password");
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal("turnstile_invalid", await CodeAsync(response));
        Assert.False(response.Headers.Contains("Set-Cookie"));
        Assert.Equal(0, handler.Count);
        await using var read = await ReadAsync(factory);
        Assert.Equal(0, (await read.Users.SingleAsync()).FailedLoginCount);
    }

    // 驗證長度恰為 2048 的 token 可進入外呼。
    [Fact]
    public async Task MaximumLengthTokenIsVerified()
    {
        var handler = new SiteverifyHandler();
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        using var response = await LoginAsync(client, new string('a', 2048));
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(1, handler.Count);
    }

    // 驗證 Origin 與 DTO 驗證先於 Turnstile，維持原錯誤且零外呼。
    [Fact]
    public async Task ExistingGuardsRejectBeforeOutboundCall()
    {
        var handler = new SiteverifyHandler();
        await using var factory = Create(handler);
        await AuthIntegrationTests.SeedAsync(factory);
        using var foreign = Client(factory, "https://attacker.example.test");
        using var wrongOrigin = await LoginAsync(foreign);
        Assert.Equal(HttpStatusCode.Forbidden, wrongOrigin.StatusCode);
        using var client = Client(factory);
        using var invalid = await LoginAsync(client, password: "short");
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        Assert.Equal("invalid_request", await CodeAsync(invalid));
        using var unknownField = await client.PostAsJsonAsync("/api/v1/auth/login", new { username = "admin", password = AuthIntegrationTests.Password, turnstile_token = Token, bypass = true });
        Assert.Equal(HttpStatusCode.BadRequest, unknownField.StatusCode);
        using var wrongType = await client.PostAsync("/api/v1/auth/login", new StringContent("{\"username\":\"admin\",\"password\":\"public-auth-test-password\",\"turnstile_token\":true}", Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.BadRequest, wrongType.StatusCode);
        Assert.Equal(0, handler.Count);
    }

    // 驗證每次請求 IP 與帳號配額各只扣一次：前五次進入驗證，第六次 429 且不外呼。
    [Fact]
    public async Task RateLimitCountsOncePerRequestAndPrecedesOutboundCall()
    {
        var handler = new SiteverifyHandler { Respond = (_, _) => Task.FromResult(SiteverifyHandler.Json(200, "{\"success\":false,\"error-codes\":[\"invalid-input-response\"]}")) };
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        for (var attempt = 0; attempt < 5; attempt++)
        { using var rejected = await LoginAsync(client); Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode); }
        using var limited = await LoginAsync(client);
        Assert.Equal(HttpStatusCode.TooManyRequests, limited.StatusCode);
        Assert.Equal("rate_limited", await CodeAsync(limited));
        Assert.Equal(5, handler.Count);
    }

    // 驗證外呼只送 secret 與 response 到固定網址，不帶 remoteip、帳密、Cookie 或轉送的用戶端標頭。
    [Fact]
    public async Task OutboundRequestCarriesOnlySecretAndResponse()
    {
        var handler = new SiteverifyHandler();
        await using var factory = Create(handler);
        using var client = Client(factory);
        client.DefaultRequestHeaders.Add("Cookie", "rdweb_refresh=public-cookie-marker");
        client.DefaultRequestHeaders.Add("X-Forwarded-For", "198.51.100.7");
        client.DefaultRequestHeaders.UserAgent.ParseAdd("public-agent-marker/1.0");
        await AuthIntegrationTests.SeedAsync(factory);
        using var response = await LoginAsync(client);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var captured = Assert.Single(handler.Requests);
        Assert.Equal(HttpMethod.Post, captured.Method);
        Assert.Equal("https://challenges.cloudflare.com/turnstile/v0/siteverify", captured.Uri);
        Assert.Equal("application/x-www-form-urlencoded", captured.ContentType);
        Assert.Equal(["response", "secret"], captured.Form.Keys.Order());
        Assert.Equal(Secret, captured.Form["secret"]);
        Assert.Equal(Token, captured.Form["response"]);
        Assert.DoesNotContain("public-auth-test-password", captured.Body);
        Assert.DoesNotContain(captured.Headers, header => header.Contains("public-cookie-marker") || header.Contains("198.51.100.7") || header.Contains("public-agent-marker"));
        Assert.DoesNotContain(captured.Headers, header => header.StartsWith("Cookie", StringComparison.OrdinalIgnoreCase) || header.StartsWith("Authorization", StringComparison.OrdinalIgnoreCase));
    }

    // 驗證正式 handler 關閉 Cookie 與重導、沿用預設 TLS 驗證，HttpClient 由每次 5 秒期限控制並限制回應大小。
    [Fact]
    public async Task ProductionClientUsesLockedDownHandler()
    {
        using var primary = TurnstileVerifier.CreateHandler();
        Assert.False(primary.UseCookies);
        Assert.False(primary.AllowAutoRedirect);
        Assert.Null(primary.SslOptions.RemoteCertificateValidationCallback);
        Assert.Null(primary.SslOptions.ClientCertificates);
        Assert.Equal(TimeSpan.FromSeconds(5), TurnstileVerifier.Timeout);
        Assert.Equal(new Uri("https://challenges.cloudflare.com/turnstile/v0/siteverify"), TurnstileVerifier.Endpoint);
        await using var factory = new TestApplicationFactory();
        var client = factory.Services.GetRequiredService<IHttpClientFactory>().CreateClient(TurnstileVerifier.ClientName);
        Assert.Equal(System.Threading.Timeout.InfiniteTimeSpan, client.Timeout);
        Assert.True(client.MaxResponseContentBufferSize <= 65536);
    }

    // 驗證 Siteverify 判讀：主機忽略大小寫完整比對、動作區分大小寫，上游拒絕回 400，服務異常回 503 且不放行。
    [Theory]
    [InlineData(200, "{\"success\":true,\"hostname\":\"console.example.test\",\"action\":\"login\"}", 200, null)]
    [InlineData(200, "{\"success\":true,\"hostname\":\"CONSOLE.Example.TEST\",\"action\":\"login\"}", 200, null)]
    [InlineData(200, "{\"success\":true,\"hostname\":\"evil.console.example.test\",\"action\":\"login\"}", 400, "turnstile_invalid")]
    [InlineData(200, "{\"success\":true,\"hostname\":\"example.test\",\"action\":\"login\"}", 400, "turnstile_invalid")]
    [InlineData(200, "{\"success\":true,\"hostname\":\"console.example.test\",\"action\":\"Login\"}", 400, "turnstile_invalid")]
    [InlineData(200, "{\"success\":true,\"hostname\":\"console.example.test\",\"action\":\"signup\"}", 400, "turnstile_invalid")]
    [InlineData(200, "{\"success\":true,\"action\":\"login\"}", 400, "turnstile_invalid")]
    [InlineData(200, "{\"success\":true,\"hostname\":\"console.example.test\"}", 400, "turnstile_invalid")]
    [InlineData(200, "{\"success\":true,\"hostname\":7,\"action\":\"login\"}", 400, "turnstile_invalid")]
    [InlineData(200, "{\"success\":false,\"error-codes\":[\"timeout-or-duplicate\"]}", 400, "turnstile_invalid")]
    [InlineData(200, "{\"success\":false,\"error-codes\":[\"invalid-input-response\"]}", 400, "turnstile_invalid")]
    [InlineData(200, "{\"success\":false}", 400, "turnstile_invalid")]
    [InlineData(200, "{\"success\":false,\"error-codes\":[\"invalid-input-secret\"]}", 503, "turnstile_unavailable")]
    [InlineData(200, "{\"success\":false,\"error-codes\":[\"missing-input-secret\"]}", 503, "turnstile_unavailable")]
    [InlineData(200, "{\"success\":false,\"error-codes\":[\"internal-error\"]}", 503, "turnstile_unavailable")]
    [InlineData(200, "{\"success\":\"true\",\"hostname\":\"console.example.test\",\"action\":\"login\"}", 503, "turnstile_unavailable")]
    [InlineData(200, "{\"hostname\":\"console.example.test\",\"action\":\"login\"}", 503, "turnstile_unavailable")]
    [InlineData(200, "[true]", 503, "turnstile_unavailable")]
    [InlineData(200, "{\"success\":tru", 503, "turnstile_unavailable")]
    [InlineData(500, "{\"success\":true,\"hostname\":\"console.example.test\",\"action\":\"login\"}", 503, "turnstile_unavailable")]
    [InlineData(302, "", 503, "turnstile_unavailable")]
    public async Task SiteverifyOutcomeMapsToSafeErrors(int upstream, string body, int expected, string? code)
    {
        var handler = new SiteverifyHandler { Respond = (_, _) => Task.FromResult(SiteverifyHandler.Json(upstream, body)) };
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        using var response = await LoginAsync(client);
        Assert.Equal(expected, (int)response.StatusCode);
        var text = await response.Content.ReadAsStringAsync();
        Assert.DoesNotContain(Token, text);
        Assert.DoesNotContain(Secret, text);
        if (code != null)
        {
            Assert.Equal(code, await CodeAsync(response));
            Assert.False(response.Headers.Contains("Set-Cookie"));
            Assert.DoesNotContain("error-codes", text);
        }
        Assert.Equal(1, handler.Count);
    }

    // 驗證網路或 TLS 失敗回 503，不自動重送。
    [Fact]
    public async Task NetworkFailureIsUnavailableWithoutRetry()
    {
        var handler = new SiteverifyHandler { Respond = (_, _) => throw new HttpRequestException("public-network-marker") };
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        using var response = await LoginAsync(client);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
        Assert.Equal("turnstile_unavailable", await CodeAsync(response));
        Assert.DoesNotContain("public-network-marker", await response.Content.ReadAsStringAsync());
        Assert.Equal(1, handler.Count);
    }

    // 驗證外呼超過 5 秒即中止並回 503，不會無限占用請求。
    [Fact]
    public async Task SlowSiteverifyTimesOutAfterFiveSeconds()
    {
        var handler = new SiteverifyHandler { Respond = async (_, cancellationToken) => { await Task.Delay(Timeout.Infinite, cancellationToken); throw new UnreachableException(); } };
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        var watch = Stopwatch.StartNew();
        using var response = await LoginAsync(client);
        watch.Stop();
        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
        Assert.Equal("turnstile_unavailable", await CodeAsync(response));
        Assert.InRange(watch.Elapsed, TimeSpan.FromSeconds(4.5), TimeSpan.FromSeconds(20));
        Assert.True(handler.Canceled);
    }

    // 驗證成功結果不被快取：同一 token 再次登入仍會外呼，上游判定重用即拒絕。
    [Fact]
    public async Task SuccessIsNeverCached()
    {
        var calls = 0;
        var handler = new SiteverifyHandler
        {
            Respond = (_, _) => Task.FromResult(Interlocked.Increment(ref calls) == 1
                ? SiteverifyHandler.Json(200, SiteverifyHandler.Success(Hostname, "login"))
                : SiteverifyHandler.Json(200, "{\"success\":false,\"error-codes\":[\"timeout-or-duplicate\"]}"))
        };
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        using var first = await LoginAsync(client);
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        using var replay = await LoginAsync(client);
        Assert.Equal(HttpStatusCode.BadRequest, replay.StatusCode);
        Assert.Equal(2, handler.Count);
    }

    // 驗證拒絕時不驗密、不累計失敗、不發票證或 Cookie；稽核只留 Denied 分類且不含 token、秘密或密碼。
    [Fact]
    public async Task RejectionLeavesNoCredentialSideEffects()
    {
        var handler = new SiteverifyHandler { Respond = (_, _) => Task.FromResult(SiteverifyHandler.Json(200, "{\"success\":false,\"error-codes\":[\"invalid-input-response\"]}")) };
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        await MfaIntegrationTests.EnableFixtureAsync(factory);
        using var response = await LoginAsync(client, password: "incorrect-public-password");
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        var text = await response.Content.ReadAsStringAsync();
        Assert.DoesNotContain("mfa_token", text);
        Assert.DoesNotContain("access_token", text);
        Assert.False(response.Headers.Contains("Set-Cookie"));
        await using var read = await ReadAsync(factory);
        Assert.Equal(0, (await read.Users.SingleAsync()).FailedLoginCount);
        Assert.Equal(0, await read.RefreshTokens.CountAsync());
        var audits = await read.AuditLogs.ToListAsync();
        var audit = Assert.Single(audits);
        Assert.Equal(("Login", "Failure"), (audit.Action, audit.Result));
        Assert.Contains("Denied", audit.Detail);
        Assert.DoesNotContain(audits, row => row.Detail.Contains(Token) || row.Detail.Contains(Secret) || row.Detail.Contains("incorrect-public-password"));
    }

    // 驗證外呼等待期間不持有認證寫入鎖：其他認證寫入仍可完成，並行上限維持且釋放後恢復。
    [Fact]
    public async Task PendingVerificationDoesNotHoldMutationLock()
    {
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var handler = new SiteverifyHandler
        {
            Respond = async (_, cancellationToken) => { await gate.Task.WaitAsync(cancellationToken); return SiteverifyHandler.Json(200, "{\"success\":false,\"error-codes\":[\"invalid-input-response\"]}"); }
        };
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        var first = LoginAsync(client, username: "user-a");
        await handler.WaitForCountAsync(1);
        using (var mfa = await client.PostAsJsonAsync("/api/v1/auth/mfa/verify", new { mfa_token = new string('A', 43), code = "123456" }).WaitAsync(TimeSpan.FromSeconds(10)))
            Assert.Equal(HttpStatusCode.Unauthorized, mfa.StatusCode);
        var others = new[] { LoginAsync(client, username: "user-b"), LoginAsync(client, username: "user-c"), LoginAsync(client, username: "user-d") };
        await handler.WaitForCountAsync(4);
        // 第 5 次登入仍在每分鐘次數內，只可能因登入容量用盡而被拒，且不得外呼。
        using (var saturated = await LoginAsync(client, username: "user-e").WaitAsync(TimeSpan.FromSeconds(10)))
        {
            Assert.Equal(HttpStatusCode.TooManyRequests, saturated.StatusCode);
            Assert.Equal("rate_limited", await CodeAsync(saturated));
        }
        Assert.Equal(4, handler.Count);
        using (var config = await client.GetAsync("/api/v1/auth/login-config").WaitAsync(TimeSpan.FromSeconds(10)))
            Assert.Equal(HttpStatusCode.OK, config.StatusCode);
        gate.SetResult();
        foreach (var pending in others.Prepend(first)) { using var done = await pending; Assert.Equal(HttpStatusCode.BadRequest, done.StatusCode); }
        using var recovered = await client.PostAsJsonAsync("/api/v1/auth/mfa/verify", new { mfa_token = new string('A', 43), code = "123456" });
        Assert.Equal(HttpStatusCode.Unauthorized, recovered.StatusCode);
    }

    // 驗證登入容量用盡時，已登入者的目標清單、個人資料與換發登入仍可完成。
    [Fact]
    public async Task SaturatedLoginsDoNotBlockSignedInUsers()
    {
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var blocked = false;
        var handler = new SiteverifyHandler
        {
            Respond = async (_, cancellationToken) => { if (blocked) await gate.Task.WaitAsync(cancellationToken); return SiteverifyHandler.Json(200, SiteverifyHandler.Success(Hostname, "login")); }
        };
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        using var login = await LoginAsync(client);
        Assert.Equal(HttpStatusCode.OK, login.StatusCode);
        var grant = await login.Content.ReadFromJsonAsync<JsonElement>();
        blocked = true;
        var pending = Enumerable.Range(0, 4).Select(index => LoginAsync(client, username: "user-" + index)).ToArray();
        await handler.WaitForCountAsync(5);
        // 驗證碼與登入同組且使用另一組次數限制，此處的 429 證明登入容量確實已滿。
        using (var saturated = await client.PostAsJsonAsync("/api/v1/auth/mfa/verify", new { mfa_token = new string('A', 43), code = "123456" }).WaitAsync(TimeSpan.FromSeconds(10)))
            Assert.Equal(HttpStatusCode.TooManyRequests, saturated.StatusCode);
        foreach (var path in new[] { "/api/v1/targets", "/api/v1/auth/me" })
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, path);
            request.Headers.Authorization = new("Bearer", grant.GetProperty("access_token").GetString());
            using var response = await client.SendAsync(request).WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        }
        using var refresh = new HttpRequestMessage(HttpMethod.Post, "/api/v1/auth/refresh") { Content = JsonContent.Create(new { }) };
        refresh.Headers.Add("Cookie", login.Headers.GetValues("Set-Cookie").Single().Split(';')[0]);
        refresh.Headers.Add("X-Rdweb-CSRF", grant.GetProperty("csrf_token").GetString());
        using var refreshed = await client.SendAsync(refresh).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(HttpStatusCode.OK, refreshed.StatusCode);
        gate.SetResult();
        foreach (var request in pending) { using var done = await request; Assert.Equal(HttpStatusCode.Unauthorized, done.StatusCode); }
    }

    // 驗證用戶端取消時外呼隨即取消，不建立工作階段且釋放並行名額。
    [Fact]
    public async Task ClientCancellationAbortsVerification()
    {
        var handler = new SiteverifyHandler
        {
            Respond = async (_, cancellationToken) => { await Task.Delay(Timeout.Infinite, cancellationToken); throw new UnreachableException(); }
        };
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        using var cancellation = new CancellationTokenSource();
        var pending = LoginAsync(client, cancellationToken: cancellation.Token);
        await handler.WaitForCountAsync(1);
        await cancellation.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);
        await handler.WaitForCanceledAsync();
        using var next = await client.GetAsync("/api/v1/auth/login-config");
        Assert.Equal(HttpStatusCode.OK, next.StatusCode);
        await using var read = await ReadAsync(factory);
        Assert.Equal(0, await read.RefreshTokens.CountAsync());
    }

    // 驗證通過後沿用原帳密契約：錯密累計並鎖定、強制改密旗標保留，且每次帳密登入各外呼一次。
    [Fact]
    public async Task PassedVerificationKeepsCredentialRules()
    {
        var handler = new SiteverifyHandler();
        await using var factory = Create(handler);
        using var client = Client(factory);
        var id = await AuthIntegrationTests.SeedAsync(factory);
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
        { (await database.Users.SingleAsync()).PasswordChangeRequired = true; await database.SaveChangesAsync(); }
        using var success = await LoginAsync(client);
        Assert.Equal(HttpStatusCode.OK, success.StatusCode);
        Assert.True((await success.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("user").GetProperty("password_change_required").GetBoolean());
        for (var attempt = 0; attempt < 4; attempt++)
        {
            using var wrong = await LoginAsync(client, password: "incorrect-public-password");
            Assert.Equal(HttpStatusCode.Unauthorized, wrong.StatusCode);
            Assert.Equal("invalid_credentials", await CodeAsync(wrong));
        }
        Assert.Equal(5, handler.Count);
        await using var read = await ReadAsync(factory);
        var user = await read.Users.SingleAsync(user => user.Id == id);
        Assert.Equal(4, user.FailedLoginCount);
    }

    // 驗證連續錯密達門檻後即使 Turnstile 通過仍維持鎖定。
    [Fact]
    public async Task LockoutStillAppliesAfterVerification()
    {
        var handler = new SiteverifyHandler();
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        for (var attempt = 0; attempt < 5; attempt++) { using var wrong = await LoginAsync(client, password: "incorrect-public-password"); Assert.Equal(HttpStatusCode.Unauthorized, wrong.StatusCode); }
        await using var read = await ReadAsync(factory);
        Assert.True((await read.Users.SingleAsync()).LockedUntil > DateTime.UtcNow);
    }

    // 驗證 TOTP、備援碼、refresh、CSRF、權限與 logout 都不要求或重用 Turnstile，Cloudflare 故障時既有工作階段不受影響。
    [Fact]
    public async Task FollowUpStepsNeverCallOut()
    {
        var failing = false;
        var handler = new SiteverifyHandler
        {
            Respond = (_, _) => Task.FromResult(failing ? SiteverifyHandler.Json(500, "") : SiteverifyHandler.Json(200, SiteverifyHandler.Success(Hostname, "login")))
        };
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        await MfaIntegrationTests.EnableFixtureAsync(factory);
        byte[] secret;
        await using (var database = await factory.Services.GetRequiredService<IDbContextFactory<AppDbContext>>().CreateDbContextAsync())
        {
            var user = await database.Users.SingleAsync();
            secret = factory.Services.GetRequiredService<Vault>().Decrypt(new(user.TotpSecretEnc!, user.TotpNonce!, user.TotpKeyVersion!.Value), $"user:{user.Id}:totp");
        }
        try
        {
            using var login = await LoginAsync(client);
            var challenge = await login.Content.ReadFromJsonAsync<JsonElement>();
            Assert.True(challenge.GetProperty("mfa_required").GetBoolean());
            Assert.False(login.Headers.Contains("Set-Cookie"));
            failing = true;
            using var verified = await client.PostAsJsonAsync("/api/v1/auth/mfa/verify", new { mfa_token = challenge.GetProperty("mfa_token").GetString(), code = new Totp(secret).ComputeTotp(DateTime.UtcNow) });
            Assert.Equal(HttpStatusCode.OK, verified.StatusCode);
            var grant = await verified.Content.ReadFromJsonAsync<JsonElement>();
            var cookie = verified.Headers.GetValues("Set-Cookie").Single().Split(';')[0];
            using var forged = new HttpRequestMessage(HttpMethod.Post, "/api/v1/auth/refresh") { Content = JsonContent.Create(new { }) };
            forged.Headers.Add("Cookie", cookie);
            using var noCsrf = await client.SendAsync(forged);
            Assert.Equal(HttpStatusCode.Forbidden, noCsrf.StatusCode);
            using var refresh = new HttpRequestMessage(HttpMethod.Post, "/api/v1/auth/refresh") { Content = JsonContent.Create(new { }) };
            refresh.Headers.Add("Cookie", cookie); refresh.Headers.Add("X-Rdweb-CSRF", grant.GetProperty("csrf_token").GetString());
            using var refreshed = await client.SendAsync(refresh);
            Assert.Equal(HttpStatusCode.OK, refreshed.StatusCode);
            var next = await refreshed.Content.ReadFromJsonAsync<JsonElement>();
            using var me = new HttpRequestMessage(HttpMethod.Get, "/api/v1/auth/me");
            me.Headers.Authorization = new("Bearer", next.GetProperty("access_token").GetString());
            using var profile = await client.SendAsync(me);
            Assert.Equal(HttpStatusCode.OK, profile.StatusCode);
            using var users = new HttpRequestMessage(HttpMethod.Get, "/api/v1/users");
            users.Headers.Authorization = new("Bearer", next.GetProperty("access_token").GetString());
            using var listed = await client.SendAsync(users);
            Assert.Equal(HttpStatusCode.OK, listed.StatusCode);
            using var logout = new HttpRequestMessage(HttpMethod.Post, "/api/v1/auth/logout") { Content = JsonContent.Create(new { }) };
            logout.Headers.Add("Cookie", refreshed.Headers.GetValues("Set-Cookie").Single().Split(';')[0]);
            logout.Headers.Add("X-Rdweb-CSRF", next.GetProperty("csrf_token").GetString());
            using var loggedOut = await client.SendAsync(logout);
            Assert.Equal(HttpStatusCode.NoContent, loggedOut.StatusCode);
            using var recoveryLogin = await LoginAsync(client);
            Assert.Equal(HttpStatusCode.ServiceUnavailable, recoveryLogin.StatusCode);
            Assert.Equal(2, handler.Count);
        }
        finally { System.Security.Cryptography.CryptographicOperations.ZeroMemory(secret); }
    }

    // 驗證備援碼二階段同樣不再外呼。
    [Fact]
    public async Task RecoveryCodeStepNeverCallsOut()
    {
        var handler = new SiteverifyHandler();
        await using var factory = Create(handler);
        using var client = Client(factory);
        await AuthIntegrationTests.SeedAsync(factory);
        await MfaIntegrationTests.EnableFixtureAsync(factory);
        using var login = await LoginAsync(client);
        var challenge = await login.Content.ReadFromJsonAsync<JsonElement>();
        using var verified = await client.PostAsJsonAsync("/api/v1/auth/mfa/verify", new { mfa_token = challenge.GetProperty("mfa_token").GetString(), code = "AABBCCDDEEFF00112233445566778899" });
        Assert.Equal(HttpStatusCode.OK, verified.StatusCode);
        Assert.Equal(1, handler.Count);
    }

    public sealed record Captured(HttpMethod Method, string Uri, string? ContentType, string Body, Dictionary<string, string> Form, string[] Headers);

    // 可控的 Siteverify 替身：記錄收到的內容，並依測試決定回應、延遲或例外。
    public sealed class SiteverifyHandler : HttpMessageHandler
    {
        public ConcurrentQueue<Captured> Requests { get; } = new();
        public Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> Respond { get; init; } = (_, _) => Task.FromResult(Json(200, Success(Hostname, "login")));
        public int Count => Requests.Count;
        public bool Canceled { get; private set; }

        // 產生成功的 Siteverify 本文。
        public static string Success(string hostname, string action) => JsonSerializer.Serialize(new Dictionary<string, object> { ["success"] = true, ["hostname"] = hostname, ["action"] = action });

        // 產生指定狀態碼與本文的 JSON 回應。
        public static HttpResponseMessage Json(int status, string body) => new((HttpStatusCode)status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

        // 記錄請求後交由測試指定的行為回應；取消時標記以供斷言。
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content == null ? "" : await request.Content.ReadAsStringAsync(cancellationToken);
            var form = body.Split('&', StringSplitOptions.RemoveEmptyEntries).Select(pair => pair.Split('=', 2))
                .ToDictionary(pair => Uri.UnescapeDataString(pair[0]), pair => Uri.UnescapeDataString(pair[1].Replace('+', ' ')));
            var headers = request.Headers.Concat(request.Content?.Headers ?? Enumerable.Empty<KeyValuePair<string, IEnumerable<string>>>())
                .Select(header => header.Key + ": " + string.Join(",", header.Value)).ToArray();
            Requests.Enqueue(new(request.Method, request.RequestUri!.ToString(), request.Content?.Headers.ContentType?.MediaType, body, form, headers));
            try { return await Respond(request, cancellationToken); }
            catch (OperationCanceledException) { Canceled = true; throw; }
        }

        // 以條件等待外呼抵達，避免固定延遲。
        public async Task WaitForCountAsync(int count)
        {
            var deadline = DateTime.UtcNow.AddSeconds(10);
            while (Count < count) { Assert.True(DateTime.UtcNow < deadline, "等待外呼逾時"); await Task.Yield(); await Task.Delay(10); }
        }

        // 以條件等待外呼被取消。
        public async Task WaitForCanceledAsync()
        {
            var deadline = DateTime.UtcNow.AddSeconds(10);
            while (!Canceled) { Assert.True(DateTime.UtcNow < deadline, "等待取消逾時"); await Task.Delay(10); }
        }

        // 測試主機的 handler 輪替不可提前釋放共用替身。
        protected override void Dispose(bool disposing) { }
    }
}
