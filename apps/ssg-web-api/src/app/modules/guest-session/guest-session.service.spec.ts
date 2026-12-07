import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../database/prisma.service';
import { GuestSessionService } from './guest-session.service';

const limiter = () => new GuestSessionService({} as PrismaService, {} as ConfigService);

function rejection(work: () => void): HttpException {
  try {
    work();
  } catch (error) {
    if (error instanceof HttpException) return error;
    throw error;
  }
  throw new Error('expected a rate-limit rejection');
}

describe('guest rate limit', () => {
  // DEV 2026-12-07: polling payment-result every 3 s (20/min, as documented) used the whole
  // shared 20/min budget, so the next guest-session or order request returned 429.
  it('lets a minute of documented polling coexist with session recovery and writes', () => {
    const guests = limiter();
    for (let poll = 0; poll < 20; poll += 1) guests.enforceRateLimit('1.2.3.4', 'poll');
    for (let read = 0; read < 20; read += 1) guests.enforceRateLimit('1.2.3.4', 'poll');
    guests.enforceRateLimit('1.2.3.4', 'session');
    guests.enforceRateLimit('1.2.3.4', 'write');
    guests.enforceRateLimit('1.2.3.4');
  });

  it('still limits each kind of traffic and reports the real waiting time', () => {
    const guests = limiter();
    for (let write = 0; write < 20; write += 1) guests.enforceRateLimit('1.2.3.4');
    const error = rejection(() => guests.enforceRateLimit('1.2.3.4'));
    assert.equal(error.getStatus(), 429);
    const body = error.getResponse() as { code: string; retry_after_seconds: number };
    assert.equal(body.code, 'TEMPORARY_UNAVAILABLE');
    assert.ok(Number.isInteger(body.retry_after_seconds));
    assert.ok(body.retry_after_seconds >= 1 && body.retry_after_seconds <= 60);
    guests.enforceRateLimit('5.6.7.8');
  });
});
