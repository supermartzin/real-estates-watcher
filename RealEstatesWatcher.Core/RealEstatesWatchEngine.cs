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
    private readonly WatchEngineSettings _settings = settings ?? throw new ArgumentNullException(nameof(settings));
    private readonly IRealEstateAdPostsStore? _adPostsStore = adPostsStore;

    private Timer? _timer;

    public bool IsRunning { get; private set; }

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
        if (_adsPortals.Count is 0)
            throw new RealEstatesWatchEngineException("No Ads portals registered for watching.");
        if (_handlers.Count is 0)
            throw new RealEstatesWatchEngineException("No handlers registered for processing Ad posts.");
        if (_settings.CheckIntervalMinutes < 1)
            throw new RealEstatesWatchEngineException("Invalid check interval value: must be at least 1 minute.");
        if (_settings.CheckIntervalMinutes >= int.MaxValue)
            throw new RealEstatesWatchEngineException("Invalid check interval value: too big number.");

        IReadOnlyCollection<RealEstateAdPost> loadedPosts = [];
        if (_adPostsStore is not null)
        {
            try
            {
                loadedPosts = await _adPostsStore.LoadAllAsync().ConfigureAwait(false);
                logger?.LogDebug("Loaded {LoadedPostsCount} persisted Ad post(s) from store (warm start: {IsWarmStart}).", loadedPosts.Count, loadedPosts.Count > 0);
            }
            catch (RealEstateAdPostsStoreException reapsEx)
            {
                throw new RealEstatesWatchEngineException($"Error loading persisted Ad posts: {reapsEx.Message}", reapsEx);
            }
        }

        var isWarmStart = loadedPosts.Count > 0;

        if (_settings.StartCheckAtSpecificTime is not null && !_settings.PerformCheckOnStartup)
        {
            foreach (var post in loadedPosts)
            {
                _posts.Add(post);
            }

            // just start timer with initial delay to the next specific time without performing initial check
            var checkInterval = CalculateIntervalForNextCheckTime(out var nextCheck);

            logger?.LogInformation(
                "Real estates Watcher has been started without initial ads check with periodic " +
                "checking interval of {CheckInterval} minute(s), next check at {NextCheckTime}.",
                _settings.CheckIntervalMinutes, nextCheck);
            
            StartTimer(checkInterval);
            
            IsRunning = true;
            
            return;
        }

        try
        {
            // make initial load of posts
            var posts = await GetCurrentAdsPortalsSnapshot().ConfigureAwait(false);

            if (posts.Count is 0)
            {
                logger?.LogDebug("No initial posts downloaded.");
            }
            else
            {
                logger?.LogDebug("Downloaded initial {PostsCount} post(s) from {PortalsCount} portal(s).", posts.Count, _adsPortals.Count);
            }

            // run posts through filters
            posts = _filters.Aggregate(posts, (current, filter) => filter.Filter(current).ToList());

            if (posts.Count is 0)
            {
                logger?.LogDebug("All downloaded posts have been filtered based on set filters.");
            }
            else
            {
                logger?.LogDebug("Filtered {Count} post(s) from all downloaded posts.", posts.Count);
            }

            if (isWarmStart)
            {
                var knownPosts = new HashSet<RealEstateAdPost>(_posts);
                knownPosts.UnionWith(loadedPosts);
                var newPosts = posts.Where(knownPosts.Add).ToList();

                await NotifyNewPostsAsync(newPosts).ConfigureAwait(false);

                if (_adPostsStore is not null && newPosts.Count > 0)
                {
                    await _adPostsStore.SaveNewPostsAsync(newPosts).ConfigureAwait(false);
                }

                foreach (var post in loadedPosts)
                {
                    _posts.Add(post);
                }

                foreach (var post in newPosts)
                {
                    _posts.Add(post);
                }

                logger?.LogDebug("Warm start completed - found {NewPostsCount} unseen Ad post(s).", newPosts.Count);
            }
            else
            {
                if (posts.Count > 0)
                {
                    // notify handlers
                    foreach (var handler in _handlers)
                    {
                        if (!handler.IsEnabled)
                            continue;

                        await handler.HandleInitialRealEstateAdPostsAsync(posts).ConfigureAwait(false);
                    }

                    logger?.LogDebug("Handlers notified about initial posts.");

                    if (_adPostsStore is not null)
                    {
                        var postsToSave = posts as IReadOnlyCollection<RealEstateAdPost> ?? posts.ToList();
                        await _adPostsStore.SaveNewPostsAsync(postsToSave).ConfigureAwait(false);
                    }
                }

                // add to collection of processed posts only after notification and persistence succeed
                foreach (var post in posts)
                {
                    _posts.Add(post);
                }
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
        catch (RealEstateAdPostsStoreException reapsEx)
        {
            throw new RealEstatesWatchEngineException($"Error saving Ad posts to store: {reapsEx.Message}", reapsEx);
        }

        StartTimer(CalculateIntervalForNextCheckTime(out var nextCheckTime));

        IsRunning = true;

        logger?.LogInformation(
            "Real estates Watcher has been started with initial ads check and periodic checking interval of " +
            "{CheckInterval} minute(s), next check scheduled at {NextCheckTime}.",
            _settings.CheckIntervalMinutes, nextCheckTime);
    }

    public Task StopAsync()
    {
        if (!IsRunning)
            throw new RealEstatesWatchEngineException("Watcher is not running.");

        StopAndDisposeTimer();

        IsRunning = false;

        logger?.LogInformation("Real estates Watcher has been stopped.");
        logger?.LogInformation("------------------------------------------------");

        return Task.CompletedTask;
    }

    private void StartTimer(double millisecondsInterval)
    {
        if (_timer is not null)
            StopAndDisposeTimer();

        // start periodic checking timer
        _timer = new Timer
        {
            AutoReset = false,
            Interval = millisecondsInterval
        };
        _timer.Elapsed += Timer_OnElapsed;
        _timer.Start();
    }

    private void StopAndDisposeTimer()
    {
        if (_timer is null)
            return;

        _timer.Stop();
        _timer.Dispose();
        _timer.Elapsed -= Timer_OnElapsed;
        _timer = null;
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
        logger?.LogInformation("Periodic check started.");

        try
        {
            // get posts snapshot from portals
            var allPosts = await GetCurrentAdsPortalsSnapshot().ConfigureAwait(false);

            // run posts through filters
            allPosts = _filters.Aggregate(allPosts, (current, filter) => filter.Filter(current).ToList());

            // add to collection of processed posts and filter out new ones
            var newPosts = allPosts.Where(_posts.Add).ToList();

            // notify
            await NotifyNewPostsAsync(newPosts).ConfigureAwait(false);

            if (_adPostsStore is not null && newPosts.Count > 0)
            {
                try
                {
                    await _adPostsStore.SaveNewPostsAsync(newPosts).ConfigureAwait(false);
                }
                catch (RealEstateAdPostsStoreException reapsEx)
                {
                    logger?.LogError(reapsEx, "Error saving new Ad posts to store: {ExceptionMessage}", reapsEx.Message);
                }
            }

            logger?.LogInformation("Periodic check finished - found {Count} new ads.", newPosts.Count);
        }
        finally
        {
            StopAndDisposeTimer();
            StartTimer(CalculateIntervalForNextCheckTime(out var nextCheckTime));

            logger?.LogDebug("Next periodic check is scheduled at {NextCheckTime}.", nextCheckTime);
        }
    }

    private Task NotifyNewPostsAsync(IList<RealEstateAdPost> newPosts) => newPosts.Count switch
    {
        1 => NotifyHandlers(newPosts[0]),
        > 1 => NotifyHandlers(newPosts),
        _ => Task.CompletedTask
    };

    private async Task NotifyHandlers(RealEstateAdPost adPost)
    {
        foreach (var handler in _handlers)
        {
            if (!handler.IsEnabled)
                continue;

            try
            {
                await handler.HandleNewRealEstateAdPostAsync(adPost).ConfigureAwait(false);
            }
            catch (RealEstateAdPostsHandlerException reaphEx)
            {
                logger?.LogError(reaphEx, "Error notifying Ad posts Handler '{HandlerName}': {ExceptionMessage}", handler.GetType().FullName, reaphEx.Message);
            }
        }
    }

    private async Task NotifyHandlers(IList<RealEstateAdPost> adPosts)
    {
        foreach (var handler in _handlers)
        {
            if (!handler.IsEnabled)
                continue;

            try
            {
                await handler.HandleNewRealEstatesAdPostsAsync(adPosts).ConfigureAwait(false);
            }
            catch (RealEstateAdPostsHandlerException reaphEx)
            {
                logger?.LogError(reaphEx, "Error notifying Ad posts Handler '{HandlerName}': {ExceptionMessage}", handler.GetType().FullName, reaphEx.Message);
            }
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
