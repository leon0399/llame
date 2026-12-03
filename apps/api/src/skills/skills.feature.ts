import { contribute } from '../features/extension-point';
import { defineFeature } from '../features/feature';
import { LOCATOR_IDENTITY_POINT } from '../locators/locator-identity';
import { LOCATOR_READER_POINT } from '../tools/locator-reader';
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
