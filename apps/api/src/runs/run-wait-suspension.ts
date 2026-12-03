import { type ToolResult } from '@workspace/runtime-safety';
import { loadPackagedTemplate } from '../prompts/template-engine';

export type WaitRequest = {
  readonly toolCallId: string;
  readonly toolInput: {
    readonly jobs: Array<string>;
    readonly timeout?: number;
  };
  readonly jobIds: Array<string>;
  readonly deadline: string;
};

/** Private control-flow identity; never persist, render, or dispatch this value. */
export const WAIT_SUSPENSION: ToolResult = Object.freeze({
  status: 'success',
});

const renderWaitNotStarted = loadPackagedTemplate<Record<string, never>>(
  __dirname,
  'wait-not-started',
);

/**
 * What the model reads when a send failed after a started call and its `wait`
 * never opened (continue-after-broken-send D2): the Run does not suspend, and
 * a second `wait` is the model's own call to make. Packaged as
 * `prompts/wait-not-started.md`; the literal pin in `wait.test.ts` guards it.
 */
export const WAIT_NOT_STARTED = renderWaitNotStarted({});
