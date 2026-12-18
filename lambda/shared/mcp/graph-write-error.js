export class GraphWriteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GraphWriteError';
  }
}
