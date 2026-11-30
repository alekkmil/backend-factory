import { BadRequestException, ConflictException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { TransactionService } from '../../common/transactions/transaction.service';
import { categoryTypes } from '../products/catalog-category';
import { ReplaceCategoryOrderDto } from './category-order.dto';

@Injectable()
export class CategoryOrderService {
  private readonly logger = new Logger(CategoryOrderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly transactions: TransactionService,
  ) {}

  async read(category: string) {
    this.validateCategory(category);
    try {
      return await this.prisma.$transaction(async (transaction) => {
        await categoryTypes(transaction, category);
        return this.readInTransaction(transaction, category);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    } catch (error) {
      this.handleDatabaseError(error);
    }
  }

  async replace(actorId: string, category: string, input: ReplaceCategoryOrderDto) {
    this.validateCategory(category);
    try {
      const replay = await this.transactions.serializable((transaction) =>
        this.transactions.executeIdempotentAction(transaction, {
          scopeKey: `category-order:${actorId}:${category}`,
          requestId: input.request_id,
          payload: { expected_version: input.expected_version, product_codes: input.product_codes },
        }, async () => {
          const seen = new Set<string>();
          for (const code of input.product_codes) {
            if (seen.has(code)) this.invalidProduct(code, 'duplicate');
            seen.add(code);
          }
          const types = await categoryTypes(transaction, category);
          await transaction.categoryOrder.createMany({
            data: [{ category, version: 0 }], skipDuplicates: true,
          });
          const updated = await transaction.categoryOrder.updateMany({
            where: { category, version: input.expected_version },
            data: { version: { increment: 1 } },
          });
          if (updated.count !== 1) {
            throw new ConflictException({ code: 'VERSION_CONFLICT', message_key: 'errors.version_conflict' });
          }
          const products = await transaction.product.findMany({
            where: { ssgId: { in: input.product_codes } },
            select: { id: true, ssgId: true },
          });
          await this.transactions.lockProducts(transaction, products.map((product) => product.id));
          const verified = await transaction.product.findMany({
            where: { id: { in: products.map((product) => product.id) } },
            select: {
              id: true, ssgId: true, productType: true, publicationStatus: true,
              currentRevisionIdRelation: { select: {
                state: true, jewelleryTypeIdRelation: { select: { code: true, active: true, group: true } },
              } },
            },
          });
          const byCode = new Map(verified.map((product) => [product.ssgId, product]));
          const ids = input.product_codes.map((code) => {
            const product = byCode.get(code);
            if (!product) this.invalidProduct(code, 'unknown');
            if (product.publicationStatus !== 'published' || product.currentRevisionIdRelation?.state !== 'published') {
              this.invalidProduct(code, 'unpublished');
            }
            const type = product.currentRevisionIdRelation.jewelleryTypeIdRelation;
            if (product.productType !== 'jewellery' || !type || type.group !== 'jewellery_type' ||
                !type.active || !types.includes(type.code)) {
              this.invalidProduct(code, 'different_category');
            }
            return product.id;
          });
          const before = await this.readInTransaction(transaction, category);
          await transaction.categoryOrderItem.deleteMany({ where: { category } });
          await transaction.categoryOrderItem.createMany({
            data: ids.map((productId, sortOrder) => ({ category, productId, sortOrder })),
          });
          const result = await this.readInTransaction(transaction, category);
          await transaction.auditEvent.create({
            data: {
              actorId, action: 'category_order_replace', subjectType: 'CategoryOrder', subjectId: category,
              eventKey: `category-order:${category}:${result.version}`,
              before: { version: input.expected_version, product_codes: before.items.map((item) => item.ssg_code) },
              after: { version: result.version, product_codes: result.items.map((item) => item.ssg_code) },
            },
          });
          return { status_code: 200, body: result };
        }),
      );
      return replay.body;
    } catch (error) {
      this.handleDatabaseError(error);
    }
  }

  private async readInTransaction(transaction: Prisma.TransactionClient, category: string) {
    const order = await transaction.categoryOrder.findUnique({
      where: { category },
      include: { items: { orderBy: { sortOrder: 'asc' }, include: { product: { select: {
        ssgId: true, publicationStatus: true,
        currentRevisionIdRelation: { select: {
          jewelleryTypeIdRelation: { select: { code: true } },
          from_ProductTranslation_revisionId: { select: { locale: true, name: true } },
        } },
      } } } } },
    });
    return {
      category,
      version: order?.version ?? 0,
      items: order?.items.map(({ product }) => ({
        ssg_code: product.ssgId,
        name_bg: product.currentRevisionIdRelation?.from_ProductTranslation_revisionId
          .find((translation) => translation.locale === 'bg')?.name ?? null,
        name_en: product.currentRevisionIdRelation?.from_ProductTranslation_revisionId
          .find((translation) => translation.locale === 'en')?.name ?? null,
        publication_status: product.publicationStatus,
        jewellery_type: product.currentRevisionIdRelation?.jewelleryTypeIdRelation?.code ?? null,
      })) ?? [],
    };
  }

  private validateCategory(category: string): void {
    if (!/^[a-z0-9_]{1,80}$/.test(category)) {
      throw new BadRequestException({ code: 'CATEGORY_INVALID', message_key: 'errors.validation' });
    }
  }

  private handleDatabaseError(error: unknown): never {
    if (error instanceof Prisma.PrismaClientKnownRequestError ||
        error instanceof Prisma.PrismaClientUnknownRequestError ||
        error instanceof Prisma.PrismaClientInitializationError) {
      this.logger.warn('Category order database dependency failed');
      throw new ServiceUnavailableException({
        code: 'TEMPORARY_UNAVAILABLE', message_key: 'errors.temporary_unavailable',
      });
    }
    throw error;
  }

  private invalidProduct(code: string, reason: string): never {
    throw new BadRequestException({
      code: 'CATEGORY_PRODUCT_INVALID', message_key: 'errors.validation',
      details: { ssg_code: code, reason },
    });
  }
}
