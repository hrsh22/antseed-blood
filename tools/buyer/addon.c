// Node-API owns the arguments and result. Blood borrows them only for the
// duration of a synchronous call, with no callbacks into JS.
#include <stdlib.h>
#include <string.h>
#include <node_api.h>
#include "buyer.h"

#define CHECK(expr) do { if ((expr) != napi_ok) return invalid(env); } while (0)

static napi_value invalid(napi_env env) {
    napi_throw_type_error(env, NULL, "Invalid buyer operation or arguments");
    return NULL;
}

static napi_value miss(napi_env env) {
    napi_value result;
    if (blood_last_trap_code()) {
        napi_throw_error(env, NULL, "Blood buyer operation trapped");
        return NULL;
    }
    CHECK(napi_get_null(env, &result));
    return result;
}

typedef struct { const uint8_t *data; size_t len; } bytes;

static bool read_bytes(napi_env env, napi_value value, bytes *out) {
    napi_typedarray_type type;
    napi_value buffer;
    bool ordinary;
    void *data;
    if (napi_get_typedarray_info(env, value, &type, &out->len, &data, &buffer, NULL) != napi_ok ||
        type != napi_uint8_array || napi_is_arraybuffer(env, buffer, &ordinary) != napi_ok ||
        !ordinary || (!data && out->len)) return false;
    out->data = data ? data : (const uint8_t *)"";
    return true;
}

static napi_value byte_view(napi_env env, napi_value buffer, uint64_t n, size_t capacity) {
    if (!n) return miss(env);
    if (n > capacity) return invalid(env);
    napi_value result;
    CHECK(napi_create_typedarray(env, napi_uint8_array, n, buffer, 0, &result));
    return result;
}

// Most labels and deltas fit inline. Longer strings use their exact
// UTF-8 size, including embedded NULs, with no truncation.
typedef struct { uint8_t small[128]; uint8_t *data; size_t len; } text;

static bool read_text(napi_env env, napi_value value, text *out) {
    size_t len;
    if (napi_get_value_string_utf8(env, value, NULL, 0, &len) != napi_ok || len == SIZE_MAX) return false;
    out->data = len < sizeof out->small ? out->small : malloc(len + 1);
    return out->data && napi_get_value_string_utf8(env, value, (char *)out->data, len + 1, &out->len) == napi_ok && out->len == len;
}

static void release(text *s) {
    if (s->data != s->small) free(s->data);
}

// Copy the small offset table to the stack. Its typed array must never
// alias a borrowed payload during a Blood call.
static uint32_t *route_table(napi_env env, napi_value value) {
    napi_typedarray_type type;
    napi_value buffer;
    size_t n;
    void *ptr;
    bool ordinary;
    if (napi_get_typedarray_info(env, value, &type, &n, &ptr, &buffer, NULL) != napi_ok ||
        type != napi_uint32_array || n != 14 ||
        napi_is_arraybuffer(env, buffer, &ordinary) != napi_ok || !ordinary) return NULL;
    return ptr;
}

static napi_value route(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2], result;
    bytes src;
    uint32_t spans[14], *table;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 2 || !read_bytes(env, args[0], &src) || !(table = route_table(env, args[1]))) return miss(env);
    const uint64_t n = antseed_route(src.data, src.len, spans, 14);
    if (!n && !blood_last_trap_code() && src.len <= UINT32_MAX && memchr(src.data, '\\', src.len)) {
        void *out;
        CHECK(napi_create_arraybuffer(env, src.len, &out, &result));
        const uint64_t size = antseed_escaped_route(src.data, src.len, spans, 14, out, src.len);
        if (!size || size > src.len) return miss(env);
        if (size < src.len) memset((uint8_t *)out + size, 0, src.len - size);
        memcpy(table, spans, sizeof spans);
        return byte_view(env, result, size, src.len);
    }
    if (!n || n > src.len) return miss(env);
    memcpy(table, spans, sizeof spans);
    if (n == src.len) return args[0];
    void *out;
    CHECK(napi_create_arraybuffer(env, n, &out, &result));
    if (!antseed_compact(src.data, src.len, out, n)) return miss(env);
    return byte_view(env, result, n, n);
}

