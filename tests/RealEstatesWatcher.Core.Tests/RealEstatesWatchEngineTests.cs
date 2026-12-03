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
    public async Task Start_WarmStartRetriesOnlyFailedHandlersBeforePersistingTheAd()
    {
        var knownPost = TestData.CreatePost("1");
        var downtimePost = TestData.CreatePost("2");
        var store = new StubAdPostsStore { InitialPosts = [knownPost] };
        var disabledTickFinished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var recoveryTickFinished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var completedTicks = 0;
        var logger = new RecordingLogger
        {
            OnLog = (_, message) =>
            {
                if (!message.Contains("Next periodic check is scheduled", StringComparison.Ordinal))
                    return;

                if (Interlocked.Increment(ref completedTicks) == 1)
                    disabledTickFinished.TrySetResult();
                else
                    recoveryTickFinished.TrySetResult();
            }
        };
        var handlerAvailable = false;
        var recoveringHandler = new RecordingHandler
        {
            OnNewPost = _ =>
            {
                if (!handlerAvailable)
                    throw new RealEstateAdPostsHandlerException("Handler unavailable.");
            }
        };
        var healthyHandler = new RecordingHandler();
        var engine = CreateEngine(logger: logger, adPostsStore: store);
        engine.RegisterAdPostsHandler(recoveringHandler);
        engine.RegisterAdPostsHandler(healthyHandler);
        engine.RegisterAdsPortal(new StubPortal("Portal", [])
        {
            PostsProvider = callCount => callCount == 1 ? [knownPost, downtimePost] : [knownPost]
        });

        await engine.StartAsync();
        try
        {
            Assert.Empty(store.SavedBatches);
            Assert.Equal([downtimePost], healthyHandler.NewPosts);
            Assert.Equal([downtimePost], recoveringHandler.NewPosts);

            recoveringHandler.IsEnabled = false;
            AdvancePeriodicCheck(engine);
            await disabledTickFinished.Task.WaitAsync(TimeSpan.FromSeconds(10));

            Assert.Empty(store.SavedBatches);
            Assert.Equal([downtimePost], recoveringHandler.NewPosts);

            handlerAvailable = true;
            recoveringHandler.IsEnabled = true;
            AdvancePeriodicCheck(engine);
            await recoveryTickFinished.Task.WaitAsync(TimeSpan.FromSeconds(10));

            Assert.Equal([downtimePost], healthyHandler.NewPosts);
            Assert.Equal([downtimePost, downtimePost], recoveringHandler.NewPosts);
            Assert.Equal([downtimePost], Assert.Single(store.SavedBatches));
        }
        finally
        {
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
                StartCheckAtSpecificTime = TimeOnly.FromDateTime(DateTime.UtcNow.AddSeconds(30))
            },
            adPostsStore: store);
        engine.RegisterAdsPortal(portal);
        engine.RegisterAdPostsHandler(handler);

        await engine.StartAsync();
        try
        {
            Assert.Equal(0, portal.CallCount);
            AdvancePeriodicCheck(engine);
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
    public async Task Start_WarmStartRetryAfterStoreSaveFailure_PersistsWithoutRedelivering()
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
        engine.RegisterAdsPortal(new StubPortal("Portal", [])
        {
            PostsProvider = callCount => callCount == 1 ? [post1, post2] : [post1]
        });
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
            Assert.Empty(handler.NewPosts);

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
    public async Task Start_ColdStartRetryAfterStoreSaveFailure_TreatsInMemoryPostsAsWarmStart()
    {
        var post1 = TestData.CreatePost("1");
        var post2 = TestData.CreatePost("2");
        var store = new StubAdPostsStore { ThrowOnSave = true };
        var handler = new RecordingHandler();
        var engine = CreateEngine(adPostsStore: store);
        engine.RegisterAdsPortal(new StubPortal("Portal", [])
        {
            PostsProvider = callCount => callCount == 1 ? [post1] : [post1, post2]
        });
        engine.RegisterAdPostsHandler(handler);

        var firstAttemptException = await Assert.ThrowsAsync<RealEstatesWatchEngineException>(() => engine.StartAsync());
        Assert.Same(store.SaveException, firstAttemptException.InnerException);
        Assert.False(engine.IsRunning);
        Assert.Single(handler.InitialBatches);
        Assert.Empty(store.SavedBatches);

        handler.InitialBatches.Clear();
        store.ThrowOnSave = false;

        await engine.StartAsync();
        try
        {
            Assert.True(engine.IsRunning);
            Assert.Empty(handler.InitialBatches);
            Assert.Equal([post2], handler.NewPosts);

            var savedBatch = Assert.Single(store.SavedBatches);
            Assert.Equal([post1, post2], savedBatch);
        }
        finally
        {
            if (engine.IsRunning)
                await engine.StopAsync();
        }
    }

    [Fact]
    public async Task Stop_FlushesPendingStoreSaves()
    {
        var post1 = TestData.CreatePost("1");
        var post2 = TestData.CreatePost("2");
        var store = new StubAdPostsStore
        {
            InitialPosts = [post1],
            ThrowOnSave = true
        };
        var tickScheduledTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var logger = new RecordingLogger
        {
            OnLog = (_, message) =>
            {
                if (message.Contains("Next periodic check is scheduled", StringComparison.Ordinal))
                    tickScheduledTcs.TrySetResult();
            }
        };
        var handler = new RecordingHandler();
        var engine = CreateEngine(
            new WatchEngineSettings
            {
                CheckIntervalMinutes = 1,
                PerformCheckOnStartup = false,
                StartCheckAtSpecificTime = TimeOnly.FromDateTime(DateTime.UtcNow.AddSeconds(30))
            },
            logger,
            store);
        engine.RegisterAdsPortal(new StubPortal("Portal", [post1, post2]));
        engine.RegisterAdPostsHandler(handler);

        await engine.StartAsync();
        AdvancePeriodicCheck(engine);
        await tickScheduledTcs.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Empty(store.SavedBatches);

        store.ThrowOnSave = false;
        await engine.StopAsync();

        var savedBatch = Assert.Single(store.SavedBatches);
        Assert.Equal([post2], savedBatch);
    }

    [Fact]
    public async Task Start_WaitsForInFlightDeliveryFromPreviousRun()
    {
        var knownPost = TestData.CreatePost("1");
        var newPost = TestData.CreatePost("2");
        var store = new StubAdPostsStore { InitialPosts = [knownPost] };
        var watcherStopped = new TaskCompletionSource<Exception?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var finishDelivery = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var engine = CreateEngine(adPostsStore: store);
        var handler = new RecordingHandler
        {
            OnNewPostAsync = async _ =>
            {
                var startWhileRunningError = await Record.ExceptionAsync(engine.StartAsync);
                await engine.StopAsync();
                watcherStopped.TrySetResult(startWhileRunningError);
                await finishDelivery.Task;
            }
        };
        engine.RegisterAdPostsHandler(handler);
        engine.RegisterAdsPortal(new StubPortal("Portal", [])
        {
            PostsProvider = callCount => callCount == 1 ? [knownPost] : [knownPost, newPost]
        });

        await engine.StartAsync();
        Task? restart = null;
        try
        {
            AdvancePeriodicCheck(engine);
            var startWhileRunningError = await watcherStopped.Task.WaitAsync(TimeSpan.FromSeconds(5));

            Assert.IsType<RealEstatesWatchEngineException>(startWhileRunningError);
            Assert.False(engine.IsRunning);
            restart = engine.StartAsync();
            Assert.False(restart.IsCompleted);
        }
        finally
        {
            finishDelivery.TrySetResult();
            if (restart is not null)
                await restart.WaitAsync(TimeSpan.FromSeconds(10));
        }

        try
        {
            Assert.True(engine.IsRunning);
            Assert.Equal([newPost], handler.NewPosts);
            Assert.Equal([newPost], Assert.Single(store.SavedBatches));
        }
        finally
        {
            await engine.StopAsync();
        }
    }

    [Fact]
    public async Task Timer_OnElapsed_RetriesFailedStoreSaveWithoutRedelivering()
    {
        var post1 = TestData.CreatePost("1");
        var post2 = TestData.CreatePost("2");

        var store = new StubAdPostsStore
        {
            InitialPosts = [post1],
            ThrowOnSave = true
        };

        var tick1ScheduledTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var tick2ScheduledTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var completedTicks = 0;

        var logger = new RecordingLogger
        {
            OnLog = (_, message) =>
            {
                if (!message.Contains("Next periodic check is scheduled", StringComparison.Ordinal))
                    return;

                if (Interlocked.Increment(ref completedTicks) == 1)
                    tick1ScheduledTcs.TrySetResult();
                else
                    tick2ScheduledTcs.TrySetResult();
            }
        };

        var handler = new RecordingHandler();
        var portal = new StubPortal("Portal", [])
        {
            PostsProvider = callCount => callCount == 1 ? [post1, post2] : [post1]
        };

        var engine = CreateEngine(
            new WatchEngineSettings
            {
                CheckIntervalMinutes = 1,
                PerformCheckOnStartup = false,
                StartCheckAtSpecificTime = TimeOnly.FromDateTime(DateTime.UtcNow.AddSeconds(30))
            },
            logger,
            store);
        engine.RegisterAdsPortal(portal);
        engine.RegisterAdPostsHandler(handler);

        await engine.StartAsync();
        try
        {
            AdvancePeriodicCheck(engine);
            await tick1ScheduledTcs.Task.WaitAsync(TimeSpan.FromSeconds(10));

            Assert.True(engine.IsRunning);
            Assert.Equal([post2], handler.NewPosts);
            Assert.Empty(store.SavedBatches);
            Assert.Contains(logger.Entries, entry =>
                entry.Level == LogLevel.Error &&
                ReferenceEquals(entry.Exception, store.SaveException));

            store.ThrowOnSave = false;

            AdvancePeriodicCheck(engine);
            await tick2ScheduledTcs.Task.WaitAsync(TimeSpan.FromSeconds(10));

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
    public async Task Timer_OnElapsed_WithoutStore_RetriesOnlyFailedHandlers()
    {
        var initialPost = TestData.CreatePost("1");
        var newPost = TestData.CreatePost("2");
        var tick1ScheduledTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var tick2ScheduledTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var completedTicks = 0;

        var logger = new RecordingLogger
        {
            OnLog = (_, message) =>
            {
                if (!message.Contains("Next periodic check is scheduled", StringComparison.Ordinal))
                    return;

                if (Interlocked.Increment(ref completedTicks) == 1)
                    tick1ScheduledTcs.TrySetResult();
                else
                    tick2ScheduledTcs.TrySetResult();
            }
        };

        var handlerAvailable = false;
        var recoveringHandler = new RecordingHandler
        {
            OnNewPost = _ =>
            {
                if (!handlerAvailable)
                    throw new RealEstateAdPostsHandlerException("Handler unavailable.");
            }
        };
        var healthyHandler = new RecordingHandler();
        var engine = CreateEngine(logger: logger);
        engine.RegisterAdPostsHandler(recoveringHandler);
        engine.RegisterAdPostsHandler(healthyHandler);
        engine.RegisterAdsPortal(new StubPortal("Portal", [])
        {
            PostsProvider = callCount => callCount switch
            {
                1 => [initialPost],
                2 => [initialPost, newPost],
                _ => [initialPost]
            }
        });

        await engine.StartAsync();
        try
        {
            AdvancePeriodicCheck(engine);
            await tick1ScheduledTcs.Task.WaitAsync(TimeSpan.FromSeconds(10));

            Assert.Equal([newPost], healthyHandler.NewPosts);
            Assert.Equal([newPost], recoveringHandler.NewPosts);

            handlerAvailable = true;
            AdvancePeriodicCheck(engine);
            await tick2ScheduledTcs.Task.WaitAsync(TimeSpan.FromSeconds(10));

            Assert.Equal([newPost], healthyHandler.NewPosts);
            Assert.Equal([newPost, newPost], recoveringHandler.NewPosts);
        }
        finally
        {
            if (engine.IsRunning)
                await engine.StopAsync();
        }
    }

    private static void AdvancePeriodicCheck(RealEstatesWatchEngine engine)
    {
        var timerField = typeof(RealEstatesWatchEngine).GetField("_timer", BindingFlags.Instance | BindingFlags.NonPublic)!;
        var timer = Assert.IsType<System.Timers.Timer>(timerField.GetValue(engine));
        timer.Interval = 50;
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
        public bool IsEnabled { get; set; } = true;
        public List<IList<RealEstateAdPost>> InitialBatches { get; } = [];
        public List<RealEstateAdPost> NewPosts { get; } = [];
        public List<IList<RealEstateAdPost>> NewBatches { get; } = [];
        public Exception? InitialException { get; init; }
        public Action<RealEstateAdPost>? OnNewPost { get; init; }
        public Func<RealEstateAdPost, Task>? OnNewPostAsync { get; init; }
        public Action<IList<RealEstateAdPost>>? OnNewBatch { get; init; }

        public Task HandleNewRealEstateAdPostAsync(RealEstateAdPost adPost, CancellationToken cancellationToken = default)
        {
            NewPosts.Add(adPost);
            OnNewPost?.Invoke(adPost);
            return OnNewPostAsync?.Invoke(adPost) ?? Task.CompletedTask;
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

            SavedBatches.Add(adPosts.ToList());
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
