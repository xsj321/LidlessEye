// LidlessEye eBPF TLS plaintext programs.
//
// A separate object from `net.bpf.c` and `profile.bpf.c`: a kernel that
// rejects a TLS probe must cost the TLS subsystem its events, never the
// connection map or the flamegraph. The layout and ABI are described in
// `crates/lidlesseye-ebpf/src/tls/events.rs`.
//
// ## What is captured
//
// Every adapter emits the same `struct tls_event` into one ring buffer. For
// OpenSSL the entry uprobe records the call's arguments on the current thread
// and the return uprobe reads the *actual* number of bytes transferred:
//
//   * `SSL_write` / `SSL_read` return the byte count directly (<= 0 is an
//     error or a retry-wanted condition and emits nothing).
//   * `SSL_write_ex` / `SSL_read_ex` return 1 on success and store the count
//     in the `size_t *` fourth argument; 0 emits nothing.
//
// The plaintext is read at return, so a partial write ships exactly the bytes
// the library accepted and an uninitialised read buffer is never emitted.
//
// ## Rate limiting and bounds
//
// The user-space loader may override `tls_min_gap_ns`, `tls_sample_percent`,
// `tls_max_payload`, `tls_capture_outbound` and `tls_capture_inbound`. The
// optional minimum gap is keyed by (cgroup, SSL object) so one busy connection
// cannot starve another connection in the same process. Payloads are bounded
// by `TLS_SAMPLE`; an event whose original length exceeds the captured length
// carries `TLS_F_TRUNCATED`. `tls_counters` accounts for ring-buffer loss and
// user-memory read failures so user space can report them instead of guessing.
//
// ## Socket correlation
//
// `SSL_set_fd` records the application's file descriptor per SSL object and
// `SSL_free` drops it. `SSL_get_fd` is not probed; applications that attach
// their transport with `SSL_set_bio` instead of `SSL_set_fd` emit events with
// `fd == -1`, and user space reports correlation as unavailable rather than
// guessing.

typedef unsigned char __u8;
typedef unsigned short __u16;
typedef unsigned int __u32;
typedef int __s32;
typedef unsigned long long __u64;
typedef long long __s64;

#define SEC(name) __attribute__((section(name), used))
#define __always_inline inline __attribute__((always_inline))
#define __uint(name, val) int (*name)[val]
#define __type(name, val) typeof(val) *name

#define BPF_MAP_TYPE_LRU_HASH 9
#define BPF_MAP_TYPE_PERCPU_ARRAY 6
#define BPF_MAP_TYPE_RINGBUF 27
#define BPF_ANY 0

/* ---- helper ABI ------------------------------------------------------- */
/* `const` keeps the target in the verifier's helper table; see net.bpf.c. */
static void *(*const bpf_map_lookup_elem)(void *map, const void *key) = (void *)1;
static long (*const bpf_map_update_elem)(void *map, const void *key, const void *value,
                                         __u64 flags) = (void *)2;
static long (*const bpf_map_delete_elem)(void *map, const void *key) = (void *)3;
static __u64 (*const bpf_ktime_get_ns)(void) = (void *)5;
static __u32 (*const bpf_get_prandom_u32)(void) = (void *)7;
static __u64 (*const bpf_get_current_pid_tgid)(void) = (void *)14;
static __u64 (*const bpf_get_current_cgroup_id)(void) = (void *)80;
static long (*const bpf_probe_read_user)(void *dst, __u32 size, const void *src) = (void *)112;
static long (*const bpf_ringbuf_output)(void *ringbuf, void *data, __u64 size,
                                        __u64 flags) = (void *)130;

/* ---- user-space ABI --------------------------------------------------- */
/* Keep in sync with `tls/events.rs`: HEADER is 64 bytes, payload starts there. */
#define TLS_SAMPLE 2048
#define TLS_RUNTIME_OPENSSL 1U
#define TLS_DIR_OUTBOUND 0U
#define TLS_DIR_INBOUND 1U
#define TLS_F_TRUNCATED 1U

struct tls_event {
    __u64 timestamp_ns;
    __u32 pid;
    __u32 tid;
    __u32 runtime;
    __u32 direction;
    __u64 tls_object;
    __u64 socket_cookie;
    __u64 cgroup;
    __s32 fd;
    __u32 flags;
    __u32 captured_len;
    __u32 original_len;
    __u8 payload[TLS_SAMPLE];
};

