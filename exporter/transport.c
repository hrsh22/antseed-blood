/* Typed boundary to libcurl's variadic API. Only called in the exporter
 * process. DNS, certificate validation, TLS and connection pooling belong
 * to the system HTTP library. Never follow redirects with exporter headers. */
#include <stdint.h>
#include <string.h>
#include <curl/curl.h>

static size_t discard(char *data, size_t size, size_t count, void *user) {
    (void)data;
    (void)user;
    return size * count;
}

uint64_t trace_open(void) {
    if (curl_global_init(CURL_GLOBAL_DEFAULT)) return 0;
    return (uintptr_t)curl_easy_init();
}

void trace_close(uint64_t handle) {
    curl_easy_cleanup((CURL *)(uintptr_t)handle);
    curl_global_cleanup();
}

int trace_post(uint64_t handle, const uint8_t *url, size_t n,
               const uint8_t *fields, size_t len, const uint8_t *body, size_t bytes) {
    CURL *curl = (CURL *)(uintptr_t)handle;
    struct curl_slist *headers = NULL;
    long status = 0;
    if (n < 2 || url[n-1] != 0 || memchr(url, 0, n-1) || !bytes) return 0;
    curl_easy_reset(curl);
    for (size_t at = 0; at < len;) {
        const uint8_t *end = memchr(fields + at, 0, len - at);
        if (!end) goto done;
        struct curl_slist *list = curl_slist_append(headers, (const char *)(fields + at));
        if (!list) goto done;
        headers = list;
        at = (size_t)(end - fields) + 1;
    }
#define SET(opt, value) if (curl_easy_setopt(curl, CURLOPT_##opt, value)) goto done
#if LIBCURL_VERSION_NUM >= 0x075500
    SET(PROTOCOLS_STR, "http,https");
#else
    SET(PROTOCOLS, (long)(CURLPROTO_HTTP | CURLPROTO_HTTPS));
#endif
    SET(DISALLOW_USERNAME_IN_URL, 1L);
    SET(URL, (const char *)url);
    SET(NOSIGNAL, 1L);
    SET(WRITEFUNCTION, discard);
    SET(HTTPHEADER, headers);
    SET(POSTFIELDSIZE_LARGE, (curl_off_t)bytes);
    SET(POSTFIELDS, (const char *)body);
    SET(TIMEOUT_MS, 5000L); /* Antseed's EXPORT_TIMEOUT_MS. */
    if (!curl_easy_perform(curl)) curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
done:
    curl_easy_reset(curl);
    curl_slist_free_all(headers);
    return (int)status;
}