static napi_value rewrite(napi_env env, napi_callback_info info) {
    size_t argc = 5;
    napi_value args[5], buffer;
    bytes src;
    bool strip;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc < 4 || !read_bytes(env, args[0], &src)) return invalid(env);
    uint32_t spans[14], *table = argc == 5 ? route_table(env, args[4]) : NULL;
    if (argc == 5 && !table) return invalid(env);
    CHECK(napi_get_value_bool(env, args[3], &strip));
    text model = {0}, service = {0};
    uint64_t n = 0;
    size_t capacity = 0;
    if (read_text(env, args[1], &model) && read_text(env, args[2], &service) &&
        src.len <= SIZE_MAX / 4 && model.len <= SIZE_MAX / 4 && service.len <= SIZE_MAX / 4) {
        void *out;
        capacity = src.len + model.len + service.len + 24;
        napi_value backing;
        if (napi_create_buffer(env, capacity, &out, &backing) == napi_ok &&
            napi_get_typedarray_info(env, backing, NULL, NULL, NULL, &buffer, NULL) == napi_ok) {
            if (table) {
                memcpy(spans, table, sizeof spans);
                n = antseed_route_edit(src.data, src.len, model.data, model.len, service.data, service.len, strip, spans, 14, out, capacity);
                if (n) memcpy(table, spans, sizeof spans);
            } else {
                n = antseed_rewrite(src.data, src.len, model.data, model.len, service.data, service.len, strip, out, capacity);
            }
        }
        // The Uint8Array exposes its entire backing store to JavaScript.
        // Clear every unused byte, including space reclaimed by a splice.
        if (n && n < capacity) memset((uint8_t *)out + n, 0, capacity - n);
    }
    release(&model);
    release(&service);
    return n ? byte_view(env, buffer, n, capacity) : miss(env);
}

static napi_value noRouting(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg, result;
    bytes src;
    CHECK(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
    if (argc != 1 || !read_bytes(env, arg, &src)) return invalid(env);
    bool absent = antseed_no_routing(src.data, src.len);
    if (!absent && blood_last_trap_code()) return miss(env);
    CHECK(napi_get_boolean(env, absent, &result));
    return result;
}

static napi_value service(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg, result;
    bytes src;
    uint64_t span[2];
    CHECK(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
    if (argc != 1 || !read_bytes(env, arg, &src)) return invalid(env);
    if (!antseed_service(src.data, src.len, span, 2)) return miss(env);
    if (span[0] > src.len || span[1] > src.len - span[0]) return invalid(env);
    CHECK(napi_create_string_utf8(env, (const char *)src.data + span[0], span[1], &result));
    return result;
}

static napi_value firstTurn(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg, result;
    bytes src;
    uint8_t digest[32];
    CHECK(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
    if (!argc || !read_bytes(env, arg, &src) ||
        !antseed_first_turn(src.data, src.len, digest, sizeof digest)) return miss(env);
    CHECK(napi_create_string_utf8(env, (const char *)digest, sizeof digest, &result));
    return result;
}

static napi_value session(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3], result;
    bytes src;
    bool input;
    uint32_t last;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 3 || !read_bytes(env, args[0], &src)) return invalid(env);
    CHECK(napi_get_value_bool(env, args[1], &input));
    CHECK(napi_get_value_uint32(env, args[2], &last));
    uint8_t digest[32];
    if (antseed_session(src.data, src.len, input, last, digest, sizeof digest) != sizeof digest) return miss(env);
    CHECK(napi_create_string_utf8(env, (const char *)digest, sizeof digest, &result));
    return result;
}

static napi_value render(napi_env env, uint32_t kind, const text *id, const text *model,
                         int64_t number, int64_t index, const text *value) {
    if (number < 0 || index < 0 || id->len > SIZE_MAX / 4 || model->len > SIZE_MAX / 4 ||
        value->len > SIZE_MAX / 4) return invalid(env);
    size_t capacity = 256 + id->len + model->len + value->len;
    napi_value buffer;
    void *out;
    CHECK(napi_create_arraybuffer(env, capacity, &out, &buffer));
    uint64_t n = antseed_delta(kind, id->data, id->len, model->data, model->len,
                               number, index, value->data, value->len, out, capacity);
    // Escaped controls can expand a delta. Blood reports its exact encoded
    // length, so common events need no sizing pass or worst-case allocation.
    if (n > capacity) {
        if (n > SIZE_MAX) return invalid(env);
        capacity = n;
        CHECK(napi_create_arraybuffer(env, capacity, &out, &buffer));
        n = antseed_delta(kind, id->data, id->len, model->data, model->len,
                          number, index, value->data, value->len, out, capacity);
    }
    return byte_view(env, buffer, n, capacity);
}

static napi_value delta(napi_env env, napi_callback_info info) {
    size_t argc = 6;
    napi_value args[6], result = NULL;
    uint32_t kind;
    int64_t number, index;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 6) return invalid(env);
    CHECK(napi_get_value_uint32(env, args[0], &kind));
    CHECK(napi_get_value_int64(env, args[3], &number));
    CHECK(napi_get_value_int64(env, args[4], &index));
    text id = {0}, model = {0}, value = {0};
    if (read_text(env, args[1], &id) && read_text(env, args[2], &model) && read_text(env, args[5], &value))
        result = render(env, kind, &id, &model, number, index, &value);
    else
        result = invalid(env);
    release(&id);
    release(&model);
    release(&value);
    return result;
}

