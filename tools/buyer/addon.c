// Node-API owns the arguments and result. Blood borrows them only for the
// duration of a synchronous call, with no callbacks into JS.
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

static napi_value rewrite(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value args[4], buffer;
    bytes src, model, service;
    bool strip;
    CHECK(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    if (argc != 4 || !read_bytes(env, args[0], &src) || !read_bytes(env, args[1], &model) ||
        !read_bytes(env, args[2], &service)) return invalid(env);
    CHECK(napi_get_value_bool(env, args[3], &strip));
    if (src.len > SIZE_MAX / 4 || model.len > SIZE_MAX / 4 || service.len > SIZE_MAX / 4) return invalid(env);
    size_t capacity = src.len + model.len + service.len + 24;
    void *out;
    CHECK(napi_create_arraybuffer(env, capacity, &out, &buffer));
    uint64_t n = antseed_rewrite(src.data, src.len, model.data, model.len, service.data, service.len, strip, out, capacity);
    return byte_view(env, buffer, n, capacity);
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
    const napi_property_descriptor methods[] = { METHOD(rewrite), METHOD(session) };
    CHECK(napi_define_properties(env, exports, sizeof methods / sizeof methods[0], methods));
    return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