/* Thread-local pending call kinds. Bit 1 is the direction (2 = inbound) and
 * bit 0 marks the `_ex` ABI with its out-parameter in the fourth argument. */
#define TLS_IO_OUT_PLAIN 0U
#define TLS_IO_OUT_EX 1U
#define TLS_IO_IN_PLAIN 2U
#define TLS_IO_IN_EX 3U

/* ---- registers -------------------------------------------------------- */
#if defined(LIDLESSEYE_ARCH_X86_64)
struct pt_regs {
    unsigned long r15, r14, r13, r12, bp, bx, r11, r10, r9, r8, ax, cx, dx, si,
        di, orig_ax, ip, cs, flags, sp, ss;
} __attribute__((preserve_access_index));
#define PARM1(ctx) ((ctx)->di)
#define PARM2(ctx) ((ctx)->si)
#define PARM3(ctx) ((ctx)->dx)
#define PARM4(ctx) ((ctx)->cx)
#define RETVAL(ctx) ((ctx)->ax)
#elif defined(LIDLESSEYE_ARCH_AARCH64)
struct user_pt_regs {
    __u64 regs[31];
    __u64 sp;
    __u64 pc;
    __u64 pstate;
} __attribute__((preserve_access_index));

struct pt_regs {
    struct user_pt_regs user_regs;
} __attribute__((preserve_access_index));
#define PARM1(ctx) ((ctx)->user_regs.regs[0])
#define PARM2(ctx) ((ctx)->user_regs.regs[1])
#define PARM3(ctx) ((ctx)->user_regs.regs[2])
#define PARM4(ctx) ((ctx)->user_regs.regs[3])
#define RETVAL(ctx) ((ctx)->user_regs.regs[0])
#else
struct pt_regs {
    __u64 unused;
} __attribute__((preserve_access_index));
#define PARM1(ctx) 0
#define PARM2(ctx) 0
#define PARM3(ctx) 0
#define PARM4(ctx) 0
#define RETVAL(ctx) 0
#endif

/* ---- tunables --------------------------------------------------------- */
/* Zero disables the per-connection minimum gap. A non-zero value bounds how
 * often one (cgroup, SSL object) pair may emit while still sampling every
 * concurrent connection independently. */
const volatile __u64 tls_min_gap_ns = 0;
/* Probability (0..=100) that an otherwise eligible event is emitted. */
const volatile __u32 tls_sample_percent = 100;
const volatile __u32 tls_max_payload = TLS_SAMPLE;
const volatile __u32 tls_capture_outbound = 1;
const volatile __u32 tls_capture_inbound = 1;

/* ---- maps ------------------------------------------------------------- */
struct pending_io {
    __u64 ssl;
    __u64 buf;
    __u64 aux;
    __u64 cgroup;
    __u32 requested;
    __u32 kind;
    __u32 pid;
    __u32 tid;
};

struct tls_rate_key {
    __u64 cgroup;
    __u64 ssl;
};

struct {
    __uint(type, BPF_MAP_TYPE_LRU_HASH);
    __uint(max_entries, 8192);
    __type(key, __u64);
    __type(value, struct pending_io);
} tls_pending SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_LRU_HASH);
    __uint(max_entries, 16384);
    __type(key, struct tls_rate_key);
    __type(value, __u64);
} tls_rate SEC(".maps");

/* SSL object -> application file descriptor, learned from SSL_set_fd and
 * dropped on SSL_free. A value of -1 means the transport was attached with
 * SSL_set_bio or the object has not been seen yet. */
struct {
    __uint(type, BPF_MAP_TYPE_LRU_HASH);
    __uint(max_entries, 16384);
    __type(key, __u64);
    __type(value, __s32);
} tls_fd SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_RINGBUF);
    __uint(max_entries, 1 << 22);
} tls_events SEC(".maps");

/* One event buffer per CPU; a 2112-byte record does not fit on the BPF stack. */
struct {
    __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
    __uint(max_entries, 1);
    __type(key, __u32);
    __type(value, struct tls_event);
} tls_scratch SEC(".maps");

