import { Body, Controller, Get, Param, Put, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import { StaffTokenGuard } from '../../common/guards/staff-token.guard';
import type { StaffAuthenticatedRequest } from '../../common/guards/staff-token.guard';
import { ReplaceCategoryOrderDto } from './category-order.dto';
import { CategoryOrderService } from './category-order.service';

@Controller('admin/catalogue/category-orders')
@UseGuards(StaffTokenGuard)
export class CategoryOrderController {
  constructor(private readonly categoryOrders: CategoryOrderService) {}

  @Get(':category')
  read(@Param('category') category: string) {
    return this.categoryOrders.read(category);
  }

  @Put(':category')
  replace(
    @Param('category') category: string,
    @Body() input: ReplaceCategoryOrderDto,
    @Req() request: StaffAuthenticatedRequest,
  ) {
    if (!request.staffAuth?.principalId) throw new UnauthorizedException();
    return this.categoryOrders.replace(request.staffAuth.principalId, category, input);
  }
}