static napi_value matrix(napi_env env, napi_callback_info info, bool (*apply)(double *, size_t)) {
    size_t argc = 1, len;
    napi_value arg, buffer, result;
    napi_typedarray_type type;
    void *data;
    bool ordinary;
    CHECK(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
    if (argc != 1) return invalid(env);
    CHECK(napi_get_typedarray_info(env, arg, &type, &len, &data, &buffer, NULL));
    CHECK(napi_is_arraybuffer(env, buffer, &ordinary));
    if (type != napi_float64_array || !ordinary || !data) return invalid(env);
    bool ok = apply(data, len);
    if (!ok && blood_last_trap_code()) return miss(env);
    CHECK(napi_get_boolean(env, ok, &result));
    return result;
}

static napi_value score(napi_env env, napi_callback_info info) { return matrix(env, info, antseed_score); }
static napi_value policy(napi_env env, napi_callback_info info) { return matrix(env, info, antseed_policy); }
static napi_value catalog(napi_env env, napi_callback_info info) { return matrix(env, info, antseed_catalog); }

typedef struct { napi_env env; napi_value value; } destination;

// No pointers from Blood survive this call. Only native code can supply
// the stack destination. No JS is invoked while the input is borrowed.
bool antseed_output(uint64_t address, const uint8_t *data, size_t length) {
    destination *dest = (destination *)(uintptr_t)address;
    void *out;
    napi_value buffer;
    if (napi_create_arraybuffer(dest->env, length, &out, &buffer) != napi_ok) return false;
    if (length) memcpy(out, data, length);
    return napi_create_typedarray(dest->env, napi_uint8_array, length, buffer, 0, &dest->value) == napi_ok;
}

// Insert the same borrowed answer span at the byte positions selected by
// Blood. Only the final ArrayBuffer ever contains a copy of the text.
bool antseed_interleave(uint64_t address, const uint8_t *framing, size_t length,
                        const uint8_t *text, size_t size, const uint64_t *offsets, size_t count) {
    if (count && size > (SIZE_MAX - length) / count) return false;
    const size_t total = length + count * size;
    destination *dest = (destination *)(uintptr_t)address;
    void *data;
    napi_value buffer;
    if (napi_create_arraybuffer(dest->env, total, &data, &buffer) != napi_ok) return false;
    uint8_t *out = data;
    size_t previous = 0;
    for (size_t i = 0; i < count; i++) {
        if (offsets[i] < previous || offsets[i] > length) return false;
        const size_t n = offsets[i] - previous;
        if (n) memcpy(out, framing + previous, n);
        if (size) memcpy(out + n, text, size);
        out += n + size;
        previous = offsets[i];
    }
    if (previous < length) memcpy(out, framing + previous, length - previous);
    return napi_create_typedarray(dest->env, napi_uint8_array, total, buffer, 0, &dest->value) == napi_ok;
}

static napi_value advance(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3], result;
    uint32_t state, flags;
    text reason = {0};
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 3) return invalid(env);
    CHECK(napi_get_value_uint32(env, args[0], &state));
    CHECK(napi_get_value_uint32(env, args[1], &flags));
    if (!read_text(env, args[2], &reason)) return invalid(env);
    uint32_t next = antseed_advance(state, flags, reason.data, reason.len);
    release(&reason);
    if (!next && blood_last_trap_code()) return miss(env);
    CHECK(napi_create_uint32(env, next, &result));
    return result;
}

