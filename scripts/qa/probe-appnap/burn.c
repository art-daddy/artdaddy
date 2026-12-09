// A CPU-bound child for the macOS App Nap probe (art-daddy/backlog#474, b474-speed-extras): a producer that writes 64 KiB
// blocks as fast as it computes them, a consumer that reads them and computes as much per block, a counter that only
// computes, and a spinner that loads one core. Each but the spinner logs once a second: bytes or loops done, and its own
// task priority and QoS class as the kernel reports them (App Nap would show there as a lowered priority).
#include <libproc.h>
#include <pthread/qos.h>
#include <stdio.h>
#include <string.h>
#include <sys/proc_info.h>
#include <time.h>
#include <unistd.h>

static double mono(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec / 1e9; }
static double wall(void) { struct timespec t; clock_gettime(CLOCK_REALTIME, &t); return t.tv_sec + t.tv_nsec / 1e9; }
static int task_priority(void) {
  struct proc_taskinfo info;
  return proc_pidinfo(getpid(), PROC_PIDTASKINFO, 0, &info, sizeof info) == (int)sizeof info ? info.pti_priority : -1;
}
static volatile unsigned long long sink;
static unsigned long long work(unsigned long long x, int n) {
  for (int i = 0; i < n; i++) { x ^= x << 13; x ^= x >> 7; x ^= x << 17; }
  return x;
}

int main(int argc, char **argv) {
  if (argc < 3) return 2;
  const char *mode = argv[1];
  FILE *log = strcmp(mode, "spin") ? fopen(argv[2], "a") : NULL;
  static unsigned char block[65536];
  unsigned long long x = 88172645463325252ULL, bytes = 0, loops = 0;
  double last = mono();
  for (;;) {
    // The result goes to a volatile, or the compiler may drop a loop with no effect and fall through to the logging below.
    if (!strcmp(mode, "spin")) { sink = x = work(x, 1 << 20); continue; }
    if (!strcmp(mode, "produce")) {
      x = work(x, 150000);
      memcpy(block, &x, sizeof x);
      if (fwrite(block, 1, sizeof block, stdout) != sizeof block) break;
      bytes += sizeof block;
    } else if (!strcmp(mode, "consume")) {
      size_t n = fread(block, 1, sizeof block, stdin);
      if (!n) break;
      x = work(x ^ block[0], 150000);
      bytes += n;
    } else {
      x = work(x, 150000);
      loops++;
    }
    double now = mono();
    if (now - last >= 1.0) {
      fprintf(log, "{\"t\":%.3f,\"mode\":\"%s\",\"bytes\":%llu,\"loops\":%llu,\"pri\":%d,\"qos\":%d,\"x\":%llu}\n", wall(), mode, bytes,
              loops, task_priority(), (int)qos_class_self(), x & 1);
      fflush(log);
      bytes = 0;
      loops = 0;
      last = now;
    }
  }
  return 0;
}
