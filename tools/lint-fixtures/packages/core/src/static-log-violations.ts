// Deliberate violations: a log message that is not a fixed string, in every shape. Linted as "packages/core/src/static-log-violations.ts".

// expect: no-restricted-syntax server:static-log-messages trace
log.trace(`sent ${id}`);
// expect: no-restricted-syntax server:static-log-messages debug
log.debug(`sent ${id}`);
// expect: no-restricted-syntax server:static-log-messages info
log.info(`sent ${id}`);
// expect: no-restricted-syntax server:static-log-messages warn
log.warn(`sent ${id}`);
// expect: no-restricted-syntax server:static-log-messages error
log.error(`sent ${id}`);
// expect: no-restricted-syntax server:static-log-messages fatal
log.fatal(`sent ${id}`);
// expect: no-restricted-syntax server:static-log-messages template
log.info(`sent ${id}`);
// expect: no-restricted-syntax server:static-log-messages template-second
log.info({ userId }, `sent to ${id}`);
// expect: no-restricted-syntax server:static-log-messages concat
log.info("sent to " + id);
// expect: no-restricted-syntax server:static-log-messages concat-second
log.info({ userId }, "sent to " + id);
// expect: no-restricted-syntax server:static-log-messages nested-concat
log.info({ userId }, "sent " + id + " to " + other);
// expect: no-restricted-syntax server:static-log-messages template-concat
log.info("a" + `b ${c}`);
// expect: no-restricted-syntax server:static-log-messages member-chain
app.log.info({ userId }, "sent to " + id);
// expect: no-restricted-syntax server:static-log-messages request-log
request.log.error({ err }, `failed ${id}`);
// expect: no-restricted-syntax server:static-log-messages optional-chain
log?.info(`sent ${id}`);
// expect: no-restricted-syntax server:static-log-messages computed
log["warn"](`sent ${id}`);
// expect: no-restricted-syntax server:static-log-messages child
log.child({ a }).info("x" + id);
