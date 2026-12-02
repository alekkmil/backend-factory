import { Injectable } from '@nestjs/common';
import type {
  DeliveryScope,
  FulfilmentMethod,
  LocationCode,
  PriceVisibility,
  ProductType,
  PublicationStatus,
  SalesMode,
  StockStatus,
} from '../../../generated/prisma/enums';

type DecimalInput = string | { toString(): string } | null;

export interface CommercialUnitInput {
  id: string;
  status: StockStatus;
  locationCode: LocationCode;
  price: DecimalInput;
  currency: string | null;
  weightG: DecimalInput;
  stoneWeightCt: DecimalInput;
  dimensions: unknown;
}

export interface CommercialProductInput {
  publicationStatus: PublicationStatus;
  productType: ProductType;
  jewelleryTypeCode: string | null;
  salesMode: SalesMode;
  priceVisibility: PriceVisibility;
  modelPrice?: DecimalInput;
  fulfilmentMethods: FulfilmentMethod[];
  deliveryScope: DeliveryScope | null;
  deliveryLocalityIds: string[];
  pickupLocationCodes: LocationCode[];
}

export interface CommercialSettingsInput {
  ready: boolean;
  currency: string;
  allowedProductTypes: ProductType[];
  allowedJewelleryTypeCodes: string[];
  maxOnlinePrice: DecimalInput;
}

export type FulfilmentContext =
  | { method: 'delivery'; localityId: string }
  | { method: 'store_pickup'; locationCode: LocationCode }
  | null;

export interface FulfilmentOptions {
  methods: FulfilmentMethod[];
  pickup_location_codes: LocationCode[];
  delivery_scope: DeliveryScope | null;
  delivery_locality_ids: string[];
  selection_required: boolean;
}

export interface CommercialResult {
  is_visible: boolean;
  display_price: { amount: string; currency: string; is_from: boolean } | null;
  primary_action: 'buy' | 'enquiry' | 'catalogue_enquiry' | 'none';
  message_key: string;
  fulfilment_options: FulfilmentOptions;
  can_submit_order: boolean;
}

export interface PublicFacts {
  dimensions_mm: Record<string, string> | null;
  weight_g: string | null;
  stone_weight_ct: string | null;
}

export interface EvaluatedUnit {
  unit: CommercialUnitInput;
  price: { amount: string; currency: string };
  facts: PublicFacts;
  fulfilment_options: FulfilmentOptions;
}

/** One evaluated online-sale condition, in the order evaluateProduct applies them. */
export interface CommercialCondition {
  id: string;
  passed: boolean;
  /** The message_key evaluateProduct returns when this is the first failing condition. */
  message_key: string;
  detail: Record<string, unknown>;
}

export interface CatalogueFilterUnit {
  unitId: string;
  amount: string;
  currency: string;
  fulfilmentMethods: FulfilmentMethod[];
}

interface ParsedPrice {
  minorUnits: bigint;
  amount: string;
}

const EMPTY_FULFILMENT: FulfilmentOptions = {
  methods: [],
  pickup_location_codes: [],
  delivery_scope: null,
  delivery_locality_ids: [],
  selection_required: false,
};

/** Checkout cart ceiling in minor units (EUR 2,000.00); the frontend online list uses the same cap. */
export const MAX_CART_MINOR = 200000n;

const MONEY_PATTERN = /^\d{1,10}(?:\.\d{1,2})?$/;
const MEASUREMENT_PATTERN = /^\d{1,9}(?:\.\d{1,3})?$/;
const DIMENSION_KEYS = [
  'length',
  'width',
  'height',
  'inner_diameter',
  'circumference',
] as const;

function decimalText(value: DecimalInput): string | null {
  if (value === null) {
    return null;
  }
  const text = value.toString();
  return text;
}

/** Minor units of a valid positive money amount, or null. */
export function priceMinorUnits(value: DecimalInput): bigint | null {
  return parsePrice(value)?.minorUnits ?? null;
}

function parsePrice(value: DecimalInput): ParsedPrice | null {
  const text = decimalText(value);
  if (text === null || !MONEY_PATTERN.test(text)) {
    return null;
  }
  const [whole, fraction = ''] = text.split('.');
  const minorUnits = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (minorUnits <= 0n) {
    return null;
  }
  return {
    minorUnits,
    amount: `${whole}.${fraction.padEnd(2, '0')}`,
  };
}

function parseMeasurement(value: DecimalInput): string | null {
  const text = decimalText(value);
  if (text === null || !MEASUREMENT_PATTERN.test(text)) {
    return null;
  }
  const [whole, fraction = ''] = text.split('.');
  if (BigInt(whole) === 0n && /^0*$/.test(fraction)) {
    return null;
  }
  return `${whole}.${fraction.padEnd(3, '0')}`;
}

