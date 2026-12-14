namespace RdWeb.Api.Data.Entities;

// 本人收藏只存使用者與目標識別，不保存名稱快照；可見性於讀取時重新套用。
public sealed class FavoriteTarget : Entity
{
    public Guid UserId { get; set; }
    public Guid TargetId { get; set; }
}
