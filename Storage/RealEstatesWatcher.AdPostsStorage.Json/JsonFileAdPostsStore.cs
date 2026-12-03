using System.Text.Json;
using System.Text.Json.Serialization;
using RealEstatesWatcher.AdPostsStorage.Contracts;
using RealEstatesWatcher.Models;

namespace RealEstatesWatcher.AdPostsStorage.Json;

public sealed class JsonFileAdPostsStore : IRealEstateAdPostsStore
{
    private const int CurrentVersion = 1;

    private static readonly JsonSerializerOptions SerializerOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
        Converters = { new JsonStringEnumConverter() }
    };

    private readonly string _filePath;
    private readonly SemaphoreSlim _gate = new(1, 1);

    public JsonFileAdPostsStore(JsonFileAdPostsStoreSettings settings)
    {
        ArgumentNullException.ThrowIfNull(settings);

        if (string.IsNullOrWhiteSpace(settings.FilePath))
        {
            throw new RealEstateAdPostsStoreException("JSON store file path must not be null or whitespace.");
        }

        var trimmedPath = settings.FilePath.Trim();

        try
        {
            _filePath = Path.GetFullPath(trimmedPath);
        }
        catch (Exception ex)
        {
            throw new RealEstateAdPostsStoreException($"Invalid JSON store file path '{settings.FilePath}'.", ex);
        }

        if (string.IsNullOrEmpty(Path.GetFileName(_filePath)) || Directory.Exists(_filePath))
        {
            throw new RealEstateAdPostsStoreException($"Invalid JSON store file path '{settings.FilePath}'. Path must point to a file, not a directory.");
        }
    }

    public async Task<IReadOnlyCollection<RealEstateAdPost>> LoadAllAsync(CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (Directory.Exists(_filePath))
            {
                throw new RealEstateAdPostsStoreException($"JSON store path '{_filePath}' points to a directory.");
            }

            if (!File.Exists(_filePath))
            {
                return [];
            }

            var envelope = await ReadEnvelopeAsync(cancellationToken).ConfigureAwait(false);
            var posts = new List<RealEstateAdPost>(envelope.Posts!.Count);
            foreach (var dto in envelope.Posts)
            {
                posts.Add(ToModel(dto));
            }

            return posts.AsReadOnly();
        }
        catch (RealEstateAdPostsStoreException)
        {
            throw;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new RealEstateAdPostsStoreException($"Failed to load ad posts from '{_filePath}'.", ex);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task SaveNewPostsAsync(IReadOnlyCollection<RealEstateAdPost> adPosts, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(adPosts);

        if (adPosts.Count == 0)
            return;

        foreach (var post in adPosts)
            ArgumentNullException.ThrowIfNull(post);

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (Directory.Exists(_filePath))
                throw new RealEstateAdPostsStoreException($"JSON store path '{_filePath}' points to a directory.");

            var envelope = File.Exists(_filePath)
                ? await ReadEnvelopeAsync(cancellationToken).ConfigureAwait(false)
                : new StoredAdPostsEnvelope { Version = CurrentVersion, Posts = [] };

            if (!AppendUnseenPosts(envelope.Posts!, adPosts))
                return;

            await WriteEnvelopeAtomicallyAsync(envelope, cancellationToken).ConfigureAwait(false);
        }
        catch (RealEstateAdPostsStoreException)
        {
            throw;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new RealEstateAdPostsStoreException($"Failed to save ad posts to '{_filePath}'.", ex);
        }
        finally
        {
            _gate.Release();
        }
    }

    private static HashSet<string> CollectSeenCanonicalUrls(IEnumerable<StoredAdPostDto> existingPosts)
    {
        var seenCanonicalUrls = new HashSet<string>(StringComparer.Ordinal);
        foreach (var existing in existingPosts)
        {
            if (!string.IsNullOrWhiteSpace(existing.CanonicalUrl))
            {
                seenCanonicalUrls.Add(existing.CanonicalUrl);
            }
            else if (Uri.TryCreate(existing.WebUrl, UriKind.Absolute, out var existingUri))
            {
                seenCanonicalUrls.Add(GetCanonicalUrl(existingUri));
            }
        }

        return seenCanonicalUrls;
    }

    private static bool AppendUnseenPosts(List<StoredAdPostDto> storedPosts, IReadOnlyCollection<RealEstateAdPost> adPosts)
    {
        var seenCanonicalUrls = CollectSeenCanonicalUrls(storedPosts);
        var nowUtc = DateTime.UtcNow;
        var addedAny = false;

        foreach (var post in adPosts)
        {
            var canonicalUrl = GetCanonicalUrl(post.WebUrl);
            if (!seenCanonicalUrls.Add(canonicalUrl))
                continue;

            storedPosts.Add(ToDto(post, canonicalUrl, nowUtc));
            addedAny = true;
        }

        return addedAny;
    }

    private async Task WriteEnvelopeAtomicallyAsync(StoredAdPostsEnvelope envelope, CancellationToken cancellationToken)
    {
        var directory = Path.GetDirectoryName(_filePath);
        if (!string.IsNullOrEmpty(directory))
            Directory.CreateDirectory(directory);

        var tempPath = Path.Combine(
            string.IsNullOrEmpty(directory) ? Path.GetTempPath() : directory,
            $".{Path.GetFileName(_filePath)}.{Guid.NewGuid():N}.tmp");

        try
        {
            await using (var stream = new FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, bufferSize: 4096, useAsync: true))
            {
                await JsonSerializer.SerializeAsync(stream, envelope, SerializerOptions, cancellationToken).ConfigureAwait(false);
                await stream.FlushAsync(cancellationToken).ConfigureAwait(false);
            }

            File.Move(tempPath, _filePath, overwrite: true);
        }
        finally
        {
            TryDeleteTempFile(tempPath);
        }
    }

    private static void TryDeleteTempFile(string tempPath)
    {
        try
        {
            if (File.Exists(tempPath))
                File.Delete(tempPath);
        }
        catch
        {
            // Best-effort cleanup of temp file.
        }
    }

    private async Task<StoredAdPostsEnvelope> ReadEnvelopeAsync(CancellationToken cancellationToken)
    {
        await using var stream = new FileStream(_filePath, FileMode.Open, FileAccess.Read, FileShare.Read, bufferSize: 4096, useAsync: true);
        var envelope = await JsonSerializer.DeserializeAsync<StoredAdPostsEnvelope>(stream, SerializerOptions, cancellationToken).ConfigureAwait(false);

        if (envelope is null || envelope.Version != CurrentVersion || envelope.Posts is null || envelope.Posts.Any(static post => post is null))
        {
            throw new RealEstateAdPostsStoreException(
                $"Unsupported or invalid ad posts store format in '{_filePath}'. Expected version {CurrentVersion}.");
        }

        return envelope;
    }

    private static string GetCanonicalUrl(Uri webUrl) => webUrl.GetLeftPart(UriPartial.Path);

    private static StoredAdPostDto ToDto(RealEstateAdPost post, string canonicalUrl, DateTime firstSeenAtUtc) => new()
    {
        CanonicalUrl = canonicalUrl,
        FirstSeenAtUtc = firstSeenAtUtc,
        AdsPortalName = post.AdsPortalName,
        Title = post.Title,
        Text = post.Text,
        Price = post.Price,
        Address = post.Address,
        WebUrl = post.WebUrl.AbsoluteUri,
        Currency = post.Currency,
        Layout = post.Layout,
        FloorArea = post.FloorArea,
        AdditionalFees = post.AdditionalFees,
        PriceComment = post.PriceComment,
        ImageUrl = post.ImageUrl?.AbsoluteUri,
        PublishTime = post.PublishTime
    };

    private static RealEstateAdPost ToModel(StoredAdPostDto dto)
    {
        ArgumentNullException.ThrowIfNull(dto);

        if (dto.AdsPortalName is null
            || dto.Title is null
            || dto.Text is null
            || dto.Address is null
            || string.IsNullOrWhiteSpace(dto.WebUrl)
            || !Uri.TryCreate(dto.WebUrl, UriKind.Absolute, out var webUrl))
        {
            throw new RealEstateAdPostsStoreException("Stored ad post entry is missing required fields or has an invalid WebUrl.");
        }

        if (!Enum.IsDefined(dto.Currency))
        {
            throw new RealEstateAdPostsStoreException($"Stored ad post entry has an invalid Currency '{dto.Currency}'.");
        }

        if (!Enum.IsDefined(dto.Layout))
        {
            throw new RealEstateAdPostsStoreException($"Stored ad post entry has an invalid Layout '{dto.Layout}'.");
        }

        Uri? imageUrl = null;
        if (!string.IsNullOrWhiteSpace(dto.ImageUrl) && !Uri.TryCreate(dto.ImageUrl, UriKind.Absolute, out imageUrl))
        {
            throw new RealEstateAdPostsStoreException($"Stored ad post entry has an invalid ImageUrl '{dto.ImageUrl}'.");
        }

        return new RealEstateAdPost
        {
            AdsPortalName = dto.AdsPortalName,
            Title = dto.Title,
            Text = dto.Text,
            Price = dto.Price,
            Address = dto.Address,
            WebUrl = webUrl,
            Currency = dto.Currency,
            Layout = dto.Layout,
            FloorArea = dto.FloorArea,
            AdditionalFees = dto.AdditionalFees,
            PriceComment = dto.PriceComment,
            ImageUrl = imageUrl,
            PublishTime = dto.PublishTime
        };
    }

    private sealed class StoredAdPostsEnvelope
    {
        public int Version { get; init; }

        public List<StoredAdPostDto>? Posts { get; init; }
    }

    private sealed class StoredAdPostDto
    {
        public string? CanonicalUrl { get; init; }

        public DateTime FirstSeenAtUtc { get; init; }

        public string? AdsPortalName { get; init; }

        public string? Title { get; init; }

        public string? Text { get; init; }

        public decimal Price { get; init; }

        public string? Address { get; init; }

        public string? WebUrl { get; init; }

        public Currency Currency { get; init; }

        public Layout Layout { get; init; }

        public decimal? FloorArea { get; init; }

        public decimal? AdditionalFees { get; init; }

        public string? PriceComment { get; init; }

        public string? ImageUrl { get; init; }

        public DateTime? PublishTime { get; init; }
    }
}
