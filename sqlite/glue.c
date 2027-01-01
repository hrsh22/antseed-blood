/* The part of the binding that is easier in C: text goes in and out as a pointer and a length, so Blood
 * never holds a pointer that SQLite owns. */
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "sqlite3.h"

/* `path` must end in a zero byte. */
int antseed_sqlite_open(const uint8_t *path, size_t path_len, int create, sqlite3 **db) {
    if (path_len == 0 || path[path_len - 1] != 0) return SQLITE_MISUSE;
    return sqlite3_open_v2((const char *)path, db, SQLITE_OPEN_READWRITE | (create ? SQLITE_OPEN_CREATE : 0), NULL);
}

int antseed_sqlite_prepare(sqlite3 *db, const uint8_t *sql, size_t sql_len, sqlite3_stmt **stmt) {
    const char *tail = NULL;
    if (sql_len > 1000000) return SQLITE_TOOBIG;
    int rc = sqlite3_prepare_v3(db, (const char *)sql, (int)sql_len, SQLITE_PREPARE_PERSISTENT, stmt, &tail);
    /* One statement at a time: a second one would be skipped without a word. */
    if (rc == SQLITE_OK && tail != (const char *)sql + sql_len) {
        sqlite3_finalize(*stmt);
        *stmt = NULL;
        return SQLITE_MISUSE;
    }
    return rc;
}

int antseed_sqlite_bind_text(sqlite3_stmt *stmt, int index, const uint8_t *text, size_t len) {
    /* A NULL pointer would bind NULL instead of an empty string. */
    return sqlite3_bind_text64(stmt, index, len == 0 ? "" : (const char *)text, len, SQLITE_TRANSIENT, SQLITE_UTF8);
}

/* Bytes in a text column. Call before antseed_sqlite_column_copy. */
int64_t antseed_sqlite_column_len(sqlite3_stmt *stmt, int column) {
    if (sqlite3_column_text(stmt, column) == NULL) return 0;
    return sqlite3_column_bytes(stmt, column);
}

/* Copies a text column into `out`, which must be exactly as long as the column. */
int antseed_sqlite_column_copy(sqlite3_stmt *stmt, int column, uint8_t *out, size_t out_len) {
    const unsigned char *text = sqlite3_column_text(stmt, column);
    if (text == NULL || (size_t)sqlite3_column_bytes(stmt, column) != out_len) return SQLITE_MISUSE;
    memcpy(out, text, out_len);
    return SQLITE_OK;
}

/* Copies the last error message, cut to fit, and returns its length. */
int64_t antseed_sqlite_message(sqlite3 *db, uint8_t *out, size_t out_len) {
    const char *text = sqlite3_errmsg(db);
    size_t len = text == NULL ? 0 : strlen(text);
    if (len > out_len) len = out_len;
    if (len > 0) memcpy(out, text, len);
    return (int64_t)len;
}
