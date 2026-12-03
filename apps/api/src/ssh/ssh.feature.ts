import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { LOCATOR_IDENTITY_POINT } from '../locators/locator-identity';
import {
  LOCATOR_READER_POINT,
  unknownSchemeResult,
} from '../tools/locator-reader';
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