function parseDimensions(value: unknown): Record<string, string> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const dimensions: Record<string, string> = {};
  for (const key of DIMENSION_KEYS) {
    const candidate = record[key];
    if (typeof candidate === 'string' && MEASUREMENT_PATTERN.test(candidate)) {
      const [whole, fraction = ''] = candidate.split('.');
      if (BigInt(whole) > 0n || /[1-9]/.test(fraction)) {
        dimensions[key] = `${whole}.${fraction.padEnd(3, '0')}`;
      }
    }
  }
  return Object.keys(dimensions).length > 0 ? dimensions : null;
}

function factsFor(unit: CommercialUnitInput): PublicFacts {
  return {
    dimensions_mm: parseDimensions(unit.dimensions),
    weight_g: parseMeasurement(unit.weightG),
    stone_weight_ct: parseMeasurement(unit.stoneWeightCt),
  };
}

function permittedProductType(
  product: CommercialProductInput,
  settings: CommercialSettingsInput,
): boolean {
  if (!settings.allowedProductTypes.includes(product.productType)) {
    return false;
  }
  return (
    product.productType !== 'jewellery' ||
    (product.jewelleryTypeCode !== null &&
      settings.allowedJewelleryTypeCodes.includes(product.jewelleryTypeCode))
  );
}

function unitFulfilment(
  product: CommercialProductInput,
  unit: CommercialUnitInput,
  context: FulfilmentContext,
): FulfilmentMethod[] {
  if (unit.status !== 'available') {
    return [];
  }

  const methods: FulfilmentMethod[] = [];
  if (
    product.fulfilmentMethods.includes('delivery') &&
    product.deliveryScope !== null &&
    (product.deliveryScope === 'bulgaria' ||
      product.deliveryLocalityIds.length > 0) &&
    (context === null ||
      (context.method === 'delivery' &&
        (product.deliveryScope === 'bulgaria' ||
          product.deliveryLocalityIds.includes(context.localityId))))
  ) {
    methods.push('delivery');
  }
  if (
    product.fulfilmentMethods.includes('store_pickup') &&
    product.pickupLocationCodes.includes(unit.locationCode) &&
    (context === null ||
      (context.method === 'store_pickup' &&
        context.locationCode === unit.locationCode))
  ) {
    methods.push('store_pickup');
  }
  return methods;
}

function optionsFor(
  product: CommercialProductInput,
  units: CommercialUnitInput[],
  context: FulfilmentContext,
  selectionRequired = context === null,
): FulfilmentOptions {
  const methods = new Set<FulfilmentMethod>();
  const pickupLocations = new Set<LocationCode>();
  for (const unit of units) {
    const unitMethods = unitFulfilment(product, unit, context);
    for (const method of unitMethods) {
      methods.add(method);
      if (method === 'store_pickup') {
        pickupLocations.add(unit.locationCode);
      }
    }
  }
  return {
    methods: [...methods],
    pickup_location_codes: [...pickupLocations],
    delivery_scope: methods.has('delivery') ? product.deliveryScope : null,
    delivery_locality_ids:
      methods.has('delivery') && product.deliveryScope === 'selected_localities'
        ? [...product.deliveryLocalityIds]
        : [],
    selection_required: selectionRequired && methods.size > 0,
  };
}

function displayedPrice(
  units: CommercialUnitInput[],
  settings: CommercialSettingsInput,
  fallbackUnits: CommercialUnitInput[],
): CommercialResult['display_price'] {
  const pool = units.length > 0 ? units : fallbackUnits;
  const prices = pool
    .map((unit) => parsePrice(unit.price))
    .filter((price): price is ParsedPrice => price !== null);
  if (prices.length === 0) {
    return null;
  }
  const min = prices.reduce((a, b) => (a.minorUnits < b.minorUnits ? a : b));
  const max = prices.reduce((a, b) => (a.minorUnits > b.minorUnits ? a : b));
  return {
    amount: min.amount,
    currency: settings.currency,
    is_from: min.minorUnits !== max.minorUnits,
  };
}

