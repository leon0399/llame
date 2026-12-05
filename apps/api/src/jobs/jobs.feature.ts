import {
  contribute,
  defineFeature,
  LOCATOR_IDENTITY_POINT,
  LOCATOR_READER_POINT,
} from '../sdk';
import { JOB_LOCATOR_IDENTITY } from './job-locator';
import { readJob } from './reading/job-reader';

/** `job://`: a Chat's background jobs, read through `read`. */
export const jobsFeature = defineFeature({
  id: 'jobs',
  dependsOn: ['tools'],
  contributes: [
    contribute(LOCATOR_IDENTITY_POINT, JOB_LOCATOR_IDENTITY),
    contribute(LOCATOR_READER_POINT, {
      identity: JOB_LOCATOR_IDENTITY,
      read: (context, call) =>
        readJob(context, call.operation, call.input.path),
    }),
  ],
});
