using Microsoft.Data.Sqlite;
using RealEstatesWatcher.AdPostsStorage.Contracts;
using RealEstatesWatcher.AdPostsStorage.Sqlite;
using RealEstatesWatcher.Models;

namespace RealEstatesWatcher.Tests;

public sealed class SqliteAdPostsStoreTests : IDisposable
{
    private readonly string _directory = Path.Combine(Path.GetTempPath(), $"real-estates-watcher-sqlite-store-tests-{Guid.NewGuid():N}");

    public SqliteAdPostsStoreTests() => Directory.CreateDirectory(_directory);

    [Theory]
    [InlineData(":memory:")]
    [InlineData(" :MEMORY: ")]
    public void Constructor_RejectsInMemoryDatabases(string path)
    {
        var exception = Assert.Throws<RealEstateAdPostsStoreException>(() => CreateStore(path));

        Assert.Contains(":memory:", exception.Message);
    }

    [Fact]
    public async Task LoadAllAsync_CreatesSchemaAndReturnsEmpty_WhenDatabaseIsNew()
    {
        var dbPath = Path.Combine(_directory, "new.db");
        var store = CreateStore(dbPath);

        var loaded = await store.LoadAllAsync();

        Assert.Empty(loaded);
        Assert.True(File.Exists(dbPath));
    }

    [Fact]
    public async Task SaveNewPostsAsync_AndLoadAllAsync_RoundTripsAllFieldsIncludingNullablesAndExactDecimals()
    {
        var dbPath = Path.Combine(_directory, "roundtrip.db");
        var store = CreateStore(dbPath);
        var publishTime = new DateTime(2026, 11, 1, 10, 30, 0, DateTimeKind.Utc);
        var postWithNulls = new RealEstateAdPost
        {
            AdsPortalName = "Test Portal",
            Title = "Spacious 3+kk flat",
            Text = "Full description with details",
            Price = 1234567.89m,
            Address = "Brno-stred",
            WebUrl = CreateExampleUri("ads/roundtrip?utm=1"),
            Currency = Currency.EUR,
            Layout = Layout.ThreePlusKk,
            FloorArea = null,
            AdditionalFees = null,
            PriceComment = "By agreement",
            ImageUrl = null,
            PublishTime = publishTime
        };
        var zeroPricePost = new RealEstateAdPost
        {
            AdsPortalName = "Another Portal",
            Title = "Zero price listing",
            Text = "Listing without price",
            Price = 0m,
            Address = "Prague 5",
            WebUrl = CreateExampleUri("ads/zero"),
            Currency = Currency.Other,
            Layout = Layout.NotSpecified,
            FloorArea = 54.75m,
            AdditionalFees = 2450.50m,
            PriceComment = null,
            ImageUrl = CreateImagesUri("zero.jpg"),
            PublishTime = null
        };

        await store.SaveNewPostsAsync([postWithNulls, zeroPricePost]);
        var loaded = await store.LoadAllAsync();

        Assert.Equal(2, loaded.Count);
        var items = loaded.ToDictionary(p => p.WebUrl.AbsoluteUri);

        var first = items[postWithNulls.WebUrl.AbsoluteUri];
        Assert.Equal(postWithNulls.AdsPortalName, first.AdsPortalName);
        Assert.Equal(postWithNulls.Title, first.Title);
        Assert.Equal(postWithNulls.Text, first.Text);
        Assert.Equal(1234567.89m, first.Price);
        Assert.Equal(Currency.EUR, first.Currency);
        Assert.Equal(Layout.ThreePlusKk, first.Layout);
        Assert.Null(first.FloorArea);
        Assert.Null(first.AdditionalFees);
        Assert.Equal("By agreement", first.PriceComment);
        Assert.Equal(postWithNulls.Address, first.Address);
        Assert.Equal(postWithNulls.WebUrl, first.WebUrl);
        Assert.Null(first.ImageUrl);
        Assert.Equal(publishTime, first.PublishTime);
        Assert.Equal(DateTimeKind.Utc, first.PublishTime?.Kind);

        var second = items[zeroPricePost.WebUrl.AbsoluteUri];
        Assert.Equal(0m, second.Price);
        Assert.Equal(54.75m, second.FloorArea);
        Assert.Equal(2450.50m, second.AdditionalFees);
        Assert.Null(second.PriceComment);
        Assert.Equal(zeroPricePost.ImageUrl, second.ImageUrl);
        Assert.Null(second.PublishTime);
        Assert.Equal(Currency.Other, second.Currency);
        Assert.Equal(Layout.NotSpecified, second.Layout);
    }

