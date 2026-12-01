import { Module } from '@nestjs/common';

import { TenantDbService } from '../../db/tenant-db.service';
import { CoreInfraModule } from '../../core-infra.module';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { ExecutorGit } from '../../machines/executor-git.service';
import { MachineBindingsRepository } from '../../machines/machine-bindings.repository';
import { MachineConnector } from '../../machines/machine-connector.service';
import { OperatorRecoveryRepository } from './operator-recovery.repository';
import {
  OperatorRecoveryService,
  type RecoveryDependencies,
} from './recovery.service';

@Module({
  imports: [CoreInfraModule],
  providers: [
    MachineBindingsRepository,
    {
      provide: MachineConnector,
      inject: [InstanceConfigService, MachineBindingsRepository],
      useFactory: (
        instanceConfig: InstanceConfigService,
        bindings: MachineBindingsRepository,
      ) =>
        new MachineConnector({
          machines: instanceConfig.config.machines,
          hubVersion: instanceConfig.productUserAgent,
          bindIdentity: async (name, instanceId) =>
            (await bindings.findInstanceId(name)) === instanceId
              ? 'match'
              : 'mismatch',
        }),
    },
    ExecutorGit,
    OperatorRecoveryRepository,
    {
      provide: 'OPERATOR_RECOVERY_DEPENDENCIES',
      inject: [
        TenantDbService,
        OperatorRecoveryRepository,
        MachineBindingsRepository,
        MachineConnector,
        ExecutorGit,
      ],
      useFactory: (
        ...dependencies: [
          TenantDbService,
          OperatorRecoveryRepository,
          MachineBindingsRepository,
          MachineConnector,
          ExecutorGit,
        ]
      ): RecoveryDependencies => {
        const [tenantDb, owners, bindings, machines, executors] = dependencies;

        return { tenantDb, owners, bindings, machines, executors };
      },
    },
    OperatorRecoveryService,
  ],
  exports: [OperatorRecoveryService],
})
export class OperationsModule {}
