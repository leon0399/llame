export class ExecutionPathConflictError extends Error {
  constructor() {
    super('The execution path conflicts with protected work.');
    this.name = 'ExecutionPathConflictError';
  }
}

export class ExecutionPathLockBusyError extends Error {
  constructor() {
    super('The Machine is busy with another execution-path transition.');
    this.name = 'ExecutionPathLockBusyError';
  }
}
