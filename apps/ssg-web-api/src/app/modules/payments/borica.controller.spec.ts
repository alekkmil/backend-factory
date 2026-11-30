import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { BoricaController } from './borica.controller';
import type { PaymentService } from './payment.service';

const RETURN_URL = 'https://dev.example.test/checkout/payment-result';
const ORDER = 'b2f9bb89-255c-4d95-b635-b24f6c325dd7';
const NONCE = 'A'.repeat(32);

const config = { getOrThrow: () => RETURN_URL } as unknown as ConfigService;

function fakeResponse() {
  const result = { status: 0, location: '', headers: new Map<string, string>() };
  const response = {
    setHeader: (name: string, value: string) => result.headers.set(name, value),
    redirect: (status: number, location: string) => { result.status = status; result.location = location; },
  } as unknown as Response;
  return { response, result };
}

function controller(verified: boolean) {
  const payments = {
    verifyCallback: async () => {
      if (!verified) throw new BadRequestException({ code: 'PAYMENT_UNVERIFIED' });
      return ORDER;
    },
    returnOrderId: async (input: { NONCE?: string } | undefined) => (input?.NONCE === NONCE ? ORDER : null),
  } as unknown as PaymentService;
  return new BoricaController(config, payments);
}

describe('BORICA return redirect', () => {
  it('appends the order ID after a verified callback', async () => {
    const { response, result } = fakeResponse();
    await controller(true).handleCallback({ NONCE }, response);
    assert.equal(result.status, 303);
    assert.equal(result.location, `${RETURN_URL}?checkout=${ORDER}`);
    assert.equal(result.headers.get('Cache-Control'), 'private, no-store');
  });

  it('appends the order ID for an unverifiable Back return with our NONCE', async () => {
    const { response, result } = fakeResponse();
    await controller(false).handleCallback({ NONCE }, response);
    assert.equal(result.location, `${RETURN_URL}?checkout=${ORDER}`);
  });

  it('supports a GET browser return', async () => {
    const { response, result } = fakeResponse();
    await controller(false).browserReturn({ NONCE }, response);
    assert.equal(result.location, `${RETURN_URL}?checkout=${ORDER}`);
  });

  it('omits the parameter when the order is unknown', async () => {
    const { response, result } = fakeResponse();
    await controller(false).handleCallback({ NONCE: 'B'.repeat(32) }, response);
    assert.equal(result.location, RETURN_URL);
  });
});
