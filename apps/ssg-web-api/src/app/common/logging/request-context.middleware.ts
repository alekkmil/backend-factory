import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { NextFunction, Request, Response } from 'express';
import { requestContext, serverTimingHeader } from './request-context';
import type { RequestContext } from './request-context';

@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HTTP');

  use(request: Request, response: Response, next: NextFunction): void {
    const requestId = randomUUID();
    const startedAt = performance.now();
    const context: RequestContext = { requestId, stages: [] };
    let logged = false;

    response.setHeader('X-Request-ID', requestId);

    // Attach recorded stage timings just before the headers are flushed.
    const writeHead = response.writeHead;
    response.writeHead = function (
      this: Response,
      ...args: Parameters<Response['writeHead']>
    ) {
      if (!this.headersSent && context.stages && context.stages.length > 0) {
        this.setHeader(
          'Server-Timing',
          `${serverTimingHeader(context.stages)}, total;dur=${(performance.now() - startedAt).toFixed(1)}`,
        );
      }
      return writeHead.apply(this, args);
    } as Response['writeHead'];

    requestContext.run(context, () => {
      const logCompletion = (closedPrematurely: boolean): void => {
        if (logged) {
          return;
        }
        logged = true;

        const routePath =
          typeof request.route?.path === 'string'
            ? `${request.baseUrl}${request.route.path}`
            : '[unmatched]';
        const duration = Math.round(performance.now() - startedAt);
        const closeNote = closedPrematurely ? ' connection-closed' : '';
        const stages =
          context.stages && context.stages.length > 0
            ? ` stages[${context.stages
                .map((stage) => `${stage.name}=${Math.round(stage.durationMs)}ms`)
                .join(' ')}]`
            : '';

        this.logger.log(
          `${request.method} ${routePath} ${response.statusCode} ${duration}ms${closeNote}${stages}`,
        );
      };

      response.once('finish', () => logCompletion(false));
      response.once('close', () => {
        if (!response.writableFinished) {
          logCompletion(true);
        }
      });

      next();
    });
  }
}
