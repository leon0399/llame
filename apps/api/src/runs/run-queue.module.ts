import { Module } from '@nestjs/common';
import { ExecutionPathsModule } from '../execution-paths/execution-paths.module';
import { QueueModule } from '../queue/queue.module';
import { RunDispatchService } from './run-dispatch.service';
import { RunWaitService } from './run-wait.service';

@Module({
  imports: [QueueModule, ExecutionPathsModule],
  providers: [RunDispatchService, RunWaitService],
  exports: [RunDispatchService, RunWaitService],
})
export class RunQueueModule {}
