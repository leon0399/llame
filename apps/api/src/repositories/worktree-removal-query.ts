import { z } from 'zod';

import { repositoryFailure } from './failure';

const forceQuerySchema = z.enum(['true', 'false']).optional();

export function parseWorktreeRemovalForce(value: unknown): boolean {
  const parsed = forceQuerySchema.safeParse(value);

  if (!parsed.success) {
    throw repositoryFailure(
      'invalid_force',
      'force must be a single true or false query parameter.',
    );
  }

  return parsed.data === 'true';
}