    [Fact]
    public async Task SaveNewPostsAsync_IgnoresDuplicateCanonicalUrls()
    {
        var dbPath = Path.Combine(_directory, "dedup.db");
        var store = CreateStore(dbPath);
        const string portalName = "Test portal";
        var original = new RealEstateAdPost
        {
            AdsPortalName = portalName,
            Title = "Original title",
            Text = "Original text",
            Price = 2_500_000m,
            Address = "Prague 1",
            WebUrl = CreateExampleUri("ads/1?ref=1"),
            Currency = Currency.CZK,
            Layout = Layout.TwoPlusKk
        };
        var duplicate = new RealEstateAdPost
        {
            AdsPortalName = portalName,
            Title = "Duplicate title",
            Text = "Duplicate text",
            Price = 2_900_000m,
            Address = "Prague 1",
            WebUrl = CreateExampleUri("ads/1?ref=2"),
            Currency = Currency.CZK,
            Layout = Layout.TwoPlusKk
        };
        var second = new RealEstateAdPost
        {
            AdsPortalName = portalName,
            Title = "Second listing",
            Text = "Second text",
            Price = 3_100_000m,
            Address = "Prague 2",
            WebUrl = CreateExampleUri("ads/2"),
            Currency = Currency.CZK,
            Layout = Layout.ThreePlusOne
        };

        await store.SaveNewPostsAsync([original]);
        await store.SaveNewPostsAsync([duplicate, second]);
        var loaded = await store.LoadAllAsync();

        Assert.Equal(2, loaded.Count);
        var byCanonical = loaded.ToDictionary(p => p.WebUrl.GetLeftPart(UriPartial.Path));
        var kept = byCanonical[CreateExampleUri("ads/1").AbsoluteUri];
        Assert.Equal("Original title", kept.Title);
        Assert.Equal(2_500_000m, kept.Price);
        Assert.Equal(CreateExampleUri("ads/1?ref=1"), kept.WebUrl);
        Assert.True(byCanonical.ContainsKey(CreateExampleUri("ads/2").AbsoluteUri));
    }

    [Fact]
    public async Task SaveNewPostsAsync_CreatesMissingParentDirectory_AndDisposesLocksForDeletion()
    {
        var nestedRoot = Path.Combine(_directory, "nested-root");
        var dbPath = Path.Combine(nestedRoot, "sub", "dir", "posts.db");
        var store = CreateStore(dbPath);

        await store.SaveNewPostsAsync([TestData.CreatePost("nested")]);
        var loaded = await store.LoadAllAsync();

        Assert.Single(loaded);
        Assert.True(File.Exists(dbPath));

        Directory.Delete(nestedRoot, recursive: true);
        Assert.False(Directory.Exists(nestedRoot));
    }

    [Fact]
    public async Task LoadAllAsync_ThrowsStoreException_WhenDatabaseFileIsCorrupted()
    {
        var dbPath = Path.Combine(_directory, "corrupted.db");
        await File.WriteAllBytesAsync(dbPath, "not a valid sqlite database file!"u8.ToArray());
        var store = CreateStore(dbPath);

        await Assert.ThrowsAsync<RealEstateAdPostsStoreException>(() => store.LoadAllAsync());
    }

