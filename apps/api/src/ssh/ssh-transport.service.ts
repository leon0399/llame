import {
  Inject,
  Injectable,
  Optional,
  type OnModuleDestroy,
} from '@nestjs/common';

import type { SshConfig } from '../instance-config/ssh-settings';
import { InstanceConfigService } from '../instance-config/instance-config.service';
import {
  createSshClient,
  SSH_CLIENT_FACTORY,
  type SshClient,
  type SshClientFactory,
} from './ssh-client';

/** The one operator section the transport is built from. */
type SshConfigSource = { readonly config: { readonly ssh?: SshConfig } };

/**
 * The process-wide `ssh://` transport: one generated SSH configuration per
 * worker process, written only when a call actually resolves or runs
 * (ssh-locator D1). Without the `ssh` section there is no client, so `ssh://`
 * stays an unknown scheme.
 */
@Injectable()
export class SshTransport implements OnModuleDestroy {
  readonly client: SshClient | undefined;

  constructor(
    @Inject(InstanceConfigService) instanceConfig: SshConfigSource,
    // The one seam over the transport: unprovided, the worker builds the real
    // client from the operator's section.
    @Optional()
    @Inject(SSH_CLIENT_FACTORY)
    sshClientFactory: SshClientFactory = createSshClient,
  ) {
    const ssh = instanceConfig.config.ssh;

    this.client = ssh === undefined ? undefined : sshClientFactory({ ssh });
  }

  /**
   * Remove the generated `ssh://` configuration directory this process wrote.
   * The file holds the pinned host-key path and the Stead identity, so it must
   * not outlive the worker that created it (ssh-locator D1).
   */
  onModuleDestroy(): void {
    this.client?.dispose();
  }
}
