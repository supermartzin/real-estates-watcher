using System.Globalization;
using Microsoft.Data.Sqlite;
using RealEstatesWatcher.AdPostsStorage.Contracts;
using RealEstatesWatcher.Models;

namespace RealEstatesWatcher.AdPostsStorage.Sqlite;

public sealed class SqliteAdPostsStore : IRealEstateAdPostsStore
{
    private const string CreateTableSql = """
        CREATE TABLE IF NOT EXISTS ad_posts (
            canonical_url TEXT PRIMARY KEY,
            ads_portal_name TEXT NOT NULL,
            title TEXT NOT NULL,
            text TEXT NOT NULL,
            price TEXT NOT NULL,
            currency INTEGER NOT NULL,
            layout INTEGER NOT NULL,
            floor_area TEXT NULL,
            additional_fees TEXT NULL,
            price_comment TEXT NULL,
            address TEXT NOT NULL,
            web_url TEXT NOT NULL,
            image_url TEXT NULL,
            publish_time_utc TEXT NULL,
            first_seen_at_utc TEXT NOT NULL
        );
        """;

    private const string SelectAllSql = """
        SELECT
            ads_portal_name,
            title,
            text,
            price,
            currency,
            layout,
            floor_area,
            additional_fees,
            price_comment,
            address,
            web_url,
            image_url,
            publish_time_utc
        FROM ad_posts;
        """;

    private const string InsertIgnoreSql = """
        INSERT OR IGNORE INTO ad_posts (
            canonical_url,
            ads_portal_name,
            title,
            text,
            price,
            currency,
            layout,
            floor_area,
            additional_fees,
            price_comment,
            address,
            web_url,
            image_url,
            publish_time_utc,
            first_seen_at_utc
        ) VALUES (
            $canonical_url,
            $ads_portal_name,
            $title,
            $text,
            $price,
            $currency,
            $layout,
            $floor_area,
            $additional_fees,
            $price_comment,
            $address,
            $web_url,
            $image_url,
            $publish_time_utc,
            $first_seen_at_utc
        );
        """;

    private readonly string _databasePath;
    private readonly string _connectionString;
    private readonly SemaphoreSlim _gate = new(1, 1);

