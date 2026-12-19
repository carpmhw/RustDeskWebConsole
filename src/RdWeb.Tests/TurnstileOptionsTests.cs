using System.Collections;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using RdWeb.Api.Cli;
using RdWeb.Api.Configuration;

namespace RdWeb.Tests;

public sealed class TurnstileOptionsTests : IDisposable
{
    private const string SiteKey = "1x00000000000000000000AA";
    private const string Secret = "public-turnstile-secret-marker";
    private readonly string directory = Path.Combine(Path.GetTempPath(), "rdweb-turnstile-" + Guid.NewGuid());

    // 每個測試使用獨立暫存目錄存放秘密檔。
    public TurnstileOptionsTests() => Directory.CreateDirectory(directory);

    // 測試結束後移除暫存秘密檔。
    public void Dispose() => Directory.Delete(directory, true);

    // 以指定設定值建立 Turnstile 選項，未列出的鍵視為未設定。
    private static TurnstileOptions Parse(Dictionary<string, string?> values)
        => TurnstileOptions.FromConfiguration(new ConfigurationBuilder().AddInMemoryCollection(values).Build());

    // 產生一組有效的啟用設定，供各負向案例覆寫單一欄位。
    private static Dictionary<string, string?> Enabled() => new()
    {
        ["TURNSTILE_ENABLED"] = "true",
        ["TURNSTILE_SITE_KEY"] = SiteKey,
        ["TURNSTILE_SECRET_KEY"] = Secret,
        ["TURNSTILE_EXPECTED_HOSTNAME"] = "console.example.test",
    };

