// herdr-sysstat: one snapshot of system counters as one line of JSON, for the
// sys-stats mod. Cumulative counters (CPU ticks, disk bytes) are printed raw;
// the mod turns two snapshots into rates. Only cheap kernel calls; no polling loop.
//
// `herdr-sysstat procs`: the top apps by CPU and by memory, processes grouped by
// their outermost .app bundle (else by process name). Samples CPU time twice,
// one second apart. Only this user's processes: others' need root.
//
// Build: clang -O2 -o ~/.local/bin/herdr-sysstat sysstat.c -framework IOKit -framework CoreFoundation
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <mach/mach.h>
#include <sys/sysctl.h>
#include <sys/mount.h>
#include <unistd.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/IOKitLib.h>

// Private IOHID API for temperature sensors (Apple Silicon), as used by most monitors.
typedef struct __IOHIDEventSystemClient *IOHIDEventSystemClientRef;
typedef struct __IOHIDServiceClient *IOHIDServiceClientRef;
typedef struct __IOHIDEvent *IOHIDEventRef;
IOHIDEventSystemClientRef IOHIDEventSystemClientCreate(CFAllocatorRef);
int IOHIDEventSystemClientSetMatching(IOHIDEventSystemClientRef, CFDictionaryRef);
CFArrayRef IOHIDEventSystemClientCopyServices(IOHIDEventSystemClientRef);
IOHIDEventRef IOHIDServiceClientCopyEvent(IOHIDServiceClientRef, int64_t, int32_t, int64_t);
CFStringRef IOHIDServiceClientCopyProperty(IOHIDServiceClientRef, CFStringRef);
double IOHIDEventGetFloatValue(IOHIDEventRef, int32_t);
#define kIOHIDEventTypeTemperature 15

