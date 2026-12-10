import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { requestContext } from './logging/request-context';

interface ApiErrorResponse {
  code: string;
  message_key: string;
  correlation_id: string;
  details?: Record<string, string>;
  limitMinor?: number;
  currency?: string;
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const request = http.getRequest<Request>();
    const correlationId =
      requestContext.getStore()?.requestId ?? 'unavailable';
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : this.isPayloadTooLarge(exception)
          ? HttpStatus.PAYLOAD_TOO_LARGE
        : HttpStatus.INTERNAL_SERVER_ERROR;
    const exceptionBody =
      exception instanceof HttpException ? exception.getResponse() : null;
    const customBody =
      exceptionBody !== null &&
      typeof exceptionBody === 'object' &&
      !Array.isArray(exceptionBody)
        ? new Map(Object.entries(exceptionBody))
        : null;
    const customCode = customBody?.get('code');
    const customMessageKey = customBody?.get('message_key');

    if (status === HttpStatus.TOO_MANY_REQUESTS) {
      const retryAfter = customBody?.get('retry_after_seconds');
      response.setHeader('Retry-After', String(
        typeof retryAfter === 'number' && Number.isInteger(retryAfter) &&
          retryAfter >= 1 && retryAfter <= 60 ? retryAfter : 60,
      ));
    }
    if (
      !(exception instanceof HttpException) &&
      !this.isPayloadTooLarge(exception)
    ) {
      this.logger.error(
        `Unhandled API exception for ${request.method} ${request.path}`,
        exception instanceof Error ? exception.name : 'unknown',
      );
    }

    const body: ApiErrorResponse = {
      code:
        typeof customCode === 'string'
          ? customCode
          : this.errorCode(status),
      message_key:
        typeof customMessageKey === 'string'
          ? customMessageKey
          : this.messageKey(status),
      correlation_id: correlationId,
    };
    if (
      body.code === 'CART_TOTAL_LIMIT_EXCEEDED' &&
      customBody?.get('limitMinor') === 200000 &&
      customBody.get('currency') === 'EUR'
    ) {
      body.limitMinor = 200000;
      body.currency = 'EUR';
    }
    const details = customBody?.get('details');
    if (status === HttpStatus.BAD_REQUEST && body.code === 'VALIDATION_ERROR' &&
        details && typeof details === 'object' && !Array.isArray(details)) {
      body.details = Object.fromEntries(Object.entries(details).flatMap(([field, constraint]) =>
        /^[A-Za-z_][A-Za-z0-9_.-]{0,159}$/.test(field) &&
        typeof constraint === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(constraint)
          ? [[field, constraint]] : [],
      ));
    }
    if (status === HttpStatus.BAD_REQUEST &&
        ['WEBSITE_CONTENT_INVALID', 'LINK_TARGET_UNAVAILABLE', 'ONLINE_SALES_INVALID'].includes(body.code) &&
        details && typeof details === 'object' && !Array.isArray(details)) {
      body.details = {};
      for (const [key, value] of Object.entries(details)) {
        if (['field', 'cause_code', 'locale', 'route_id'].includes(key) && typeof value === 'string') {
          body.details[key] = value;
        }
      }
    }
    if (status === HttpStatus.BAD_REQUEST && body.code === 'CATEGORY_PRODUCT_INVALID' &&
        details && typeof details === 'object' && !Array.isArray(details)) {
      const entries = new Map(Object.entries(details));
      const code = entries.get('ssg_code');
      const reason = entries.get('reason');
      if (typeof code === 'string' && code.length <= 40 && /^[^\p{C}<>]+$/u.test(code) &&
          typeof reason === 'string' && ['duplicate', 'unknown', 'unpublished', 'different_category'].includes(reason)) {
        body.details = { ssg_code: code, reason };
      }
    }
    // Staff-only redirect import rejection: return the validation report the admin must fix.
    if (status === HttpStatus.CONFLICT && body.code === 'REDIRECT_IMPORT_REJECTED') {
      const report: Record<string, unknown> = {};
      for (const key of ['summary', 'by_code', 'issues']) {
        const value = customBody?.get(key);
        if (value !== undefined && typeof value === 'object') report[key] = value;
      }
      response.status(status).json({ ...body, ...report });
      return;
    }
    response.status(status).json(body);
  }

  private errorCode(status: number): string {
    switch (status) {
      case HttpStatus.BAD_REQUEST:
        return 'VALIDATION_ERROR';
      case HttpStatus.UNAUTHORIZED:
        return 'ACCESS_UNAVAILABLE';
      case HttpStatus.FORBIDDEN:
        return 'FORBIDDEN';
      case HttpStatus.NOT_FOUND:
        return 'NOT_FOUND';
      case HttpStatus.CONFLICT:
        return 'VERSION_CONFLICT';
      case HttpStatus.GONE:
        return 'NOT_FOUND';
      case HttpStatus.PAYLOAD_TOO_LARGE:
        return 'VALIDATION_ERROR';
      case HttpStatus.TOO_MANY_REQUESTS:
        return 'TEMPORARY_UNAVAILABLE';
      case HttpStatus.SERVICE_UNAVAILABLE:
        return 'TEMPORARY_UNAVAILABLE';
      default:
        return 'INTERNAL_ERROR';
    }
  }

  private isPayloadTooLarge(exception: unknown): boolean {
    return (
      typeof exception === 'object' &&
      exception !== null &&
      'status' in exception &&
      exception.status === HttpStatus.PAYLOAD_TOO_LARGE
    );
  }

  private messageKey(status: number): string {
    switch (status) {
      case HttpStatus.BAD_REQUEST:
        return 'errors.validation';
      case HttpStatus.UNAUTHORIZED:
        return 'errors.access_unavailable';
      case HttpStatus.FORBIDDEN:
        return 'errors.forbidden';
      case HttpStatus.NOT_FOUND:
      case HttpStatus.GONE:
        return 'errors.not_found';
      case HttpStatus.CONFLICT:
        return 'errors.version_conflict';
      case HttpStatus.PAYLOAD_TOO_LARGE:
        return 'errors.payload_too_large';
      case HttpStatus.TOO_MANY_REQUESTS:
      case HttpStatus.SERVICE_UNAVAILABLE:
        return 'errors.temporary_unavailable';
      default:
        return 'errors.internal';
    }
  }
}
