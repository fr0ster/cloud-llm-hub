import { logger } from './logger';

/** One binding per stable SAP identity within a hub long session. */
export class SessionStateBindings<T extends { close(): Promise<void> }> {
  private readonly bindings = new Map<string, T>();

  get(bindingKey: string, create: () => T): T {
    let binding = this.bindings.get(bindingKey);
    if (!binding) {
      binding = create();
      this.bindings.set(bindingKey, binding);
    }
    return binding;
  }

  async closeAll(): Promise<void> {
    const bindings = [...this.bindings.values()];
    this.bindings.clear();
    for (const binding of bindings) {
      try {
        await binding.close();
      } catch (error) {
        logger.warn('Closing session state binding failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
