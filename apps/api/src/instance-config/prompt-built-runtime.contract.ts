import path from 'node:path';

import { BUILT_IN_FEATURES } from '../features';
import { installFeatures } from '../features/registry';
import {
  createModelPromptLoader,
  renderSystemPromptTemplate,
} from './prompt-loader';

/**
 * Build contract executed by package.json after `nest build`. Importing this
 * compiled module makes `prompt-loader` resolve from `dist/instance-config`,
 * so success proves Nest copied the default prompt to the matching dist path
 * and that the built runtime can read, normalize, and render it.
 */
// Validating the packaged prompt reads the prompt section point, which throws
// until the features are installed, as at every process entry.
installFeatures(BUILT_IN_FEATURES);

const prompt = createModelPromptLoader({
  configPath: path.resolve(process.cwd(), 'stead.config.jsonc'),
});

const model = {
  id: 'built-runtime-contract',
  name: 'Built runtime contract',
};

const resolved = prompt.resolve(model);

const contractAnchor = {
  systemTime: '2000-01-01 00:00+00:00',
  systemTimezone: 'UTC',
};

// Rendered with no per-user context, exactly as the boot probe does — the
// packaged default must stand up for an owner who has personalized nothing.
if (
  resolved.systemPromptSource !== 'project_default' ||
  renderSystemPromptTemplate({
    template: resolved.systemPromptTemplate,
    model,
    anchor: contractAnchor,
  }).text.trim().length === 0
) {
  throw new Error(
    'Built runtime failed to load and render the packaged default system prompt',
  );
}

// Verify every packaged tool description resolves from the built output.
// loadPackagedToolDescription uses __dirname to find prompts/tools/*.md,
// so running this from dist/ proves Nest copied the nested assets. The list
// comes from the registry itself, so a tool added there is covered here
// without a second edit.
import {
  loadPackagedToolDescription,
  TOOL_PROMPT_IDS,
} from '../prompts/tool-descriptions';

for (const id of TOOL_PROMPT_IDS) {
  const description = loadPackagedToolDescription(id);

  if (description.trim().length === 0) {
    throw new Error(
      `Built runtime failed to load packaged tool description: ${id}`,
    );
  }
}

// Verify the chats producers' packaged bodies resolve from the built output.
// Every template constant there calls `loadPackagedTemplate` EAGERLY at module
// initialization, so importing the module IS the proof: it reads
// `chats/prompts/*.md` through `__dirname`, and running this from dist/ means a
// missing, empty, or malformed template throws before the import completes.
// Nothing is called here on purpose — a rendered assertion would add branches
// no test can reach, and this file is a build step, not a unit under test. The
// build is plain `tsc` output with no bundler, so a side-effect import stands.
import '../chats/context-item-producers';
import '../chats/project-item';

// Same proof for the compaction instructions: importing the module renders both
// packaged instructions at initialization from `compaction/prompts/*.md`.
import '../compaction/compaction';

// Same proof for `titles/prompts/*.md`: `titles/title` loads both at import.
import '../titles/title';

// Same proof for `knowledge/prompts/*.md`: `knowledge/knowledge-content-notice`
// loads the content notice at import.
import '../knowledge/knowledge-content-notice';

// Same proof for `skills/prompts/*.md`: `skills/skill-target` loads the path
// instruction at import.
import '../skills/skill-target';

// Same proof for `tools/prompts/*.md`, via the search-result notice.
import '../tools/search-conversations';

// Same proof for `tools/chat-read/prompts/*.md`: importing the entry loads the
// Chat resource row templates at import.
import '../tools/chat-read';

// The web search feature loads both model-hosted prompt templates at import.
// The web-search feature loads both packaged model-hosted prompts at import.
import '../tools/web-search.feature';

// Same proof for `web/prompts/*.md`: the web-read executor loads the web-read
// refusals at import.
import '../web/execute';

// Same proof for `runs/prompts/*.md`: the wait suspension module renders its
// not-started notice at import.
import '../runs/run-wait-suspension';

// Same proof for `decisions/prompts/*.md`: `decisions/decisions.service` renders
// the relevance criteria and untrusted-state instruction at import.
import '../decisions/decisions.service';

// Same proof for `ranking/prompts/*.md`: `ranking/rubrics` renders both rubrics
// at import.
import '../ranking/rubrics';

// Same proof for `git-state/prompts/*.md`: `git-state/git-state-render` loads the
// snapshot template at import.
import '../git-state/git-state-render';

// Importing the discovery renderer proves its packaged document is copied.
import '../projects/project-document';

// Verify the built runtime reads Stead's version from the manifest beside
// dist/ (design D6 of openspec/changes/opencode-go-provider). The call makes
// `product-identity` resolve `apps/api/package.json` from its own compiled
// location — `dist/instance-config` here — so a deployment layout that drops
// the manifest fails this build step rather than every model request. Like
// the asset proofs above, the call IS the assertion: it throws an
// InstanceConfigError naming the logical requirement, and the token's
// composition is pinned by the unit tests instead of re-derived here (this
// file is a build step, not a unit under test).
import { loadProductUserAgent } from './product-identity';

loadProductUserAgent();