    public SqliteAdPostsStore(SqliteAdPostsStoreSettings settings)
    {
        ArgumentNullException.ThrowIfNull(settings);

        if (string.IsNullOrWhiteSpace(settings.DatabasePath))
        {
            throw new RealEstateAdPostsStoreException("SQLite database path must not be null or whitespace.");
        }

        var trimmedPath = settings.DatabasePath.Trim();
        if (string.Equals(trimmedPath, ":memory:", StringComparison.OrdinalIgnoreCase))
        {
            throw new RealEstateAdPostsStoreException("SQLite ad posts storage requires a database file path. The ':memory:' database does not persist ads.");
        }

        try
        {
            _databasePath = Path.GetFullPath(trimmedPath);
        }
        catch (Exception ex)
        {
            throw new RealEstateAdPostsStoreException($"Invalid SQLite database path '{settings.DatabasePath}'.", ex);
        }

        if (string.IsNullOrEmpty(Path.GetFileName(_databasePath)) || Directory.Exists(_databasePath))
        {
            throw new RealEstateAdPostsStoreException($"Invalid SQLite database path '{settings.DatabasePath}'. Path must point to a file, not a directory.");
        }

        _connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = _databasePath,
            Pooling = false
        }.ToString();
    }

    public async Task<IReadOnlyCollection<RealEstateAdPost>> LoadAllAsync(CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (Directory.Exists(_databasePath))
            {
                throw new RealEstateAdPostsStoreException($"SQLite database path '{_databasePath}' points to a directory.");
            }

            EnsureParentDirectoryExists();

            await using var connection = new SqliteConnection(_connectionString);
            await connection.OpenAsync(cancellationToken).ConfigureAwait(false);
            await EnsureSchemaAsync(connection, cancellationToken).ConfigureAwait(false);

            await using var command = connection.CreateCommand();
            command.CommandText = SelectAllSql;

            await using var reader = await command.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            var posts = new List<RealEstateAdPost>();
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                posts.Add(ReadPost(reader));
            }

            return posts.AsReadOnly();
        }
        catch (RealEstateAdPostsStoreException)
        {
            throw;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new RealEstateAdPostsStoreException($"Failed to load ad posts from SQLite database '{_databasePath}'.", ex);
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
        {
            return;
        }

        foreach (var post in adPosts)
        {
            ArgumentNullException.ThrowIfNull(post);
        }

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (Directory.Exists(_databasePath))
            {
                throw new RealEstateAdPostsStoreException($"SQLite database path '{_databasePath}' points to a directory.");
            }

            EnsureParentDirectoryExists();

            await using var connection = new SqliteConnection(_connectionString);
            await connection.OpenAsync(cancellationToken).ConfigureAwait(false);
            await EnsureSchemaAsync(connection, cancellationToken).ConfigureAwait(false);

            await using var transaction = (SqliteTransaction)await connection.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
            await using var command = connection.CreateCommand();
            command.Transaction = transaction;
            command.CommandText = InsertIgnoreSql;

            var canonicalUrlParam = command.Parameters.Add("$canonical_url", SqliteType.Text);
            var adsPortalNameParam = command.Parameters.Add("$ads_portal_name", SqliteType.Text);
            var titleParam = command.Parameters.Add("$title", SqliteType.Text);
            var textParam = command.Parameters.Add("$text", SqliteType.Text);
            var priceParam = command.Parameters.Add("$price", SqliteType.Text);
            var currencyParam = command.Parameters.Add("$currency", SqliteType.Integer);
            var layoutParam = command.Parameters.Add("$layout", SqliteType.Integer);
            var floorAreaParam = command.Parameters.Add("$floor_area", SqliteType.Text);
            var additionalFeesParam = command.Parameters.Add("$additional_fees", SqliteType.Text);
            var priceCommentParam = command.Parameters.Add("$price_comment", SqliteType.Text);
            var addressParam = command.Parameters.Add("$address", SqliteType.Text);
            var webUrlParam = command.Parameters.Add("$web_url", SqliteType.Text);
            var imageUrlParam = command.Parameters.Add("$image_url", SqliteType.Text);
            var publishTimeUtcParam = command.Parameters.Add("$publish_time_utc", SqliteType.Text);
            var firstSeenAtUtcParam = command.Parameters.Add("$first_seen_at_utc", SqliteType.Text);

            var firstSeenAtUtc = DateTime.UtcNow.ToString("O", CultureInfo.InvariantCulture);

            foreach (var post in adPosts)
            {
                canonicalUrlParam.Value = GetCanonicalUrl(post.WebUrl);
                adsPortalNameParam.Value = post.AdsPortalName;
                titleParam.Value = post.Title;
                textParam.Value = post.Text;
                priceParam.Value = FormatDecimal(post.Price);
                currencyParam.Value = (int)post.Currency;
                layoutParam.Value = (int)post.Layout;
                floorAreaParam.Value = post.FloorArea.HasValue ? FormatDecimal(post.FloorArea.Value) : DBNull.Value;
                additionalFeesParam.Value = post.AdditionalFees.HasValue ? FormatDecimal(post.AdditionalFees.Value) : DBNull.Value;
                priceCommentParam.Value = (object?)post.PriceComment ?? DBNull.Value;
                addressParam.Value = post.Address;
                webUrlParam.Value = post.WebUrl.AbsoluteUri;
                imageUrlParam.Value = (object?)post.ImageUrl?.AbsoluteUri ?? DBNull.Value;
                publishTimeUtcParam.Value = post.PublishTime.HasValue
                    ? FormatDateTime(post.PublishTime.Value)
                    : DBNull.Value;
                firstSeenAtUtcParam.Value = firstSeenAtUtc;

                await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
            }

            await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (RealEstateAdPostsStoreException)
        {
            throw;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new RealEstateAdPostsStoreException($"Failed to save ad posts to SQLite database '{_databasePath}'.", ex);
        }
        finally
        {
            _gate.Release();
        }
    }

    private void EnsureParentDirectoryExists()
    {
        var directory = Path.GetDirectoryName(_databasePath);
        if (!string.IsNullOrEmpty(directory))
        {
            Directory.CreateDirectory(directory);
        }
    }

    private static async Task EnsureSchemaAsync(SqliteConnection connection, CancellationToken cancellationToken)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = CreateTableSql;
        await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private static RealEstateAdPost ReadPost(SqliteDataReader reader)
    {
        try
        {
            var webUrlString = reader.GetString(10);
            if (!Uri.TryCreate(webUrlString, UriKind.Absolute, out var webUrl))
            {
                throw new RealEstateAdPostsStoreException($"Stored ad post entry has an invalid web_url '{webUrlString}'.");
            }

            Uri? imageUrl = null;
            if (!reader.IsDBNull(11))
            {
                var imageUrlString = reader.GetString(11);
                if (!Uri.TryCreate(imageUrlString, UriKind.Absolute, out imageUrl))
                {
                    throw new RealEstateAdPostsStoreException($"Stored ad post entry has an invalid image_url '{imageUrlString}'.");
                }
            }

            var currency = (Currency)reader.GetInt32(4);
            if (!Enum.IsDefined(currency))
            {
                throw new RealEstateAdPostsStoreException($"Stored ad post entry has an invalid currency '{(int)currency}'.");
            }

            var layout = (Layout)reader.GetInt32(5);
            if (!Enum.IsDefined(layout))
            {
                throw new RealEstateAdPostsStoreException($"Stored ad post entry has an invalid layout '{(int)layout}'.");
            }

            return new RealEstateAdPost
            {
                AdsPortalName = reader.GetString(0),
                Title = reader.GetString(1),
                Text = reader.GetString(2),
                Price = ParseDecimal(reader.GetString(3)),
                Currency = currency,
                Layout = layout,
                FloorArea = reader.IsDBNull(6) ? null : ParseDecimal(reader.GetString(6)),
                AdditionalFees = reader.IsDBNull(7) ? null : ParseDecimal(reader.GetString(7)),
                PriceComment = reader.IsDBNull(8) ? null : reader.GetString(8),
                Address = reader.GetString(9),
                WebUrl = webUrl,
                ImageUrl = imageUrl,
                PublishTime = reader.IsDBNull(12) ? null : ParseDateTime(reader.GetString(12))
            };
        }
        catch (Exception ex) when (ex is FormatException or OverflowException or ArgumentOutOfRangeException or InvalidCastException or InvalidOperationException)
        {
            throw new RealEstateAdPostsStoreException("Stored ad post entry contains malformed data.", ex);
        }
    }

    private static string GetCanonicalUrl(Uri webUrl) => webUrl.GetLeftPart(UriPartial.Path);

    private static string FormatDecimal(decimal value) => value.ToString(CultureInfo.InvariantCulture);

    private static decimal ParseDecimal(string value) => decimal.Parse(value, CultureInfo.InvariantCulture);

    private static string FormatDateTime(DateTime value)
    {
        var normalized = value.Kind == DateTimeKind.Local ? value.ToUniversalTime() : value;
        return normalized.ToString("O", CultureInfo.InvariantCulture);
    }

    private static DateTime ParseDateTime(string value) =>
        DateTime.Parse(value, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind);
}
