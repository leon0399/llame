import { type TenantRunner } from '../db/tenant-db.service';
import { BUILT_IN_DEFAULTS } from '../instance-config/stead-config-defaults';
import { BashJobRegistry } from '../jobs/bash-job-registry';
import { BashJobRegistryRunStageService } from '../jobs/bash-job-registry-run-stage.service';
import { type MachineConnector } from '../machines/machine-connector.service';
import { type JobNoticeRunService } from '../runs/job-notice-run.service';
import { type RunWaitService } from '../runs/run-wait.service';
import { type ToolContext } from '../tools/types';

const noticeRuns: Pick<JobNoticeRunService, 'startOnSettlement'> = {
  startOnSettlement: async () => {},
};

/**
 * The worker job runtime a host `bash` call needs: a registry over the test's
 * tenant runner and the Run settings a job records. A test that runs a
 * foreground host command spreads this into its tool context.
 */
export function hostBashJobs(
  tenantDb: TenantRunner,
  connector: MachineConnector,
  runWait: Pick<RunWaitService, 'wakeForChatInTransaction'>,
): Pick<ToolContext, 'bashJobs' | 'jobSettings'> {
  return {
    bashJobs: new BashJobRegistry(
      tenantDb,
      connector,
      { config: BUILT_IN_DEFAULTS },
      new BashJobRegistryRunStageService(
        tenantDb,
        { config: BUILT_IN_DEFAULTS },
        noticeRuns,
        runWait,
      ),
    ),
    jobSettings: { selector: 'test-model', permissionMode: 'default' },
  };
}