@Injectable()
export class CommercialEvaluator {
  evaluateProduct(
    product: CommercialProductInput,
    units: CommercialUnitInput[],
    settings: CommercialSettingsInput | null,
    context: FulfilmentContext = null,
  ): CommercialResult {
    if (product.publicationStatus !== 'published') {
      return {
        is_visible: false,
        display_price: null,
        primary_action: 'none',
        message_key: 'product.unavailable',
        fulfilment_options: EMPTY_FULFILMENT,
        can_submit_order: false,
      };
    }

    if (product.salesMode === 'archive_catalogue') {
      return {
        is_visible: true,
        display_price: null,
        primary_action: 'catalogue_enquiry',
        message_key: 'product.archive_enquiry',
        fulfilment_options: EMPTY_FULFILMENT,
        can_submit_order: false,
      };
    }

    const availableUnits = units.filter((unit) => unit.status === 'available');
    if (availableUnits.length === 0) {
      const modelPrice = parsePrice(product.modelPrice ?? null);
      if (units.length === 0 && product.priceVisibility === 'visible' && modelPrice) {
        return this.enquiry('product.enquiry', {
          amount: modelPrice.amount, currency: 'EUR', is_from: false,
        });
      }
      return this.enquiry('product.unavailable_for_purchase');
    }

    if (product.priceVisibility === 'hidden') {
      return this.enquiry('product.enquiry');
    }

    const validPricedUnits =
      settings === null ||
      !/^[A-Z]{3}$/.test(settings.currency)
        ? []
        : availableUnits.filter(
            (unit) =>
              unit.currency === settings.currency &&
              parsePrice(unit.price) !== null,
          );
    if (validPricedUnits.length === 0 || settings === null) {
      return this.enquiry('product.price_unavailable');
    }

    const validProductType = permittedProductType(product, settings);
    const underPriceLimit = validPricedUnits.filter((unit) => {
      const price = parsePrice(unit.price);
      const max = parsePrice(settings.maxOnlinePrice);
      return price !== null && (max === null || price.minorUnits <= max.minorUnits);
    });

    const potentiallyFulfillable = underPriceLimit.filter(
      (unit) => unitFulfilment(product, unit, null).length > 0,
    );
    const contextEligible = potentiallyFulfillable.filter(
      (unit) => unitFulfilment(product, unit, context).length > 0,
    );
    const options = optionsFor(
      product,
      potentiallyFulfillable,
      null,
      context === null,
    );
    const price = displayedPrice(
      contextEligible,
      settings,
      validPricedUnits,
    );

    if (product.salesMode === 'enquiry_only') {
      return this.enquiry('product.enquiry', price, options);
    }
    if (!settings.ready) {
      return this.enquiry(
        'product.configuration_unavailable',
        price,
        options,
      );
    }
    if (!validProductType) {
      return this.enquiry('product.not_available_online', price, options);
    }
    if (underPriceLimit.length === 0) {
      return this.enquiry('product.online_price_limit', price, options);
    }
    if (potentiallyFulfillable.length === 0) {
      return this.enquiry('product.fulfilment_unavailable', price, options);
    }

    return {
      is_visible: true,
      display_price: price,
      primary_action: 'buy',
      message_key: contextEligible.length > 0 || context === null
        ? 'product.buy'
        : 'product.fulfilment.select',
      fulfilment_options: options,
      can_submit_order:
        settings.ready && context !== null && contextEligible.length > 0,
    };
  }

