import { unknownSchemeResult } from '../sdk';
import {
  contribute,
  defineFeature,
  LOCATOR_IDENTITY_POINT,
  LOCATOR_READER_POINT,
} from '../sdk';

import { executeSshNative } from '../tools/ssh';
import { SSH_LOCATOR_IDENTITY } from './ssh-locator';

/** `ssh://`: an SSH host reached directly, read through `read`. Its file
 * code stays in tools, where `bash` shares the connection code. */
export const sshFeature = defineFeature({
  id: 'ssh',
  dependsOn: ['tools'],
  contributes: [
    contribute(LOCATOR_IDENTITY_POINT, SSH_LOCATOR_IDENTITY),
    contribute(LOCATOR_READER_POINT, {
      identity: SSH_LOCATOR_IDENTITY,
      read: (context, call) =>
        context.sshClient === undefined
          ? Promise.resolve(unknownSchemeResult())
          : executeSshNative(context, call.operation, call.input.path),
    }),
  ],
});
