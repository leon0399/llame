import { HttpException } from '@nestjs/common';

import { parseWorktreeRemovalForce } from './worktree-removal-query';

describe('parseWorktreeRemovalForce', () => {
  it('defaults to ordinary removal when absent', () => {
    expect(parseWorktreeRemovalForce(undefined)).toBe(false);
  });

  it('accepts the literal false value', () => {
    expect(parseWorktreeRemovalForce('false')).toBe(false);
  });

  it('selects force only for the literal true value', () => {
    expect(parseWorktreeRemovalForce('true')).toBe(true);
  });

  it.each(
    [
      '',
      '1',
      '0',
      'TRUE',
      'False',
      ' true',
      'false ',
      'true,false',
      true,
      false,
      null,
      1,
      ['true'],
      ['true', 'true'],
      ['false', 'true'],
      { value: 'true' },
    ].map((value) => ({ value })),
  )('refuses malformed or repeated input $value with 422', ({ value }) => {
    let failure: unknown;

    try {
      parseWorktreeRemovalForce(value);
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(HttpException);

    if (!(failure instanceof HttpException)) {
      throw new Error('Expected the documented HTTP failure');
    }

    expect(failure.getStatus()).toBe(422);
    expect(failure.getResponse()).toStrictEqual({
      statusCode: 422,
      error: 'Unprocessable Entity',
      message: 'force must be a single true or false query parameter.',
      code: 'invalid_force',
    });
  });
});