// Tool calls and completed Responses items also need the decoded text.
// The Responses renderer advances one sequence number per emitted event.
bool antseed_run_output(uint64_t address, const uint8_t *data, size_t len,
                        const uint8_t *text, size_t size, uint64_t count) {
    destination *dest = (destination *)(uintptr_t)address;
    napi_env env = dest->env;
    napi_value tuple, joined, number;
    if (!antseed_output(address, data, len) ||
        napi_create_string_utf8(env, size ? (const char *)text : "", size, &joined) != napi_ok ||
        napi_create_double(env, (double)count, &number) != napi_ok ||
        napi_create_array_with_length(env, 3, &tuple) != napi_ok ||
        napi_set_element(env, tuple, 0, dest->value) != napi_ok ||
        napi_set_element(env, tuple, 1, joined) != napi_ok ||
        napi_set_element(env, tuple, 2, number) != napi_ok) return false;
    dest->value = tuple;
    return true;
}

static napi_value deltaRun(napi_env env, napi_callback_info info) {
    size_t argc = 10;
    napi_value args[10];
    bytes src;
    uint32_t source, target;
    int64_t number, index, raw = -1;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if ((argc != 8 && argc != 10) || !read_bytes(env, args[0], &src)) return miss(env);
    CHECK(napi_get_value_uint32(env, args[1], &source));
    CHECK(napi_get_value_uint32(env, args[2], &target));
    CHECK(napi_get_value_int64(env, args[6], &number));
    CHECK(napi_get_value_int64(env, args[7], &index));
    if (argc == 10) CHECK(napi_get_value_int64(env, args[8], &raw));
    text id = {0}, model = {0}, item = {0}, call = {0};
    destination dest = { env, NULL };
    bool ok = number >= 0 && index >= 0 &&
        ((source && target) || (read_text(env, args[3], &id) && read_text(env, args[4], &model))) &&
        (target != 2 || read_text(env, args[5], &item)) &&
        (raw < 0 || target != 2 || read_text(env, args[9], &call)) &&
        antseed_delta_run(src.data, src.len, source, target, id.data ? id.data : id.small, id.len,
            model.data ? model.data : model.small, model.len, item.data ? item.data : item.small, item.len,
            number, index, raw, call.data ? call.data : call.small, call.len, (uintptr_t)&dest);
    release(&id);
    release(&model);
    release(&item);
    release(&call);
    return ok ? dest.value : miss(env);
}

static napi_value reports(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    bytes body, prefix = { (const uint8_t *)"", 0 };
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (!argc || !read_bytes(env, args[0], &body) ||
        (argc > 1 && !read_bytes(env, args[1], &prefix))) return miss(env);
    destination dest = { env, NULL };
    if (!antseed_reports(body.data, body.len, prefix.data, prefix.len, (uintptr_t)&dest)) return miss(env);
    return dest.value;
}

