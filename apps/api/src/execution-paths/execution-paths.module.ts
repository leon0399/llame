import { Module } from '@nestjs/common';

import { MachinesModule } from '../machines/machines.module';
import { ExecutionPathAdmissionService } from './execution-path-admission.service';

@Module({
  imports: [MachinesModule],
  providers: [ExecutionPathAdmissionService],
  exports: [ExecutionPathAdmissionService],
})
export class ExecutionPathsModule {}
