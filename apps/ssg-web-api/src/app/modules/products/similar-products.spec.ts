import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ConfigService } from '@nestjs/config';
import type { Prisma } from '../../../generated/prisma/client';
import { CommercialEvaluator } from '../../common/commercial/commercial-evaluator';
import { ProductReadService } from './product-read.service';

interface Similar {
  similarProductIds(tx: Prisma.TransactionClient, type: string, exclude: string[], limit: number): Promise<string[]>;
}

function harness(eligible: string[], order: Record<string, string[]>) {
  const seen: { category?: string; type?: string } = {};
  const tx = {
    product: {
      findMany: async ({ where }: { where: {
        id: { notIn: string[] };
        currentRevisionIdRelation: { is: { jewelleryTypeIdRelation: { is: { code: string } } } };
      } }) => {
        seen.type = where.currentRevisionIdRelation.is.jewelleryTypeIdRelation.is.code;
        return [...eligible].sort().filter((id) => !where.id.notIn.includes(id)).map((id) => ({ id }));
      },
    },
    categoryOrderItem: {
      findMany: async ({ where }: { where: { category: string; productId: { in: string[] } } }) => {
        seen.category = where.category;
        return (order[where.category] ?? []).filter((id) => where.productId.in.includes(id))
          .map((productId) => ({ productId }));
      },
    },
  } as unknown as Prisma.TransactionClient;
  const service = new ProductReadService(
    ...([{}, {} as ConfigService, new CommercialEvaluator()] as unknown as ConstructorParameters<typeof ProductReadService>),
  ) as unknown as Similar;
  return { tx, service, seen };
}

describe('similar jewellery selection', () => {
  it('returns up to four same-type products: curated category order first, then by ID, never itself', async () => {
    const { tx, service, seen } = harness(['a', 'b', 'c', 'd', 'e', 'self'], { ring: ['d', 'self', 'b', 'gone'] });
    assert.deepEqual(await service.similarProductIds(tx, 'ring', ['self'], 4), ['d', 'b', 'a', 'c']);
    assert.deepEqual(seen, { type: 'ring', category: 'ring' });
  });

  it('uses the shared necklaces-and-pendants order but only the exact type', async () => {
    const { tx, service, seen } = harness(['p1', 'p2'], { necklaces_and_pendants: ['n9', 'p2'] });
    assert.deepEqual(await service.similarProductIds(tx, 'pendant', ['self'], 4), ['p2', 'p1']);
    assert.deepEqual(seen, { type: 'pendant', category: 'necklaces_and_pendants' });
  });

  it('returns fewer when fewer exist and fills only the remaining places', async () => {
    const { tx, service } = harness(['a', 'b', 'c'], {});
    assert.deepEqual(await service.similarProductIds(tx, 'brooch', ['self', 'a'], 3), ['b', 'c']);
    assert.deepEqual(await service.similarProductIds(tx, 'brooch', ['self'], 1), ['a']);
  });
});
