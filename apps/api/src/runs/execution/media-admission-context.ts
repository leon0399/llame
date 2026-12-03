import { type MediaAdmissionContext } from '../../media/epoch-admission';
import { type ModelClient } from '../../models/model-client';
import type { InstanceConfigWithIdentity } from '../run-execution.service';

export function mediaAdmissionContext(
  client: ModelClient,
  instanceConfig: InstanceConfigWithIdentity,
): MediaAdmissionContext {
  return {
    input: client.input ?? ['text'],
    contextWindowTokens: client.contextWindowTokens,
    reservedOutputTokens: instanceConfig.config.runs.maxOutputTokens,
  };
}
