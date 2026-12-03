import { describe, expect, it } from 'vitest';

import { BUILT_IN_DEFAULTS } from '../../instance-config/stead-config-defaults';
import type {
  SteadConfig,
  ProviderConfig,
} from '../../instance-config/stead-config';
import { rankProtectionProviders } from './decision-protection';

describe('rank protection providers', () => {
  it('selects only providers used by decision or rerank models, in config order', () => {
    const providers: Array<ProviderConfig> = [
      {
        id: 'unused',
        type: 'openai-responses',
        key: null,
        credential: null,
        baseUrl: null,
        headers: {},
      },
      {
        id: 'rerank-provider',
        type: 'openai-responses',
        key: null,
        credential: null,
        baseUrl: null,
        headers: {},
      },
      {
        id: 'decision-provider',
        type: 'openai-responses',
        key: null,
        credential: null,
        baseUrl: null,
        headers: {},
      },
    ];

    const config: SteadConfig = {
      ...BUILT_IN_DEFAULTS,
      providers,
      decisionModels: [
        {
          id: 'decision-model',
          provider: 'decision-provider',
          providerModelId: 'decision-model-id',
          limits: {
            perQuestionContextTokens: 10,
            perRequestContextTokens: 20,
            maxQuestionsPerRequest: null,
            maxConcurrentRequests: 1,
          },
        },
      ],
      rerankModels: [
        {
          id: 'rerank-model',
          provider: 'rerank-provider',
          providerModelId: 'rerank-model-id',
        },
      ],
    };

    expect(rankProtectionProviders(config)).toEqual([
      providers[1],
      providers[2],
    ]);
  });
});
