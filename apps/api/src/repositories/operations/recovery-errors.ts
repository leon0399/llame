export class OperatorRecoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperatorRecoveryError';
  }
}
