import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { LOCATOR_IDENTITY_POINT } from '../locators/locator-identity';
import { LOCATOR_READER_POINT } from '../tools/locator-reader';
import { JOB_LOCATOR_IDENTITY } from './job-locator';
import { readJob } from './job-reader';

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
