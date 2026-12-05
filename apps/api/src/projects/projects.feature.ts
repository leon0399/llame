import {
  contribute,
  defineFeature,
  LOCATOR_IDENTITY_POINT,
  LOCATOR_READER_POINT,
} from '../sdk';
import { PROJECT_LOCATOR_IDENTITY } from './reading/project-locator';
import { readProjectResource } from './reading/project-reader';

/** `projects://`: the owner's Projects, read through `read`. The reader
 * re-parses the submitted locator, which policy admitted in its canonical
 * form; it needs the whole text, selector included. */
export const projectsFeature = defineFeature({
  id: 'projects',
  dependsOn: ['tools'],
  contributes: [
    contribute(LOCATOR_IDENTITY_POINT, PROJECT_LOCATOR_IDENTITY),
    contribute(LOCATOR_READER_POINT, {
      identity: PROJECT_LOCATOR_IDENTITY,
      read: (context, call) =>
        readProjectResource(context, call.operation, call.input.path),
    }),
  ],
});