struct tls_counters {
    __u64 emitted;
    __u64 ringbuf_drops;
    __u64 read_failures;
};

struct {
    __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
    __uint(max_entries, 1);
    __type(key, __u32);
    __type(value, struct tls_counters);
} tls_counters SEC(".maps");

/* ---- common capture path ---------------------------------------------- */
static __always_inline int tls_begin(struct pt_regs *ctx, __u32 kind) {
    if ((kind & 2U) == 0U) {
        if (!tls_capture_outbound) {
            return 0;
        }
    } else if (!tls_capture_inbound) {
        return 0;
    }

    __u64 ssl = PARM1(ctx);
    __u64 buf = PARM2(ctx);
    __u64 num = PARM3(ctx);
    if (ssl == 0 || buf == 0 || num == 0) {
        return 0;
    }
    __u64 aux = 0;
    if (kind & 1U) {
        aux = PARM4(ctx);
        if (aux == 0) {
            return 0;
        }
    }

    __u64 cgroup = bpf_get_current_cgroup_id();
    __u64 key = bpf_get_current_pid_tgid();
    struct pending_io pending = {};
    pending.ssl = ssl;
    pending.buf = buf;
    pending.aux = aux;
    pending.cgroup = cgroup;
    pending.requested = num > 0xffffffffULL ? 0xffffffffU : (__u32)num;
    pending.kind = kind;
    pending.pid = (__u32)(key >> 32);
    pending.tid = (__u32)key;
    bpf_map_update_elem((void *)&tls_pending, &key, &pending, BPF_ANY);
    return 0;
}

static __always_inline int tls_finish(struct pt_regs *ctx, __u32 kind) {
    __u64 key = bpf_get_current_pid_tgid();
    struct pending_io *slot = bpf_map_lookup_elem((void *)&tls_pending, &key);
    if (!slot) {
        return 0;
    }
    struct pending_io pending = *slot;
    bpf_map_delete_elem((void *)&tls_pending, &key);
    if (pending.kind != kind) {
        return 0;
    }

    __s64 ret = (__s64)RETVAL(ctx);
    __u64 actual = 0;
    if (kind & 1U) {
        /* `_ex` APIs: 1 means success, the byte count is in the out-parameter. */
        if ((__s32)ret != 1) {
            return 0;
        }
        __u64 done = 0;
        if (bpf_probe_read_user(&done, sizeof(done), (void *)pending.aux) != 0) {
            return 0;
        }
        actual = done;
    } else {
        /* Classic APIs: the return value is the byte count, <= 0 is an error. */
        __s32 r = (__s32)ret;
        if (r <= 0) {
            return 0;
        }
        actual = (__u64)(__u32)r;
    }
    if (actual == 0) {
        return 0;
    }

    /* Clamp the 64-bit byte count before narrowing: the verifier loses the
     * upper bound on a narrowed ternary, and `bpf_probe_read_user` then
     * rejects the copy as an unbounded memory access. Checking the 64-bit
     * value and only then narrowing is the same shape the socket sample path
     * uses. */
    __u64 limit = tls_max_payload;
    if (limit > TLS_SAMPLE) {
        limit = TLS_SAMPLE;
    }
    __u64 bounded = actual;
    if (bounded > limit) {
        bounded = limit;
    }
    __u32 cap = (__u32)bounded;
    if (cap == 0 || cap > TLS_SAMPLE) {
        return 0;
    }
    __u32 original = actual > 0xffffffffULL ? 0xffffffffU : (__u32)actual;

    __u32 zero = 0;
    struct tls_counters *counters = bpf_map_lookup_elem((void *)&tls_counters, &zero);
    if (tls_sample_percent < 100 && (bpf_get_prandom_u32() % 100) >= tls_sample_percent) {
        return 0;
    }
    __u64 gap = tls_min_gap_ns;
    if (gap != 0) {
        __u64 now = bpf_ktime_get_ns();
        struct tls_rate_key rate_key = {};
        rate_key.cgroup = pending.cgroup;
        rate_key.ssl = pending.ssl;
        __u64 *last = bpf_map_lookup_elem((void *)&tls_rate, &rate_key);
        if (last && now - *last < gap) {
            return 0;
        }
        bpf_map_update_elem((void *)&tls_rate, &rate_key, &now, BPF_ANY);
    }

    struct tls_event *ev = bpf_map_lookup_elem((void *)&tls_scratch, &zero);
    if (!ev) {
        return 0;
    }
    ev->timestamp_ns = bpf_ktime_get_ns();
    ev->pid = pending.pid;
    ev->tid = pending.tid;
    ev->runtime = TLS_RUNTIME_OPENSSL;
    ev->direction = (kind & 2U) ? TLS_DIR_INBOUND : TLS_DIR_OUTBOUND;
    ev->tls_object = pending.ssl;
    ev->socket_cookie = 0;
    ev->cgroup = pending.cgroup;
    __s32 fd = -1;
    __s32 *fdp = bpf_map_lookup_elem((void *)&tls_fd, &pending.ssl);
    if (fdp) {
        fd = *fdp;
    }
    ev->fd = fd;
    ev->flags = original > cap ? TLS_F_TRUNCATED : 0U;
    ev->captured_len = cap;
    ev->original_len = original;
    if (bpf_probe_read_user(ev->payload, cap, (void *)pending.buf) != 0) {
        if (counters) {
            counters->read_failures += 1;
        }
        return 0;
    }
    long rc = bpf_ringbuf_output((void *)&tls_events, ev, sizeof(struct tls_event), 0);
    if (counters) {
        if (rc == 0) {
            counters->emitted += 1;
        } else {
            counters->ringbuf_drops += 1;
        }
    }
    return 0;
}

