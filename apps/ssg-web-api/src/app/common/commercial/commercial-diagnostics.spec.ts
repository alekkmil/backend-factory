import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CommercialEvaluator } from './commercial-evaluator';
import type { CommercialProductInput, CommercialSettingsInput, CommercialUnitInput } from './commercial-evaluator';

const evaluator = new CommercialEvaluator();
const product: CommercialProductInput = {
  publicationStatus: 'published', productType: 'jewellery', jewelleryTypeCode: 'ring',
  salesMode: 'direct_purchase', priceVisibility: 'visible', modelPrice: null,
  fulfilmentMethods: ['delivery'], deliveryScope: 'bulgaria', deliveryLocalityIds: [], pickupLocationCodes: [],
};
const unit: CommercialUnitInput = {
  id: 'u1', status: 'available', locationCode: 'sofia', price: '500.00', currency: 'EUR',
  weightG: null, stoneWeightCt: null, dimensions: null,
};
const settings: CommercialSettingsInput = {
  ready: true, currency: 'EUR', allowedProductTypes: ['jewellery'], allowedJewelleryTypeCodes: ['ring'],
  maxOnlinePrice: '2000.00',
};

const cases: [string, CommercialProductInput, CommercialUnitInput[], CommercialSettingsInput | null, string | null][] = [
  ['eligible', product, [unit], settings, null],
  ['draft', { ...product, publicationStatus: 'draft' }, [unit], settings, 'product_published'],
  ['archive', { ...product, salesMode: 'archive_catalogue' }, [unit], settings, 'not_archive_catalogue'],
  ['sold', product, [{ ...unit, status: 'sold' }], settings, 'available_stock_unit'],
  ['no units', product, [], settings, 'available_stock_unit'],
  ['hidden price', { ...product, priceVisibility: 'hidden' }, [unit], settings, 'price_visible'],
  ['no price', product, [{ ...unit, price: null }], settings, 'valid_unit_price'],
  ['no settings', product, [unit], null, 'valid_unit_price'],
  ['enquiry only', { ...product, salesMode: 'enquiry_only' }, [unit], settings, 'direct_purchase_mode'],
  ['not ready', product, [unit], { ...settings, ready: false }, 'sales_settings_ready'],
  ['type', product, [unit], { ...settings, allowedJewelleryTypeCodes: [] }, 'product_type_allowed'],
  ['price cap', product, [unit], { ...settings, maxOnlinePrice: '100.00' }, 'under_online_price_limit'],
  ['fulfilment', { ...product, fulfilmentMethods: [] }, [unit], settings, 'fulfilment_available'],
];

describe('online-sale diagnostics', () => {
  for (const [name, input, units, config, expected] of cases) {
    it(`${name}: first failure matches the live evaluator`, () => {
      const conditions = evaluator.diagnoseProduct(input, units, config);
      const live = evaluator.evaluateProduct(input, units, config, null);
      const first = conditions.find((condition) => !condition.passed) ?? null;
      assert.equal(first?.id ?? null, expected);
      if (first) assert.equal(first.message_key, live.message_key);
      else assert.equal(live.primary_action, 'buy');
    });
  }
});
