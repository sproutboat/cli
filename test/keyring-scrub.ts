// Many tests stay off the real OS keychain with SPROUTBOAT_INSECURE_STORAGE=1. SPROUTBOAT_AUTH_USE_KEYRING outranks it, so a value
// left in the developer's shell would send those tests to the keychain (or fail them): drop it once, for this process and its children.
delete process.env.SPROUTBOAT_AUTH_USE_KEYRING;