    // 驗證未設定或明確 false 時視為停用，且不要求任何其他欄位或秘密檔。
    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("false")]
    [InlineData("FALSE")]
    public void DisabledByDefaultWithoutOtherSettings(string? value)
    {
        var options = Parse(new() { ["TURNSTILE_ENABLED"] = value });
        Assert.False(options.Enabled);
        Assert.Null(options.SiteKey);
    }

    // 驗證啟用時主題預設 auto，主機名稱保留設定值且大小寫皆可。
    [Fact]
    public void EnabledUsesAutoThemeByDefault()
    {
        var options = Parse(Enabled());
        Assert.True(options.Enabled);
        Assert.Equal("auto", options.Theme);
        Assert.Equal(SiteKey, options.SiteKey);
        Assert.Equal("console.example.test", options.ExpectedHostname);
    }

    // 驗證 light／dark 兩個合法主題可被接受。
    [Theory]
    [InlineData("light")]
    [InlineData("dark")]
    public void AcceptsWhitelistedThemes(string theme)
    {
        var values = Enabled(); values["TURNSTILE_THEME"] = theme;
        Assert.Equal(theme, Parse(values).Theme);
    }

    // 驗證無法解析的開關一律拒絕啟動，訊息只指出欄位、不回顯原值。
    [Theory]
    [InlineData("yes")]
    [InlineData("1")]
    [InlineData(" true")]
    [InlineData("public-switch-marker")]
    public void RejectsUnparsableSwitch(string value)
    {
        var error = Assert.Throws<InvalidOperationException>(() => Parse(new() { ["TURNSTILE_ENABLED"] = value }));
        Assert.Contains("TURNSTILE_ENABLED", error.Message);
        Assert.DoesNotContain("public-switch-marker", error.Message);
    }

    // 驗證啟用時缺值、空白、非法主機與主題各自拒絕，訊息只含欄位名稱且不含秘密。
    [Theory]
    [InlineData("TURNSTILE_SITE_KEY", null)]
    [InlineData("TURNSTILE_SITE_KEY", "  ")]
    [InlineData("TURNSTILE_SITE_KEY", "has space")]
    [InlineData("TURNSTILE_SECRET_KEY", null)]
    [InlineData("TURNSTILE_SECRET_KEY", " \t ")]
    [InlineData("TURNSTILE_EXPECTED_HOSTNAME", null)]
    [InlineData("TURNSTILE_EXPECTED_HOSTNAME", "https://console.example.test")]
    [InlineData("TURNSTILE_EXPECTED_HOSTNAME", "console.example.test:443")]
    [InlineData("TURNSTILE_EXPECTED_HOSTNAME", "console.example.test/login")]
    [InlineData("TURNSTILE_EXPECTED_HOSTNAME", "*.example.test")]
    [InlineData("TURNSTILE_EXPECTED_HOSTNAME", "a.example.test,b.example.test")]
    [InlineData("TURNSTILE_EXPECTED_HOSTNAME", "a.example.test b.example.test")]
    [InlineData("TURNSTILE_EXPECTED_HOSTNAME", "console.example.test.")]
    [InlineData("TURNSTILE_EXPECTED_HOSTNAME", "-bad.example.test")]
    [InlineData("TURNSTILE_THEME", "blue")]
    [InlineData("TURNSTILE_THEME", "Dark")]
    public void RejectsInvalidEnabledSettings(string name, string? value)
    {
        var values = Enabled(); values[name] = value;
        var error = Assert.Throws<InvalidOperationException>(() => Parse(values));
        Assert.Contains(name, error.Message);
        Assert.DoesNotContain(Secret, error.Message);
        if (value is { Length: > 3 }) Assert.DoesNotContain(value, error.Message);
    }

    // 驗證停用時即使提供不可讀的秘密檔路徑也不讀取，舊部署升級無須秘密檔。
    [Fact]
    public void DisabledIgnoresSecretFile()
    {
        var environment = new Hashtable { ["TURNSTILE_SECRET_KEY_FILE"] = Path.Combine(directory, "missing") };
        var configuration = new ConfigurationBuilder().AddTurnstileSecretFile(environment).Build();
        Assert.Null(configuration["TURNSTILE_SECRET_KEY"]);
    }

    // 驗證啟用時沿用秘密檔規則讀取並去除單一結尾換行。
    [Fact]
    public void EnabledReadsSecretFile()
    {
        var path = Path.Combine(directory, "turnstile_secret_key");
        File.WriteAllText(path, Secret + "\n");
        var environment = new Hashtable { ["TURNSTILE_ENABLED"] = "true", ["TURNSTILE_SECRET_KEY_FILE"] = path };
        var configuration = new ConfigurationBuilder().AddTurnstileSecretFile(environment).Build();
        Assert.Equal(Secret, configuration["TURNSTILE_SECRET_KEY"]);
    }

    // 驗證啟用時秘密檔不存在、空白或與環境變數衝突皆拒絕，訊息不含路徑與秘密。
    [Theory]
    [InlineData("missing")]
    [InlineData("empty")]
    [InlineData("conflict")]
    public void EnabledRejectsUnusableOrConflictingSecretFile(string scenario)
    {
        var path = Path.Combine(directory, "turnstile_secret_key");
        if (scenario != "missing") File.WriteAllText(path, scenario == "empty" ? "\n" : Secret);
        var environment = new Hashtable { ["TURNSTILE_ENABLED"] = "true", ["TURNSTILE_SECRET_KEY_FILE"] = path };
        if (scenario == "conflict") environment["TURNSTILE_SECRET_KEY"] = "public-env-marker";
        var error = Assert.Throws<InvalidOperationException>(() => new ConfigurationBuilder().AddTurnstileSecretFile(environment).Build());
        Assert.Contains("TURNSTILE_SECRET_KEY", error.Message);
        Assert.DoesNotContain(directory, error.Message);
        Assert.DoesNotContain(Secret, error.Message);
        Assert.DoesNotContain("public-env-marker", error.Message);
    }

    // 驗證開關無法解析時，秘密檔讀取階段同樣拒絕，避免以未知狀態啟動。
    [Fact]
    public void SecretFileStageRejectsInvalidSwitch()
    {
        var error = Assert.Throws<InvalidOperationException>(() => new ConfigurationBuilder().AddTurnstileSecretFile(new Hashtable { ["TURNSTILE_ENABLED"] = "on" }).Build());
        Assert.Contains("TURNSTILE_ENABLED", error.Message);
    }

    // 驗證 Turnstile 秘密不在 CLI 共用讀取清單內，離線維運指令不受其設定影響；命令列也不能傳入此秘密。
    [Fact]
    public async Task CliStaysIndependentOfTurnstileSecret()
    {
        Assert.DoesNotContain("TURNSTILE_SECRET_KEY", SecretFileConfiguration.SecretNames);
        Assert.Equal(2, await CommandDispatcher.ExecuteAsync(["--TURNSTILE_SECRET_KEY=public-cli-fixture"]));
        Assert.Equal(2, await CommandDispatcher.ExecuteAsync(["--urls", "http://localhost:8080", "TURNSTILE_SECRET_KEY=public-cli-fixture"]));
    }

    // 驗證 Web 主機在啟用但設定不完整時拒絕啟動，訊息只指出欄位。
    [Fact]
    public async Task WebHostRefusesToStartWithInvalidSettings()
    {
        await using var factory = new TestApplicationFactory(builder => builder.ConfigureAppConfiguration((_, configuration) => configuration.AddInMemoryCollection(
            new Dictionary<string, string?> { ["TURNSTILE_ENABLED"] = "true", ["TURNSTILE_SITE_KEY"] = SiteKey, ["TURNSTILE_SECRET_KEY"] = Secret })));
        var error = Assert.Throws<InvalidOperationException>(() => factory.CreateClient());
        Assert.Contains("TURNSTILE_EXPECTED_HOSTNAME", error.Message);
        Assert.DoesNotContain(Secret, error.Message);
    }
}
