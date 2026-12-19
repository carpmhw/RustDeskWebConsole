using System.Text.RegularExpressions;

namespace RdWeb.Api.Configuration;

// 刻意不用 record：自動產生的 ToString 會帶出秘密欄位。
public sealed partial class TurnstileOptions
{
    public const string Action = "login";
    public static readonly string[] Themes = ["auto", "light", "dark"];

    public bool Enabled { get; private init; }
    public string? SiteKey { get; private init; }
    public string? Secret { get; private init; }
    public string? ExpectedHostname { get; private init; }
    public string Theme { get; private init; } = "auto";

    // 開關只接受未設定／空字串（停用）與 true／false；其他值無法判定部署意圖，必須拒絕啟動。
    public static bool ParseEnabled(string? raw)
    {
        if (string.IsNullOrEmpty(raw)) return false;
        if (string.Equals(raw, "true", StringComparison.OrdinalIgnoreCase)) return true;
        if (string.Equals(raw, "false", StringComparison.OrdinalIgnoreCase)) return false;
        throw new InvalidOperationException("TURNSTILE_ENABLED 必須是 true 或 false。");
    }

    // 停用時不檢查其他欄位，舊部署無須新增設定；啟用時欄位逐一驗證，錯誤只指出欄位、不回顯值。
    // 預期主機只接受單一精確 DNS 名稱，不依請求 Host 推導，也不連線 Cloudflare 判斷就緒。
    public static TurnstileOptions FromConfiguration(IConfiguration configuration)
    {
        if (!ParseEnabled(configuration["TURNSTILE_ENABLED"])) return new();
        var siteKey = configuration["TURNSTILE_SITE_KEY"];
        if (string.IsNullOrWhiteSpace(siteKey) || siteKey.Length > 256 || siteKey.Any(character => char.IsWhiteSpace(character) || char.IsControl(character)))
            throw new InvalidOperationException("TURNSTILE_SITE_KEY 必須是非空白且不含空白字元的值。");
        var secret = configuration["TURNSTILE_SECRET_KEY"];
        if (string.IsNullOrWhiteSpace(secret)) throw new InvalidOperationException("啟用時必須以 TURNSTILE_SECRET_KEY 或 TURNSTILE_SECRET_KEY_FILE 提供非空白秘密。");
        var hostname = configuration["TURNSTILE_EXPECTED_HOSTNAME"];
        if (hostname == null || !HostnamePattern().IsMatch(hostname))
            throw new InvalidOperationException("TURNSTILE_EXPECTED_HOSTNAME 必須是單一 DNS 主機名稱，不含協定、埠、路徑或萬用字元。");
        var theme = configuration["TURNSTILE_THEME"] ?? "auto";
        if (!Themes.Contains(theme, StringComparer.Ordinal)) throw new InvalidOperationException("TURNSTILE_THEME 只接受 auto、light 或 dark。");
        return new() { Enabled = true, SiteKey = siteKey, Secret = secret, ExpectedHostname = hostname, Theme = theme };
    }

    [GeneratedRegex("^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$")]
    private static partial Regex HostnamePattern();
}