static napi_value convert(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value args[4], result, model, requested, reasoning;
    bytes src;
    uint32_t from, to, stream;
    uint64_t meta[4];
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 4 || !read_bytes(env, args[0], &src)) return invalid(env);
    CHECK(napi_get_value_uint32(env, args[1], &from));
    CHECK(napi_get_value_uint32(env, args[2], &to));
    CHECK(napi_get_value_uint32(env, args[3], &stream));
    destination dest = { env, NULL };
    if (!antseed_convert(src.data, src.len, from, to, stream, meta, 4, (uintptr_t)&dest)) return miss(env);
    if (meta[0] > src.len || meta[1] > src.len - meta[0]) return invalid(env);
    napi_value body = dest.value;
    CHECK(napi_create_string_utf8(env, (const char *)src.data + meta[0], meta[1], &model));
    CHECK(napi_get_boolean(env, meta[2] != 0, &requested));
    CHECK(napi_get_boolean(env, meta[3] != 0, &reasoning));
    CHECK(napi_create_array_with_length(env, 4, &result));
    CHECK(napi_set_element(env, result, 0, body));
    CHECK(napi_set_element(env, result, 1, model));
    CHECK(napi_set_element(env, result, 2, requested));
    CHECK(napi_set_element(env, result, 3, reasoning));
    return result;
}

static napi_value plainReply(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2], buffer, result;
    bytes body;
    uint32_t from, fields[8];
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 2 || !read_bytes(env, args[0], &body)) return miss(env);
    CHECK(napi_get_value_uint32(env, args[1], &from));
    if (!antseed_plain_reply(body.data, body.len, from, fields, 8)) return miss(env);
    void *data;
    CHECK(napi_create_arraybuffer(env, sizeof fields, &data, &buffer));
    memcpy(data, fields, sizeof fields);
    CHECK(napi_create_typedarray(env, napi_uint32_array, 8, buffer, 0, &result));
    return result;
}

static napi_value answer(napi_env env, napi_callback_info info) {
    size_t argc = 8;
    napi_value args[8];
    uint32_t to, turn;
    int64_t created;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 8) return invalid(env);
    CHECK(napi_get_value_uint32(env, args[0], &to));
    CHECK(napi_get_value_int64(env, args[6], &created));
    CHECK(napi_get_value_uint32(env, args[7], &turn));
    text fields[5] = {0};
    destination dest = { env, NULL };
    bool ok = false;
    size_t i = 0;
    bytes quoted = {0};
    for (; i < 5; i++) {
        if (i == 2 && read_bytes(env, args[3], &quoted)) continue;
        if (!read_text(env, args[i+1], &fields[i])) break;
    }
    if (i == 5) {
        ok = antseed_answer(quoted.data ? to | 4u : to, fields[0].data, fields[0].len, fields[1].data, fields[1].len,
            quoted.data ? quoted.data : fields[2].data, quoted.data ? quoted.len : fields[2].len,
            fields[3].data, fields[3].len, fields[4].data, fields[4].len,
            created, turn, (uintptr_t)&dest);
    }
    for (i = 0; i < 5; i++) release(&fields[i]);
    return ok ? dest.value : miss(env);
}

typedef struct { napi_env env; napi_value result, single; uint32_t index, source; } frame_list;

bool antseed_push_event(uint64_t address, const uint8_t *name, size_t name_len,
                        const uint8_t *data, size_t data_len, bool token) {
    frame_list *list = (frame_list *)(uintptr_t)address;
    napi_env env = list->env;
    napi_value event, value;
    if (napi_create_string_utf8(env, data_len ? (const char *)data : "", data_len, &value) != napi_ok)
        return false;
    // No pair allocation for the common single text event or chat data line.
    if (!list->result && !list->single && (token || (!list->source && !name_len))) {
        list->single = value;
        return true;
    }
    if (!list->result) {
        if (napi_create_array(env, &list->result) != napi_ok) return false;
        if (list->single) {
            napi_status tag = list->source ? napi_get_boolean(env, true, &event) : napi_get_null(env, &event);
            if (tag != napi_ok || napi_set_element(env, list->result, 0, event) != napi_ok ||
                napi_set_element(env, list->result, 1, list->single) != napi_ok) return false;
            list->index = 2;
        }
    }
    napi_status status = token ? napi_get_boolean(env, true, &event) :
        name_len ? napi_create_string_utf8(env, (const char *)name, name_len, &event) :
        napi_get_null(env, &event);
    if (status != napi_ok || list->index >= UINT32_MAX - 1) return false;
    return napi_set_element(env, list->result, list->index++, event) == napi_ok &&
        napi_set_element(env, list->result, list->index++, value) == napi_ok;
}

