import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { ZodValidationException } from 'nestjs-zod';
import type { ZodError } from 'zod';
import { AppException } from '../errors/app.exception';
import { isConnectivityError } from '../errors/connectivity-error';
import { codeForStatus, ErrorCode, type ErrorEnvelope } from '../errors/error-envelope';

/** Hint for clients/proxies when a dependency (Postgres/Redis) is temporarily unreachable. */
const RETRY_AFTER_SECONDS = 5;

/**
 * The ONLY place API errors are serialized. Every thrown exception — framework,
 * validation, domain — is normalized into the single {@link ErrorEnvelope}.
 * No controller assembles an error response by hand.
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    // Socket handlers answer through their own ack envelope (ChatGateway);
    // there is no response object here to serialize onto.
    if (host.getType() !== 'http') {
      this.logger.error(`Unhandled ${host.getType()} error: ${this.forLog(exception).message}`);
      return;
    }

    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request & { id?: string }>();
    const requestId = request.id ?? 'unknown';

    const envelope = this.toEnvelope(exception, requestId);

    if (envelope.statusCode === HttpStatus.SERVICE_UNAVAILABLE) {
      response.setHeader('Retry-After', String(RETRY_AFTER_SECONDS));
    }
    if (exception instanceof AppException && exception.retryAfterSeconds !== undefined) {
      response.setHeader('Retry-After', String(exception.retryAfterSeconds));
    }

    if (envelope.statusCode >= HttpStatus.INTERNAL_SERVER_ERROR) {
      // Log the real cause server-side; never leak internals to the client.
      const { message, stack } = this.forLog(exception);
      this.logger.error(`Unhandled error [${requestId}]: ${message}`, stack);
    }

    response.status(envelope.statusCode).json(envelope);
  }

  private toEnvelope(exception: unknown, requestId: string): ErrorEnvelope {
    // 1) Zod validation → 422 with per-field errors.
    if (exception instanceof ZodValidationException) {
      const zodError = exception.getZodError() as ZodError;
      return {
        statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dados inválidos',
        fieldErrors: this.fieldErrorsFromZod(zodError),
        requestId,
      };
    }

    // 2) Rate limiting → 429.
    if (exception instanceof ThrottlerException) {
      return {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: ErrorCode.TOO_MANY_REQUESTS,
        message: 'Muitas tentativas. Tente novamente em instantes.',
        requestId,
      };
    }

    // 3) Any HttpException (incl. AppException and Nest built-ins).
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const res = exception.getResponse();
      return this.fromHttpException(status, res, requestId);
    }

    // 4) A dependency (Postgres/Redis) is unreachable → 503, so clients and
    //    probes can tell "retry shortly" apart from a genuine bug.
    if (isConnectivityError(exception)) {
      return {
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        code: ErrorCode.SERVICE_UNAVAILABLE,
        message: 'Serviço temporariamente indisponível. Tente novamente em instantes.',
        requestId,
      };
    }

    // 5) Anything else → opaque 500.
    return {
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: 'Erro interno do servidor',
      requestId,
    };
  }

  private fromHttpException(
    status: number,
    res: string | object,
    requestId: string,
  ): ErrorEnvelope {
    if (typeof res === 'string') {
      return { statusCode: status, code: codeForStatus(status), message: res, requestId };
    }

    const payload = res as {
      code?: string;
      message?: string | string[];
      fieldErrors?: Record<string, string>;
    };
    const message = Array.isArray(payload.message)
      ? payload.message.join(', ')
      : (payload.message ?? 'Erro');

    return {
      statusCode: status,
      code: payload.code ?? codeForStatus(status),
      message,
      ...(payload.fieldErrors ? { fieldErrors: payload.fieldErrors } : {}),
      requestId,
    };
  }

  private fieldErrorsFromZod(error: ZodError): Record<string, string> {
    const fieldErrors: Record<string, string> = {};
    for (const issue of error.issues) {
      const key = issue.path.length ? issue.path.join('.') : '_';
      // First message per field wins — keeps the front's inline errors stable.
      if (!(key in fieldErrors)) fieldErrors[key] = issue.message;
    }
    return fieldErrors;
  }

  private describe(exception: unknown): string {
    if (exception instanceof Error) return `${exception.name}: ${exception.message}`;
    return String(exception);
  }

  /**
   * What an unexpected error leaves in the log. A failed Drizzle query puts
   * its bound parameters in the message — and so in the stack, which repeats
   * it: e-mails, password hashes, birthdates of whoever was signing up when
   * Postgres went down. Log the SQL text and the driver's own error instead.
   */
  private forLog(exception: unknown): { message: string; stack?: string } {
    if (isFailedQuery(exception)) {
      const cause = exception.cause instanceof Error ? exception.cause : undefined;
      return {
        message: `Failed query: ${exception.query}${cause ? ` — ${this.describe(cause)}` : ''}`,
        stack: cause?.stack,
      };
    }
    return {
      message: this.describe(exception),
      stack: exception instanceof Error ? exception.stack : undefined,
    };
  }
}

/** Drizzle's `DrizzleQueryError`, recognized by shape (`query` + bound `params`). */
function isFailedQuery(exception: unknown): exception is Error & { query: string } {
  return (
    exception instanceof Error &&
    typeof (exception as { query?: unknown }).query === 'string' &&
    'params' in exception
  );
}
