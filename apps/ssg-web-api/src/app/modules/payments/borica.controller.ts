import { BadRequestException, Body, Controller, Get, HttpCode, Logger, Post, Query, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { PaymentService } from './payment.service';

/** Query parameter carrying the order ID to the frontend result page. */
const ORDER_PARAMETER = 'checkout';

@Controller('payments/borica')
export class BoricaController {
  private readonly logger = new Logger(BoricaController.name);

  constructor(
    private readonly config: ConfigService,
    private readonly payments: PaymentService,
  ) {}

  @Post('callback')
  @HttpCode(200)
  async handleCallback(@Body() body: unknown, @Res() response: Response): Promise<void> {
    let orderId: string | null;
    try {
      orderId = await this.payments.verifyCallback(body);
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      // Unsigned/unverifiable returns (e.g. a bare Back) carry no payment facts. Still send the
      // customer to the result page, which reconciles the attempt with BORICA.
      this.logger.warn('BORICA return could not be verified; redirecting to the payment result');
      orderId = await this.payments.returnOrderId(body);
    }
    this.redirect(response, orderId);
  }

  @Get('callback')
  async browserReturn(@Query() query: unknown, @Res() response: Response): Promise<void> {
    this.redirect(response, await this.payments.returnOrderId(query));
  }

  /** 303 to BORICA_BROWSER_RETURN_URL?checkout=<orderId> (without the parameter when unknown). */
  private redirect(response: Response, orderId: string | null): void {
    const location = new URL(this.config.getOrThrow<string>('BORICA_BROWSER_RETURN_URL'));
    if (orderId) location.searchParams.set(ORDER_PARAMETER, orderId);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.redirect(303, location.toString());
  }
}
