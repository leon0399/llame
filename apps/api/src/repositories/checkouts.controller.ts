import { type Request } from 'express';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiBadGatewayResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { CurrentUser } from '../auth/auth-context';
import {
  requestAbortSignal,
  type ChatStreamResponse,
} from '../chats/chat-stream-response';
import { CheckoutInventoryService } from './checkouts/checkout-inventory.service';
import { CheckoutsService } from './checkouts/checkouts.service';
import { repositoryFailure } from './registration/failure';
import { WorktreeRemovalService } from './checkouts/worktree-removal.service';
import {
  CheckoutResponse,
  CreateCheckoutDto,
  ListCheckoutsQueryDto,
  toCheckoutResponse,
  UpdateCheckoutDto,
} from './dto/checkouts.dto';
import { RepositoryFailureResponse } from './dto/failure.dto';
import { CheckoutWorktreeTreeResponse } from './dto/checkouts-worktrees.dto';

@ApiTags('checkouts')
@ApiBearerAuth('bearer')
@ApiCookieAuth('cookie')
@Controller('api/v1/checkouts')
export class CheckoutsController {
  constructor(
    private readonly checkouts: CheckoutsService,
    private readonly worktrees: WorktreeRemovalService,
    @Inject(CheckoutInventoryService)
    private readonly inventory: Pick<CheckoutInventoryService, 'read'>,
  ) {}

  // Registration and live-inventory routes run Git, so both use executor and
  // host-access gates before they inspect a Machine path.
  @Post()
  @ApiOperation({
    operationId: 'registerCheckout',
    summary: 'Inspect a path and record it as a checkout',
  })
  @ApiCreatedResponse({ type: CheckoutResponse })
  @ApiBadRequestResponse({ description: 'Malformed body' })
  @ApiForbiddenResponse({ type: RepositoryFailureResponse })
  @ApiNotFoundResponse({ type: RepositoryFailureResponse })
  @ApiConflictResponse({ type: RepositoryFailureResponse })
  @ApiUnprocessableEntityResponse({ type: RepositoryFailureResponse })
  @ApiBadGatewayResponse({ type: RepositoryFailureResponse })
  @ApiServiceUnavailableResponse({ type: RepositoryFailureResponse })
  @ApiUnauthorizedResponse()
  async registerCheckout(
    @CurrentUser() userId: string,
    @Body() input: CreateCheckoutDto,
  ): Promise<CheckoutResponse> {
    return toCheckoutResponse(await this.checkouts.register(userId, input));
  }

  @Get()
  @ApiOperation({
    operationId: 'listCheckouts',
    summary: "List the owner's checkouts with their bound chats",
  })
  @ApiOkResponse({ type: CheckoutResponse, isArray: true })
  @ApiBadRequestResponse({ description: 'Malformed repositoryId' })
  @ApiUnauthorizedResponse()
  async listCheckouts(
    @CurrentUser() userId: string,
    @Query() query: ListCheckoutsQueryDto,
  ): Promise<Array<CheckoutResponse>> {
    const rows = await this.checkouts.listCheckouts(userId, query.repositoryId);

    return rows.map(toCheckoutResponse);
  }

  @Get(':id/worktrees')
  @ApiOperation({
    operationId: 'listCheckoutWorktrees',
    summary: "Read one owner's main checkout worktree inventory",
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: CheckoutWorktreeTreeResponse })
  @ApiBadRequestResponse({ description: 'Malformed checkout id' })
  @ApiForbiddenResponse({ type: RepositoryFailureResponse })
  @ApiNotFoundResponse({ type: RepositoryFailureResponse })
  @ApiUnprocessableEntityResponse({ type: RepositoryFailureResponse })
  @ApiBadGatewayResponse({ type: RepositoryFailureResponse })
  @ApiServiceUnavailableResponse({ type: RepositoryFailureResponse })
  @ApiUnauthorizedResponse()
  async listCheckoutWorktrees(
    @CurrentUser() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) response: ChatStreamResponse,
  ): Promise<CheckoutWorktreeTreeResponse | undefined> {
    const abort = requestAbortSignal(response);

    try {
      if (abort.signal.aborted) return undefined;

      const tree = await this.inventory.read(userId, id, {
        signal: abort.signal,
      });

      return abort.signal.aborted ? undefined : tree;
    } catch (error) {
      if (abort.signal.aborted) return undefined;

      throw error;
    } finally {
      abort.cleanup();
    }
  }

  @Patch(':id')
  @ApiOperation({
    operationId: 'updateCheckout',
    summary: 'Set the worktree base of a main checkout',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: CheckoutResponse })
  @ApiBadRequestResponse({ description: 'Malformed checkout id or body' })
  @ApiNotFoundResponse({ type: RepositoryFailureResponse })
  @ApiUnprocessableEntityResponse({ type: RepositoryFailureResponse })
  @ApiUnauthorizedResponse()
  async updateCheckout(
    @CurrentUser() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: UpdateCheckoutDto,
  ): Promise<CheckoutResponse> {
    return toCheckoutResponse(
      await this.checkouts.setWorktreeBase(userId, id, input.worktreeBase),
    );
  }

  // Owner-initiated worktree removal: guarded on the executor (dirty,
  // unpushed, or unknown upstream refused), and the directory leaves only
  // after git removes it. The branch stays, so no commit is lost.
  @Delete(':id/worktree')
  @ApiOperation({
    operationId: 'removeCheckoutWorktree',
    summary: 'Remove a clean worktree directory, then its row',
  })
  @HttpCode(204)
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiNoContentResponse()
  @ApiBadRequestResponse({ description: 'Malformed checkout id' })
  @ApiNotFoundResponse({ type: RepositoryFailureResponse })
  @ApiForbiddenResponse({ type: RepositoryFailureResponse })
  @ApiConflictResponse({ type: RepositoryFailureResponse })
  @ApiUnprocessableEntityResponse({ type: RepositoryFailureResponse })
  @ApiBadGatewayResponse({ type: RepositoryFailureResponse })
  @ApiServiceUnavailableResponse({ type: RepositoryFailureResponse })
  @ApiUnauthorizedResponse()
  @ApiQuery({
    name: 'force',
    required: false,
    type: Boolean,
    description:
      'Discard uncommitted changes and bypass unpushed-commit checks.',
  })
  async removeCheckoutWorktree(
    @CurrentUser() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request?: Request,
  ): Promise<void> {
    await this.worktrees.remove(
      userId,
      id,
      readWorktreeRemovalForce(request?.query.force),
    );
  }

  // Row-only deletion: a chat keeps its stored Workspace path, and the next
  // Run attempt re-checks that binding as before. No directory is touched. A
  // `main` row that still has worktrees is refused: the cascade would drop the
  // rows while the directories stay on the executor.
  @Delete(':id')
  @ApiOperation({
    operationId: 'deleteCheckout',
    summary: 'Delete a checkout record and its cascaded rows',
  })
  @HttpCode(204)
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiNoContentResponse()
  @ApiBadRequestResponse({ description: 'Malformed checkout id' })
  @ApiNotFoundResponse({ type: RepositoryFailureResponse })
  @ApiConflictResponse({ type: RepositoryFailureResponse })
  @ApiUnauthorizedResponse()
  async deleteCheckout(
    @CurrentUser() userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    await this.checkouts.deleteCheckout(userId, id);
  }
}

type ForceQueryValue = Request['query'][string];

export function readWorktreeRemovalForce(value: ForceQueryValue): boolean {
  if (value === undefined || value === 'false') return false;

  if (value === 'true') return true;

  throw repositoryFailure(
    'invalid_force',
    'force must be exactly true or false.',
  );
}
