// herdr-sysstat: one snapshot of system counters as one line of JSON, for the
// sys-stats mod. Cumulative counters (CPU ticks, network bytes) are printed raw;
// the mod turns two snapshots into rates. Only cheap kernel calls; no polling loop.
//
// Build: clang -O2 -o ~/.local/bin/herdr-sysstat sysstat.c -framework IOKit -framework CoreFoundation
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <mach/mach.h>
#include <sys/sysctl.h>
#include <net/if.h>
#include <net/route.h>
#include <CoreFoundation/CoreFoundation.h>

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

int main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "sensors")) { temps(1); return 0; }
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

  // Network: 64-bit byte counters of all non-loopback interfaces.
  uint64_t ib = 0, ob = 0;
  int mib[] = {CTL_NET, PF_ROUTE, 0, 0, NET_RT_IFLIST2, 0};
  size_t len = 0;
  if (sysctl(mib, 6, NULL, &len, NULL, 0) == 0) {
    char *buf = malloc(len);
    if (buf && sysctl(mib, 6, buf, &len, NULL, 0) == 0) {
      for (char *c = buf; c < buf + len;) {
        struct if_msghdr *h = (struct if_msghdr *)c;
        if (h->ifm_type == RTM_IFINFO2) {
          struct if_msghdr2 *h2 = (struct if_msghdr2 *)h;
          if (!(h2->ifm_flags & IFF_LOOPBACK)) { ib += h2->ifm_data.ifi_ibytes; ob += h2->ifm_data.ifi_obytes; }
        }
        c += h->ifm_msglen;
      }
    }
    free(buf);
  }

  printf("{\"ncpu\":%d,\"cpu\":[%u,%u,%u,%u],", ncpu,
         cpu.cpu_ticks[CPU_STATE_USER], cpu.cpu_ticks[CPU_STATE_SYSTEM], cpu.cpu_ticks[CPU_STATE_IDLE], cpu.cpu_ticks[CPU_STATE_NICE]);
  printf("\"mem_used\":%llu,\"mem_total\":%llu,\"pressure\":%d,\"swap_used\":%llu,",
         (unsigned long long)used, (unsigned long long)total, pressure, (unsigned long long)sw.xsu_used);
  printf("\"net_in\":%llu,\"net_out\":%llu,", (unsigned long long)ib, (unsigned long long)ob);
  temps(0);
  printf("}\n");
  return 0;
}
