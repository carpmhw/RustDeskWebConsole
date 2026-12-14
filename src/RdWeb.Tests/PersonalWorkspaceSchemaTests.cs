using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using RdWeb.Api.Data;
using RdWeb.Api.Data.Entities;

namespace RdWeb.Tests;

public sealed class PersonalWorkspaceSchemaTests
{
    // 既有庫從上一版升級後原目標資料不變；新表以 (使用者, 目標) 唯一，目標或使用者刪除時個人資料一併清除。
    [Fact]
    public async Task UpgradeKeepsTargetsAndEnforcesPersonalKeys()
    {
        var directory = Path.Combine(Path.GetTempPath(), "rdweb-workspace-" + Guid.NewGuid()); Directory.CreateDirectory(directory);
        var path = Path.Combine(directory, "app.db");
        try
        {
            var owner = Guid.NewGuid(); var other = Guid.NewGuid(); var server = Guid.NewGuid(); var kept = Guid.NewGuid(); var removed = Guid.NewGuid();
            await using (var database = new AppDbContext(AppDbContextFactory.CreateOptions(path)))
            {
                await database.GetService<Microsoft.EntityFrameworkCore.Migrations.IMigrator>().MigrateAsync("20261108020032_PasswordChangeRequired");
                var now = DateTime.UtcNow;
                foreach (var (id, name) in new[] { (owner, "owner"), (other, "other") })
                    await database.Database.ExecuteSqlInterpolatedAsync($"INSERT INTO users (id, username, normalized_username, password_hash, role, is_active, auth_version, failed_login_count, password_change_required, created_at, updated_at, version) VALUES ({id}, {name}, {name.ToUpperInvariant()}, {"public-test-hash"}, {"operator"}, {true}, {1}, {0}, {false}, {now}, {now}, {1})");
                await database.Database.ExecuteSqlInterpolatedAsync($"INSERT INTO rustdesk_servers (id, name, id_server, relay_server, public_key, transport, enabled, allow_private_network, created_at, updated_at, version) VALUES ({server}, {"fixture"}, {"server.example:21116"}, {"relay.example:21117"}, {Convert.ToBase64String(new byte[32])}, {"tcp"}, {true}, {false}, {now}, {now}, {1})");
                foreach (var (id, name) in new[] { (kept, "kept"), (removed, "removed") })
                    await database.Database.ExecuteSqlInterpolatedAsync($"INSERT INTO targets (id, server_id, name, rust_desk_id, tags, created_by, created_at, updated_at, version) VALUES ({id}, {server}, {name}, {name + "-id"}, {"[]"}, {owner}, {now}, {now}, {1})");
            }
            await using (var database = new AppDbContext(AppDbContextFactory.CreateOptions(path)))
            {
                await database.Database.MigrateAsync();
                var target = await database.Targets.AsNoTracking().SingleAsync(item => item.Id == kept);
                Assert.Equal(("kept", "kept-id", 1), (target.Name, target.RustDeskId, target.Version));
                database.FavoriteTargets.AddRange(new FavoriteTarget { UserId = owner, TargetId = kept }, new FavoriteTarget { UserId = owner, TargetId = removed }, new FavoriteTarget { UserId = other, TargetId = kept });
                database.RecentTargets.AddRange(new RecentTarget { UserId = owner, TargetId = removed, ConnectedAt = DateTime.UtcNow }, new RecentTarget { UserId = other, TargetId = kept, ConnectedAt = DateTime.UtcNow });
                await database.SaveChangesAsync();
                database.FavoriteTargets.Add(new FavoriteTarget { UserId = owner, TargetId = kept });
                await Assert.ThrowsAsync<DbUpdateException>(() => database.SaveChangesAsync()); database.ChangeTracker.Clear();
                database.RecentTargets.Add(new RecentTarget { UserId = owner, TargetId = removed, ConnectedAt = DateTime.UtcNow });
                await Assert.ThrowsAsync<DbUpdateException>(() => database.SaveChangesAsync()); database.ChangeTracker.Clear();
                database.FavoriteTargets.Add(new FavoriteTarget { UserId = owner, TargetId = Guid.NewGuid() });
                await Assert.ThrowsAsync<DbUpdateException>(() => database.SaveChangesAsync()); database.ChangeTracker.Clear();
                await database.Targets.Where(item => item.Id == removed).ExecuteDeleteAsync();
                Assert.Equal(2, await database.FavoriteTargets.CountAsync()); Assert.Equal(1, await database.RecentTargets.CountAsync());
                await database.FavoriteTargets.Where(item => item.UserId == owner).ExecuteDeleteAsync();
                await database.Targets.ExecuteDeleteAsync();
                await database.Users.Where(item => item.Id == other).ExecuteDeleteAsync();
                Assert.Equal(0, await database.FavoriteTargets.CountAsync()); Assert.Equal(0, await database.RecentTargets.CountAsync());
                Assert.Equal(1, await database.Users.CountAsync());
            }
        }
        finally { SqliteConnection.ClearAllPools(); Directory.Delete(directory, true); }
    }

    // 空庫一次套用全部 migration 即有兩張個人表，且查詢可用。
    [Fact]
    public async Task EmptyDatabaseCreatesPersonalTables()
    {
        var directory = Path.Combine(Path.GetTempPath(), "rdweb-workspace-empty-" + Guid.NewGuid()); var path = Path.Combine(directory, "app.db");
        try
        {
            await DatabaseInitializer.InitializeAsync(new(path));
            await using var database = new AppDbContext(AppDbContextFactory.CreateOptions(path));
            Assert.Empty(await database.Database.GetPendingMigrationsAsync());
            Assert.Equal(0, await database.FavoriteTargets.CountAsync()); Assert.Equal(0, await database.RecentTargets.CountAsync());
        }
        finally { SqliteConnection.ClearAllPools(); if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }
}