static napi_value packet(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg, id;
    bytes src;
    CHECK(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
    if (!argc || !read_bytes(env, arg, &src)) return miss(env);
    uint64_t n = antseed_packet(src.data, src.len);
    if (!n) return miss(env);
    CHECK(napi_create_uint32(env, (uint32_t)(n - 1), &id));
    return id;
}

static napi_value packets(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3], buffer, result;
    bytes prefix, chunk;
    uint32_t max, fields[32];
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 3 || !read_bytes(env, args[0], &prefix) || !read_bytes(env, args[1], &chunk)) return miss(env);
    CHECK(napi_get_value_uint32(env, args[2], &max));
    uint64_t n = antseed_packets(prefix.data, prefix.len, chunk.data, chunk.len, max, fields, 32);
    if (!n) return miss(env);
    if (--n == 0) {
        CHECK(napi_create_uint32(env, 0, &result));
        return result;
    }
    if (n > SIZE_MAX / sizeof(uint32_t)) return miss(env);
    void *data;
    CHECK(napi_create_arraybuffer(env, n * sizeof(uint32_t), &data, &buffer));
    if (n <= 32) memcpy(data, fields, n * sizeof(uint32_t));
    else if (antseed_packets(prefix.data, prefix.len, chunk.data, chunk.len, max, data, n) != n + 1) return miss(env);
    CHECK(napi_create_typedarray(env, napi_uint32_array, n, buffer, 0, &result));
    return result;
}

static napi_value incoming(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2], id, value;
    uint64_t meta[3];
    bool chunk;
    bytes src;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 2 || !read_bytes(env, args[0], &src)) return miss(env);
    CHECK(napi_get_value_bool(env, args[1], &chunk));
    frame_list list = { env, NULL, NULL, 3, 1 };
    if (!antseed_incoming(src.data, src.len, chunk, meta, 3, (uintptr_t)&list)) return miss(env);
    if (src.len < 2 || meta[0] > src.len - 2 || meta[2] > src.len) return invalid(env);
    CHECK(napi_create_string_utf8(env, (const char *)src.data + 2, meta[0], &id));
    if (chunk) return id;
    if (!list.result) CHECK(napi_create_array_with_length(env, 3, &list.result));
    CHECK(napi_set_element(env, list.result, 0, id));
    for (uint32_t i = 1; i <= 2; i++) {
        CHECK(napi_create_double(env, (double)meta[i], &value));
        CHECK(napi_set_element(env, list.result, i, value));
    }
    return list.result;
}

static napi_value boundary(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2], result;
    bytes input;
    int64_t start;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 2 || !read_bytes(env, args[0], &input)) return invalid(env);
    CHECK(napi_get_value_int64(env, args[1], &start));
    uint64_t end = antseed_boundary(input.data, input.len, (uint64_t)start);
    if (!end && blood_last_trap_code()) return miss(env);
    CHECK(napi_create_double(env, (double)end, &result));
    return result;
}

static napi_value frames(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    uint32_t source;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 2) return invalid(env);
    CHECK(napi_get_value_uint32(env, args[1], &source));
    frame_list list = { env, NULL, NULL, 0, source };
    bytes input;
    if (!read_bytes(env, args[0], &input)) return invalid(env);
    bool ok = antseed_frames(input.data, input.len, source, (uintptr_t)&list);
    if (!ok) return miss(env);
    if (list.result) return list.result;
    if (list.single) return list.single;
    CHECK(napi_create_array(env, &list.result));
    return list.result;
}

static napi_value stripHistory(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    bool messages;
    bytes src;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 2 || !read_bytes(env, args[0], &src)) return invalid(env);
    CHECK(napi_get_value_bool(env, args[1], &messages));
    destination dest = { env, NULL };
    if (!antseed_strip_history(src.data, src.len, messages, (uintptr_t)&dest)) return miss(env);
    return dest.value ? dest.value : args[0];
}

