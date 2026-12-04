/*
 * t3-harness-gate — Fast single-binary multi-harness lifecycle hook gate.
 *
 * Unifies ui-gate, verify-gate, the file-edit half of sim-gate and Linux CPU PSI
 * (>40%) build-pressure gating in one native C binary (~1-3 ms) across Claude Code,
 * Codex CLI, and Antigravity. Shell commands still go to the user's Node hooks
 * (sim-gate for all of them, limits-gate for git and gh), which it calls itself.
 *
 * Build: cc -O2 -Wall -Wextra -Werror -o t3-harness-gate harness-gate.c
 */

#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define HARNESS_GATE_VERSION "1.0.0"
#define PATH_BUF_SZ (PATH_MAX * 2)
#define MAX_STDIN_BYTES (64 * 1024 * 1024)
#define MAX_JSON_DEPTH 256
#define UNREADABLE_INPUT_REASON "Blocked: this call is too large, too deeply nested or names too long a path for the harness gate to check. Split it or use a shorter path."
#define ANTIGRAVITY_NO_OBJECTION "{\"decision\":\"ask\"}"
/* The user's own Node hooks, relative to the harness directory. */
#define SIM_GATE_HOOK "hooks/sim-gate.mjs"
#define LIMITS_GATE_HOOK "hooks/limits-gate.mjs"
/*
 * What a Node hook may take before it is ended. Node needs between 1 and 2 GB of address space
 * to start; 4 GB leaves room for that and still stops a hook that reads without end.
 */
#define NODE_HOOK_MEMORY_MB 4096
#define NODE_HOOK_SECONDS 20
#define MAX_PATH_SEGMENTS 256
#define MAX_BLOCKS 2
#define UI_GATE_MAX_AGE_SECS (14LL * 24 * 3600)
#define SIM_SNAP_MAX_AGE_SECS (3600LL)
#define DEFAULT_PSI_THRESHOLD 40.0
#define DEFAULT_PSI_MAX_WAIT_SECS 15

typedef enum {
  DIALECT_CLAUDE = 0,
  DIALECT_ANTIGRAVITY = 1,
} HarnessDialect;

typedef enum {
  EVENT_UNKNOWN = 0,
  EVENT_PRE_TOOL_USE,
  EVENT_POST_TOOL_USE,
  EVENT_SESSION_START,
} HookEvent;

/*
 * Set when an input is nested too deeply or a path is too long to read in full. The gate cannot
 * judge such a call, and letting it through would make "too big to check" a way around every gate.
 */
static bool g_unreadable_input = false;

typedef enum {
  CLASS_NONE = 0,
  CLASS_HARNESS,
  CLASS_RECORD,
} PathClass;

/* ------------------------------------------------------------------ String buffer */

typedef struct {
  char *data;
  size_t len;
  size_t cap;
} StrBuf;

static void sb_init(StrBuf *sb) {
  sb->data = NULL;
  sb->len = 0;
  sb->cap = 0;
}

static void sb_free(StrBuf *sb) {
  free(sb->data);
  sb->data = NULL;
  sb->len = 0;
  sb->cap = 0;
}

static bool sb_reserve(StrBuf *sb, size_t extra) {
  if (sb->len + extra + 1 <= sb->cap) return true;
  size_t ncap = sb->cap ? sb->cap * 2 : 256;
  while (ncap < sb->len + extra + 1) ncap *= 2;
  char *p = realloc(sb->data, ncap);
  if (!p) return false;
  sb->data = p;
  sb->cap = ncap;
  return true;
}

static bool sb_append_n(StrBuf *sb, const char *s, size_t n) {
  if (!sb_reserve(sb, n)) return false;
  memcpy(sb->data + sb->len, s, n);
  sb->len += n;
  sb->data[sb->len] = '\0';
  return true;
}

static bool sb_append(StrBuf *sb, const char *s) {
  return sb_append_n(sb, s, strlen(s));
}

static bool sb_append_char(StrBuf *sb, char c) {
  return sb_append_n(sb, &c, 1);
}

static void sb_append_json_escaped(StrBuf *sb, const char *s) {
  sb_append_char(sb, '"');
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    switch (*p) {
      case '"':  sb_append(sb, "\\\""); break;
      case '\\': sb_append(sb, "\\\\"); break;
      case '\b': sb_append(sb, "\\b"); break;
      case '\f': sb_append(sb, "\\f"); break;
      case '\n': sb_append(sb, "\\n"); break;
      case '\r': sb_append(sb, "\\r"); break;
      case '\t': sb_append(sb, "\\t"); break;
      default:
        if (*p < 0x20) {
          char esc[8];
          snprintf(esc, sizeof(esc), "\\u%04x", *p);
          sb_append(sb, esc);
        } else {
          sb_append_char(sb, (char)*p);
        }
        break;
    }
  }
  sb_append_char(sb, '"');
}

/* ------------------------------------------------------------------ SHA-256 */

static const uint32_t SHA256_K[64] = {
  0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
  0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
  0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
  0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
  0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
  0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
  0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
  0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
};

static inline uint32_t rotr32(uint32_t x, unsigned n) {
  return (x >> n) | (x << (32 - n));
}

