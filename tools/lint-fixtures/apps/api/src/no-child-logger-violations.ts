// Deliberate violations: a child logger in apps/api, in every spelling the rule reads. Linted as "apps/api/src/no-child-logger-violations.ts".

// expect: no-restricted-syntax server:no-child-logger request-log
request.log.child({ route: "x" });
// expect: no-restricted-syntax server:no-child-logger app-log
app.log.child({ part: "y" });
// expect: no-restricted-syntax server:no-child-logger fastify-log
fastify.log.child({ part: "y" });
// expect: no-restricted-syntax server:no-child-logger reply-log
reply.log.child({ part: "y" });
// expect: no-restricted-syntax server:no-child-logger this-log
this.log.child({ part: "y" });
// expect: no-restricted-syntax server:no-child-logger optional-chain
request.log?.child({ part: "y" });
// expect: no-restricted-syntax server:no-child-logger computed-child
request.log["child"]({ part: "y" });
// expect: no-restricted-syntax server:no-child-logger computed-log
request["log"].child({ part: "y" });
// expect: no-restricted-syntax server:no-child-logger computed-both
app["log"]["child"]({ part: "y" });
// expect: no-restricted-syntax server:no-child-logger reference
const make = app.log.child;
// expect: no-restricted-syntax server:no-child-logger chained
request.log.child({ a }).info({ b }, "x");
// expect: no-restricted-syntax server:no-child-logger factory-option
const options = { childLoggerFactory: factory };
// expect: no-restricted-syntax server:no-child-logger set-factory
app.setChildLoggerFactory(factory);
