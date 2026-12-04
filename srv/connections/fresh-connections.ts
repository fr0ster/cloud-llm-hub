/**
 * A connection of its own from the same settings, per connection the hub's
 * factory made: a script run opens its connection from the starting session's
 * settings and must authenticate as the same SAP user (`freshConnection`).
 * Standalone, so importing it loads no connection class.
 */
const freshFactories = new WeakMap<object, () => object>();

export function registerFreshConnection<T extends object>(
  connection: T,
  open: () => T,
): void {
  freshFactories.set(connection, open);
}

/** The factory that opens a new connection from `connection`'s settings. */
export function freshConnectionOf<T extends object>(
  connection: T,
): (() => T) | undefined {
  const open = freshFactories.get(connection);
  return open && (() => open() as T);
}
