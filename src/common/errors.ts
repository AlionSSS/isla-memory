export class EngineClosedError extends Error {
  constructor() {
    super('Robot engine is closed; obtain a new handle from the registry');
    this.name = 'EngineClosedError';
  }
}
