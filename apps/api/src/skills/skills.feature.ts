import {
  contribute,
  defineFeature,
  LOCATOR_IDENTITY_POINT,
  LOCATOR_READER_POINT,
} from '../sdk';
import { SKILL_LOCATOR_IDENTITY } from './skill-locator';
import { executeSkill } from './reading/skill-reader';

/** `skill://`: the skill catalog and package files, read through `read`. */
export const skillsFeature = defineFeature({
  id: 'skills',
  dependsOn: ['tools'],
  contributes: [
    contribute(LOCATOR_IDENTITY_POINT, SKILL_LOCATOR_IDENTITY),
    contribute(LOCATOR_READER_POINT, {
      identity: SKILL_LOCATOR_IDENTITY,
      read: executeSkill,
    }),
  ],
});