static napi_value argumentPrefix(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2], result;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    uint32_t state;
    text part = {0};
    if (argc != 2 || napi_get_value_uint32(env, args[0], &state) != napi_ok ||
        !read_text(env, args[1], &part)) {
        release(&part);
        return invalid(env);
    }
    state = antseed_argument_prefix(state, part.data, part.len);
    release(&part);
    CHECK(napi_create_uint32(env, state, &result));
    return result;
}

static napi_value wholeArguments(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg, result;
    CHECK(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
    text json = {0};
    uint32_t state = argc == 1 && read_text(env, arg, &json) ? antseed_arguments(json.data, json.len) : 0;
    release(&json);
    if (!state) return miss(env);
    CHECK(napi_get_boolean(env, state == 1, &result));
    return result;
}

static napi_value wire(napi_env env, napi_callback_info info) {
    size_t argc = 8;
    napi_value args[8], buffer;
    uint32_t kind, tag, id, status, count, max;
    bytes body;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 8 || !read_bytes(env, args[6], &body)) return invalid(env);
    CHECK(napi_get_value_uint32(env, args[0], &kind));
    CHECK(napi_get_value_uint32(env, args[1], &tag));
    CHECK(napi_get_value_uint32(env, args[2], &id));
    CHECK(napi_get_value_uint32(env, args[3], &status));
    CHECK(napi_get_value_uint32(env, args[4], &count));
    CHECK(napi_get_value_uint32(env, args[7], &max));
    text labels = {0};
    if (!read_text(env, args[5], &labels)) { release(&labels); return invalid(env); }
    // A separator becomes a two-byte length. The request method has
    // a one-byte length. Never wrap the protocol's payload length.
    uint64_t n = (uint64_t)body.len + labels.len + 2ULL * count + (kind == 0 ? 9 : kind == 1 ? 10 : 7);
    if (n > max || n > SIZE_MAX - 9) { release(&labels); return miss(env); }
    size_t len = (size_t)n + 9;
    void *out;
    napi_status rc = napi_create_arraybuffer(env, len, &out, &buffer);
    if (rc == napi_ok) n = antseed_frame(kind, tag, id, status, count, labels.data, labels.len, body.data, body.len, out, len);
    release(&labels);
    CHECK(rc);
    return byte_view(env, buffer, n, len);
}

static napi_value classify(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2], result;
    bool instruction;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 2) return invalid(env);
    CHECK(napi_get_value_bool(env, args[1], &instruction));
    text input = {0};
    uint32_t state = read_text(env, args[0], &input) ? antseed_turn(input.data, input.len, instruction) : 0;
    release(&input);
    if (!state) return miss(env);
    CHECK(napi_get_boolean(env, state == 1, &result));
    return result;
}

// Scalar results borrow the input only until the synchronous call returns.
#define SCAN(fn, symbol) \
static napi_value fn(napi_env env, napi_callback_info info) { \
    size_t argc = 1; napi_value arg, result; bytes input; \
    CHECK(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL)); \
    if (!argc || !read_bytes(env, arg, &input)) return miss(env); \
    uint32_t value = symbol(input.data, input.len); \
    if (!value && blood_last_trap_code()) return miss(env); \
    CHECK(napi_create_uint32(env, value, &result)); \
    return result; \
}
SCAN(hints, antseed_hints)
SCAN(quality, antseed_quality)

