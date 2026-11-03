/** Clean shutdown, or a normal exit. */
export const EXIT_OK = 0;
/** A runtime failure: startup error, an uncaught error, a shutdown that failed or timed out. */
export const EXIT_FAILURE = 1;
/** Invalid configuration (sysexits.h EX_CONFIG). Fixing the environment fixes it; retrying does not. */
export const EXIT_CONFIG = 78;
