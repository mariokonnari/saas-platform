// Control: names that look like the five but are not on the same pair. A bare `sessions.create` (the object is not a member
// expression), other functions of the same objects, and the same function names on other objects. No expectations.
sessions.create({ userId });
scope.sessions.revoke({ sessionId });
scope.sessions.findById({ sessionId });
scope.credentials.get({ userId });
scope.users.findByEmail({ email });
scope.session.create({ userId });
cache.set(key, value);
map.credentials2.set(key, value);
tokens.consume(x);