static void sha256_transform(uint32_t state[8], const uint8_t block[64]) {
  uint32_t w[64];
  for (int i = 0; i < 16; i++) {
    w[i] = ((uint32_t)block[i * 4] << 24) |
           ((uint32_t)block[i * 4 + 1] << 16) |
           ((uint32_t)block[i * 4 + 2] << 8) |
           ((uint32_t)block[i * 4 + 3]);
  }
  for (int i = 16; i < 64; i++) {
    uint32_t s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
    uint32_t s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  uint32_t a = state[0], b = state[1], c = state[2], d = state[3];
  uint32_t e = state[4], f = state[5], g = state[6], h = state[7];
  for (int i = 0; i < 64; i++) {
    uint32_t S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
    uint32_t ch = (e & f) ^ ((~e) & g);
    uint32_t t1 = h + S1 + ch + SHA256_K[i] + w[i];
    uint32_t S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
    uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
    uint32_t t2 = S0 + maj;
    h = g; g = f; f = e; e = d + t1;
    d = c; c = b; b = a; a = t1 + t2;
  }
  state[0] += a; state[1] += b; state[2] += c; state[3] += d;
  state[4] += e; state[5] += f; state[6] += g; state[7] += h;
}

static void sha256_hex16(const char *input, char out[17]) {
  uint32_t state[8] = {
    0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
    0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u,
  };
  const uint8_t *data = (const uint8_t *)input;
  size_t len = strlen(input);
  size_t offset = 0;
  while (len - offset >= 64) {
    sha256_transform(state, data + offset);
    offset += 64;
  }
  uint8_t block[64];
  memset(block, 0, sizeof(block));
  size_t rem = len - offset;
  if (rem) memcpy(block, data + offset, rem);
  block[rem] = 0x80;
  if (rem >= 56) {
    sha256_transform(state, block);
    memset(block, 0, sizeof(block));
  }
  uint64_t bitlen = (uint64_t)len * 8;
  for (int i = 0; i < 8; i++) block[63 - i] = (uint8_t)(bitlen >> (i * 8));
  sha256_transform(state, block);
  snprintf(out, 17, "%08x%08x", state[0], state[1]);
}

/* ------------------------------------------------------------------ Minimal JSON parser */

static const char *json_skip_ws(const char *p) {
  while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
  return p;
}

static int hex_val(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static void append_utf8(StrBuf *sb, uint32_t cp) {
  if (cp <= 0x7F) {
    sb_append_char(sb, (char)cp);
  } else if (cp <= 0x7FF) {
    sb_append_char(sb, (char)(0xC0 | (cp >> 6)));
    sb_append_char(sb, (char)(0x80 | (cp & 0x3F)));
  } else if (cp <= 0xFFFF) {
    sb_append_char(sb, (char)(0xE0 | (cp >> 12)));
    sb_append_char(sb, (char)(0x80 | ((cp >> 6) & 0x3F)));
    sb_append_char(sb, (char)(0x80 | (cp & 0x3F)));
  } else if (cp <= 0x10FFFF) {
    sb_append_char(sb, (char)(0xF0 | (cp >> 18)));
    sb_append_char(sb, (char)(0x80 | ((cp >> 12) & 0x3F)));
    sb_append_char(sb, (char)(0x80 | ((cp >> 6) & 0x3F)));
    sb_append_char(sb, (char)(0x80 | (cp & 0x3F)));
  }
}

static const char *json_parse_string(const char *p, StrBuf *out) {
  if (*p != '"') return NULL;
  p++;
  while (*p && *p != '"') {
    if (*p == '\\') {
      p++;
      switch (*p) {
        case '"':  if (out) sb_append_char(out, '"'); p++; break;
        case '\\': if (out) sb_append_char(out, '\\'); p++; break;
        case '/':  if (out) sb_append_char(out, '/'); p++; break;
        case 'b':  if (out) sb_append_char(out, '\b'); p++; break;
        case 'f':  if (out) sb_append_char(out, '\f'); p++; break;
        case 'n':  if (out) sb_append_char(out, '\n'); p++; break;
        case 'r':  if (out) sb_append_char(out, '\r'); p++; break;
        case 't':  if (out) sb_append_char(out, '\t'); p++; break;
        case 'u': {
          if (!p[1] || !p[2] || !p[3] || !p[4]) return NULL;
          int h0 = hex_val(p[1]), h1 = hex_val(p[2]), h2 = hex_val(p[3]), h3 = hex_val(p[4]);
          if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return NULL;
          uint32_t cp = (uint32_t)((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
          p += 5;
          if (cp >= 0xD800 && cp <= 0xDBFF && p[0] == '\\' && p[1] == 'u' &&
              p[2] && p[3] && p[4] && p[5]) {
            int l0 = hex_val(p[2]), l1 = hex_val(p[3]), l2 = hex_val(p[4]), l3 = hex_val(p[5]);
            if (l0 >= 0 && l1 >= 0 && l2 >= 0 && l3 >= 0) {
              uint32_t low = (uint32_t)((l0 << 12) | (l1 << 8) | (l2 << 4) | l3);
              if (low >= 0xDC00 && low <= 0xDFFF) {
                cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
                p += 6;
              }
            }
          }
          if (out) append_utf8(out, cp);
          break;
        }
        default:
          return NULL;
      }
    } else {
      if (out) sb_append_char(out, *p);
      p++;
    }
  }
  if (*p != '"') return NULL;
  return p + 1;
}

static const char *json_skip_value(const char *p);

static const char *json_skip_object(const char *p) {
  if (*p != '{') return NULL;
  p = json_skip_ws(p + 1);
  if (*p == '}') return p + 1;
  while (*p) {
    p = json_parse_string(p, NULL);
    if (!p) return NULL;
    p = json_skip_ws(p);
    if (*p != ':') return NULL;
    p = json_skip_ws(p + 1);
    p = json_skip_value(p);
    if (!p) return NULL;
    p = json_skip_ws(p);
    if (*p == ',') { p = json_skip_ws(p + 1); continue; }
    if (*p == '}') return p + 1;
    return NULL;
  }
  return NULL;
}

static const char *json_skip_array(const char *p) {
  if (*p != '[') return NULL;
  p = json_skip_ws(p + 1);
  if (*p == ']') return p + 1;
  while (*p) {
    p = json_skip_value(p);
    if (!p) return NULL;
    p = json_skip_ws(p);
    if (*p == ',') { p = json_skip_ws(p + 1); continue; }
    if (*p == ']') return p + 1;
    return NULL;
  }
  return NULL;
}

static const char *json_skip_nested(const char *p) {
  static int depth = 0;
  if (depth >= MAX_JSON_DEPTH) {
    g_unreadable_input = true;
    return NULL;
  }
  depth++;
  const char *end = (*p == '{') ? json_skip_object(p) : json_skip_array(p);
  depth--;
  return end;
}

static const char *json_skip_value(const char *p) {
  p = json_skip_ws(p);
  if (*p == '"') return json_parse_string(p, NULL);
  if (*p == '{' || *p == '[') return json_skip_nested(p);
  if (strncmp(p, "true", 4) == 0) return p + 4;
  if (strncmp(p, "false", 5) == 0) return p + 5;
  if (strncmp(p, "null", 4) == 0) return p + 4;
  if (*p == '-' || isdigit((unsigned char)*p)) {
    if (*p == '-') p++;
    while (isdigit((unsigned char)*p)) p++;
    if (*p == '.') { p++; while (isdigit((unsigned char)*p)) p++; }
    if (*p == 'e' || *p == 'E') {
      p++;
      if (*p == '+' || *p == '-') p++;
      while (isdigit((unsigned char)*p)) p++;
    }
    return p;
  }
  return NULL;
}

/* Find a direct field value pointer inside a JSON object string starting at obj. */
static const char *json_find_field(const char *obj, const char *target_key) {
  const char *p = json_skip_ws(obj);
  if (*p != '{') return NULL;
  p = json_skip_ws(p + 1);
  if (*p == '}') return NULL;
  StrBuf key;
  sb_init(&key);
  while (*p) {
    key.len = 0;
    p = json_parse_string(p, &key);
    if (!p) { sb_free(&key); return NULL; }
    p = json_skip_ws(p);
    if (*p != ':') { sb_free(&key); return NULL; }
    p = json_skip_ws(p + 1);
    if (key.data && strcmp(key.data, target_key) == 0) {
      sb_free(&key);
      return p;
    }
    p = json_skip_value(p);
    if (!p) { sb_free(&key); return NULL; }
    p = json_skip_ws(p);
    if (*p == ',') { p = json_skip_ws(p + 1); continue; }
    break;
  }
  sb_free(&key);
  return NULL;
}

static bool json_get_string(const char *obj, const char *key, StrBuf *out) {
  const char *v = json_find_field(obj, key);
  if (!v || *v != '"') return false;
  out->len = 0;
  return json_parse_string(v, out) != NULL;
}

static bool json_get_number(const char *obj, const char *key, double *out) {
  const char *v = json_find_field(obj, key);
  if (!v || (*v != '-' && !isdigit((unsigned char)*v))) return false;
  char *end = NULL;
  double val = strtod(v, &end);
  if (end == v) return false;
  *out = val;
  return true;
}

static bool json_get_bool(const char *obj, const char *key, bool *out) {
  const char *v = json_find_field(obj, key);
  if (!v) return false;
  if (strncmp(v, "true", 4) == 0) { *out = true; return true; }
  if (strncmp(v, "false", 5) == 0) { *out = false; return true; }
  return false;
}

/* ------------------------------------------------------------------ Filesystem helpers */

static bool mkdir_p(const char *path) {
  char tmp[PATH_MAX];
  size_t len = strlen(path);
  if (len == 0 || len >= sizeof(tmp)) return false;
  memcpy(tmp, path, len + 1);
  if (tmp[len - 1] == '/') tmp[len - 1] = '\0';
  for (char *p = tmp + 1; *p; p++) {
    if (*p == '/') {
      *p = '\0';
      if (mkdir(tmp, 0755) != 0 && errno != EEXIST) return false;
      *p = '/';
    }
  }
  return mkdir(tmp, 0755) == 0 || errno == EEXIST;
}

static bool read_file_all(const char *path, StrBuf *out, size_t max_bytes) {
  FILE *fp = fopen(path, "rb");
  if (!fp) return false;
  char buf[4096];
  size_t total = 0;
  size_t n;
  while ((n = fread(buf, 1, sizeof(buf), fp)) > 0) {
    if (total + n > max_bytes) {
      fclose(fp);
      return false;
    }
    if (!sb_append_n(out, buf, n)) {
      fclose(fp);
      return false;
    }
    total += n;
  }
  fclose(fp);
  if (!out->data) sb_append(out, "");
  return true;
}

static bool write_file_str(const char *path, const char *content) {
  FILE *fp = fopen(path, "wb");
  if (!fp) return false;
  size_t len = strlen(content);
  bool ok = fwrite(content, 1, len, fp) == len;
  if (fclose(fp) != 0) ok = false;
  return ok;
}

static void safe_id(const char *in, char *out, size_t out_sz) {
  if (!in || !*in) {
    snprintf(out, out_sz, "none");
    return;
  }
  size_t j = 0;
  for (size_t i = 0; in[i] && j + 1 < out_sz; i++) {
    unsigned char c = (unsigned char)in[i];
    out[j++] = (isalnum(c) || c == '_' || c == '-') ? (char)c : '_';
  }
  out[j] = '\0';
}

static void path_join(char *out, size_t out_sz, const char *a, const char *b) {
  if (out_sz == 0) return;
  size_t alen = strlen(a);
  if (alen >= out_sz) alen = out_sz - 1;
  memcpy(out, a, alen);
  size_t pos = alen;
  if (pos > 0 && out[pos - 1] != '/' && b[0] != '/' && pos + 1 < out_sz) {
    out[pos++] = '/';
  }
  size_t blen = strlen(b);
  if (pos + blen >= out_sz) blen = out_sz - 1 - pos;
  memcpy(out + pos, b, blen);
  out[pos + blen] = '\0';
}

static void path_join3(char *out, size_t out_sz, const char *a, const char *b, const char *c) {
  char tmp[PATH_BUF_SZ];
  path_join(tmp, sizeof(tmp), a, b);
  path_join(out, out_sz, tmp, c);
}

static const char *get_home(void) {
  const char *h = getenv("HOME");
  return (h && *h) ? h : "/tmp";
}

static void expand_home(const char *raw, char *out, size_t out_sz) {
  const char *home = get_home();
  if (raw[0] == '~' && (raw[1] == '/' || raw[1] == '\0')) {
    snprintf(out, out_sz, "%s%s", home, raw + 1);
  } else if (strncmp(raw, "$HOME", 5) == 0 && (raw[5] == '/' || raw[5] == '\0')) {
    snprintf(out, out_sz, "%s%s", home, raw + 5);
  } else if (strncmp(raw, "${HOME}", 7) == 0 && (raw[7] == '/' || raw[7] == '\0')) {
    snprintf(out, out_sz, "%s%s", home, raw + 7);
  } else {
    snprintf(out, out_sz, "%s", raw);
  }
}

/* Normalize lexical path (resolves . and ..) without requiring existence. */
static void normalize_path(const char *in, char *out, size_t out_sz) {
  const char *segs[MAX_PATH_SEGMENTS];
  size_t seglens[MAX_PATH_SEGMENTS];
  int depth = 0;
  bool abs = (in[0] == '/');
  const char *p = in;
  while (*p) {
    while (*p == '/') p++;
    if (!*p) break;
    const char *start = p;
    while (*p && *p != '/') p++;
    size_t len = (size_t)(p - start);
    if (len == 1 && start[0] == '.') continue;
    if (len == 2 && start[0] == '.' && start[1] == '.') {
      if (depth > 0) depth--;
      continue;
    }
    if (depth < MAX_PATH_SEGMENTS) {
      segs[depth] = start;
      seglens[depth] = len;
      depth++;
    } else {
      g_unreadable_input = true;
    }
  }
  size_t pos = 0;
  if (abs && pos + 1 < out_sz) out[pos++] = '/';
  for (int i = 0; i < depth; i++) {
    if (i > 0 && pos + 1 < out_sz) out[pos++] = '/';
    size_t copy = seglens[i];
    if (pos + copy >= out_sz) copy = out_sz - pos - 1;
    memcpy(out + pos, segs[i], copy);
    pos += copy;
  }
  if (pos == 0 && out_sz > 1) out[pos++] = abs ? '/' : '.';
  out[pos] = '\0';
}

/* Resolve raw path against cwd, walking up to nearest existing parent for realpath. */
static void canonical_path(const char *raw, const char *cwd, char *out, size_t out_sz) {
  char expanded[PATH_BUF_SZ];
  if (raw && strlen(raw) >= PATH_MAX) g_unreadable_input = true;
  expand_home(raw ? raw : "", expanded, sizeof(expanded));

  char combined[PATH_BUF_SZ];
  if (expanded[0] == '/') {
    normalize_path(expanded, combined, sizeof(combined));
  } else {
    char base[PATH_MAX];
    if (cwd && *cwd) {
      snprintf(base, sizeof(base), "%s", cwd);
    } else if (!getcwd(base, sizeof(base))) {
      snprintf(base, sizeof(base), "/");
    }
    char joined[PATH_BUF_SZ];
    path_join(joined, sizeof(joined), base, expanded);
    normalize_path(joined, combined, sizeof(combined));
  }

  /* Walk up until realpath succeeds */
  char cur[PATH_BUF_SZ];
  snprintf(cur, sizeof(cur), "%s", combined);
  char tail[PATH_BUF_SZ];
  tail[0] = '\0';

  for (;;) {
    char resolved[PATH_MAX];
    if (realpath(cur, resolved) != NULL) {
      if (tail[0]) {
        path_join(out, out_sz, resolved, tail);
      } else {
        snprintf(out, out_sz, "%s", resolved);
      }
      return;
    }
    char *slash = strrchr(cur, '/');
    if (!slash || slash == cur) break;
    char new_tail[PATH_BUF_SZ];
    if (tail[0])
      path_join(new_tail, sizeof(new_tail), slash + 1, tail);
    else
      snprintf(new_tail, sizeof(new_tail), "%s", slash + 1);
    snprintf(tail, sizeof(tail), "%s", new_tail);
    *slash = '\0';
  }
  size_t clen = strlen(combined);
  if (clen >= out_sz) clen = out_sz - 1;
  memcpy(out, combined, clen);
  out[clen] = '\0';
}

static bool is_under(const char *target, const char *dir) {
  size_t dlen = strlen(dir);
  if (dlen == 0) return false;
  if (strncmp(target, dir, dlen) != 0) return false;
  return target[dlen] == '/';
}

static const char *path_basename(const char *p) {
  const char *s = strrchr(p, '/');
  return s ? s + 1 : p;
}

static void sim_canonical(const char *target, const char *harness, char *out, size_t out_sz) {
  if (is_under(target, harness)) {
    snprintf(out, out_sz, "~/.claude/%s", target + strlen(harness) + 1);
    return;
  }
  char home_canon[PATH_MAX];
  canonical_path(get_home(), "/", home_canon, sizeof(home_canon));
  if (is_under(target, home_canon)) {
    snprintf(out, out_sz, "~/%s", target + strlen(home_canon) + 1);
    return;
  }
  snprintf(out, out_sz, "%s", target);
}

/* ------------------------------------------------------------------ Harness output emitters */

/*
 * The gate has no objection. In Antigravity "allow" would approve the call and skip the user's
 * permission prompt, so the gate hands the decision back to Antigravity's own permission flow.
 */
static void emit_allow(HarnessDialect dialect) {
  if (dialect == DIALECT_ANTIGRAVITY) {
    fputs(ANTIGRAVITY_NO_OBJECTION "\n", stdout);
  }
}

static void emit_deny(HarnessDialect dialect, const char *reason) {
  StrBuf sb;
  sb_init(&sb);
  if (dialect == DIALECT_ANTIGRAVITY) {
    sb_append(&sb, "{\"decision\":\"deny\",\"reason\":");
    sb_append_json_escaped(&sb, reason);
    sb_append(&sb, "}\n");
  } else {
    sb_append(&sb, "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"deny\",\"permissionDecisionReason\":");
    sb_append_json_escaped(&sb, reason);
    sb_append(&sb, "}}\n");
  }
  fputs(sb.data, stdout);
  sb_free(&sb);
}

static void emit_post_context(HarnessDialect dialect, const char *context) {
  if (dialect == DIALECT_ANTIGRAVITY) {
    /* Antigravity PostToolUse only supports overwriteResult; never clobber tool output. */
    fputs("{}\n", stdout);
    return;
  }
  StrBuf sb;
  sb_init(&sb);
  sb_append(&sb, "{\"hookSpecificOutput\":{\"hookEventName\":\"PostToolUse\",\"additionalContext\":");
  sb_append_json_escaped(&sb, context);
  sb_append(&sb, "}}\n");
  fputs(sb.data, stdout);
  sb_free(&sb);
}

/* ------------------------------------------------------------------ Path classification (matches sim-gate.mjs) */

static bool in_word_list(const char *s, const char *const *list) {
  for (size_t i = 0; list[i]; i++) {
    if (strcmp(s, list[i]) == 0) return true;
  }
  return false;
}

static PathClass classify_path(const char *target, const char *harness, const char *sim_dir) {
  static const char *const RECORD_FILES[] = { "sim.json", "sim.jsonl", "sim.lock", "t3-epochs.json", NULL };
  static const char *const HARNESS_DIRS[] = { "notes", "hooks", "skills", "agents", "commands", "output-styles", NULL };
  static const char *const PROJ_CLAUDE_DIRS[] = { "hooks", "skills", "agents", "commands", "output-styles", NULL };
  static const char *const HARNESS_TOP[] = { "AGENTS.md", "CLAUDE.md", "settings.json", "settings.local.json", NULL };
  static const char *const SKIP_TOP[] = { "backups", "projects", "state", NULL };

  if (strcmp(target, sim_dir) == 0) return CLASS_NONE;
  if (is_under(target, sim_dir)) {
    const char *rel = target + strlen(sim_dir) + 1;
    if (strncmp(rel, "seen/", 5) == 0 || strcmp(rel, "seen") == 0 || in_word_list(rel, RECORD_FILES)) {
      return CLASS_RECORD;
    }
    size_t rlen = strlen(rel);
    if ((rlen > 4 && strcmp(rel + rlen - 4, ".mjs") == 0) ||
        (rlen > 3 && strcmp(rel + rlen - 3, ".sh") == 0)) {
      return CLASS_HARNESS;
    }
    return CLASS_NONE;
  }

  if (is_under(target, harness)) {
    const char *rel = target + strlen(harness) + 1;
    char top[256];
    const char *sl = strchr(rel, '/');
    size_t tlen = sl ? (size_t)(sl - rel) : strlen(rel);
    if (tlen >= sizeof(top)) tlen = sizeof(top) - 1;
    memcpy(top, rel, tlen);
    top[tlen] = '\0';
    if (in_word_list(top, SKIP_TOP)) return CLASS_NONE;
    if (in_word_list(rel, HARNESS_TOP)) return CLASS_HARNESS;
    if (in_word_list(top, HARNESS_DIRS) && sl != NULL) return CLASS_HARNESS;
    return CLASS_NONE;
  }

  /* Also guard ~/.codex/hooks.json, ~/.codex/AGENTS.md, ~/.gemini/AGENTS.md, ~/.gemini/config/hooks.json */
  char home_canon[PATH_MAX];
  canonical_path(get_home(), "/", home_canon, sizeof(home_canon));
  char codex_hooks[PATH_BUF_SZ], gemini_hooks[PATH_BUF_SZ];
  path_join(codex_hooks, sizeof(codex_hooks), home_canon, ".codex/hooks.json");
  path_join(gemini_hooks, sizeof(gemini_hooks), home_canon, ".gemini/config/hooks.json");
  if (strcmp(target, codex_hooks) == 0 || strcmp(target, gemini_hooks) == 0) {
    return CLASS_HARNESS;
  }

  /* Ignore temp directories */
  const char *env_tmp = getenv("TMPDIR");
  char tmp_dirs[3][PATH_MAX];
  int tmp_n = 0;
  canonical_path("/tmp", "/", tmp_dirs[tmp_n++], PATH_MAX);
  canonical_path("/var/tmp", "/", tmp_dirs[tmp_n++], PATH_MAX);
  if (env_tmp && *env_tmp) canonical_path(env_tmp, "/", tmp_dirs[tmp_n++], PATH_MAX);
  for (int i = 0; i < tmp_n; i++) {
    if (strcmp(target, tmp_dirs[i]) == 0 || is_under(target, tmp_dirs[i])) return CLASS_NONE;
  }

  const char *base = path_basename(target);
  if (strcmp(base, "AGENTS.md") == 0 || strcmp(base, "CLAUDE.md") == 0) return CLASS_HARNESS;

  /* Check parent/.claude/settings(.local)?.json or .claude/<dir>/<file> */
  char copy[PATH_MAX];
  snprintf(copy, sizeof(copy), "%s", target);
  char *segs[MAX_PATH_SEGMENTS];
  int nsegs = 0;
  char *tok = copy;
  while (*tok && nsegs < MAX_PATH_SEGMENTS) {
    while (*tok == '/') tok++;
    if (!*tok) break;
    segs[nsegs++] = tok;
    while (*tok && *tok != '/') tok++;
    if (*tok) *tok++ = '\0';
  }
  if (nsegs >= 2 && strcmp(segs[nsegs - 2], ".claude") == 0 &&
      (strcmp(base, "settings.json") == 0 || strcmp(base, "settings.local.json") == 0)) {
    return CLASS_HARNESS;
  }
  for (int i = 0; i + 2 < nsegs; i++) {
    if (strcmp(segs[i], ".claude") == 0 && in_word_list(segs[i + 1], PROJ_CLAUDE_DIRS)) {
      return CLASS_HARNESS;
    }
  }
  return CLASS_NONE;
}

/* ------------------------------------------------------------------ Tool name normalization */

typedef enum {
  TOOL_OTHER = 0,
  TOOL_SHELL,
  TOOL_FILE_EDIT,
  TOOL_FILE_READ,
  TOOL_ALWAYS_UI,
  TOOL_ARTIFACT,
} ToolKind;

static ToolKind classify_tool(const char *tool) {
  if (!tool || !*tool) return TOOL_OTHER;
  if (strcmp(tool, "Bash") == 0 ||
      strcmp(tool, "shell") == 0 ||
      strcmp(tool, "run_command") == 0 ||
      strcmp(tool, "exec_command") == 0) {
    return TOOL_SHELL;
  }
  if (strcmp(tool, "Write") == 0 ||
      strcmp(tool, "Edit") == 0 ||
      strcmp(tool, "MultiEdit") == 0 ||
      strcmp(tool, "write_file") == 0 ||
      strcmp(tool, "write_to_file") == 0 ||
      strcmp(tool, "edit_file") == 0 ||
      strcmp(tool, "replace_file_content") == 0 ||
      strcmp(tool, "multi_replace_file_content") == 0 ||
      strcmp(tool, "apply_patch") == 0) {
    return TOOL_FILE_EDIT;
  }
  if (strcmp(tool, "Read") == 0 ||
      strcmp(tool, "read_file") == 0 ||
      strcmp(tool, "view_file") == 0) {
    return TOOL_FILE_READ;
  }
  if (strcmp(tool, "mcp__t3-code__html_preview") == 0 ||
      strcmp(tool, "mcp__t3-code__html_render") == 0 ||
      strcmp(tool, "html_preview") == 0 ||
      strcmp(tool, "html_render") == 0) {
    return TOOL_ALWAYS_UI;
  }
  if (strcmp(tool, "Artifact") == 0) {
    return TOOL_ARTIFACT;
  }
  return TOOL_OTHER;
}

/* ------------------------------------------------------------------ 1. UI Gate */

static bool is_ui_extension(const char *path) {
  static const char *const EXTS[] = {
    ".html", ".htm", ".css", ".scss", ".sass", ".less",
    ".jsx", ".tsx", ".vue", ".svelte", ".astro", NULL,
  };
  const char *dot = strrchr(path_basename(path), '.');
  if (!dot) return false;
  for (size_t i = 0; EXTS[i]; i++) {
    if (strcasecmp(dot, EXTS[i]) == 0) return true;
  }
  return false;
}

static void ui_gate_session_reset(const char *harness, const char *session_id) {
  char state_dir[PATH_BUF_SZ];
  path_join(state_dir, sizeof(state_dir), harness, "state/ui-gate");
  mkdir_p(state_dir);

  char prefix[256];
  char safe_sess[200];
  safe_id(session_id, safe_sess, sizeof(safe_sess));
  snprintf(prefix, sizeof(prefix), "%s__", safe_sess);
  size_t plen = strlen(prefix);

  DIR *d = opendir(state_dir);
  if (!d) return;
  time_t now = time(NULL);
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (ent->d_name[0] == '.') continue;
    char full[PATH_BUF_SZ];
    path_join(full, sizeof(full), state_dir, ent->d_name);
    struct stat st;
    bool stale = (stat(full, &st) == 0) && ((long long)(now - st.st_mtime) > UI_GATE_MAX_AGE_SECS);
    if (strncmp(ent->d_name, prefix, plen) == 0 || stale) {
      unlink(full);
    }
  }
  closedir(d);
}

/* Returns true if this hook denied the call (output already emitted). */
static bool run_ui_gate(
    HarnessDialect dialect,
    ToolKind kind,
    const char *harness,
    const char *session_id,
    const char *agent_id,
    const char *file_path,
    const char *cwd,
    const char *args_json,
    bool patch_has_ui) {
  char rules_path[PATH_BUF_SZ], state_dir[PATH_BUF_SZ], marker[PATH_BUF_SZ], marker_name[512];
  path_join(rules_path, sizeof(rules_path), harness, "notes/ui.md");
  path_join(state_dir, sizeof(state_dir), harness, "state/ui-gate");

  char safe_sess[200], safe_agent[200];
  safe_id(session_id, safe_sess, sizeof(safe_sess));
  safe_id((agent_id && *agent_id) ? agent_id : "main", safe_agent, sizeof(safe_agent));
  snprintf(marker_name, sizeof(marker_name), "%s__%s", safe_sess, safe_agent);
  path_join(marker, sizeof(marker), state_dir, marker_name);

  if (kind == TOOL_FILE_READ) {
    if (!file_path || !*file_path) return false;
    char c_file[PATH_MAX], c_rules[PATH_MAX];
    canonical_path(file_path, cwd, c_file, sizeof(c_file));
    canonical_path(rules_path, "/", c_rules, sizeof(c_rules));
    if (strcasecmp(c_file, c_rules) == 0) {
      mkdir_p(state_dir);
      write_file_str(marker, "read");
    }
    return false;
  }

  bool is_ui = patch_has_ui;
  if (kind == TOOL_ALWAYS_UI) {
    is_ui = true;
  } else if (kind == TOOL_ARTIFACT && args_json) {
    StrBuf action;
    sb_init(&action);
    bool has_action = json_get_string(args_json, "action", &action);
    bool is_publish = !has_action || (action.data && strcmp(action.data, "publish") == 0);
    sb_free(&action);
    bool asset = false;
    bool has_asset = json_get_bool(args_json, "asset", &asset);
    const char *asset_v = json_find_field(args_json, "asset");
    bool asset_truthy = has_asset ? asset : (asset_v != NULL && strncmp(asset_v, "null", 4) != 0 && strncmp(asset_v, "false", 5) != 0);
    if (is_publish && !asset_truthy) is_ui = true;
  } else if (kind == TOOL_FILE_EDIT && file_path && *file_path) {
    if (is_ui_extension(file_path)) is_ui = true;
  }

  if (!is_ui) return false;

  struct stat st;
  if (stat(marker, &st) == 0) return false; /* already seen in this context */

  StrBuf rules;
  sb_init(&rules);
  if (!read_file_all(rules_path, &rules, 256 * 1024)) {
    sb_free(&rules);
    return false; /* rules file missing; fail open */
  }

  mkdir_p(state_dir);
  write_file_str(marker, "shown");

  StrBuf reason;
  sb_init(&reason);
  sb_append(&reason, "Not an error. Apply these UI rules to this work, then repeat the call with any changes they require.\n\n");
  sb_append(&reason, rules.data);
  emit_deny(dialect, reason.data);
  sb_free(&reason);
  sb_free(&rules);
  return true;
}

/* ------------------------------------------------------------------ 2. Verify Gate (P44 A149) */

typedef struct {
  char delim[128];
  bool strip_tabs;
} HeredocSpec;

/* Mask heredoc bodies, quoted string interiors, and # comments (mirrors verify-gate.mjs). */
static char *mask_non_command_text(const char *cmd) {
  size_t len = strlen(cmd);
  char *out = malloc(len + 1);
  if (!out) return NULL;
  memcpy(out, cmd, len + 1);

  HeredocSpec pending[16];
  int p_head = 0, p_tail = 0;
  bool in_single = false, in_double = false;
  size_t i = 0;

  while (i < len) {
    char ch = cmd[i];
    if (ch == '\n') {
      i++;
      while (p_head < p_tail && i < len) {
        HeredocSpec spec = pending[p_head++];
        while (i < len) {
          size_t ls = i;
          const char *nl = strchr(cmd + i, '\n');
          size_t le = nl ? (size_t)(nl - cmd) : len;
          size_t ts = ls;
          if (spec.strip_tabs) {
            while (ts < le && cmd[ts] == '\t') ts++;
          }
          for (size_t k = ls; k < le; k++) out[k] = ' ';
          i = nl ? (le + 1) : len;
          size_t tlen = le - ts;
          if (tlen == strlen(spec.delim) && strncmp(cmd + ts, spec.delim, tlen) == 0) break;
        }
      }
      if (p_head == p_tail) { p_head = 0; p_tail = 0; }
      continue;
    }
    if (in_single) {
      if (ch == '\'') in_single = false;
      else out[i] = ' ';
      i++;
      continue;
    }
    if (in_double) {
      if (ch == '\\' && i + 1 < len) {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
        continue;
      }
      if (ch == '"') in_double = false;
      else out[i] = ' ';
      i++;
      continue;
    }
    if (ch == '\\' && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch == '\'') { in_single = true; i++; continue; }
    if (ch == '"') { in_double = true; i++; continue; }
    if (ch == '#' && (i == 0 || isspace((unsigned char)cmd[i - 1]) ||
                      cmd[i - 1] == ';' || cmd[i - 1] == '&' || cmd[i - 1] == '|' || cmd[i - 1] == '(')) {
      while (i < len && cmd[i] != '\n') out[i++] = ' ';
      continue;
    }
    if (ch == '<' && i + 1 < len && cmd[i + 1] == '<' && (i + 2 >= len || cmd[i + 2] != '<')) {
      size_t j = i + 2;
      bool strip_tabs = false;
      if (j < len && cmd[j] == '-') { strip_tabs = true; j++; }
      while (j < len && (cmd[j] == ' ' || cmd[j] == '\t')) j++;
      char q = 0;
      if (j < len && (cmd[j] == '\'' || cmd[j] == '"')) { q = cmd[j++]; }
      else if (j < len && cmd[j] == '\\') { j++; }
      size_t ds = j;
      if (q) {
        while (j < len && cmd[j] != q && cmd[j] != '\n') j++;
      } else {
        while (j < len && (isalnum((unsigned char)cmd[j]) || cmd[j] == '_' || cmd[j] == '-')) j++;
      }
      size_t dlen = j - ds;
      if (dlen > 0 && dlen < sizeof(pending[0].delim) && (!q || (j < len && cmd[j] == q))) {
        if (p_tail < 16) {
          memcpy(pending[p_tail].delim, cmd + ds, dlen);
          pending[p_tail].delim[dlen] = '\0';
          pending[p_tail].strip_tabs = strip_tabs;
          p_tail++;
        }
        i = q ? j + 1 : j;
        continue;
      }
    }
    i++;
  }
  return out;
}

static bool is_cmd_delim(char c) {
  return c == ';' || c == '&' || c == '|' || c == '(' || c == '\n';
}

/* Return byte offset of "git" in command position followed by optional -C/-c and "commit", or -1. */
static ssize_t find_git_commit(const char *masked) {
  size_t len = strlen(masked);
  size_t i = 0;
  while (i < len) {
    while (i < len && (masked[i] == ' ' || masked[i] == '\t' || is_cmd_delim(masked[i]))) i++;
    if (i >= len) break;

    /* Skip leading ENV=val, timeout X, env, setsid */
    for (;;) {
      size_t ws = i;
      while (i < len && !isspace((unsigned char)masked[i]) && !is_cmd_delim(masked[i])) i++;
      size_t wlen = i - ws;
      if (wlen == 0) break;
      const char *w = masked + ws;

      bool is_assign = (isalpha((unsigned char)w[0]) || w[0] == '_') && memchr(w, '=', wlen) != NULL;
      bool is_env = (wlen == 3 && strncmp(w, "env", 3) == 0) || (wlen == 6 && strncmp(w, "setsid", 6) == 0);
      bool is_timeout = (wlen == 7 && strncmp(w, "timeout", 7) == 0);

      if (is_assign || is_env) {
        while (i < len && (masked[i] == ' ' || masked[i] == '\t')) i++;
        continue;
      }
      if (is_timeout) {
        while (i < len && (masked[i] == ' ' || masked[i] == '\t')) i++;
        while (i < len && !isspace((unsigned char)masked[i]) && !is_cmd_delim(masked[i])) i++;
        while (i < len && (masked[i] == ' ' || masked[i] == '\t')) i++;
        continue;
      }

      if (wlen == 3 && strncmp(w, "git", 3) == 0) {
        size_t git_pos = ws;
        size_t p = i;
        for (;;) {
          while (p < len && (masked[p] == ' ' || masked[p] == '\t')) p++;
          if (p + 2 <= len && masked[p] == '-' && (masked[p + 1] == 'C' || masked[p + 1] == 'c') &&
              (p + 2 == len || isspace((unsigned char)masked[p + 2]))) {
            p += 2;
            while (p < len && (masked[p] == ' ' || masked[p] == '\t')) p++;
            if (p < len && (masked[p] == '"' || masked[p] == '\'')) {
              char q = masked[p++];
              while (p < len && masked[p] != q) p++;
              if (p < len) p++;
            } else {
              while (p < len && !isspace((unsigned char)masked[p]) && !is_cmd_delim(masked[p])) p++;
            }
            continue;
          }
          break;
        }
        if (p + 6 <= len && strncmp(masked + p, "commit", 6) == 0 &&
            (p + 6 == len || (!isalnum((unsigned char)masked[p + 6]) && masked[p + 6] != '_' && masked[p + 6] != '-'))) {
          return (ssize_t)git_pos;
        }
      }
      break;
    }

    while (i < len && !is_cmd_delim(masked[i])) i++;
  }
  return -1;
}

static bool run_git_capture(const char *dir, const char *arg1, const char *arg2, StrBuf *out) {
  int pipefd[2];
  if (pipe(pipefd) != 0) return false;
  pid_t pid = fork();
  if (pid < 0) {
    close(pipefd[0]);
    close(pipefd[1]);
    return false;
  }
  if (pid == 0) {
    close(pipefd[0]);
    dup2(pipefd[1], STDOUT_FILENO);
    int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) {
      dup2(devnull, STDIN_FILENO);
      dup2(devnull, STDERR_FILENO);
      close(devnull);
    }
    close(pipefd[1]);
    if (arg2) execlp("git", "git", "-C", dir, arg1, arg2, (char *)NULL);
    else execlp("git", "git", "-C", dir, arg1, (char *)NULL);
    _exit(127);
  }
  close(pipefd[1]);
  char buf[1024];
  ssize_t n;
  while ((n = read(pipefd[0], buf, sizeof(buf))) > 0) {
    sb_append_n(out, buf, (size_t)n);
    if (out->len > 65536) break;
  }
  close(pipefd[0]);
  int status = 0;
  waitpid(pid, &status, 0);
  return WIFEXITED(status) && WEXITSTATUS(status) == 0;
}

static void extract_token_unquoted(const char *src, char *out, size_t out_sz) {
  while (*src == ' ' || *src == '\t') src++;
  size_t j = 0;
  if (*src == '"' || *src == '\'') {
    char q = *src++;
    while (*src && *src != q && j + 1 < out_sz) out[j++] = *src++;
  } else {
    while (*src && !isspace((unsigned char)*src) && !is_cmd_delim(*src) && *src != ')' && j + 1 < out_sz) {
      out[j++] = *src++;
    }
  }
  out[j] = '\0';
}

static void resolve_commit_repo_dir(const char *cmd, const char *masked, size_t git_idx, const char *cwd, char *out, size_t out_sz) {
  char dir[PATH_MAX];
  if (cwd && *cwd) snprintf(dir, sizeof(dir), "%s", cwd);
  else if (!getcwd(dir, sizeof(dir))) snprintf(dir, sizeof(dir), "/");

  /* Follow `cd <dir>` before git_idx */
  size_t i = 0;
  while (i < git_idx) {
    while (i < git_idx && (masked[i] == ' ' || masked[i] == '\t' || is_cmd_delim(masked[i]))) i++;
    if (i + 2 < git_idx && strncmp(masked + i, "cd", 2) == 0 && (masked[i + 2] == ' ' || masked[i + 2] == '\t')) {
      char target[PATH_MAX];
      extract_token_unquoted(cmd + i + 2, target, sizeof(target));
      if (target[0]) {
        char next_dir[PATH_MAX];
        canonical_path(target, dir, next_dir, sizeof(next_dir));
        snprintf(dir, sizeof(dir), "%s", next_dir);
      }
    }
    while (i < git_idx && !is_cmd_delim(masked[i])) i++;
  }

  /* Follow `git -C <dir>` */
  const char *p = cmd + git_idx + 3;
  for (;;) {
    while (*p == ' ' || *p == '\t') p++;
    if (p[0] == '-' && (p[1] == 'C' || p[1] == 'c') && (p[2] == ' ' || p[2] == '\t')) {
      bool is_cap = (p[1] == 'C');
      p += 2;
      char target[PATH_MAX];
      extract_token_unquoted(p, target, sizeof(target));
      if (is_cap && target[0]) {
        char next_dir[PATH_MAX];
        canonical_path(target, dir, next_dir, sizeof(next_dir));
        snprintf(dir, sizeof(dir), "%s", next_dir);
      }
      while (*p == ' ' || *p == '\t') p++;
      if (*p == '"' || *p == '\'') {
        char q = *p++;
        while (*p && *p != q) p++;
        if (*p) p++;
      } else {
        while (*p && !isspace((unsigned char)*p) && !is_cmd_delim(*p)) p++;
      }
      continue;
    }
    break;
  }
  snprintf(out, out_sz, "%s", dir);
}

static bool github_owner_matches(const char *url, const char *owner) {
  const char *gh = strstr(url, "github.com");
  if (!gh) return false;
  gh += 10;
  if (*gh != ':' && *gh != '/') return false;
  gh++;
  const char *sl = strchr(gh, '/');
  if (!sl) return false;
  size_t olen = (size_t)(sl - gh);
  return olen == strlen(owner) && strncasecmp(gh, owner, olen) == 0;
}

static bool has_verified_trailer(const char *msg) {
  const char *p = msg;
  while ((p = strstr(p, "Verified:")) != NULL) {
    bool boundary = (p == msg || isspace((unsigned char)p[-1]) || p[-1] == '"' || p[-1] == '\'');
    const char *q = p + 9;
    while (*q == ' ' || *q == '\t') q++;
    if (boundary && *q && *q != '\n' && *q != '\r' && *q != '"' && *q != '\'') return true;
    p += 9;
  }
  return false;
}

static bool reuses_commit_message(const char *after_git) {
  if (strstr(after_git, "--no-edit") != NULL) return true;
  if (strstr(after_git, "--reuse-message") != NULL) return true;
  if (strstr(after_git, "--reedit-message") != NULL) return true;
  const char *p = after_git;
  while (*p) {
    if (isspace((unsigned char)p[0]) && p[1] == '-' && (p[2] == 'c' || p[2] == 'C') && isspace((unsigned char)p[3])) {
      const char *h = p + 4;
      while (*h == ' ' || *h == '\t') h++;
      int hex = 0;
      while (isxdigit((unsigned char)h[hex])) hex++;
      if (hex >= 7) return true;
    }
    p++;
  }
  return false;
}

/*
 * Reads `const NAME = "value";` or `const NAME = 2;` from the Node hook this gate took over. That
 * file documents its switches as the place to change them, so they keep working from there in
 * every harness that runs the gate.
 */
static bool read_script_const(const char *script, const char *name, char *out, size_t out_sz) {
  StrBuf text;
  sb_init(&text);
  if (!read_file_all(script, &text, 256 * 1024)) {
    sb_free(&text);
    return false;
  }
  char needle[96];
  snprintf(needle, sizeof(needle), "const %s = ", name);
  size_t nlen = strlen(needle);
  bool found = false;
  const char *line = text.data;
  while (line && *line && !found) {
    if (strncmp(line, needle, nlen) == 0) {
      const char *v = line + nlen;
      bool quoted = (*v == '"' || *v == '\'');
      char quote = *v;
      if (quoted) v++;
      size_t n = 0;
      while (v[n] && v[n] != '\n' && v[n] != ';' && (quoted ? v[n] != quote : !isspace((unsigned char)v[n]))) n++;
      if (n > 0 && n < out_sz && (!quoted || v[n] == quote)) {
        memcpy(out, v, n);
        out[n] = '\0';
        found = true;
      }
    }
    const char *nl = strchr(line, '\n');
    line = nl ? nl + 1 : NULL;
  }
  sb_free(&text);
  return found;
}

static bool run_verify_gate(
    HarnessDialect dialect,
    const char *harness,
    const char *session_id,
    const char *command,
    const char *cwd) {
  char script[PATH_BUF_SZ], script_mode[32], script_owner[128], script_blocks[16];
  path_join(script, sizeof(script), harness, "hooks/verify-gate.mjs");

  const char *mode = getenv("T3_VERIFY_GATE_MODE");
  if (!mode || !*mode) mode = read_script_const(script, "MODE", script_mode, sizeof(script_mode)) ? script_mode : "observe";
  if (strcmp(mode, "off") == 0) return false;

  /* Without an owner only a repo with no remote counts as the user's own. */
  const char *owner = getenv("T3_VERIFY_GATE_OWNER");
  if (!owner || !*owner) owner = read_script_const(script, "OWNER", script_owner, sizeof(script_owner)) ? script_owner : "";

  int max_blocks = MAX_BLOCKS;
  if (read_script_const(script, "MAX_BLOCKS", script_blocks, sizeof(script_blocks)) && atoi(script_blocks) > 0) {
    max_blocks = atoi(script_blocks);
  }

  char *masked = mask_non_command_text(command);
  if (!masked) return false;
  ssize_t git_idx = find_git_commit(masked);
  if (git_idx < 0) {
    free(masked);
    return false;
  }

  char repo_dir[PATH_MAX];
  resolve_commit_repo_dir(command, masked, (size_t)git_idx, cwd, repo_dir, sizeof(repo_dir));
  free(masked);

  StrBuf gd, remotes;
  sb_init(&gd);
  sb_init(&remotes);
  bool in_repo = run_git_capture(repo_dir, "rev-parse", "--git-dir", &gd);
  if (!in_repo) {
    sb_free(&gd);
    sb_free(&remotes);
    return false;
  }
  run_git_capture(repo_dir, "remote", "-v", &remotes);
  sb_free(&gd);

  /* Determine whether this repo belongs to the configured owner (or has no remotes) */
  bool mine = true;
  if (remotes.data && remotes.len > 0) {
    char origin_url[512] = "";
    char first_url[512] = "";
    const char *line = remotes.data;
    while (*line) {
      const char *nl = strchr(line, '\n');
      size_t llen = nl ? (size_t)(nl - line) : strlen(line);
      const char *tab = memchr(line, '\t', llen);
      if (tab) {
        const char *u = tab + 1;
        while (u < line + llen && (*u == ' ' || *u == '\t')) u++;
        const char *ue = u;
        while (ue < line + llen && !isspace((unsigned char)*ue)) ue++;
        size_t ulen = (size_t)(ue - u);
        if (ulen > 0 && ulen < sizeof(first_url)) {
          if (!first_url[0]) { memcpy(first_url, u, ulen); first_url[ulen] = '\0'; }
          if (strncmp(line, "origin\t", 7) == 0 && !origin_url[0]) {
            memcpy(origin_url, u, ulen);
            origin_url[ulen] = '\0';
          }
        }
      }
      line = nl ? nl + 1 : line + llen;
    }
    const char *check_url = origin_url[0] ? origin_url : first_url;
    if (check_url[0]) mine = github_owner_matches(check_url, owner);
  }
  sb_free(&remotes);
  if (!mine) return false;

  StrBuf message;
  sb_init(&message);
  sb_append(&message, command);

  /* Check -F / --file commit message file */
  const char *after_git = command + git_idx;
  const char *farg = strstr(after_git, " -F");
  if (!farg) farg = strstr(after_git, " --file");
  if (farg) {
    farg += (farg[2] == 'F') ? 3 : 7;
    if (*farg == '=') farg++;
    char fpath[PATH_MAX];
    extract_token_unquoted(farg, fpath, sizeof(fpath));
    if (fpath[0]) {
      char resolved_file[PATH_MAX];
      canonical_path(fpath, repo_dir, resolved_file, sizeof(resolved_file));
      StrBuf fbuf;
      sb_init(&fbuf);
      if (read_file_all(resolved_file, &fbuf, 256 * 1024)) {
        sb_append_char(&message, '\n');
        sb_append(&message, fbuf.data);
      }
      sb_free(&fbuf);
    }
  }

  bool stamped = reuses_commit_message(after_git) || has_verified_trailer(message.data);
  sb_free(&message);

  char state_dir[PATH_BUF_SZ], counter_path[PATH_BUF_SZ], log_path[PATH_BUF_SZ];
  char safe_sess[200];
  safe_id(session_id, safe_sess, sizeof(safe_sess));
  path_join(state_dir, sizeof(state_dir), harness, "state/verify-gate");
  path_join(counter_path, sizeof(counter_path), state_dir, safe_sess);
  path_join(log_path, sizeof(log_path), harness, "state/verify-gate.log");

  int blocks = 0;
  StrBuf cbuf;
  sb_init(&cbuf);
  if (read_file_all(counter_path, &cbuf, 64)) blocks = atoi(cbuf.data);
  sb_free(&cbuf);

  const char *outcome = stamped ? "stamped" :
                        (strcmp(mode, "observe") == 0 ? "would-block" :
                        (blocks >= max_blocks ? "escaped" : "blocked"));

  /* Append JSONL log entry */
  char state_root[PATH_BUF_SZ];
  path_join(state_root, sizeof(state_root), harness, "state");
  mkdir_p(state_root);

  char ts[64];
  time_t now = time(NULL);
  struct tm gmt;
  gmtime_r(&now, &gmt);
  strftime(ts, sizeof(ts), "%Y-%m-%dT%H:%M:%SZ", &gmt);

  char cmd_snip[301];
  snprintf(cmd_snip, sizeof(cmd_snip), "%.300s", command);

  StrBuf line;
  sb_init(&line);
  sb_append(&line, "{\"time\":"); sb_append_json_escaped(&line, ts);
  sb_append(&line, ",\"mode\":"); sb_append_json_escaped(&line, mode);
  sb_append(&line, ",\"outcome\":"); sb_append_json_escaped(&line, outcome);
  sb_append(&line, ",\"session\":"); sb_append_json_escaped(&line, session_id ? session_id : "");
  sb_append(&line, ",\"repo\":"); sb_append_json_escaped(&line, repo_dir);
  sb_append(&line, ",\"command\":"); sb_append_json_escaped(&line, cmd_snip);
  sb_append(&line, "}\n");

  FILE *lfp = fopen(log_path, "ab");
  if (lfp) {
    fwrite(line.data, 1, line.len, lfp);
    fclose(lfp);
  }
  sb_free(&line);

  if (strcmp(outcome, "blocked") == 0) {
    mkdir_p(state_dir);
    char num[32];
    snprintf(num, sizeof(num), "%d", blocks + 1);
    write_file_str(counter_path, num);
    emit_deny(dialect,
      "Commit blocked: the message has no `Verified: <how>` trailer. Verify the change per ~/.claude/notes/verification.md, "
      "then commit again with e.g. `Verified: e2e browser (login flow), pnpm test` in the last paragraph, or `Verified: none - <reason>`.");
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ 3. CPU PSI Build Pressure Gate */

/* A build or test run, named where a command starts. `ls node_modules/vite` or a commit message that says "make" is not one. */
static bool is_heavy_build_command(const char *cmd) {
  static const char *const HEAVY[] = {
    "vp", "vpr", "pnpm", "npm", "npx", "yarn", "bun", "cargo", "rustc", "tsc", "effect-tsgo",
    "vite", "vitest", "jest", "pytest", "make", "cmake", "ninja", "gcc", "cc", "clang",
    "gradle", "mvn", NULL,
  };
  static const char *const WRAPPERS[] = { "env", "setsid", "time", "nice", "sudo", "exec", "command", NULL };
  char *masked = mask_non_command_text(cmd);
  if (!masked) return false;
  bool heavy = false;
  size_t len = strlen(masked);
  size_t i = 0;
  while (i < len && !heavy) {
    while (i < len && (masked[i] == ' ' || masked[i] == '\t' || is_cmd_delim(masked[i]))) i++;
    for (;;) {
      size_t ws = i;
      while (i < len && !isspace((unsigned char)masked[i]) && !is_cmd_delim(masked[i])) i++;
      size_t wlen = i - ws;
      if (wlen == 0) break;
      char word[64];
      const char *w = masked + ws;
      const char *slash = NULL;
      for (size_t k = 0; k < wlen; k++) if (w[k] == '/') slash = w + k;
      const char *base = slash ? slash + 1 : w;
      size_t blen = wlen - (size_t)(base - w);
      if (blen >= sizeof(word)) break;
      memcpy(word, base, blen);
      word[blen] = '\0';
      bool is_assign = !slash && (isalpha((unsigned char)w[0]) || w[0] == '_') && memchr(w, '=', wlen) != NULL;
      if (is_assign || in_word_list(word, WRAPPERS)) {
        while (i < len && (masked[i] == ' ' || masked[i] == '\t')) i++;
        continue;
      }
      if (in_word_list(word, HEAVY)) {
        heavy = true;
      } else if (strcmp(word, "go") == 0 || strcmp(word, "docker") == 0) {
        size_t p = i;
        while (p < len && (masked[p] == ' ' || masked[p] == '\t')) p++;
        const char *next = masked + p;
        heavy = strcmp(word, "go") == 0
          ? (strncmp(next, "test", 4) == 0 || strncmp(next, "build", 5) == 0)
          : strncmp(next, "build", 5) == 0;
      }
      break;
    }
    while (i < len && !is_cmd_delim(masked[i])) i++;
  }
  free(masked);
  return heavy;
}

static bool read_cpu_psi_avg10(double *avg10_out) {
  const char *path = getenv("T3_PSI_PROC_PATH");
  if (!path || !*path) path = "/proc/pressure/cpu";
  FILE *fp = fopen(path, "rb");
  if (!fp) return false;
  char buf[512];
  size_t n = fread(buf, 1, sizeof(buf) - 1, fp);
  fclose(fp);
  buf[n] = '\0';
  const char *some = strstr(buf, "some ");
  if (!some) return false;
  const char *p = strstr(some, "avg10=");
  if (!p) return false;
  char *end = NULL;
  double val = strtod(p + 6, &end);
  if (end == p + 6) return false;
  *avg10_out = val;
  return true;
}

static void maybe_wait_for_cpu_psi(const char *command) {
  const char *thresh_env = getenv("T3_PSI_GATE_THRESHOLD");
  double threshold = DEFAULT_PSI_THRESHOLD;
  if (thresh_env && *thresh_env) threshold = atof(thresh_env);
  if (threshold <= 0.0) return;
  if (!is_heavy_build_command(command)) return;

  const char *max_wait_env = getenv("T3_PSI_GATE_MAX_WAIT_SECS");
  int max_wait = DEFAULT_PSI_MAX_WAIT_SECS;
  if (max_wait_env && *max_wait_env) max_wait = atoi(max_wait_env);
  if (max_wait <= 0) return;

  double avg10 = 0.0;
  if (!read_cpu_psi_avg10(&avg10) || avg10 <= threshold) return;

  int waited = 0;
  while (waited < max_wait && read_cpu_psi_avg10(&avg10) && avg10 > threshold) {
    /* 1s + tiny pid-derived jitter (0-250ms) to break lockstep thundering herds */
    struct timespec ts;
    ts.tv_sec = 1;
    ts.tv_nsec = (long)((getpid() % 5) * 50000000L);
    nanosleep(&ts, NULL);
    waited++;
  }
  const char *psi_log = getenv("T3_PSI_LOG_PATH");
  if (psi_log && *psi_log && waited > 0) {
    FILE *lfp = fopen(psi_log, "ab");
    if (lfp) {
      fprintf(lfp, "waited=%d avg10=%.2f cmd=%.80s\n", waited, avg10, command);
      fclose(lfp);
    }
  }
}

/* ------------------------------------------------------------------ 4. SIM Gate (pure C fast-path + Node oracle) */

static double sim_read_reset_at(const char *state_dir, const char *session_id) {
  if (!session_id || !*session_id) return 0.0;
  char safe_sess[200], fname[256], p[PATH_BUF_SZ];
  safe_id(session_id, safe_sess, sizeof(safe_sess));
  snprintf(fname, sizeof(fname), "%s.reset", safe_sess);
  path_join(p, sizeof(p), state_dir, fname);
  StrBuf sb;
  sb_init(&sb);
  double val = 0.0;
  if (read_file_all(p, &sb, 64)) val = strtod(sb.data, NULL);
  sb_free(&sb);
  return val;
}

static bool check_seen_key(const char *sim_dir, const char *session_key, double reset_at, const char *target, const char *harness) {
  char hash[17], fname[32], seen_path[PATH_BUF_SZ];
  sha256_hex16(session_key, hash);
  snprintf(fname, sizeof(fname), "%s.json", hash);
  path_join3(seen_path, sizeof(seen_path), sim_dir, "seen", fname);

  StrBuf sb;
  sb_init(&sb);
  if (!read_file_all(seen_path, &sb, 256 * 1024)) {
    sb_free(&sb);
    return false;
  }

  StrBuf stored_sess;
  sb_init(&stored_sess);
  bool sess_ok = json_get_string(sb.data, "session", &stored_sess) &&
                 stored_sess.data && strcmp(stored_sess.data, session_key) == 0;
  sb_free(&stored_sess);
  if (!sess_ok) {
    sb_free(&sb);
    return false;
  }

  double index_at = 0.0;
  if (json_get_number(sb.data, "index_at", &index_at) && index_at > reset_at) {
    sb_free(&sb);
    return true;
  }

  if (target && *target) {
    const char *files_at = json_find_field(sb.data, "files_at");
    if (files_at && *files_at == '{') {
      char key[PATH_MAX];
      sim_canonical(target, harness, key, sizeof(key));
      double f_at = 0.0;
      if (json_get_number(files_at, key, &f_at) && f_at > reset_at) {
        sb_free(&sb);
        return true;
      }
    }
  }
  sb_free(&sb);
  return false;
}

static bool has_consulted_sim(const char *sim_dir, const char *session_id, double reset_at, const char *target, const char *harness) {
  if (!session_id || !*session_id) return false;
  static const char *const PREFIXES[] = { "cc:", "t3:", "codex:", "agy:", "", NULL };
  for (size_t i = 0; PREFIXES[i]; i++) {
    char key[320];
    snprintf(key, sizeof(key), "%s%s", PREFIXES[i], session_id);
    if (check_seen_key(sim_dir, key, reset_at, target, harness)) return true;
  }
  return false;
}

static void sim_gate_session_reset(const char *state_dir, const char *session_id) {
  mkdir_p(state_dir);
  if (session_id && *session_id) {
    char safe_sess[200], fname[256], p[PATH_BUF_SZ], ts[64];
    safe_id(session_id, safe_sess, sizeof(safe_sess));
    snprintf(fname, sizeof(fname), "%s.reset", safe_sess);
    path_join(p, sizeof(p), state_dir, fname);
    struct timespec now;
    clock_gettime(CLOCK_REALTIME, &now);
    long long ms = (long long)now.tv_sec * 1000LL + (long long)(now.tv_nsec / 1000000L);
    snprintf(ts, sizeof(ts), "%lld", ms);
    write_file_str(p, ts);
  }
  DIR *d = opendir(state_dir);
  if (!d) return;
  time_t now = time(NULL);
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (ent->d_name[0] == '.') continue;
    char full[PATH_BUF_SZ];
    path_join(full, sizeof(full), state_dir, ent->d_name);
    struct stat st;
    if (stat(full, &st) == 0) {
      long long age = (long long)(now - st.st_mtime);
      size_t nlen = strlen(ent->d_name);
      bool is_snap = (nlen > 10 && strcmp(ent->d_name + nlen - 10, ".snap.json") == 0);
      if (age > UI_GATE_MAX_AGE_SECS || (is_snap && age > SIM_SNAP_MAX_AGE_SECS)) {
        unlink(full);
      }
    }
  }
  closedir(d);
}

static void sim_gate_log(const char *harness, const char *tool, const char *outcome, const char *session_id, const char *file);

/* A whole number from the environment, or `fallback` when it is unset, not a number or out of range. */
static unsigned long env_number(const char *name, unsigned long fallback, unsigned long min, unsigned long max) {
  const char *text = getenv(name);
  if (!text || !*text || text[0] == '-' || text[0] == '+') return fallback;
  errno = 0;
  char *end = NULL;
  unsigned long value = strtoul(text, &end, 10);
  return (errno == 0 && end && *end == '\0' && value >= min && value <= max) ? value : fallback;
}

/* True if the text holds `word` on its own, not inside a longer name such as `.github` or `legit`. */
static bool names_command(const char *text, const char *word) {
  size_t len = strlen(word);
  for (const char *p = strstr(text, word); p; p = strstr(p + 1, word)) {
    bool starts = p == text || !(isalnum((unsigned char)p[-1]) || strchr("_.-", p[-1]));
    char next = p[len];
    if (starts && (next == '\0' || !(isalnum((unsigned char)next) || strchr("_.-", next)))) return true;
  }
  return false;
}

/*
 * Hands a shell command to one of the user's Node hooks under `<harness>/hooks`, in Claude's
 * payload shape, and relays a denial in the calling harness's dialect. A hook that is not
 * installed has no say. The rules stay in the hook; this only makes it reachable from every harness.
 *
 * The hook runs on every shell command, so one that runs away would take the machine with it: a
 * hook that read /dev/zero whole once took 20 GB of memory and swap. It gets a fixed share of
 * address space and of time; past either it is ended, the command passes, and the log says so.
 */
static bool invoke_node_hook(
    const char *script_name,
    HarnessDialect dialect,
    HookEvent ev,
    const char *session_id,
    const char *tool_use_id,
    const char *command,
    const char *cwd,
    const char *harness) {
  char script_path[PATH_BUF_SZ];
  path_join(script_path, sizeof(script_path), harness, script_name);
  struct stat st;
  if (stat(script_path, &st) != 0) return false;

  StrBuf payload;
  sb_init(&payload);
  sb_append(&payload, "{\"hook_event_name\":");
  sb_append_json_escaped(&payload, ev == EVENT_POST_TOOL_USE ? "PostToolUse" : "PreToolUse");
  sb_append(&payload, ",\"session_id\":"); sb_append_json_escaped(&payload, session_id ? session_id : "");
  sb_append(&payload, ",\"tool_use_id\":"); sb_append_json_escaped(&payload, tool_use_id ? tool_use_id : "last");
  sb_append(&payload, ",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":");
  sb_append_json_escaped(&payload, command ? command : "");
  sb_append(&payload, "},\"cwd\":"); sb_append_json_escaped(&payload, cwd ? cwd : "");
  sb_append(&payload, "}");

  int in_pipe[2], out_pipe[2];
  if (pipe(in_pipe) != 0) { sb_free(&payload); return false; }
  if (pipe(out_pipe) != 0) { close(in_pipe[0]); close(in_pipe[1]); sb_free(&payload); return false; }

  pid_t pid = fork();
  if (pid < 0) {
    close(in_pipe[0]); close(in_pipe[1]);
    close(out_pipe[0]); close(out_pipe[1]);
    sb_free(&payload);
    return false;
  }
  if (pid == 0) {
    dup2(in_pipe[0], STDIN_FILENO);
    dup2(out_pipe[1], STDOUT_FILENO);
    close(in_pipe[0]); close(in_pipe[1]);
    close(out_pipe[0]); close(out_pipe[1]);
    rlim_t memory = (rlim_t)env_number("T3_HOOK_MEMORY_LIMIT_MB", NODE_HOOK_MEMORY_MB, 256, 1024 * 1024) * 1024 * 1024;
    struct rlimit address_space = { memory, memory };
    setrlimit(RLIMIT_AS, &address_space);
    alarm((unsigned)env_number("T3_HOOK_TIME_LIMIT_SECONDS", NODE_HOOK_SECONDS, 1, 3600));
    execlp("node", "node", script_path, (char *)NULL);
    _exit(127);
  }

  close(in_pipe[0]);
  close(out_pipe[1]);
  size_t written = 0;
  while (written < payload.len) {
    ssize_t w = write(in_pipe[1], payload.data + written, payload.len - written);
    if (w <= 0) break;
    written += (size_t)w;
  }
  close(in_pipe[1]);
  sb_free(&payload);

  StrBuf out;
  sb_init(&out);
  char buf[2048];
  ssize_t n;
  while ((n = read(out_pipe[0], buf, sizeof(buf))) > 0) {
    sb_append_n(&out, buf, (size_t)n);
    if (out.len > 256 * 1024) break;
  }
  close(out_pipe[0]);
  int status = 0;
  while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
  /* Ended by a limit, or it crashed: either way this hook had no say, which must not go unnoticed. */
  if (WIFSIGNALED(status)) {
    sim_gate_log(harness, "Bash", "hook-killed", session_id, script_name);
  } else if (WIFEXITED(status) && WEXITSTATUS(status) != 0) {
    sim_gate_log(harness, "Bash", "hook-failed", session_id, script_name);
  }

  if (!out.data || out.len == 0) {
    sb_free(&out);
    return false;
  }

  if (dialect == DIALECT_CLAUDE) {
    fwrite(out.data, 1, out.len, stdout);
    bool denied = strstr(out.data, "\"deny\"") != NULL;
    sb_free(&out);
    return denied;
  }

  /* Translate Claude hookSpecificOutput into Antigravity dialect */
  const char *hso = json_find_field(out.data, "hookSpecificOutput");
  bool denied = false;
  if (hso && *hso == '{') {
    StrBuf dec, reason;
    sb_init(&dec);
    sb_init(&reason);
    if (json_get_string(hso, "permissionDecision", &dec) && dec.data && strcmp(dec.data, "deny") == 0) {
      json_get_string(hso, "permissionDecisionReason", &reason);
      emit_deny(dialect, reason.data ? reason.data : "Blocked by harness gate.");
      denied = true;
    }
    sb_free(&dec);
    sb_free(&reason);
  }
  sb_free(&out);
  return denied;
}

static bool extract_apply_patch_first_file(const char *patch, StrBuf *out, bool *any_ui, PathClass *worst_cls, const char *cwd, const char *harness, const char *sim_dir) {
  const char *p = patch;
  bool found = false;
  while (p && *p) {
    const char *nl = strchr(p, '\n');
    size_t llen = nl ? (size_t)(nl - p) : strlen(p);
    const char *prefixes[] = { "*** Add File: ", "*** Update File: ", "*** Delete File: ", "*** Move to: ", NULL };
    for (size_t i = 0; prefixes[i]; i++) {
      size_t plen = strlen(prefixes[i]);
      if (llen > plen && strncmp(p, prefixes[i], plen) == 0) {
        size_t flen = llen - plen;
        while (flen > 0 && (p[plen + flen - 1] == '\r' || p[plen + flen - 1] == ' ')) flen--;
        char raw[PATH_MAX];
        if (flen >= sizeof(raw)) flen = sizeof(raw) - 1;
        memcpy(raw, p + plen, flen);
        raw[flen] = '\0';
        if (!found) {
          out->len = 0;
          sb_append(out, raw);
          found = true;
        }
        if (is_ui_extension(raw) && !*any_ui) {
          *any_ui = true;
          if (*worst_cls == CLASS_NONE) {
            out->len = 0;
            sb_append(out, raw);
          }
        }
        char canon[PATH_MAX];
        canonical_path(raw, cwd, canon, sizeof(canon));
        PathClass c = classify_path(canon, harness, sim_dir);
        if (c == CLASS_RECORD || (c == CLASS_HARNESS && *worst_cls == CLASS_NONE)) {
          *worst_cls = c;
          out->len = 0;
          sb_append(out, raw);
        }
      }
    }
    p = nl ? nl + 1 : NULL;
  }
  return found;
}

/* ------------------------------------------------------------------ Main dispatch */

/* The Node hook logs each decision about a harness or record file, and the SIM audit counts them. */
static void sim_gate_log(const char *harness, const char *tool, const char *outcome, const char *session_id, const char *file) {
  char log_path[PATH_BUF_SZ];
  const char *env_log = getenv("SIM_GATE_LOG");
  if (env_log && *env_log) {
    snprintf(log_path, sizeof(log_path), "%s", env_log);
  } else {
    char state_root[PATH_BUF_SZ];
    path_join(state_root, sizeof(state_root), harness, "state");
    mkdir_p(state_root);
    path_join(log_path, sizeof(log_path), state_root, "sim-gate.log");
  }

  struct timespec now;
  clock_gettime(CLOCK_REALTIME, &now);
  struct tm gmt;
  gmtime_r(&now.tv_sec, &gmt);
  char seconds[32], ts[48];
  strftime(seconds, sizeof(seconds), "%Y-%m-%dT%H:%M:%S", &gmt);
  snprintf(ts, sizeof(ts), "%s.%03ldZ", seconds, now.tv_nsec / 1000000L);

  StrBuf line;
  sb_init(&line);
  sb_append(&line, "{\"time\":"); sb_append_json_escaped(&line, ts);
  sb_append(&line, ",\"event\":\"PreToolUse\",\"tool\":"); sb_append_json_escaped(&line, tool ? tool : "");
  sb_append(&line, ",\"outcome\":"); sb_append_json_escaped(&line, outcome);
  sb_append(&line, ",\"session\":"); sb_append_json_escaped(&line, (session_id && *session_id) ? session_id : "none");
  sb_append(&line, ",\"file\":"); sb_append_json_escaped(&line, file ? file : "");
  sb_append(&line, "}\n");
  FILE *lfp = fopen(log_path, "ab");
  if (lfp) {
    fwrite(line.data, 1, line.len, lfp);
    fclose(lfp);
  }
  sb_free(&line);
}

int main(int argc, char **argv) {
  if (argc > 1 && (strcmp(argv[1], "--version") == 0 || strcmp(argv[1], "-v") == 0)) {
    printf("t3-harness-gate %s\n", HARNESS_GATE_VERSION);
    return 0;
  }

  /* Writing to a Node hook that already exited must fail the write, not kill the gate. */
  signal(SIGPIPE, SIG_IGN);

  StrBuf raw;
  sb_init(&raw);
  char buf[8192];
  size_t n;
  while ((n = fread(buf, 1, sizeof(buf), stdin)) > 0) {
    if (raw.len + n > MAX_STDIN_BYTES || !sb_append_n(&raw, buf, n)) {
      g_unreadable_input = true;
      break;
    }
  }
  if (!raw.data || raw.len == 0) { sb_free(&raw); return 0; }
  if (g_unreadable_input) {
    /* The input was cut off, so only its start can say which harness and event this is. */
    bool after_the_call = strstr(raw.data, "PostToolUse") != NULL || strstr(raw.data, "SessionStart") != NULL;
    if (!after_the_call) {
      emit_deny(strstr(raw.data, "\"hookEventName\"") != NULL ? DIALECT_ANTIGRAVITY : DIALECT_CLAUDE, UNREADABLE_INPUT_REASON);
    }
    sb_free(&raw);
    return 0;
  }

  /* Detect dialect */
  HarnessDialect dialect = DIALECT_CLAUDE;
  StrBuf event_str, session_id, agent_id, tool_name, tool_use_id, cwd;
  sb_init(&event_str);
  sb_init(&session_id);
  sb_init(&agent_id);
  sb_init(&tool_name);
  sb_init(&tool_use_id);
  sb_init(&cwd);

  const char *args_json = NULL;
  if (json_find_field(raw.data, "hookEventName") != NULL || json_find_field(raw.data, "toolCall") != NULL) {
    dialect = DIALECT_ANTIGRAVITY;
    json_get_string(raw.data, "hookEventName", &event_str);
    json_get_string(raw.data, "conversationId", &session_id);
    const char *tc = json_find_field(raw.data, "toolCall");
    if (tc && *tc == '{') {
      json_get_string(tc, "name", &tool_name);
      json_get_string(tc, "id", &tool_use_id);
      args_json = json_find_field(tc, "args");
    }
  } else {
    dialect = DIALECT_CLAUDE;
    json_get_string(raw.data, "hook_event_name", &event_str);
    json_get_string(raw.data, "session_id", &session_id);
    json_get_string(raw.data, "agent_id", &agent_id);
    json_get_string(raw.data, "tool_name", &tool_name);
    json_get_string(raw.data, "tool_use_id", &tool_use_id);
    args_json = json_find_field(raw.data, "tool_input");
  }
  json_get_string(raw.data, "cwd", &cwd);

  HookEvent ev = EVENT_UNKNOWN;
  if (event_str.data) {
    if (strcmp(event_str.data, "PreToolUse") == 0) ev = EVENT_PRE_TOOL_USE;
    else if (strcmp(event_str.data, "PostToolUse") == 0) ev = EVENT_POST_TOOL_USE;
    else if (strcmp(event_str.data, "SessionStart") == 0) ev = EVENT_SESSION_START;
  }

  /* Resolve harness/SIM directories */
  char harness[PATH_MAX], sim_dir[PATH_MAX], sim_state[PATH_BUF_SZ];
  const char *env_harness = getenv("SIM_HARNESS");
  if (env_harness && *env_harness) {
    canonical_path(env_harness, "/", harness, sizeof(harness));
  } else {
    char def_h[PATH_BUF_SZ];
    path_join(def_h, sizeof(def_h), get_home(), ".claude");
    canonical_path(def_h, "/", harness, sizeof(harness));
  }
  const char *env_sim = getenv("SIM_DIR");
  if (env_sim && *env_sim) {
    canonical_path(env_sim, "/", sim_dir, sizeof(sim_dir));
  } else {
    char def_s[PATH_BUF_SZ];
    path_join(def_s, sizeof(def_s), harness, "sim");
    canonical_path(def_s, "/", sim_dir, sizeof(sim_dir));
  }
  const char *env_sim_state = getenv("SIM_GATE_STATE");
  if (env_sim_state && *env_sim_state) {
    snprintf(sim_state, sizeof(sim_state), "%s", env_sim_state);
  } else {
    path_join(sim_state, sizeof(sim_state), harness, "state/sim-gate");
  }

  if (g_unreadable_input && ev == EVENT_UNKNOWN) {
    emit_deny(dialect, UNREADABLE_INPUT_REASON);
    goto cleanup;
  }

  if (ev == EVENT_SESSION_START) {
    ui_gate_session_reset(harness, session_id.data);
    sim_gate_session_reset(sim_state, session_id.data);
    if (dialect == DIALECT_ANTIGRAVITY) fputs("{}\n", stdout);
    goto cleanup;
  }

  ToolKind kind = classify_tool(tool_name.data);

  StrBuf file_path, command;
  sb_init(&file_path);
  sb_init(&command);
  /* A patch is gated by its most sensitive path; a UI file elsewhere in it still needs the UI rules. */
  bool patch_has_ui = false;
  char shell_cwd_buf[PATH_MAX];
  const char *shell_cwd = cwd.data;
  if (args_json && *args_json == '{') {
    if (kind == TOOL_SHELL) {
      if (!json_get_string(args_json, "command", &command)) {
        if (!json_get_string(args_json, "CommandLine", &command)) {
          json_get_string(args_json, "cmd", &command);
        }
      }
      /* Antigravity's `Cwd` and Codex's `workdir` say where the command runs; a relative path in it starts there. */
      StrBuf tool_cwd;
      sb_init(&tool_cwd);
      if ((json_get_string(args_json, "Cwd", &tool_cwd) || json_get_string(args_json, "workdir", &tool_cwd)) &&
          tool_cwd.data && *tool_cwd.data) {
        canonical_path(tool_cwd.data, cwd.data, shell_cwd_buf, sizeof(shell_cwd_buf));
        shell_cwd = shell_cwd_buf;
      }
      sb_free(&tool_cwd);
    } else if (kind == TOOL_FILE_EDIT || kind == TOOL_FILE_READ) {
      if (!json_get_string(args_json, "file_path", &file_path)) {
        if (!json_get_string(args_json, "Path", &file_path)) {
          if (!json_get_string(args_json, "TargetFile", &file_path)) {
            if (!json_get_string(args_json, "AbsolutePath", &file_path)) {
              json_get_string(args_json, "path", &file_path);
            }
          }
        }
      }
      if ((!file_path.data || !*file_path.data) && tool_name.data && strcmp(tool_name.data, "apply_patch") == 0) {
        StrBuf patch;
        sb_init(&patch);
        /* Codex hands the patch to a hook as `command`; `patch` and `input` are the tool's own names. */
        if (json_get_string(args_json, "command", &patch) || json_get_string(args_json, "patch", &patch) ||
            json_get_string(args_json, "input", &patch)) {
          PathClass worst_cls = CLASS_NONE;
          extract_apply_patch_first_file(patch.data, &file_path, &patch_has_ui, &worst_cls, cwd.data, harness, sim_dir);
        }
        sb_free(&patch);
      }
    }
  }

  if (ev == EVENT_POST_TOOL_USE) {
    if (kind == TOOL_FILE_EDIT && file_path.data && *file_path.data) {
      char target[PATH_MAX];
      canonical_path(file_path.data, cwd.data, target, sizeof(target));
      if (classify_path(target, harness, sim_dir) == CLASS_HARNESS) {
        StrBuf msg;
        sb_init(&msg);
        sb_append(&msg, "Harness file edited (");
        sb_append(&msg, file_path.data);
        sb_append(&msg, "). Record this change in the same turn with `sim_apply_harness_change` or `sim.mjs attempt` per ~/.claude/notes/learning.md (unless it was a pure typo/formatting fix that changes no rule).");
        emit_post_context(dialect, msg.data);
        sb_free(&msg);
        goto cleanup_args;
      }
    } else if (kind == TOOL_SHELL && session_id.data && *session_id.data) {
      /* Only run PostToolUse oracle if PreToolUse actually wrote a snapshot for this call */
      char safe_sess[200], safe_tuid[200], snap_name[512], snap_path[PATH_BUF_SZ];
      safe_id(session_id.data, safe_sess, sizeof(safe_sess));
      safe_id((tool_use_id.data && *tool_use_id.data) ? tool_use_id.data : "last", safe_tuid, sizeof(safe_tuid));
      snprintf(snap_name, sizeof(snap_name), "%s__%s.snap.json", safe_sess, safe_tuid);
      path_join(snap_path, sizeof(snap_path), sim_state, snap_name);
      struct stat st;
      if (stat(snap_path, &st) == 0) {
        invoke_node_hook(SIM_GATE_HOOK, dialect, ev, session_id.data, tool_use_id.data, command.data, shell_cwd, harness);
        if (dialect == DIALECT_ANTIGRAVITY) fputs("{}\n", stdout);
        goto cleanup_args;
      }
    }
    if (dialect == DIALECT_ANTIGRAVITY) fputs("{}\n", stdout);
    goto cleanup_args;
  }

  if (ev == EVENT_PRE_TOOL_USE) {
    /* 1. UI gate (file edits, html_preview/render, Artifact, Read ui.md) */
    if (run_ui_gate(dialect, kind, harness, session_id.data, agent_id.data, file_path.data, cwd.data, args_json, patch_has_ui)) {
      goto cleanup_args;
    }

    /* 2. SIM gate for file edits (pure C) */
    if (kind == TOOL_FILE_EDIT && file_path.data && *file_path.data) {
      char target[PATH_MAX];
      canonical_path(file_path.data, cwd.data, target, sizeof(target));
      PathClass cls = classify_path(target, harness, sim_dir);
      if (cls == CLASS_RECORD) {
        StrBuf reason;
        sb_init(&reason);
        sb_append(&reason, "Blocked: never edit or delete SIM record/internal files (");
        sb_append(&reason, file_path.data);
        sb_append(&reason, ") by hand (see ~/.claude/notes/learning.md). Use `sim_write` / `sim.mjs` instead.");
        emit_deny(dialect, reason.data);
        sb_free(&reason);
        sim_gate_log(harness, tool_name.data, "denied-record", session_id.data, file_path.data);
        goto cleanup_args;
      }
      if (cls == CLASS_HARNESS) {
        double reset_at = sim_read_reset_at(sim_state, session_id.data);
        bool consulted = has_consulted_sim(sim_dir, session_id.data, reset_at, target, harness);
        sim_gate_log(harness, tool_name.data, consulted ? "allowed" : "denied", session_id.data, file_path.data);
        if (!consulted) {
          char disp[PATH_MAX];
          sim_canonical(target, harness, disp, sizeof(disp));
          StrBuf reason;
          sb_init(&reason);
          sb_append(&reason, "Harness edit blocked (");
          sb_append(&reason, file_path.data);
          sb_append(&reason, "): this session has not consulted SIM in this context.\n"
                             "1. Call `sim_read` (index or by_file \"");
          sb_append(&reason, disp);
          sb_append(&reason, "\") or run `node ~/.claude/sim/sim.mjs show` unfiltered, then inspect the relevant P-id(s).\n"
                             "2. Repeat this edit (or use `sim_apply_harness_change`) and record the change in the same turn.");
          emit_deny(dialect, reason.data);
          sb_free(&reason);
          goto cleanup_args;
        }
      }
    }

    /* 3. Shell gates: verify-gate (pure C), limits-gate and sim-gate (Node hooks), CPU PSI pressure gate */
    if (kind == TOOL_SHELL && command.data && *command.data) {
      if (run_verify_gate(dialect, harness, session_id.data, command.data, shell_cwd)) {
        goto cleanup_args;
      }
      /* The limits hook only has rules about git and gh, so no other command pays for starting it. */
      if ((names_command(command.data, "git") || names_command(command.data, "gh")) &&
          invoke_node_hook(LIMITS_GATE_HOOK, dialect, ev, session_id.data, tool_use_id.data, command.data, shell_cwd, harness)) {
        goto cleanup_args;
      }
      /*
       * The SIM hook judges every shell command: it works out what a command writes, and it compares
       * the harness and record files before and after, which is what catches a write it could not see
       * coming. A cheaper test in front of it lets exactly those writes through.
       */
      if (invoke_node_hook(SIM_GATE_HOOK, dialect, ev, session_id.data, tool_use_id.data, command.data, shell_cwd, harness)) {
        goto cleanup_args;
      }
      maybe_wait_for_cpu_psi(command.data);
    }

    if (g_unreadable_input) {
      emit_deny(dialect, UNREADABLE_INPUT_REASON);
      goto cleanup_args;
    }
    emit_allow(dialect);
  }

cleanup_args:
  sb_free(&file_path);
  sb_free(&command);
cleanup:
  sb_free(&event_str);
  sb_free(&session_id);
  sb_free(&agent_id);
  sb_free(&tool_name);
  sb_free(&tool_use_id);
  sb_free(&cwd);
  sb_free(&raw);
  return 0;
}