/* ---- OpenSSL adapter --------------------------------------------------- */
SEC("uprobe.multi/SSL_write")
int tls_openssl_write_enter(struct pt_regs *ctx) {
    return tls_begin(ctx, TLS_IO_OUT_PLAIN);
}

SEC("uretprobe.multi/SSL_write")
int tls_openssl_write_exit(struct pt_regs *ctx) {
    return tls_finish(ctx, TLS_IO_OUT_PLAIN);
}

SEC("uprobe.multi/SSL_write_ex")
int tls_openssl_write_ex_enter(struct pt_regs *ctx) {
    return tls_begin(ctx, TLS_IO_OUT_EX);
}

SEC("uretprobe.multi/SSL_write_ex")
int tls_openssl_write_ex_exit(struct pt_regs *ctx) {
    return tls_finish(ctx, TLS_IO_OUT_EX);
}

SEC("uprobe.multi/SSL_read")
int tls_openssl_read_enter(struct pt_regs *ctx) {
    return tls_begin(ctx, TLS_IO_IN_PLAIN);
}

SEC("uretprobe.multi/SSL_read")
int tls_openssl_read_exit(struct pt_regs *ctx) {
    return tls_finish(ctx, TLS_IO_IN_PLAIN);
}

SEC("uprobe.multi/SSL_read_ex")
int tls_openssl_read_ex_enter(struct pt_regs *ctx) {
    return tls_begin(ctx, TLS_IO_IN_EX);
}

SEC("uretprobe.multi/SSL_read_ex")
int tls_openssl_read_ex_exit(struct pt_regs *ctx) {
    return tls_finish(ctx, TLS_IO_IN_EX);
}

/* `SSL_set_fd(SSL *ssl, int fd)` attaches the application's socket to the SSL
 * object; remembering it here is what lets user space resolve the TLS object
 * to a TCP five-tuple. */
SEC("uprobe.multi/SSL_set_fd")
int tls_openssl_set_fd(struct pt_regs *ctx) {
    __u64 ssl = PARM1(ctx);
    __u64 fd = PARM2(ctx);
    if (ssl == 0) {
        return 0;
    }
    __s32 value = (__s32)(__u32)fd;
    bpf_map_update_elem((void *)&tls_fd, &ssl, &value, BPF_ANY);
    return 0;
}

/* `SSL_free(SSL *ssl)` ends the object's lifetime; drop its descriptor mapping
 * so a recycled address cannot inherit a stale socket. */
SEC("uprobe.multi/SSL_free")
int tls_openssl_free(struct pt_regs *ctx) {
    __u64 ssl = PARM1(ctx);
    if (ssl != 0) {
        bpf_map_delete_elem((void *)&tls_fd, &ssl);
    }
    return 0;
}

char LICENSE[] SEC("license") = "GPL";
