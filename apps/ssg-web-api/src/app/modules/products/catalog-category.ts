import { BadRequestException } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';

export async function categoryTypes(
  transaction: Prisma.TransactionClient,
  category: string,
): Promise<string[]> {
  const types = category === 'necklaces_and_pendants' ? ['necklace', 'pendant'] : [category];
  const entries = await transaction.dictionaryEntry.findMany({
    where: { group: 'jewellery_type', code: { in: types }, active: true },
    select: { code: true },
  });
  if (entries.length !== types.length) {
    throw new BadRequestException({ code: 'CATEGORY_INVALID', message_key: 'errors.validation' });
  }
  return types;
}
