using System.Collections;
using System.Text;

namespace RdWeb.Api.Configuration;

public static class SecretFileConfiguration
{
    // 允許以 <NAME>_FILE 提供的秘密設定；清單外的 *_FILE 一律忽略。
    public static readonly string[] SecretNames = ["SECRET_KEY", "VAULT_KEY", "BOOTSTRAP_ADMIN_PASSWORD", "ROTATE_OLD_KEY", "ROTATE_NEW_KEY", "RECOVER_ADMIN_PASSWORD"];

    private const int MaxBytes = 4096;

    // 讀取 Docker secrets 等檔案來源並以記憶體設定提供；錯誤訊息只含設定名稱，不回顯路徑或內容。
    public static IConfigurationBuilder AddSecretFiles(this IConfigurationBuilder builder, IDictionary environment)
    {
        var values = new Dictionary<string, string?>();
        foreach (var name in SecretNames)
            if (Read(name, environment) is { } value) values[name] = value;
        return values.Count == 0 ? builder : builder.AddInMemoryCollection(values);
    }

    // Turnstile 秘密只供 Web 程序使用，因此不放進 CLI 也會呼叫的共用清單；
    // 僅在程序環境明確啟用時才讀檔，停用部署即使殘留路徑也不要求檔案存在。
    public static IConfigurationBuilder AddTurnstileSecretFile(this IConfigurationBuilder builder, IDictionary environment)
    {
        if (!TurnstileOptions.ParseEnabled(environment["TURNSTILE_ENABLED"] as string)) return builder;
        return Read("TURNSTILE_SECRET_KEY", environment) is { } value
            ? builder.AddInMemoryCollection(new Dictionary<string, string?> { ["TURNSTILE_SECRET_KEY"] = value })
            : builder;
    }

    // 單一秘密檔的共用規則：與同名環境變數互斥、限制大小、只去除一個結尾換行、拒絕空內容。
    private static string? Read(string name, IDictionary environment)
    {
        if (environment[name + "_FILE"] is not string path) return null;
        if (environment.Contains(name)) throw new InvalidOperationException($"{name} 與 {name}_FILE 不可同時設定。");
        byte[] bytes;
        try
        {
            // 先檢查大小再讀取，避免誤指向大型檔案；IO 例外訊息含路徑，於此邊界轉為安全訊息。
            if (new FileInfo(path).Length > MaxBytes) throw new InvalidOperationException($"{name}_FILE 無法使用。");
            bytes = File.ReadAllBytes(path);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw new InvalidOperationException($"{name}_FILE 無法使用。");
        }
        var value = Encoding.UTF8.GetString(bytes);
        if (value.EndsWith("\r\n", StringComparison.Ordinal)) value = value[..^2];
        else if (value.EndsWith('\n')) value = value[..^1];
        if (value.Length == 0) throw new InvalidOperationException($"{name}_FILE 無法使用。");
        return value;
    }
}
