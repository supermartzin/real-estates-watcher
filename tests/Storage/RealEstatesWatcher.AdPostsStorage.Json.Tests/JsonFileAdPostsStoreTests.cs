using RealEstatesWatcher.AdPostsStorage.Contracts;
using RealEstatesWatcher.AdPostsStorage.Json;
using RealEstatesWatcher.Models;

namespace RealEstatesWatcher.Tests;

public sealed class JsonFileAdPostsStoreTests : IDisposable
{
    private readonly string _directory = Path.Combine(Path.GetTempPath(), $"real-estates-watcher-json-store-tests-{Guid.NewGuid():N}");

    public JsonFileAdPostsStoreTests() => Directory.CreateDirectory(_directory);

    [Fact]
    public async Task LoadAllAsync_ReturnsEmpty_WhenFileDoesNotExist()
    {
        var path = Path.Combine(_directory, "missing.json");
        var store = CreateStore(path);

        var loaded = await store.LoadAllAsync();

        Assert.Empty(loaded);
    }

    [Fact]
    public async Task SaveNewPostsAsync_AndLoadAllAsync_RoundTripsAllFieldsIncludingNullablesAndDecimals()
    {
        var path = Path.Combine(_directory, "posts.json");
        var store = CreateStore(path);
        var publishTime = new DateTime(2026, 11, 1, 10, 30, 0, DateTimeKind.Utc);
        var post = new RealEstateAdPost
        {
            AdsPortalName = "Test Portal",
            Title = "Spacious 3+kk flat",
            Text = "Full description with details",
            Price = 1234567.89m,
            Address = "Brno-stred",
            WebUrl = new Uri("https://example.test/ads/roundtrip?utm=1"),
            Currency = Currency.EUR,
            Layout = Layout.ThreePlusKk,
            FloorArea = null,
            AdditionalFees = null,
            PriceComment = "Negotiable",
            ImageUrl = null,
            PublishTime = publishTime
        };

        await store.SaveNewPostsAsync([post]);
        var loaded = await store.LoadAllAsync();

        var roundTripped = Assert.Single(loaded);
        Assert.Equal(post.AdsPortalName, roundTripped.AdsPortalName);
        Assert.Equal(post.Title, roundTripped.Title);
        Assert.Equal(post.Text, roundTripped.Text);
        Assert.Equal(1234567.89m, roundTripped.Price);
        Assert.Equal(post.Address, roundTripped.Address);
        Assert.Equal(post.WebUrl, roundTripped.WebUrl);
        Assert.Equal(Currency.EUR, roundTripped.Currency);
        Assert.Equal(Layout.ThreePlusKk, roundTripped.Layout);
        Assert.Null(roundTripped.FloorArea);
        Assert.Null(roundTripped.AdditionalFees);
        Assert.Equal("Negotiable", roundTripped.PriceComment);
        Assert.Null(roundTripped.ImageUrl);
        Assert.Equal(publishTime, roundTripped.PublishTime);
        Assert.Equal(DateTimeKind.Utc, roundTripped.PublishTime?.Kind);
    }

    [Fact]
    public async Task SaveNewPostsAsync_DeduplicatesByCanonicalUrl_PreservingFirstSeenEntry()
    {
        var path = Path.Combine(_directory, "dedup.json");
        var store = CreateStore(path);
        var firstSeen = new RealEstateAdPost
        {
            AdsPortalName = "Test portal",
            Title = "First seen title",
            Text = "Original text",
            Price = 2_500_000m,
            Address = "Prague 1",
            WebUrl = new Uri("https://example.test/ads/1?source=a"),
            Currency = Currency.CZK,
            Layout = Layout.TwoPlusKk
        };
        var duplicateWithDifferentQuery = new RealEstateAdPost
        {
            AdsPortalName = "Test portal",
            Title = "Updated duplicate title",
            Text = "Duplicate text",
            Price = 2_600_000m,
            Address = "Prague 1",
            WebUrl = new Uri("https://example.test/ads/1?source=b"),
            Currency = Currency.CZK,
            Layout = Layout.TwoPlusKk
        };
        var secondPost = new RealEstateAdPost
        {
            AdsPortalName = "Test portal",
            Title = "Second listing",
            Text = "Second text",
            Price = 3_100_000m,
            Address = "Prague 2",
            WebUrl = new Uri("https://example.test/ads/2"),
            Currency = Currency.CZK,
            Layout = Layout.ThreePlusOne
        };

        await store.SaveNewPostsAsync([firstSeen]);
        await store.SaveNewPostsAsync([duplicateWithDifferentQuery, secondPost]);
        var loaded = await store.LoadAllAsync();

        Assert.Equal(2, loaded.Count);
        var items = loaded.ToArray();
        Assert.Equal("First seen title", items[0].Title);
        Assert.Equal(new Uri("https://example.test/ads/1?source=a"), items[0].WebUrl);
        Assert.Equal(new Uri("https://example.test/ads/2"), items[1].WebUrl);
    }

