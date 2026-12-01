using System.Collections.Concurrent;
using System.Reflection;
using Microsoft.Extensions.Logging;
using RealEstatesWatcher.AdPostsFilters.Contracts;
using RealEstatesWatcher.AdPostsHandlers.Contracts;
using RealEstatesWatcher.AdsPortals.Contracts;
using RealEstatesWatcher.AdPostsStorage.Contracts;
using RealEstatesWatcher.Core;
using RealEstatesWatcher.Models;

namespace RealEstatesWatcher.Tests;

public class RealEstatesWatchEngineTests
{
    [Fact]
    public void Constructor_RejectsNullSettings() =>
        Assert.Throws<ArgumentNullException>(() => new RealEstatesWatchEngine(null!));

    [Fact]
    public void Registration_RejectsNullDependencies()
    {
        var engine = CreateEngine();

        Assert.Throws<ArgumentNullException>(() => engine.RegisterAdsPortal(null!));
        Assert.Throws<ArgumentNullException>(() => engine.RegisterAdPostsHandler(null!));
        Assert.Throws<ArgumentNullException>(() => engine.RegisterAdPostsFilter(null!));
    }

    [Fact]
    public async Task Start_RequiresAtLeastOnePortal()
    {
        var engine = CreateEngine();

        var exception = await Assert.ThrowsAsync<RealEstatesWatchEngineException>(() => engine.StartAsync());

        Assert.Contains("No Ads portals", exception.Message);
    }

