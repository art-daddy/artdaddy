#import <Foundation/Foundation.h>

// While export work runs, the app holds an activity that keeps it out of App Nap (art-daddy/backlog#474; jobs/awake.rs).
// Once its window is hidden or covered, macOS naps an app: its task drops to background priority and its timers are
// coalesced. The export's ffmpeg children keep their own priority, but every byte of the streamed export passes through the
// app's own threads (jobs/stream/pipe.rs), and so does the hashing of sources and the finished file. On a macOS 15 runner
// with App Nap allowed, a hidden app relaying between two children fell from priority 31 to 4, and with every core busy
// (as during an export) the relay nearly stopped; holding this activity kept the app at 28 and the relay near its speed
// when shown. Idle system sleep stays allowed: this changes how fast an export runs, never whether the Mac may sleep.

void *artdaddy_begin_export_activity(const char *reason) {
  @autoreleasepool {
    NSString *why = reason ? [NSString stringWithUTF8String:reason] : nil;
    id<NSObject> activity = [NSProcessInfo.processInfo
        beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep
                          reason:why ?: @"exporting a video"];
    return activity ? (__bridge_retained void *)activity : NULL;
  }
}

void artdaddy_end_export_activity(void *token) {
  if (token == NULL) {
    return;
  }
  @autoreleasepool {
    id<NSObject> activity = (__bridge_transfer id<NSObject>)token;
    [NSProcessInfo.processInfo endActivity:activity];
  }
}