    [Fact]
    public async Task SaveNewPostsAsync_CreatesMissingParentDirectory_AndDoesNothingWhenBatchEmpty()
    {
        var emptyBatchPath = Path.Combine(_directory, "never-created", "empty.json");
        var emptyStore = CreateStore(emptyBatchPath);

        await emptyStore.SaveNewPostsAsync([]);

        Assert.False(File.Exists(emptyBatchPath));
        Assert.False(Directory.Exists(Path.GetDirectoryName(emptyBatchPath)!));

        var nestedPath = Path.Combine(_directory, "nested", "dir", "posts.json");
        var store = CreateStore(nestedPath);

        await store.SaveNewPostsAsync([TestData.CreatePost("nested")]);

        Assert.True(File.Exists(nestedPath));
        var loaded = await store.LoadAllAsync();
        Assert.Single(loaded);
    }

    [Fact]
    public async Task LoadAllAsync_ThrowsStoreException_WhenJsonMalformedOrEmptyOrUnsupportedVersion()
    {
        var payloads = new[]
        {
            string.Empty,
            "{broken",
            """{"version":99,"posts":[]}"""
        };

        for (var i = 0; i < payloads.Length; i++)
        {
            var path = Path.Combine(_directory, $"invalid-{i}.json");
            await File.WriteAllTextAsync(path, payloads[i]);
            var store = CreateStore(path);

            await Assert.ThrowsAsync<RealEstateAdPostsStoreException>(() => store.LoadAllAsync());
        }
    }

    [Fact]
    public async Task SaveNewPostsAsync_ThrowsArgumentNullException_WhenBatchContainsNullElement()
    {
        var path = Path.Combine(_directory, "null-element.json");
        var store = CreateStore(path);

        await Assert.ThrowsAsync<ArgumentNullException>(() => store.SaveNewPostsAsync([null!]));
        Assert.False(File.Exists(path));
    }

    [Fact]
    public async Task SaveNewPostsAsync_SerializesAbsoluteUri_AndRoundTripsPercentEncodedUrls()
    {
        var path = Path.Combine(_directory, "encoded-urls.json");
        var store = CreateStore(path);
        var post = new RealEstateAdPost
        {
            AdsPortalName = "Test portal",
            Title = "Encoded URL listing",
            Text = "Listing text",
            Price = 1_500_000m,
            Address = "Prague",
            WebUrl = new Uri("https://example.test/ads/byt%203%2Bkk?q=a%20b"),
            ImageUrl = new Uri("https://images.example.test/img%201.jpg"),
            Currency = Currency.CZK,
            Layout = Layout.ThreePlusKk
        };

        await store.SaveNewPostsAsync([post]);
        var json = await File.ReadAllTextAsync(path);
        var loaded = await store.LoadAllAsync();

        Assert.Contains(post.WebUrl.AbsoluteUri, json, StringComparison.Ordinal);
        Assert.Contains(post.ImageUrl.AbsoluteUri, json, StringComparison.Ordinal);
        var roundTripped = Assert.Single(loaded);
        Assert.Equal(post.WebUrl, roundTripped.WebUrl);
        Assert.Equal(post.ImageUrl, roundTripped.ImageUrl);
    }

    [Fact]
    public void Constructor_RejectsDirectoryPaths()
    {
        Assert.Throws<RealEstateAdPostsStoreException>(() => CreateStore(_directory));
        Assert.Throws<RealEstateAdPostsStoreException>(() => CreateStore(_directory + Path.DirectorySeparatorChar));
    }

    [Fact]
    public async Task SaveNewPostsAsync_TrimsWhitespaceAroundFilePath()
    {
        var path = Path.Combine(_directory, "trimmed.json");
        var store = CreateStore($"  {path}  ");

        await store.SaveNewPostsAsync([TestData.CreatePost("trimmed")]);

        Assert.True(File.Exists(path));
        Assert.Single(await store.LoadAllAsync());
    }

    [Theory]
    [InlineData(999, 3)]
    [InlineData(0, 999)]
    public async Task LoadAllAsync_ThrowsStoreException_WhenEnumValueIsOutOfRange(int currency, int layout)
    {
        var path = Path.Combine(_directory, $"invalid-enum-{currency}-{layout}.json");
        var json = $$"""
            {
              "version": 1,
              "posts": [
                {
                  "canonicalUrl": "https://example.test/ads/1",
                  "firstSeenAtUtc": "2026-11-01T00:00:00Z",
                  "adsPortalName": "Portal",
                  "title": "Title",
                  "text": "Text",
                  "price": 1000,
                  "address": "Prague",
                  "webUrl": "https://example.test/ads/1",
                  "currency": {{currency}},
                  "layout": {{layout}}
                }
              ]
            }
            """;
        await File.WriteAllTextAsync(path, json);
        var store = CreateStore(path);

        await Assert.ThrowsAsync<RealEstateAdPostsStoreException>(() => store.LoadAllAsync());
    }

    public void Dispose()
    {
        if (Directory.Exists(_directory))
            Directory.Delete(_directory, recursive: true);
    }

    private static JsonFileAdPostsStore CreateStore(string path) =>
        new(new JsonFileAdPostsStoreSettings { FilePath = path });
}