    [Fact]
    public async Task Start_RequiresAtLeastOneHandler()
    {
        var engine = CreateEngine();
        engine.RegisterAdsPortal(new StubPortal("Portal", [TestData.CreatePost()]));

        var exception = await Assert.ThrowsAsync<RealEstatesWatchEngineException>(() => engine.StartAsync());

        Assert.Contains("No handlers", exception.Message);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-1)]
    [InlineData(int.MaxValue)]
    public async Task Start_RejectsInvalidIntervals(int interval)
    {
        var engine = CreateEngine(new WatchEngineSettings { CheckIntervalMinutes = interval });
        engine.RegisterAdsPortal(new StubPortal("Portal", [TestData.CreatePost()]));
        engine.RegisterAdPostsHandler(new RecordingHandler());

        await Assert.ThrowsAsync<RealEstatesWatchEngineException>(() => engine.StartAsync());
    }

    [Fact]
    public async Task Start_LoadsFiltersAndNotifiesEnabledHandlers()
    {
        var engine = CreateEngine();
        var handler = new RecordingHandler();
        engine.RegisterAdsPortal(new StubPortal("Portal", [TestData.CreatePost("keep"), TestData.CreatePost("drop")]));
        engine.RegisterAdPostsFilter(new DelegateFilter(posts => posts.Where(post => post.WebUrl.AbsolutePath.EndsWith("keep", StringComparison.Ordinal))));
        engine.RegisterAdPostsHandler(handler);

        await engine.StartAsync();
        try
        {
            Assert.True(engine.IsRunning);
            var batch = Assert.Single(handler.InitialBatches);
            Assert.Collection(batch, post => Assert.EndsWith("/keep", post.WebUrl.AbsolutePath));
        }
        finally
        {
            if (engine.IsRunning)
                await engine.StopAsync();
        }
    }

    [Fact]
    public async Task Start_DoesNotNotifyDisabledHandlers()
    {
        var engine = CreateEngine();
        var handler = new RecordingHandler { IsEnabled = false };
        engine.RegisterAdsPortal(new StubPortal("Portal", [TestData.CreatePost()]));
        engine.RegisterAdPostsHandler(handler);

        await engine.StartAsync();
        try
        {
            Assert.Empty(handler.InitialBatches);
        }
        finally
        {
            if (engine.IsRunning)
                await engine.StopAsync();
        }
    }

    [Fact]
    public async Task Start_WhenAllPostsAreFilteredOut_StillStartsWithoutNotification()
    {
        var engine = CreateEngine();
        var handler = new RecordingHandler();
        engine.RegisterAdsPortal(new StubPortal("Portal", [TestData.CreatePost()]));
        engine.RegisterAdPostsFilter(new DelegateFilter(_ => []));
        engine.RegisterAdPostsHandler(handler);

        await engine.StartAsync();
        try
        {
            Assert.True(engine.IsRunning);
            Assert.Empty(handler.InitialBatches);
        }
        finally
        {
            await engine.StopAsync();
        }
    }

    [Fact]
    public async Task Start_WhenPortalFails_ContinuesSchedulingOtherChecks()
    {
        var engine = CreateEngine();
        var portal = new StubPortal("Portal", [])
        {
            Exception = new RealEstateAdsPortalException("unavailable")
        };
        engine.RegisterAdsPortal(portal);
        engine.RegisterAdPostsHandler(new RecordingHandler());

        await engine.StartAsync();
        try
        {
            Assert.True(engine.IsRunning);
            Assert.Equal(1, portal.CallCount);
        }
        finally
        {
            await engine.StopAsync();
        }
    }

    [Fact]
    public async Task Start_WhenInitialHandlerFails_WrapsTheDomainException()
    {
        var engine = CreateEngine();
        var expected = new RealEstateAdPostsHandlerException("write failed");
        engine.RegisterAdsPortal(new StubPortal("Portal", [TestData.CreatePost()]));
        engine.RegisterAdPostsHandler(new RecordingHandler { InitialException = expected });

        var exception = await Assert.ThrowsAsync<RealEstatesWatchEngineException>(() => engine.StartAsync());

        Assert.Same(expected, exception.InnerException);
        Assert.False(engine.IsRunning);
    }

    [Fact]
    public async Task Start_WithDeferredFirstCheck_DoesNotLoadPortalImmediately()
    {
        var portal = new StubPortal("Portal", [TestData.CreatePost()]);
        var engine = CreateEngine(new WatchEngineSettings
        {
            CheckIntervalMinutes = 1,
            PerformCheckOnStartup = false,
            StartCheckAtSpecificTime = TimeOnly.FromDateTime(DateTime.UtcNow.AddSeconds(30))
        });
        engine.RegisterAdsPortal(portal);
        engine.RegisterAdPostsHandler(new RecordingHandler());

        await engine.StartAsync();
        try
        {
            Assert.True(engine.IsRunning);
            Assert.Equal(0, portal.CallCount);
        }
        finally
        {
            await engine.StopAsync();
        }
    }

    [Fact]
    public async Task DuplicateHandlerAndFilterInstances_AreOnlyInvokedOnce()
    {
        var engine = CreateEngine();
        var handler = new RecordingHandler();
        var filter = new DelegateFilter(posts => posts);
        engine.RegisterAdsPortal(new StubPortal("Portal", [TestData.CreatePost()]));
        engine.RegisterAdPostsHandler(handler);
        engine.RegisterAdPostsHandler(handler);
        engine.RegisterAdPostsFilter(filter);
        engine.RegisterAdPostsFilter(filter);

        await engine.StartAsync();
        try
        {
            Assert.Single(handler.InitialBatches);
            Assert.Equal(1, filter.CallCount);
        }
        finally
        {
            await engine.StopAsync();
        }
    }

    [Fact]
    public async Task DuplicatePortalNames_AreIgnoredByDefault()
    {
        var first = new StubPortal("Same", [TestData.CreatePost("first")]);
        var duplicate = new StubPortal("Same", [TestData.CreatePost("second")]);
        var engine = CreateEngine();
        engine.RegisterAdsPortal(first);
        engine.RegisterAdsPortal(duplicate);
        engine.RegisterAdPostsHandler(new RecordingHandler());

        await engine.StartAsync();
        try
        {
            Assert.Equal(1, first.CallCount);
            Assert.Equal(0, duplicate.CallCount);
        }
        finally
        {
            if (engine.IsRunning)
                await engine.StopAsync();
        }
    }

    [Fact]
    public async Task MultiplePortalInstances_CanBeEnabled()
    {
        var first = new StubPortal("Same", [TestData.CreatePost("first")]);
        var second = new StubPortal("Same", [TestData.CreatePost("second")]);
        var engine = CreateEngine(new WatchEngineSettings
        {
            CheckIntervalMinutes = 1,
            EnableMultiplePortalInstances = true
        });
        engine.RegisterAdsPortal(first);
        engine.RegisterAdsPortal(second);
        engine.RegisterAdPostsHandler(new RecordingHandler());

        await engine.StartAsync();
        try
        {
            Assert.Equal(1, first.CallCount);
            Assert.Equal(1, second.CallCount);
        }
        finally
        {
            if (engine.IsRunning)
                await engine.StopAsync();
        }
    }

    [Fact]
    public async Task Start_WhileRunningAndStop_WhileStoppedAreRejected()
    {
        var engine = CreateEngine();
        engine.RegisterAdsPortal(new StubPortal("Portal", [TestData.CreatePost()]));
        engine.RegisterAdPostsHandler(new RecordingHandler());

        await Assert.ThrowsAsync<RealEstatesWatchEngineException>(() => engine.StopAsync());
        await engine.StartAsync();
        try
        {
            await Assert.ThrowsAsync<RealEstatesWatchEngineException>(() => engine.StartAsync());
        }
        finally
        {
            await engine.StopAsync();
        }
        Assert.False(engine.IsRunning);
    }

    [Fact]
    public async Task Start_WithEmptyInitialSnapshot_StillStartsPeriodicChecks()
    {
        var engine = CreateEngine();
        engine.RegisterAdsPortal(new StubPortal("Portal", []));
        engine.RegisterAdPostsHandler(new RecordingHandler());

        await engine.StartAsync();

        Assert.True(engine.IsRunning);
        await engine.StopAsync();
    }

    [Fact]
    public async Task Start_ColdStartWithEmptyStore_NotifiesInitialHandlersAndPersistsPosts()
    {
        var keep1 = TestData.CreatePost("keep-1");
        var keep2 = TestData.CreatePost("keep-2");
        var drop = TestData.CreatePost("drop");
        var store = new StubAdPostsStore();
        var handler = new RecordingHandler();
        var engine = CreateEngine(adPostsStore: store);
        engine.RegisterAdsPortal(new StubPortal("Portal", [keep1, keep2, drop]));
        engine.RegisterAdPostsFilter(new DelegateFilter(posts => posts.Where(post => post.WebUrl.AbsolutePath.Contains("keep", StringComparison.Ordinal))));
        engine.RegisterAdPostsHandler(handler);

        await engine.StartAsync();
        try
        {
            var initialBatch = Assert.Single(handler.InitialBatches);
            Assert.Equal([keep1, keep2], initialBatch);
            Assert.Empty(handler.NewPosts);
            Assert.Empty(handler.NewBatches);

            var savedBatch = Assert.Single(store.SavedBatches);
            Assert.Equal([keep1, keep2], savedBatch);
        }
        finally
        {
            if (engine.IsRunning)
                await engine.StopAsync();
        }
    }

    [Fact]
    public async Task Start_WarmStartWithSeededStore_SkipsInitialNotificationAndNotifiesOnlyUnseenDowntimeAds()
    {
        var post1 = TestData.CreatePost("1");
        var post2 = TestData.CreatePost("2");
        var post3 = TestData.CreatePost("3");
        var store = new StubAdPostsStore { InitialPosts = [post1] };
        var handler = new RecordingHandler();
        var engine = CreateEngine(adPostsStore: store);
        engine.RegisterAdsPortal(new StubPortal("Portal", [post1, post2, post3]));
        engine.RegisterAdPostsHandler(handler);

        await engine.StartAsync();
        try
        {
            Assert.Empty(handler.InitialBatches);
            Assert.Empty(handler.NewPosts);
            var newBatch = Assert.Single(handler.NewBatches);
            Assert.Equal([post2, post3], newBatch);

            var savedBatch = Assert.Single(store.SavedBatches);
            Assert.Equal([post2, post3], savedBatch);
        }
        finally
        {
            if (engine.IsRunning)
                await engine.StopAsync();
        }
    }

    [Fact]
    public async Task Start_WarmStartWithSingleDowntimeAd_CallsSinglePostHandlerAndPersists()
    {
        var post1 = TestData.CreatePost("1");
        var post2 = TestData.CreatePost("2");
        var store = new StubAdPostsStore { InitialPosts = [post1] };
        var handler = new RecordingHandler();
        var engine = CreateEngine(adPostsStore: store);
        engine.RegisterAdsPortal(new StubPortal("Portal", [post1, post2]));
        engine.RegisterAdPostsHandler(handler);

        await engine.StartAsync();
        try
        {
            Assert.Empty(handler.InitialBatches);
            Assert.Empty(handler.NewBatches);
            var delivered = Assert.Single(handler.NewPosts);
            Assert.Equal(post2, delivered);

            var savedBatch = Assert.Single(store.SavedBatches);
            Assert.Equal([post2], savedBatch);
        }
        finally
        {
            if (engine.IsRunning)
                await engine.StopAsync();
        }
    }

    [Fact]
    public async Task Start_WarmStartWithDelayedCheck_SeedsPostsBeforeFirstPeriodicTick()
    {
        var post1 = TestData.CreatePost("1");
        var post2 = TestData.CreatePost("2");
        var store = new StubAdPostsStore { InitialPosts = [post1] };
        var tickNotifiedTcs = new TaskCompletionSource<RealEstateAdPost>(TaskCreationOptions.RunContinuationsAsynchronously);
        var handler = new RecordingHandler
        {
            OnNewPost = post => tickNotifiedTcs.TrySetResult(post)
        };
        var portal = new StubPortal("Portal", [post1, post2]);
        var engine = CreateEngine(
            new WatchEngineSettings
            {
                CheckIntervalMinutes = 1,
                PerformCheckOnStartup = false,
                StartCheckAtSpecificTime = TimeOnly.FromDateTime(DateTime.UtcNow.AddSeconds(3))
            },
            adPostsStore: store);
        engine.RegisterAdsPortal(portal);
        engine.RegisterAdPostsHandler(handler);

        await engine.StartAsync();
        try
        {
            Assert.Equal(0, portal.CallCount);
            var delivered = await tickNotifiedTcs.Task.WaitAsync(TimeSpan.FromSeconds(10));

            Assert.Equal(post2, delivered);
            Assert.Empty(handler.InitialBatches);
            Assert.Empty(handler.NewBatches);
            Assert.Equal([post2], handler.NewPosts);
        }
        finally
        {
            if (engine.IsRunning)
                await engine.StopAsync();
        }
    }

    [Fact]
    public async Task Start_ThrowsWatchEngineException_WhenStoreLoadOrSaveFails()
    {
        var loadFailingStore = new StubAdPostsStore { ThrowOnLoad = true };
        var loadEngine = CreateEngine(adPostsStore: loadFailingStore);
        loadEngine.RegisterAdsPortal(new StubPortal("Portal", [TestData.CreatePost("1")]));
        loadEngine.RegisterAdPostsHandler(new RecordingHandler());

        var loadException = await Assert.ThrowsAsync<RealEstatesWatchEngineException>(() => loadEngine.StartAsync());
        Assert.Same(loadFailingStore.LoadException, loadException.InnerException);
        Assert.False(loadEngine.IsRunning);

        var saveFailingStore = new StubAdPostsStore { ThrowOnSave = true };
        var saveEngine = CreateEngine(adPostsStore: saveFailingStore);
        saveEngine.RegisterAdsPortal(new StubPortal("Portal", [TestData.CreatePost("1")]));
        saveEngine.RegisterAdPostsHandler(new RecordingHandler());

        var saveException = await Assert.ThrowsAsync<RealEstatesWatchEngineException>(() => saveEngine.StartAsync());
        Assert.Same(saveFailingStore.SaveException, saveException.InnerException);
        Assert.False(saveEngine.IsRunning);
    }

    [Fact]
    public async Task Start_WarmStartRetryAfterStoreSaveFailure_NotifiesAndPersistsUnseenAds()
    {
        var post1 = TestData.CreatePost("1");
        var post2 = TestData.CreatePost("2");
        var store = new StubAdPostsStore
        {
            InitialPosts = [post1],
            ThrowOnSave = true
        };
        var handler = new RecordingHandler();
        var engine = CreateEngine(adPostsStore: store);
        engine.RegisterAdsPortal(new StubPortal("Portal", [post1, post2]));
        engine.RegisterAdPostsHandler(handler);

        var firstAttemptException = await Assert.ThrowsAsync<RealEstatesWatchEngineException>(() => engine.StartAsync());
        Assert.Same(store.SaveException, firstAttemptException.InnerException);
        Assert.False(engine.IsRunning);
        Assert.Empty(store.SavedBatches);
        Assert.Equal([post2], handler.NewPosts);

        handler.NewPosts.Clear();
        store.ThrowOnSave = false;

        await engine.StartAsync();
        try
        {
            Assert.True(engine.IsRunning);
            Assert.Empty(handler.InitialBatches);
            Assert.Empty(handler.NewBatches);
            Assert.Equal([post2], handler.NewPosts);

            var savedBatch = Assert.Single(store.SavedBatches);
            Assert.Equal([post2], savedBatch);
        }
        finally
        {
            if (engine.IsRunning)
                await engine.StopAsync();
        }
    }

    [Fact]
    public async Task Timer_OnElapsed_LogsAndContinues_WhenStoreSaveFails()
    {
        var post1 = TestData.CreatePost("1");
        var post2 = TestData.CreatePost("2");
        var post3 = TestData.CreatePost("3");

        var store = new StubAdPostsStore
        {
            InitialPosts = [post1],
            ThrowOnSave = true
        };

        var tick1NotifiedTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var tick1ScheduledTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var tick2NotifiedTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var tick2SavedTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var logger = new RecordingLogger
        {
            OnLog = (_, message) =>
            {
                if (message.Contains("Next periodic check is scheduled", StringComparison.Ordinal))
                    tick1ScheduledTcs.TrySetResult();
            }
        };

        var handler = new RecordingHandler
        {
            OnNewPost = post =>
            {
                if (post == post2)
                    tick1NotifiedTcs.TrySetResult();
                else if (post == post3)
                    tick2NotifiedTcs.TrySetResult();
            }
        };

        var portal = new StubPortal("Portal", [])
        {
            PostsProvider = callCount => callCount == 1 ? [post1, post2] : [post1, post2, post3]
        };

        var engine = CreateEngine(
            new WatchEngineSettings
            {
                CheckIntervalMinutes = 1,
                PerformCheckOnStartup = false,
                StartCheckAtSpecificTime = TimeOnly.FromDateTime(DateTime.UtcNow.AddSeconds(3))
            },
            logger,
            store);
        engine.RegisterAdsPortal(portal);
        engine.RegisterAdPostsHandler(handler);

        await engine.StartAsync();
        try
        {
            await tick1NotifiedTcs.Task.WaitAsync(TimeSpan.FromSeconds(10));
            await tick1ScheduledTcs.Task.WaitAsync(TimeSpan.FromSeconds(10));

            Assert.True(engine.IsRunning);
            Assert.Contains(handler.NewPosts, post => post == post2);
            Assert.Contains(logger.Entries, entry =>
                entry.Level == LogLevel.Error &&
                ReferenceEquals(entry.Exception, store.SaveException));

            store.ThrowOnSave = false;
            store.OnSave = _ => tick2SavedTcs.TrySetResult();

            var timerField = typeof(RealEstatesWatchEngine).GetField("_timer", BindingFlags.Instance | BindingFlags.NonPublic)!;
            var timer = Assert.IsType<System.Timers.Timer>(timerField.GetValue(engine));
            timer.Interval = 50;

            await tick2NotifiedTcs.Task.WaitAsync(TimeSpan.FromSeconds(10));
            await tick2SavedTcs.Task.WaitAsync(TimeSpan.FromSeconds(10));

            Assert.Equal([post2, post3], handler.NewPosts);
            var savedBatch = Assert.Single(store.SavedBatches);
            Assert.Equal([post3], savedBatch);
        }
        finally
        {
            if (engine.IsRunning)
                await engine.StopAsync();
        }
    }

    private static RealEstatesWatchEngine CreateEngine(
        WatchEngineSettings? settings = null,
        ILogger<RealEstatesWatchEngine>? logger = null,
        IRealEstateAdPostsStore? adPostsStore = null) => new(
        settings ?? new WatchEngineSettings
        {
            CheckIntervalMinutes = 1,
            PerformCheckOnStartup = true
        },
        logger,
        adPostsStore);

    private sealed class StubPortal(string name, IList<RealEstateAdPost> posts) : IRealEstateAdsPortal
    {
        public string Name { get; } = name;
        public string WatchedUrl => "https://example.test";
        public int CallCount { get; private set; }
        public Exception? Exception { get; init; }
        public Func<int, IList<RealEstateAdPost>>? PostsProvider { get; init; }

        public Task<IList<RealEstateAdPost>> GetLatestRealEstateAdsAsync()
        {
            CallCount++;
            return Exception is not null
                ? Task.FromException<IList<RealEstateAdPost>>(Exception)
                : Task.FromResult(PostsProvider?.Invoke(CallCount) ?? posts);
        }
    }

    private sealed class RecordingHandler : IRealEstateAdPostsHandler
    {
        public bool IsEnabled { get; init; } = true;
        public List<IList<RealEstateAdPost>> InitialBatches { get; } = [];
        public List<RealEstateAdPost> NewPosts { get; } = [];
        public List<IList<RealEstateAdPost>> NewBatches { get; } = [];
        public Exception? InitialException { get; init; }
        public Action<RealEstateAdPost>? OnNewPost { get; init; }
        public Action<IList<RealEstateAdPost>>? OnNewBatch { get; init; }

        public Task HandleNewRealEstateAdPostAsync(RealEstateAdPost adPost, CancellationToken cancellationToken = default)
        {
            NewPosts.Add(adPost);
            OnNewPost?.Invoke(adPost);
            return Task.CompletedTask;
        }

        public Task HandleNewRealEstatesAdPostsAsync(IList<RealEstateAdPost> adPosts, CancellationToken cancellationToken = default)
        {
            NewBatches.Add(adPosts);
            OnNewBatch?.Invoke(adPosts);
            return Task.CompletedTask;
        }

        public Task HandleInitialRealEstateAdPostsAsync(IList<RealEstateAdPost> adPosts, CancellationToken cancellationToken = default)
        {
            if (InitialException is not null)
                return Task.FromException(InitialException);

            InitialBatches.Add(adPosts);
            return Task.CompletedTask;
        }
    }

    private sealed class StubAdPostsStore : IRealEstateAdPostsStore
    {
        public IReadOnlyCollection<RealEstateAdPost> InitialPosts { get; init; } = [];
        public bool ThrowOnLoad { get; set; }
        public bool ThrowOnSave { get; set; }
        public RealEstateAdPostsStoreException LoadException { get; } = new("load failed");
        public RealEstateAdPostsStoreException SaveException { get; } = new("save failed");
        public List<IReadOnlyCollection<RealEstateAdPost>> SavedBatches { get; } = [];
        public Action<IReadOnlyCollection<RealEstateAdPost>>? OnSave { get; set; }

        public Task<IReadOnlyCollection<RealEstateAdPost>> LoadAllAsync(CancellationToken cancellationToken = default)
        {
            return ThrowOnLoad
                ? Task.FromException<IReadOnlyCollection<RealEstateAdPost>>(LoadException)
                : Task.FromResult(InitialPosts);
        }

        public Task SaveNewPostsAsync(IReadOnlyCollection<RealEstateAdPost> adPosts, CancellationToken cancellationToken = default)
        {
            if (ThrowOnSave)
                return Task.FromException(SaveException);

            var snapshot = adPosts.ToList();
            SavedBatches.Add(snapshot);
            OnSave?.Invoke(snapshot);
            return Task.CompletedTask;
        }
    }

    private sealed class RecordingLogger : ILogger<RealEstatesWatchEngine>
    {
        public ConcurrentQueue<(LogLevel Level, string Message, Exception? Exception)> Entries { get; } = new();
        public Action<LogLevel, string>? OnLog { get; init; }

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            var message = formatter(state, exception);
            Entries.Enqueue((logLevel, message, exception));
            OnLog?.Invoke(logLevel, message);
        }
    }

    private sealed class DelegateFilter(Func<IEnumerable<RealEstateAdPost>, IEnumerable<RealEstateAdPost>> filter) : IRealEstateAdPostsFilter
    {
        public int CallCount { get; private set; }

        public IEnumerable<RealEstateAdPost> Filter(IEnumerable<RealEstateAdPost> adPosts)
        {
            CallCount++;
            return filter(adPosts);
        }
    }
}

public class RealEstatesWatchEngineExceptionTests
{
    [Fact]
    public void Constructors_PreserveMessagesAndInnerExceptions()
    {
        var inner = new InvalidOperationException("inner");

        Assert.Null(new RealEstatesWatchEngineException().InnerException);
        Assert.Equal("message", new RealEstatesWatchEngineException("message").Message);
        Assert.Same(inner, new RealEstatesWatchEngineException("message", inner).InnerException);
    }
}
