import { Module } from '@nestjs/common';
import { PrismaModule } from '../../database/prisma.module';
import { StaffTokenGuard } from '../../common/guards/staff-token.guard';
import { CatalogueAdminController } from './catalogue-admin.controller';
import { CatalogueAdminService } from './catalogue-admin.service';
import { CataloguePublishService } from './catalogue-publish.service';
import { TransactionModule } from '../../common/transactions/transaction.module';
import { OutboxModule } from '../../common/outbox/outbox.module';
import { ProductReadModule } from '../products/product-read.module';
import { CatalogueMediaService } from './catalogue-media.service';
import { MediaStorageService } from '../../common/media-storage.service';
import { CatalogueDraftService } from './catalogue-draft.service';
import { CatalogueVisibilityService } from './catalogue-visibility.service';
import { CatalogueMediaRegistrationService } from './catalogue-media-registration.service';
import { CategoryOrderController } from './category-order.controller';
import { CategoryOrderService } from './category-order.service';
import { OnlineSaleDiagnosticsController } from './online-sale-diagnostics.controller';

@Module({
  imports: [PrismaModule, TransactionModule, OutboxModule, ProductReadModule],
  controllers: [CategoryOrderController, CatalogueAdminController, OnlineSaleDiagnosticsController],
  providers: [
    CatalogueAdminService,
    CategoryOrderService,
    CataloguePublishService,
    CatalogueMediaService,
    MediaStorageService,
    CatalogueDraftService,
    CatalogueVisibilityService,
    CatalogueMediaRegistrationService,
    StaffTokenGuard,
  ],
})
export class CatalogueAdminModule {}
