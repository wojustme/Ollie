#include "bindings/bindings.h"
#include "OllieQrScanner.h"

extern "C" {
	void ollie_register_ios_qr_scanner(void *fn);
}

int main(int argc, char * argv[]) {
	(void)argc;
	(void)argv;
	ollie_register_ios_qr_scanner((void *)&ollie_ios_present_qr_scanner);
	ffi::start_app();
	return 0;
}
