import {
  BadRequestException, Body, Controller, Get, Header, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Query, Req, Res,
  UnauthorizedException, UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { StaffTokenGuard } from '../guards/staff-token.guard';
import type { StaffAuthenticatedRequest } from '../guards/staff-token.guard';
import {
  RedirectBatchDto, RedirectChunkDto, RedirectImportDto, RedirectLookupQueryDto, RedirectSessionCreateDto,
  RedirectSessionImportDto,
} from './redirect.dto';
import { RedirectService } from './redirect.service';

@Controller('admin/redirects')
@UseGuards(StaffTokenGuard)
export class RedirectAdminController {
  constructor(private readonly redirects: RedirectService) {}

  /** Dry run: classifies every row (new/unchanged/duplicate/skipped/invalid/conflict); saves nothing. */
  @Post('preview')
  @HttpCode(200)
  preview(@Body() input: RedirectBatchDto) {
    return this.redirects.preview(this.redirects.rowsFrom(input));
  }

  /** Saves approved 301 rows. Safe to repeat: identical mappings report "unchanged". */
  @Post('import')
  @HttpCode(200)
  import(@Body() input: RedirectImportDto, @Req() request: StaffAuthenticatedRequest) {
    if (!request.staffAuth?.principalId) throw new UnauthorizedException();
    return this.redirects.import(
      request.staffAuth.principalId, this.redirects.rowsFrom(input), input.skip_invalid === true,
    );
  }

  /**
   * Large tables (e.g. the 8,267-row migration table) exceed proxy body limits in one request:
   * open a session, PUT chunks (≤5000 rows, re-sending a chunk replaces it), read one
   * consolidated report across all chunks, then import the session.
   */
  @Post('sessions')
  @HttpCode(201)
  createSession(@Body() input: RedirectSessionCreateDto, @Req() request: StaffAuthenticatedRequest) {
    return this.redirects.createSession(this.actor(request), input.label);
  }

  @Put('sessions/:sessionId/chunks/:chunkIndex')
  putChunk(
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Param('chunkIndex', ParseIntPipe) chunkIndex: number,
    @Body() input: RedirectChunkDto,
  ) {
    if (chunkIndex < 0 || chunkIndex > 999) {
      throw new BadRequestException({ code: 'REDIRECT_CHUNK_INDEX_INVALID', message_key: 'errors.validation' });
    }
    return this.redirects.putChunk(sessionId, chunkIndex, this.redirects.rowsFrom(input, 5000));
  }

  @Get('sessions/:sessionId/report')
  sessionReport(@Param('sessionId', ParseUUIDPipe) sessionId: string) {
    return this.redirects.sessionReport(sessionId);
  }

  @Post('sessions/:sessionId/import')
  @HttpCode(200)
  sessionImport(
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Body() input: RedirectSessionImportDto,
    @Req() request: StaffAuthenticatedRequest,
  ) {
    return this.redirects.sessionImport(this.actor(request), sessionId, input.skip_invalid === true);
  }

  private actor(request: StaffAuthenticatedRequest): string {
    if (!request.staffAuth?.principalId) throw new UnauthorizedException();
    return request.staffAuth.principalId;
  }

  /** Stored mapping for an old URL plus where it resolves today. */
  @Get()
  describe(@Query() query: RedirectLookupQueryDto) {
    return this.redirects.describe(query.url);
  }
}

@Controller('redirects')
export class RedirectLookupController {
  constructor(private readonly redirects: RedirectService) {}

  /** Public: 200 for a live page, 301 + Location for a previous or imported URL, 404/410 otherwise. */
  @Get('lookup')
  @Header('Cache-Control', 'no-store')
  async lookup(@Query() query: RedirectLookupQueryDto, @Res({ passthrough: true }) response: Response) {
    const result = await this.redirects.lookup(query.url);
    if (result.status === 301) {
      response.status(301);
      response.setHeader('Location', result.location);
    }
    return result;
  }
}
