using System.Text.Json;
using RdWeb.Api.Configuration;

namespace RdWeb.Api.Security;

public enum TurnstileOutcome { Passed, Invalid, Unavailable }

public sealed class TurnstileVerifier(IHttpClientFactory clients, TurnstileOptions options, ILogger<TurnstileVerifier> logger)
{
    public const string ClientName = "turnstile";
    public const int MaxResponseBytes = 16384;
    public static readonly Uri Endpoint = new("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    public static readonly TimeSpan Timeout = TimeSpan.FromSeconds(5);

    // 上游明確指出本服務設定或其內部有問題的錯誤碼；其他拒絕視為 token 本身無效或重用。
    private static readonly string[] ServiceErrors = ["missing-input-secret", "invalid-input-secret", "internal-error", "bad-request"];

    // 專用 handler：不保存 Cookie、不跟隨重導，TLS 沿用平台預設驗證（不提供自訂憑證回呼）。
    public static SocketsHttpHandler CreateHandler() => new()
    {
        UseCookies = false,
        AllowAutoRedirect = false,
        PooledConnectionLifetime = TimeSpan.FromMinutes(5),
    };

    // 每次登入最多一次外呼、不重試也不快取成功；期限涵蓋連線到讀完本文，並跟隨用戶端取消。
    // 只送 secret 與 response，刻意不送 remoteip 或任何用戶端標頭；日誌只記固定分類，不含 token 或上游原文。
    public async Task<TurnstileOutcome> VerifyAsync(string token, CancellationToken requestAborted)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(requestAborted);
        deadline.CancelAfter(Timeout);
        byte[] body;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, Endpoint)
            { Content = new FormUrlEncodedContent([new("secret", options.Secret!), new("response", token)]) };
            using var response = await clients.CreateClient(ClientName).SendAsync(request, HttpCompletionOption.ResponseContentRead, deadline.Token);
            if (!response.IsSuccessStatusCode) return Unavailable("http_status");
            body = await response.Content.ReadAsByteArrayAsync(deadline.Token);
        }
        catch (OperationCanceledException) when (!requestAborted.IsCancellationRequested) { return Unavailable("timeout"); }
        catch (HttpRequestException) { return Unavailable("network"); }

        JsonDocument document;
        try { document = JsonDocument.Parse(body); }
        catch (JsonException) { return Unavailable("malformed"); }
        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("success", out var success) || success.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                return Unavailable("malformed");
            if (success.ValueKind == JsonValueKind.False)
            {
                var serviceError = root.TryGetProperty("error-codes", out var codes) && codes.ValueKind == JsonValueKind.Array
                    && codes.EnumerateArray().Any(code => code.ValueKind == JsonValueKind.String && code.GetString() is { } value && ServiceErrors.Contains(value));
                return serviceError ? Unavailable("upstream_error") : Invalid("rejected");
            }
            var hostnameMatches = root.TryGetProperty("hostname", out var hostname) && hostname.ValueKind == JsonValueKind.String
                && string.Equals(hostname.GetString(), options.ExpectedHostname, StringComparison.OrdinalIgnoreCase);
            if (!hostnameMatches) return Invalid("hostname");
            var actionMatches = root.TryGetProperty("action", out var action) && action.ValueKind == JsonValueKind.String
                && string.Equals(action.GetString(), TurnstileOptions.Action, StringComparison.Ordinal);
            return actionMatches ? TurnstileOutcome.Passed : Invalid("action");
        }
    }

    // 記錄 token 無效的安全分類，供維運統計失敗率。
    private TurnstileOutcome Invalid(string reason)
    {
        logger.LogInformation("Turnstile 驗證未通過：{Reason}", reason);
        return TurnstileOutcome.Invalid;
    }

    // 記錄服務異常的安全分類，區分逾時、網路、狀態碼、格式與上游錯誤。
    private TurnstileOutcome Unavailable(string reason)
    {
        logger.LogWarning("Turnstile 驗證服務無法使用：{Reason}", reason);
        return TurnstileOutcome.Unavailable;
    }
}
