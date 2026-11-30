import { BadRequestException, Body, Controller, Get, HttpCode, Logger, Post, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { PaymentService } from './payment.service';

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
    try {
      await this.payments.verifyCallback(body);
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      // Unsigned/unverifiable returns (e.g. a bare Back) carry no payment facts. Still send the
      // customer to the result page, which reconciles the attempt with BORICA.
      this.logger.warn('BORICA return could not be verified; redirecting to the payment result');
    }
    this.redirect(response);
  }

  @Get('callback')
  browserReturn(@Res() response: Response): void {
    this.redirect(response);
  }

  private redirect(response: Response): void {
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.redirect(303, this.config.getOrThrow<string>('BORICA_BROWSER_RETURN_URL'));
  }
}
