import { z } from 'zod';

import {
  LOCATOR_IDENTITY_POINT,
  LOCATOR_READER_POINT,
  PROMPT_SECTION_POINT,
  TOOL_POINT,
  type LocatorIdentity,
  type LocatorReader,
  type PromptSection,
  type Tool,
  contribute,
  defineFeature,
} from '../sdk';

// A feature written the way an out-of-tree author would write one: it imports
// the extension surface from `../sdk` and nothing else of this repository. The
// scheme and the names carry a `zzsdk` prefix that no built-in uses.

const zzsdkIdentity: LocatorIdentity = {
  schemes: ['zzsdk'],
  parse: (value) =>
    value.toLowerCase().startsWith('zzsdk://')
      ? { resource: value, literal: value, withoutSelector: value }
      : undefined,
};

const zzsdkReader: LocatorReader = {
  identity: zzsdkIdentity,
  read: (_context, _call, rest) =>
    Promise.resolve({ status: 'success', echoed: rest }),
};

const zzsdkEchoInput = z.object({ text: z.string() });

const zzsdkEchoTool: Tool = {
  id: 'zzsdk_echo',
  description: 'Echoes its text argument. A fixture, never offered to a model.',
  classification: 'read_only',
  inputSchema: zzsdkEchoInput,
  execute: (_context, args) => ({
    status: 'success',
    echoed: zzsdkEchoInput.parse(args).text,
  }),
};

const zzsdkPromptSection: PromptSection = {
  key: 'zzsdk',
  itemFields: { notes: new Set(['text']) },
  data: () => ({ notes: [{ text: 'fixture' }] }),
};

export const zzsdkFeature = defineFeature({
  id: 'zzsdk-fixture',
  contributes: [
    contribute(TOOL_POINT, zzsdkEchoTool),
    contribute(LOCATOR_IDENTITY_POINT, zzsdkIdentity),
    contribute(LOCATOR_READER_POINT, zzsdkReader),
    contribute(PROMPT_SECTION_POINT, zzsdkPromptSection),
  ],
});