static void temps(int list) {
  int page = 0xff00, usage = 5;
  CFNumberRef p = CFNumberCreate(NULL, kCFNumberIntType, &page), u = CFNumberCreate(NULL, kCFNumberIntType, &usage);
  const void *k[] = {CFSTR("PrimaryUsagePage"), CFSTR("PrimaryUsage")}, *v[] = {p, u};
  CFDictionaryRef match = CFDictionaryCreate(NULL, k, v, 2, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  IOHIDEventSystemClientRef sys = IOHIDEventSystemClientCreate(kCFAllocatorDefault);
  double cpu_sum = 0, cpu_max = 0; int cpu_n = 0;
  if (sys) {
    IOHIDEventSystemClientSetMatching(sys, match);
    CFArrayRef svcs = IOHIDEventSystemClientCopyServices(sys);
    for (CFIndex i = 0; svcs && i < CFArrayGetCount(svcs); i++) {
      IOHIDServiceClientRef s = (IOHIDServiceClientRef)CFArrayGetValueAtIndex(svcs, i);
      CFStringRef name = IOHIDServiceClientCopyProperty(s, CFSTR("Product"));
      IOHIDEventRef ev = IOHIDServiceClientCopyEvent(s, kIOHIDEventTypeTemperature, 0, 0);
      char buf[128] = "";
      if (name) CFStringGetCString(name, buf, sizeof buf, kCFStringEncodingUTF8);
      if (ev) {
        double t = IOHIDEventGetFloatValue(ev, kIOHIDEventTypeTemperature << 16);
        if (list) printf("%s\t%.1f\n", buf, t);
        // CPU die sensors: "PMU tdie*" (Apple Silicon). Ignore bogus readings.
        if (strstr(buf, "tdie") && t > 5 && t < 130) { cpu_sum += t; cpu_n++; if (t > cpu_max) cpu_max = t; }
        CFRelease(ev);
      }
      if (name) CFRelease(name);
    }
    if (svcs) CFRelease(svcs);
    CFRelease(sys);
  }
  CFRelease(match); CFRelease(p); CFRelease(u);
  if (!list) {
    if (cpu_n) printf("\"temp\":%.1f,\"temp_max\":%.1f", cpu_sum / cpu_n, cpu_max);
    else printf("\"temp\":null,\"temp_max\":null");
  }
}

// ---- procs mode ----
typedef struct { char name[128]; double cpu; uint64_t mem; int n; } app_t;
typedef struct { pid_t pid; uint64_t t; uint64_t start; } sample_t;

static int sample(sample_t *out, int max) {
  static pid_t pids[8192];
  int n = proc_listallpids(pids, sizeof pids) ;
  int k = 0;
  for (int i = 0; i < n && k < max; i++) {
    struct rusage_info_v4 ri;
    if (proc_pid_rusage(pids[i], RUSAGE_INFO_V4, (rusage_info_t *)&ri) != 0) continue;
    out[k++] = (sample_t){pids[i], ri.ri_user_time + ri.ri_system_time, ri.ri_proc_start_abstime};
  }
  return k;
}

static void app_name(pid_t pid, char *out, size_t sz) {
  char path[PROC_PIDPATHINFO_MAXSIZE];
  out[0] = 0;
  if (proc_pidpath(pid, path, sizeof path) > 0) {
    char *app = strstr(path, ".app/");
    if (app) {
      *app = 0;
      char *slash = strrchr(path, '/');
      snprintf(out, sz, "%s", slash ? slash + 1 : path);
      return;
    }
  }
  if (proc_name(pid, out, (uint32_t)sz) <= 0) snprintf(out, sz, "%d", pid);
}

static int by_cpu(const void *a, const void *b) { double d = ((app_t *)b)->cpu - ((app_t *)a)->cpu; return d > 0 ? 1 : d < 0 ? -1 : 0; }
static int by_mem(const void *a, const void *b) { uint64_t x = ((app_t *)a)->mem, y = ((app_t *)b)->mem; return y > x ? 1 : y < x ? -1 : 0; }
static void json_str(const char *s) {
  putchar('"');
  for (; *s; s++) { if (*s == '"' || *s == '\\') putchar('\\'); if ((unsigned char)*s >= 0x20) putchar(*s); }
  putchar('"');
}
static void print_top(app_t *apps, int n, int top) {
  putchar('[');
  for (int i = 0; i < n && i < top; i++) {
    if (i) putchar(',');
    printf("{\"name\":"); json_str(apps[i].name);
    printf(",\"cpu\":%.1f,\"mem\":%llu,\"n\":%d}", apps[i].cpu, (unsigned long long)apps[i].mem, apps[i].n);
  }
  putchar(']');
}

static int procs(void) {
  enum { MAX = 8192, TOP = 6 };
  static sample_t a[MAX], b[MAX];
  static app_t apps[MAX];
  mach_timebase_info_data_t tb; mach_timebase_info(&tb);
  uint64_t t0 = mach_absolute_time();
  int na = sample(a, MAX);
  usleep(1000000);
  int nb = sample(b, MAX);
  double wall = (double)(mach_absolute_time() - t0) * tb.numer / tb.denom;  // ns
  int napps = 0;
  for (int i = 0; i < nb; i++) {
    double cpu = 0;
    for (int j = 0; j < na; j++) {
      if (a[j].pid != b[i].pid) continue;
      if (a[j].start == b[i].start && b[i].t >= a[j].t)  // same process, not a reused pid
        cpu = (double)(b[i].t - a[j].t) * tb.numer / tb.denom / wall * 100;
      break;
    }
    struct rusage_info_v4 ri;
    if (proc_pid_rusage(b[i].pid, RUSAGE_INFO_V4, (rusage_info_t *)&ri) != 0) continue;
    char name[128]; app_name(b[i].pid, name, sizeof name);
    int k = 0;
    while (k < napps && strcmp(apps[k].name, name)) k++;
    if (k == napps) { memset(&apps[k], 0, sizeof apps[k]); snprintf(apps[k].name, sizeof apps[k].name, "%s", name); napps++; }
    apps[k].cpu += cpu; apps[k].mem += ri.ri_phys_footprint; apps[k].n++;
  }
  printf("{\"cpu\":");
  qsort(apps, napps, sizeof *apps, by_cpu); print_top(apps, napps, TOP);
  printf(",\"mem\":");
  qsort(apps, napps, sizeof *apps, by_mem); print_top(apps, napps, TOP);
  printf("}\n");
  return 0;
}

int main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "sensors")) { temps(1); return 0; }
  if (argc > 1 && !strcmp(argv[1], "procs")) return procs();
  host_t host = mach_host_self();

  // CPU: cumulative ticks over all cores.
  host_cpu_load_info_data_t cpu; mach_msg_type_number_t n = HOST_CPU_LOAD_INFO_COUNT;
  host_statistics(host, HOST_CPU_LOAD_INFO, (host_info_t)&cpu, &n);
  int ncpu = 0; size_t sz = sizeof ncpu; sysctlbyname("hw.ncpu", &ncpu, &sz, NULL, 0);

  // Memory, as Activity Monitor's "Memory Used": app (internal - purgeable) + wired + compressed.
  vm_statistics64_data_t vm; n = HOST_VM_INFO64_COUNT;
  host_statistics64(host, HOST_VM_INFO64, (host_info64_t)&vm, &n);
  vm_size_t pg; host_page_size(host, &pg);
  uint64_t total = 0; sz = sizeof total; sysctlbyname("hw.memsize", &total, &sz, NULL, 0);
  uint64_t used = ((uint64_t)vm.internal_page_count - vm.purgeable_count + vm.wire_count + vm.compressor_page_count) * pg;
  int pressure = 0; sz = sizeof pressure; sysctlbyname("kern.memorystatus_vm_pressure_level", &pressure, &sz, NULL, 0);
  struct xsw_usage sw = {0}; sz = sizeof sw; sysctlbyname("vm.swapusage", &sw, &sz, NULL, 0);

  // Disk: cumulative bytes read/written by every block storage driver.
  uint64_t rd = 0, wr = 0;
  io_iterator_t it;
  if (IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOBlockStorageDriver"), &it) == KERN_SUCCESS) {
    io_object_t d;
    while ((d = IOIteratorNext(it))) {
      CFDictionaryRef st = IORegistryEntryCreateCFProperty(d, CFSTR("Statistics"), NULL, 0);
      if (st) {
        int64_t v = 0;
        CFNumberRef r = CFDictionaryGetValue(st, CFSTR("Bytes (Read)")), w = CFDictionaryGetValue(st, CFSTR("Bytes (Write)"));
        if (r && CFNumberGetValue(r, kCFNumberSInt64Type, &v)) rd += v;
        if (w && CFNumberGetValue(w, kCFNumberSInt64Type, &v)) wr += v;
        CFRelease(st);
      }
      IOObjectRelease(d);
    }
    IOObjectRelease(it);
  }
  // Free space of the data volume (its APFS container's free space).
  struct statfs fs = {0};
  statfs("/System/Volumes/Data", &fs);

  printf("{\"ncpu\":%d,\"cpu\":[%u,%u,%u,%u],", ncpu,
         cpu.cpu_ticks[CPU_STATE_USER], cpu.cpu_ticks[CPU_STATE_SYSTEM], cpu.cpu_ticks[CPU_STATE_IDLE], cpu.cpu_ticks[CPU_STATE_NICE]);
  printf("\"mem_used\":%llu,\"mem_total\":%llu,\"pressure\":%d,\"swap_used\":%llu,",
         (unsigned long long)used, (unsigned long long)total, pressure, (unsigned long long)sw.xsu_used);
  printf("\"disk_read\":%llu,\"disk_write\":%llu,\"disk_free\":%llu,\"disk_total\":%llu,",
         (unsigned long long)rd, (unsigned long long)wr,
         (unsigned long long)fs.f_bavail * fs.f_bsize, (unsigned long long)fs.f_blocks * fs.f_bsize);
  temps(0);
  printf("}\n");
  return 0;
}
