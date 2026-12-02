import { BadRequestException, Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { StaffTokenGuard } from '../../common/guards/staff-token.guard';
import { ProductReadService } from '../products/product-read.service';

/** Staff-only, read-only: explains why one SKU is or is not sold online. Changes nothing. */
@Controller('admin/online-sale')
@UseGuards(StaffTokenGuard)
export class OnlineSaleDiagnosticsController {
  constructor(private readonly products: ProductReadService) {}

  @Get('diagnostics')
  @Header('Cache-Control', 'private, no-store')
  diagnose(@Query('sku') sku: unknown) {
    if (typeof sku !== 'string' || !/^[^\p{C}<>]{1,128}$/u.test(sku.trim()) || !sku.trim()) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message_key: 'errors.validation' });
    }
    return this.products.diagnoseOnlineSale(sku);
  }
}
