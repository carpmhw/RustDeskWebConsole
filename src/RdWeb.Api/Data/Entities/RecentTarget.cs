namespace RdWeb.Api.Data.Entities;

// 本人最近連線：同一使用者與目標只有一列，ConnectedAt 為伺服器 UTC，僅供個人排序、不作稽核證據。
public sealed class RecentTarget : Entity
{
    public Guid UserId { get; set; }
    public Guid TargetId { get; set; }
    public DateTime ConnectedAt { get; set; }
}
