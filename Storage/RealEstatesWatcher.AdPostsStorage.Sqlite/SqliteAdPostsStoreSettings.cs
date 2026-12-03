namespace RealEstatesWatcher.AdPostsStorage.Sqlite;

public record SqliteAdPostsStoreSettings
{
    public required string DatabasePath { get; init; }
}
