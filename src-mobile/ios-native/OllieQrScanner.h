#pragma once

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Status codes delivered to OllieQrScanCallback:
//   0 = scanned valid ollie://pair URI (payload is UTF-8 URI string)
//   1 = cancelled by user (payload is NULL)
//   2 = camera permission denied or restricted (payload is UTF-8 message)
//   3 = camera hardware unavailable or capture error (payload is UTF-8 message)
typedef void (*OllieQrScanCallback)(void *ctx, int32_t status, const char *payload);

__attribute__((visibility("default"), used))
void ollie_ios_present_qr_scanner(void *ctx, OllieQrScanCallback callback);

#ifdef __cplusplus
}
#endif
