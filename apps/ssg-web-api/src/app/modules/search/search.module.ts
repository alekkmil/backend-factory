import { Module } from '@nestjs/common';
import { PrismaModule } from '../../database/prisma.module';
import { ProductReadModule } from '../products/product-read.module';
import { PublicContentModule } from '../public-content/public-content.module';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';

@Module({
  imports: [PrismaModule, ProductReadModule, PublicContentModule],
  controllers: [SearchController],
  providers: [SearchService],
})
export class SearchModule {}
