import { Module } from '@nestjs/common';
import { PrismaModule } from '../../database/prisma.module';
import { ProductResolveController } from '../../modules/products/product-resolve.controller';
import { StaffTokenGuard } from '../guards/staff-token.guard';
import { PublicRouteService } from './public-route.service';
import { RedirectAdminController, RedirectLookupController } from './redirect.controller';
import { RedirectService } from './redirect.service';

@Module({
  imports: [PrismaModule],
  controllers: [ProductResolveController, RedirectAdminController, RedirectLookupController],
  providers: [PublicRouteService, RedirectService, StaffTokenGuard],
  exports: [PublicRouteService, RedirectService],
})
export class PublicationModule {}