// One call for the entire set of slabs. Gather one borrowed view at a
// time so no JavaScript property access can invalidate an earlier view.
static napi_value gather(napi_env env, napi_callback_info info) {
    size_t argc = 4, at = 0;
    napi_value argv[4], storage, result, array;
    uint32_t count;
    int64_t tail, length;
    uint8_t *out;
    CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
    if (argc != 4) return invalid(env);
    CHECK(napi_get_array_length(env, argv[1], &count));
    CHECK(napi_get_value_int64(env, argv[2], &tail));
    CHECK(napi_get_value_int64(env, argv[3], &length));
    if (tail < 0 || length <= 0 || !count) return invalid(env);
    CHECK(napi_create_buffer(env, length, (void **)&out, &storage));
    for (uint64_t i = 0; i <= count; i++) {
        napi_value part = argv[0];
        if (i) CHECK(napi_get_element(env, argv[1], (uint32_t)i - 1, &part));
        bytes src;
        if (!read_bytes(env, part, &src)) return invalid(env);
        size_t used = i == count ? (size_t)tail : src.len;
        if (!antseed_copy_part(src.data, src.len, used, out, length, at)) return invalid(env);
        at += used;
    }
    if (at != (size_t)length) return invalid(env);
    CHECK(napi_get_typedarray_info(env, storage, NULL, NULL, NULL, &array, NULL));
    CHECK(napi_create_typedarray(env, napi_uint8_array, length, array, 0, &result));
    return result;
}

// The SDK owns the TCP session and both ephemeral traffic keys.
// Only expose the new plaintext buffer after the complete record verifies.
static napi_value record(napi_env env, napi_callback_info info) {
    size_t argc = 6;
    napi_value args[6], storage, result;
    bytes key, src;
    bool seal, exact;
    uint64_t counter;
    uint32_t offset, length;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 6 || !read_bytes(env, args[0], &key) || key.len != 32 ||
        !read_bytes(env, args[2], &src)) return invalid(env);
    CHECK(napi_get_value_bigint_uint64(env, args[1], &counter, &exact));
    CHECK(napi_get_value_uint32(env, args[3], &offset));
    CHECK(napi_get_value_uint32(env, args[4], &length));
    CHECK(napi_get_value_bool(env, args[5], &seal));
    if (!exact || offset > src.len || length > src.len - offset ||
        (seal ? length > 16777216 : (length < 16 || length > 16777232))) return invalid(env);
    const size_t size = seal ? length + 20 : length - 16;
    void *out = NULL;
    // Avoid zero-filling whole pages before the authenticated write.
    // Small ArrayBuffers cost less than creating a second view of a Buffer.
    const bool buffer = seal || size >= 4096;
    if (buffer) {
        CHECK(napi_create_buffer(env, size, &out, &storage));
    } else {
        CHECK(napi_create_arraybuffer(env, size, &out, &storage));
    }
    uint8_t empty = 0;
    if (!antseed_record(key.data, key.len, counter, src.data + offset, length, seal,
                        size ? out : &empty, size)) {
        napi_throw_error(env, NULL, "Encrypted TCP record failed");
        return NULL;
    }
    if (seal) return storage;
    if (buffer) {
        CHECK(napi_get_typedarray_info(env, storage, NULL, NULL, NULL, &storage, NULL));
    }
    CHECK(napi_create_typedarray(env, napi_uint8_array, size, storage, 0, &result));
    return result;
}

static void leave(void *unused) {
    (void)unused;
    blood_thread_leave();
}

#define METHOD(fn) { #fn, NULL, fn, NULL, NULL, NULL, napi_default, NULL }
static napi_value init(napi_env env, napi_value exports) {
    if (blood_thread_enter()) {
        napi_throw_error(env, NULL, "Cannot initialize Blood buyer thread");
        return NULL;
    }
    CHECK(napi_add_env_cleanup_hook(env, leave, NULL));
    const napi_property_descriptor methods[] = {
        METHOD(record),
        METHOD(gather), METHOD(plainReply), METHOD(advance), METHOD(deltaRun), METHOD(firstTurn), METHOD(route), METHOD(reports), METHOD(hints), METHOD(packet), METHOD(packets), METHOD(incoming), METHOD(quality), METHOD(rewrite), METHOD(session), METHOD(service), METHOD(noRouting), METHOD(delta), METHOD(convert), METHOD(answer), METHOD(boundary), METHOD(frames), METHOD(stripHistory), METHOD(wholeArguments), METHOD(argumentPrefix), METHOD(wire), METHOD(policy), METHOD(classify), METHOD(catalog), METHOD(score) };
    CHECK(napi_define_properties(env, exports, sizeof methods / sizeof methods[0], methods));
    return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