  /**
   * Read-only breakdown of evaluateProduct (without a fulfilment context). Every condition is
   * evaluated, so staff see all problems at once; the first failing one is the one that decides
   * the live result. Keep in the same order as evaluateProduct.
   */
  diagnoseProduct(
    product: CommercialProductInput,
    units: CommercialUnitInput[],
    settings: CommercialSettingsInput | null,
  ): CommercialCondition[] {
    const statusCounts: Record<string, number> = {};
    for (const unit of units) statusCounts[unit.status] = (statusCounts[unit.status] ?? 0) + 1;
    const availableUnits = units.filter((unit) => unit.status === 'available');
    const currencyValid = settings !== null && /^[A-Z]{3}$/.test(settings.currency);
    const validPricedUnits = !currencyValid
      ? []
      : availableUnits.filter((unit) => unit.currency === settings.currency && parsePrice(unit.price) !== null);
    const max = settings ? parsePrice(settings.maxOnlinePrice) : null;
    const underPriceLimit = validPricedUnits.filter((unit) => {
      const price = parsePrice(unit.price);
      return price !== null && (max === null || price.minorUnits <= max.minorUnits);
    });
    const fulfillable = underPriceLimit.filter((unit) => unitFulfilment(product, unit, null).length > 0);
    const condition = (id: string, passed: boolean, message_key: string, detail: Record<string, unknown>) =>
      ({ id, passed, message_key, detail });
    return [
      condition('product_published', product.publicationStatus === 'published', 'product.unavailable',
        { publication_status: product.publicationStatus }),
      condition('not_archive_catalogue', product.salesMode !== 'archive_catalogue', 'product.archive_enquiry',
        { sales_mode: product.salesMode }),
      condition('available_stock_unit', availableUnits.length > 0,
        units.length === 0 && product.priceVisibility === 'visible' && parsePrice(product.modelPrice ?? null)
          ? 'product.enquiry' : 'product.unavailable_for_purchase',
        { units: units.length, by_status: statusCounts }),
      condition('price_visible', product.priceVisibility !== 'hidden', 'product.enquiry',
        { price_visibility: product.priceVisibility }),
      condition('valid_unit_price', settings !== null && validPricedUnits.length > 0, 'product.price_unavailable', {
        settings_present: settings !== null,
        settings_currency: settings?.currency ?? null,
        available_units_with_valid_price_in_settings_currency: validPricedUnits.length,
      }),
      condition('direct_purchase_mode', product.salesMode !== 'enquiry_only', 'product.enquiry',
        { sales_mode: product.salesMode }),
      condition('sales_settings_ready', settings?.ready === true, 'product.configuration_unavailable',
        { ready: settings?.ready ?? null }),
      condition('product_type_allowed', settings !== null && permittedProductType(product, settings),
        'product.not_available_online', {
          product_type: product.productType,
          jewellery_type_code: product.jewelleryTypeCode,
          allowed_product_types: settings?.allowedProductTypes ?? [],
          allowed_jewellery_type_codes: settings?.allowedJewelleryTypeCodes ?? [],
        }),
      condition('under_online_price_limit', underPriceLimit.length > 0, 'product.online_price_limit', {
        max_online_price: max?.amount ?? null,
        priced_units: validPricedUnits.length,
        units_under_limit: underPriceLimit.length,
      }),
      condition('fulfilment_available', fulfillable.length > 0, 'product.fulfilment_unavailable', {
        fulfilment_methods: product.fulfilmentMethods,
        delivery_scope: product.deliveryScope,
        delivery_locality_count: product.deliveryLocalityIds.length,
        pickup_location_codes: product.pickupLocationCodes,
        candidate_unit_locations: underPriceLimit.map((unit) => unit.locationCode),
        fulfillable_units: fulfillable.length,
      }),
    ];
  }

  evaluateExactUnit(
    product: CommercialProductInput,
    unit: CommercialUnitInput,
    settings: CommercialSettingsInput | null,
    context: FulfilmentContext,
  ): EvaluatedUnit | null {
    if (
      settings === null ||
      !settings.ready ||
      product.publicationStatus !== 'published' ||
      product.salesMode !== 'direct_purchase' ||
      product.priceVisibility !== 'visible' ||
      !permittedProductType(product, settings) ||
      unit.status !== 'available'
    ) {
      return null;
    }
    const price = parsePrice(unit.price);
    const ceiling = parsePrice(settings.maxOnlinePrice);
    if (
      price === null ||
      unit.currency !== settings.currency ||
      (ceiling !== null && price.minorUnits > ceiling.minorUnits)
    ) {
      return null;
    }
    const methods = unitFulfilment(product, unit, context);
    if (methods.length === 0) {
      return null;
    }
    return {
      unit,
      price: { amount: price.amount, currency: settings.currency },
      facts: factsFor(unit),
      fulfilment_options: optionsFor(product, [unit], context),
    };
  }

  evaluateCatalogueFilterUnit(
    product: CommercialProductInput,
    unit: CommercialUnitInput,
    settings: CommercialSettingsInput | null,
    context: FulfilmentContext,
  ): CatalogueFilterUnit | null {
    if (
      settings === null ||
      product.publicationStatus !== 'published' ||
      product.salesMode === 'archive_catalogue' ||
      product.priceVisibility !== 'visible' ||
      unit.status !== 'available' ||
      !/^[A-Z]{3}$/.test(settings.currency)
    ) {
      return null;
    }
    const price = parsePrice(unit.price);
    if (price === null || unit.currency !== settings.currency) {
      return null;
    }
    const max = parsePrice(settings.maxOnlinePrice);
    return {
      unitId: unit.id,
      amount: price.amount,
      currency: settings.currency,
      fulfilmentMethods:
        max !== null && price.minorUnits > max.minorUnits
          ? []
          : unitFulfilment(product, unit, context),
    };
  }

  private enquiry(
    messageKey: string,
    price: CommercialResult['display_price'] = null,
    options: FulfilmentOptions = EMPTY_FULFILMENT,
  ): CommercialResult {
    return {
      is_visible: true,
      display_price: price,
      primary_action: 'enquiry',
      message_key: messageKey,
      fulfilment_options: options,
      can_submit_order: false,
    };
  }
}
