import { PluginLog } from '../core/log';

export class PluginInitialization {
  private _pending?: Promise<void>;

  run(
    isInitialized: () => boolean,
    alreadyInitialized: () => string,
    initialize: () => Promise<void>,
  ): Promise<void> {
    if (this._pending) return this._pending;
    if (isInitialized()) {
      PluginLog.err(alreadyInitialized());
      return Promise.resolve();
    }
    return (this._pending = Promise.resolve().then(async () => {
      try {
        PluginLog.log('Initializing plugin system...');
        await initialize();
        PluginLog.log('Plugin system initialized successfully');
      } catch (error) {
        PluginLog.err('Failed to initialize plugin system:', error);
        throw error;
      } finally {
        this._pending = undefined;
      }
    }));
  }
}