    [Theory]
    [InlineData(null, "valid-portal", "1000", 1, 1, "ads/1")]
    [InlineData("not-a-valid-uri", "valid-portal", "1000", 1, 1, "ads/2")]
    [InlineData("ads/3", "valid-portal", "not-a-decimal", 1, 1, "ads/3")]
    [InlineData("ads/4", "valid-portal", "1000", null, 1, "ads/4")]
    [InlineData("ads/5", "valid-portal", "1000", 999, 1, "ads/5")]
    [InlineData("ads/6", "valid-portal", "1000", 1, 999, "ads/6")]
    public async Task LoadAllAsync_ThrowsStoreException_WhenAdPostsRowIsCorrupted(
        string? webUrlOrPath,
        string portal,
        string price,
        int? currency,
        int layout,
        string canonicalPath)
    {
        var dbPath = Path.Combine(_directory, $"corrupted-row-{Guid.NewGuid():N}.db");
        var connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = dbPath,
            Pooling = false
        }.ToString();

        var webUrl = webUrlOrPath is null
            ? null
            : webUrlOrPath.StartsWith("ads/", StringComparison.Ordinal)
                ? CreateExampleUri(webUrlOrPath).AbsoluteUri
                : webUrlOrPath;
        var canonicalUrl = CreateExampleUri(canonicalPath).AbsoluteUri;

        await using (var connection = new SqliteConnection(connectionString))
        {
            await connection.OpenAsync();
            await using var command = connection.CreateCommand();
            command.CommandText = """
                CREATE TABLE ad_posts (
                    canonical_url TEXT PRIMARY KEY,
                    ads_portal_name TEXT NOT NULL,
                    title TEXT NOT NULL,
                    text TEXT NOT NULL,
                    price TEXT NOT NULL,
                    currency INTEGER NULL,
                    layout INTEGER NOT NULL,
                    floor_area TEXT NULL,
                    additional_fees TEXT NULL,
                    price_comment TEXT NULL,
                    address TEXT NOT NULL,
                    web_url TEXT NULL,
                    image_url TEXT NULL,
                    publish_time_utc TEXT NULL,
                    first_seen_at_utc TEXT NOT NULL
                );
                INSERT INTO ad_posts (
                    canonical_url, ads_portal_name, title, text, price, currency, layout,
                    address, web_url, first_seen_at_utc
                ) VALUES (
                    $canonical_url, $ads_portal_name, 'Title', 'Text', $price, $currency, $layout,
                    'Prague', $web_url, '2026-11-01T00:00:00.0000000Z'
                );
                """;
            command.Parameters.AddWithValue("$canonical_url", canonicalUrl);
            command.Parameters.AddWithValue("$ads_portal_name", portal);
            command.Parameters.AddWithValue("$price", price);
            command.Parameters.AddWithValue("$currency", (object?)currency ?? DBNull.Value);
            command.Parameters.AddWithValue("$layout", layout);
            command.Parameters.AddWithValue("$web_url", (object?)webUrl ?? DBNull.Value);
            await command.ExecuteNonQueryAsync();
        }

        var store = CreateStore(dbPath);

        await Assert.ThrowsAsync<RealEstateAdPostsStoreException>(() => store.LoadAllAsync());
    }

    [Fact]
    public void Constructor_RejectsDirectoryPaths()
    {
        Assert.Throws<RealEstateAdPostsStoreException>(() => CreateStore(_directory));
        Assert.Throws<RealEstateAdPostsStoreException>(() => CreateStore(_directory + Path.DirectorySeparatorChar));
    }

    [Fact]
    public async Task SaveNewPostsAsync_TrimsWhitespaceAroundDatabasePath()
    {
        var dbPath = Path.Combine(_directory, "trimmed.db");
        var store = CreateStore($"  {dbPath}  ");

        await store.SaveNewPostsAsync([TestData.CreatePost("trimmed")]);

        Assert.True(File.Exists(dbPath));
        Assert.Single(await store.LoadAllAsync());
    }

    public void Dispose()
    {
        if (Directory.Exists(_directory))
        {
            Directory.Delete(_directory, recursive: true);
        }
    }

    private static Uri CreateExampleUri(string relativePathAndQuery) =>
        new(new UriBuilder(Uri.UriSchemeHttps, "example.test").Uri, relativePathAndQuery);

    private static Uri CreateImagesUri(string relativePath) =>
        new(new UriBuilder(Uri.UriSchemeHttps, "images.example.test").Uri, relativePath);

    private static SqliteAdPostsStore CreateStore(string dbPath) =>
        new(new SqliteAdPostsStoreSettings { DatabasePath = dbPath });
}
