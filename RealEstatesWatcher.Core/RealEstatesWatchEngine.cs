using Microsoft.Extensions.Logging;
using System.Timers;
using Timer = System.Timers.Timer;

using RealEstatesWatcher.AdPostsFilters.Contracts;
using RealEstatesWatcher.AdPostsHandlers.Contracts;
using RealEstatesWatcher.AdsPortals.Contracts;
using RealEstatesWatcher.AdPostsStorage.Contracts;
using RealEstatesWatcher.Models;

namespace RealEstatesWatcher.Core;

public class RealEstatesWatchEngine(WatchEngineSettings settings,
                                    ILogger<RealEstatesWatchEngine>? logger = null,
                                    IRealEstateAdPostsStore? adPostsStore = null)
{
    private readonly ISet<IRealEstateAdsPortal> _adsPortals = new HashSet<IRealEstateAdsPortal>();
    private readonly ISet<IRealEstateAdPostsHandler> _handlers = new HashSet<IRealEstateAdPostsHandler>();
    private readonly ISet<IRealEstateAdPostsFilter> _filters = new HashSet<IRealEstateAdPostsFilter>();
    private readonly ISet<RealEstateAdPost> _posts = new HashSet<RealEstateAdPost>();
    private readonly Dictionary<RealEstateAdPost, HashSet<IRealEstateAdPostsHandler>> _pendingDeliveries = new();
    private readonly List<RealEstateAdPost> _postsPendingSave = new();
    private readonly WatchEngineSettings _settings = settings ?? throw new ArgumentNullException(nameof(settings));
    private readonly IRealEstateAdPostsStore? _adPostsStore = adPostsStore;
    private readonly SemaphoreSlim _checkGate = new(1, 1);
    private readonly AsyncLocal<bool> _isInsideCheck = new();
    private readonly object _timerLock = new();

    private volatile Timer? _timer;

    public bool IsRunning => _timer is not null;

    public void RegisterAdsPortal(IRealEstateAdsPortal adsPortal)
    {
        ArgumentNullException.ThrowIfNull(adsPortal);

        if (!_settings.EnableMultiplePortalInstances && _adsPortals.Any(portal => portal.Name == adsPortal.Name))
        {
            logger?.LogWarning("Trying to register already registered ads portal named '{PortalName}'.", adsPortal.Name);
            return;
        }

        // add to watched portals
        _adsPortals.Add(adsPortal);

        logger?.LogInformation("Ads portal '{PortalName}' successfully registered.{NewLine}[URL = {PortalUrl}]", adsPortal.Name, Environment.NewLine, adsPortal.WatchedUrl);
    }

    public void RegisterAdPostsHandler(IRealEstateAdPostsHandler adPostsHandler)
    {
        ArgumentNullException.ThrowIfNull(adPostsHandler);

        if (_handlers.Any(handler => handler.Equals(adPostsHandler)))
        {
            logger?.LogWarning("Trying to register already registered ads posts handler of type '{HandlerName}'.", adPostsHandler.GetType().FullName);
            return;
        }

        // add to registered handlers
        _handlers.Add(adPostsHandler);

        logger?.LogInformation("Ad posts handler of type '{HandlerName}' successfully registered.", adPostsHandler.GetType().FullName);
    }

    public void RegisterAdPostsFilter(IRealEstateAdPostsFilter adPostsFilter)
    {
        ArgumentNullException.ThrowIfNull(adPostsFilter);

        if (_filters.Any(filter => filter.Equals(adPostsFilter)))
        {
            logger?.LogWarning("Trying to register already registered ads posts filter of type '{FilterName}'.", adPostsFilter.GetType().FullName);
            return;
        }

        // add to registered filters
        _filters.Add(adPostsFilter);

        logger?.LogInformation("Ad posts filter of type '{FilterName}' successfully registered.", adPostsFilter.GetType().FullName);
    }

    public async Task StartAsync()
    {
        if (IsRunning)
            throw new RealEstatesWatchEngineException("Watcher is already running.");

        // A stopped check can still finish updating the retry queues before startup begins.
        await _checkGate.WaitAsync().ConfigureAwait(false);
        try
        {
            await StartCoreAsync().ConfigureAwait(false);
        }
        finally
        {
            _checkGate.Release();
        }
    }

    private async Task StartCoreAsync()
    {
        ValidateStartPreconditions();

        var loadedPosts = await LoadPersistedPostsAsync().ConfigureAwait(false);
        var isWarmStart = loadedPosts.Count > 0 || _posts.Count > 0;
        if (_adPostsStore is not null)
        {
            logger?.LogDebug("Loaded {LoadedPostsCount} persisted Ad post(s) from store (warm start: {IsWarmStart}).", loadedPosts.Count, isWarmStart);
        }

        if (_settings.StartCheckAtSpecificTime is not null && !_settings.PerformCheckOnStartup)
        {
            await StartWithDeferredCheckAsync(loadedPosts).ConfigureAwait(false);
            return;
        }

        try
        {
            var posts = await GetFilteredInitialPostsAsync().ConfigureAwait(false);
            if (isWarmStart)
            {
                await CompleteWarmStartAsync(loadedPosts, posts).ConfigureAwait(false);
            }
            else
            {
                await CompleteColdStartAsync(posts).ConfigureAwait(false);
            }
        }
        catch (RealEstateAdsPortalException reapEx)
        {
            throw new RealEstatesWatchEngineException($"Error loading initial Ad posts: {reapEx.Message}", reapEx);
        }
        catch (RealEstateAdPostsHandlerException reaphEx)
        {
            throw new RealEstatesWatchEngineException($"Error notifying Ad post handlers: {reaphEx.Message}", reaphEx);
        }

        StartTimer(CalculateIntervalForNextCheckTime(out var nextCheckTime));

        logger?.LogInformation(
            "Real estates Watcher has been started with initial ads check and periodic checking interval of " +
            "{CheckInterval} minute(s), next check scheduled at {NextCheckTime}.",
            _settings.CheckIntervalMinutes, nextCheckTime);
    }

    private void ValidateStartPreconditions()
    {
        if (IsRunning)
            throw new RealEstatesWatchEngineException("Watcher is already running.");
        if (_adsPortals.Count is 0)
            throw new RealEstatesWatchEngineException("No Ads portals registered for watching.");
        if (_handlers.Count is 0)
            throw new RealEstatesWatchEngineException("No handlers registered for processing Ad posts.");
        if (_settings.CheckIntervalMinutes < 1)
            throw new RealEstatesWatchEngineException("Invalid check interval value: must be at least 1 minute.");
        if (_settings.CheckIntervalMinutes >= int.MaxValue)
            throw new RealEstatesWatchEngineException("Invalid check interval value: too big number.");
    }

    private async Task<IReadOnlyCollection<RealEstateAdPost>> LoadPersistedPostsAsync()
    {
        if (_adPostsStore is null)
            return [];

        try
        {
            return await _adPostsStore.LoadAllAsync().ConfigureAwait(false);
        }
        catch (RealEstateAdPostsStoreException reapsEx)
        {
            throw new RealEstatesWatchEngineException($"Error loading persisted Ad posts: {reapsEx.Message}", reapsEx);
        }
    }

    private async Task StartWithDeferredCheckAsync(IReadOnlyCollection<RealEstateAdPost> loadedPosts)
    {
        await FlushPendingPostsOrThrowAsync().ConfigureAwait(false);
        _posts.UnionWith(loadedPosts);

        // just start timer with initial delay to the next specific time without performing initial check
        var checkInterval = CalculateIntervalForNextCheckTime(out var nextCheck);

        logger?.LogInformation(
            "Real estates Watcher has been started without initial ads check with periodic " +
            "checking interval of {CheckInterval} minute(s), next check at {NextCheckTime}.",
            _settings.CheckIntervalMinutes, nextCheck);

        StartTimer(checkInterval);
    }

    private async Task<IList<RealEstateAdPost>> GetFilteredInitialPostsAsync()
    {
        var posts = await GetCurrentAdsPortalsSnapshot().ConfigureAwait(false);

        if (posts.Count is 0)
            logger?.LogDebug("No initial posts downloaded.");
        else
            logger?.LogDebug("Downloaded initial {PostsCount} post(s) from {PortalsCount} portal(s).", posts.Count, _adsPortals.Count);

        posts = _filters.Aggregate(posts, (current, filter) => filter.Filter(current).ToList());

        if (posts.Count is 0)
            logger?.LogDebug("All downloaded posts have been filtered based on set filters.");
        else
            logger?.LogDebug("Filtered {Count} post(s) from all downloaded posts.", posts.Count);

        return posts;
    }

    private async Task CompleteWarmStartAsync(IReadOnlyCollection<RealEstateAdPost> loadedPosts, IList<RealEstateAdPost> posts)
    {
        var knownPosts = new HashSet<RealEstateAdPost>(_posts);
        knownPosts.UnionWith(loadedPosts);
        var deliveredPosts = await DeliverPendingPostsAsync(posts.Where(post => !knownPosts.Contains(post))).ConfigureAwait(false);

        _posts.UnionWith(loadedPosts);
        _posts.UnionWith(deliveredPosts);

        if (_adPostsStore is not null)
        {
            _postsPendingSave.AddRange(deliveredPosts);
            await FlushPendingPostsOrThrowAsync().ConfigureAwait(false);
        }

        logger?.LogDebug("Warm start completed - delivered {DeliveredPostsCount} unseen Ad post(s).", deliveredPosts.Count);
    }

    private async Task CompleteColdStartAsync(IList<RealEstateAdPost> posts)
    {
        if (posts.Count == 0)
            return;

        foreach (var handler in _handlers.Where(handler => handler.IsEnabled))
        {
            await handler.HandleInitialRealEstateAdPostsAsync(posts).ConfigureAwait(false);
        }

        logger?.LogDebug("Handlers notified about initial posts.");

        _posts.UnionWith(posts);

        if (_adPostsStore is not null)
        {
            _postsPendingSave.AddRange(posts);
            await FlushPendingPostsOrThrowAsync().ConfigureAwait(false);
        }
    }

    private async Task FlushPendingPostsOrThrowAsync()
    {
        if (_adPostsStore is null || _postsPendingSave.Count == 0)
            return;

        try
        {
            await _adPostsStore.SaveNewPostsAsync(_postsPendingSave.ToArray()).ConfigureAwait(false);
            _postsPendingSave.Clear();
        }
        catch (RealEstateAdPostsStoreException reapsEx)
        {
            throw new RealEstatesWatchEngineException($"Error saving Ad posts to store: {reapsEx.Message}", reapsEx);
        }
    }

    public async Task StopAsync()
    {
        lock (_timerLock)
        {
            var timer = _timer ?? throw new RealEstatesWatchEngineException("Watcher is not running.");
            _timer = null;
            DisposeTimer(timer);
        }

        if (!_isInsideCheck.Value)
        {
            await _checkGate.WaitAsync().ConfigureAwait(false);
            try
            {
                if (_adPostsStore is not null)
                    await SavePendingPostsAsync(_adPostsStore).ConfigureAwait(false);
            }
            finally
            {
                _checkGate.Release();
            }
        }

        logger?.LogInformation("Real estates Watcher has been stopped.");
        logger?.LogInformation("------------------------------------------------");
    }

    internal void AdvanceTimerForTests(double millisecondsInterval = 50)
    {
        lock (_timerLock)
        {
            if (_timer is not null)
                _timer.Interval = millisecondsInterval;
        }
    }

    private bool StartTimer(double millisecondsInterval, Timer? elapsedTimer = null)
    {
        lock (_timerLock)
        {
            var previousTimer = _timer;
            if (elapsedTimer is not null && !ReferenceEquals(elapsedTimer, previousTimer))
                return false;

            var timer = new Timer
            {
                AutoReset = false,
                Interval = millisecondsInterval
            };
            timer.Elapsed += Timer_OnElapsed;
            timer.Start();
            _timer = timer;

            if (previousTimer is not null)
                DisposeTimer(previousTimer);

            return true;
        }
    }

    private void DisposeTimer(Timer timer)
    {
        timer.Elapsed -= Timer_OnElapsed;
        timer.Dispose();
    }

    private double CalculateIntervalForNextCheckTime(out DateTime nextCheckTime)
    {
        var now = DateTime.UtcNow;

        if (_settings.StartCheckAtSpecificTime is null)
        {
            nextCheckTime = now.AddMinutes(_settings.CheckIntervalMinutes);
            return TimeSpan.FromMinutes(_settings.CheckIntervalMinutes).TotalMilliseconds;
        }

        nextCheckTime = new DateTime(now.Year, now.Month, now.Day,
            _settings.StartCheckAtSpecificTime.Value.Hour,
            _settings.StartCheckAtSpecificTime.Value.Minute,
            _settings.StartCheckAtSpecificTime.Value.Second,
            DateTimeKind.Utc);

        while (nextCheckTime < now)
        {
            nextCheckTime = nextCheckTime.AddMinutes(_settings.CheckIntervalMinutes);
        }

        // move back if the next check date is too far in the future (more than one interval away)
        while ((nextCheckTime - now).TotalMinutes > _settings.CheckIntervalMinutes)
        {
            nextCheckTime = nextCheckTime.AddMinutes(-_settings.CheckIntervalMinutes);
        }

        return (nextCheckTime - now).TotalMilliseconds;
    }

    private async void Timer_OnElapsed(object? sender, ElapsedEventArgs e)
    {
        await _checkGate.WaitAsync().ConfigureAwait(false);
        try
        {
            if (sender is not Timer elapsedTimer || !ReferenceEquals(elapsedTimer, _timer))
                return;

            _isInsideCheck.Value = true;
            try
            {
                await CheckAdsAsync().ConfigureAwait(false);
            }
            finally
            {
                _isInsideCheck.Value = false;
                var interval = CalculateIntervalForNextCheckTime(out var nextCheckTime);
                if (StartTimer(interval, elapsedTimer))
                    logger?.LogDebug("Next periodic check is scheduled at {NextCheckTime}.", nextCheckTime);
            }
        }
        finally
        {
            _checkGate.Release();
        }
    }

    private async Task CheckAdsAsync()
    {
        logger?.LogInformation("Periodic check started.");

        var allPosts = await GetCurrentAdsPortalsSnapshot().ConfigureAwait(false);
        allPosts = _filters.Aggregate(allPosts, (current, filter) => filter.Filter(current).ToList());

        var newPosts = await DeliverPendingPostsAsync(allPosts.Where(post => !_posts.Contains(post))).ConfigureAwait(false);
        _posts.UnionWith(newPosts);

        if (_adPostsStore is not null)
        {
            _postsPendingSave.AddRange(newPosts);
            await SavePendingPostsAsync(_adPostsStore).ConfigureAwait(false);
        }

        logger?.LogInformation("Periodic check finished - processed {Count} ads.", newPosts.Count);
    }

    private async Task SavePendingPostsAsync(IRealEstateAdPostsStore store)
    {
        if (_postsPendingSave.Count == 0)
            return;

        try
        {
            await store.SaveNewPostsAsync(_postsPendingSave.ToArray()).ConfigureAwait(false);
            _postsPendingSave.Clear();
        }
        catch (RealEstateAdPostsStoreException reapsEx)
        {
            logger?.LogError(reapsEx, "Error saving new Ad posts to store: {ExceptionMessage}", reapsEx.Message);
        }
    }

    private async Task<List<RealEstateAdPost>> DeliverPendingPostsAsync(IEnumerable<RealEstateAdPost> newPosts)
    {
        foreach (var post in newPosts.Where(post => !_pendingDeliveries.ContainsKey(post)))
        {
            _pendingDeliveries.Add(post, _handlers.Where(handler => handler.IsEnabled).ToHashSet());
        }

        if (_pendingDeliveries.Count == 0)
            return [];

        foreach (var handler in _handlers.Where(handler => handler.IsEnabled))
        {
            var pendingPosts = _pendingDeliveries
                .Where(entry => entry.Value.Contains(handler))
                .Select(entry => entry.Key)
                .ToList();
            if (!await TryNotifyHandlerAsync(handler, pendingPosts).ConfigureAwait(false))
                continue;

            foreach (var post in pendingPosts)
            {
                _pendingDeliveries[post].Remove(handler);
            }
        }

        var deliveredPosts = _pendingDeliveries
            .Where(entry => entry.Value.Count == 0)
            .Select(entry => entry.Key)
            .ToList();
        foreach (var post in deliveredPosts)
        {
            _pendingDeliveries.Remove(post);
        }

        return deliveredPosts;
    }

    private async Task<bool> TryNotifyHandlerAsync(IRealEstateAdPostsHandler handler, IList<RealEstateAdPost> adPosts)
    {
        if (adPosts.Count == 0)
            return true;

        try
        {
            if (adPosts.Count == 1)
                await handler.HandleNewRealEstateAdPostAsync(adPosts[0]).ConfigureAwait(false);
            else
                await handler.HandleNewRealEstatesAdPostsAsync(adPosts).ConfigureAwait(false);

            return true;
        }
        catch (RealEstateAdPostsHandlerException reaphEx)
        {
            logger?.LogError(reaphEx, "Error notifying Ad posts Handler '{HandlerName}': {ExceptionMessage}", handler.GetType().FullName, reaphEx.Message);
            return false;
        }
    }

    private async Task<IList<RealEstateAdPost>> GetCurrentAdsPortalsSnapshot()
    {
        var posts = new List<RealEstateAdPost>();

        foreach (var adsPortal in _adsPortals)
        {
            try
            {
                posts.AddRange(await adsPortal.GetLatestRealEstateAdsAsync().ConfigureAwait(false));
            }
            catch (RealEstateAdsPortalException reapEx)
            {
                logger?.LogError(reapEx, "Error downloading new Ad posts from '{PortalName}': {ExceptionMessage}", adsPortal.Name, reapEx.Message);
            }
        }

        return posts;
    }
}
