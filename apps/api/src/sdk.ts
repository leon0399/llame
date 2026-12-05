// The SDK entry: the one file feature code imports the extension surface
// through (docs/adr/2026-12-03-tools-register-through-an-internal-sdk.md).
// This file is the declared public entry, so it re-exports; that is the one
// sanctioned exception to "no barrels". It holds export declarations only.
//
// It exports what a feature needs to author a contribution and nothing of the
// host lifecycle: no install, freeze or discard, no point definition, no
// admission internals, no host-capability mark. `sdk.test.ts` snapshots the
// export names, so a change to this surface is a reviewed diff. Nothing is
// published and no shape here is frozen. The `sdk-sources-reach-no-infrastructure`
// and `features-import-through-sdk` rules in `.dependency-cruiser.cjs` keep the
// surface off `db/`, Nest and Drizzle, and keep features importing through here.
export { contribute } from './features/extension-point';

export { type Feature, defineFeature } from './features/feature';

export { LOCATOR_IDENTITY_POINT } from './locators/locator-identity';

export type {
  LocatorIdentity,
  ParsedLocator,
} from './locators/locator-spelling';

export { PROMPT_SECTION_POINT } from './prompts/prompt-section';

export type {
  PromptSection,
  PromptSectionContext,
} from './prompts/prompt-section';

export {
  LOCATOR_READER_POINT,
  type LocatorReader,
  type NativeCall,
  unknownSchemeResult,
} from './tools/locator-reader';

export { TOOL_POINT } from './tools/registry';

export type { Tool, ToolContext, ToolResult } from './tools/types';

export {
  WEB_ADAPTER_POINT,
  type WebAdapter,
  type WebAdapterDefinition,
  type WebAdapterIo,
  type WebAdapterOutcome,
} from './web/web-adapter-settings';
