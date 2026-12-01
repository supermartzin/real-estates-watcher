using RealEstatesWatcher.Models;

namespace RealEstatesWatcher.AdPostsStorage.Contracts;

public interface IRealEstateAdPostsStore
{
    Task<IReadOnlyCollection<RealEstateAdPost>> LoadAllAsync(CancellationToken cancellationToken = default);

    Task SaveNewPostsAsync(IReadOnlyCollection<RealEstateAdPost> adPosts, CancellationToken cancellationToken = default);
}
