/** Clean shutdown, or a normal exit. */
export const EXIT_OK = 0;
/** A runtime failure: startup error, an uncaught error, a shutdown that failed or timed out. */
export const EXIT_FAILURE = 1;
/** Invalid configuration (sysexits.h EX_CONFIG). Fixing the environment fixes it; retrying does not. */
export const EXIT_CONFIG = 78;
/**
 * A dependency the process needs is not available at startup, for example the database cannot be reached or the job
 * schema is not installed yet (sysexits.h EX_UNAVAILABLE). Nothing is wrong with the configuration and it is not a bug in
 * the process, so a supervisor may restart it: the dependency can come back. Different from 78 (do not restart) and from
 * 1 (a crash, which can be a bug).
 */
export const EXIT_UNAVAILABLE = 69;
