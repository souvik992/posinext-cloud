import type { PublishedMenu } from '../../contract/src/menu.ts';
import { HubError } from './hub.ts';

const DELIVERY = ['delivery'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function ownlyMenu(menu: PublishedMenu, restaurantId: string, imageBase: string, defaultImage?: string) {
  const taxes = new Map<string, { id: string; name: string; description: string; value: number; fulfillmentModes: string[] }>();
  const taxIdsFor = (rateBp: number) => rateBp > 0 ? ['CGST', 'SGST'].map((name) => {
    const id = `${name}-${rateBp}`;
    taxes.set(id, { id, name, description: name, value: rateBp / 200, fulfillmentModes: DELIVERY });
    return id;
  }) : [];
  const categoryIds = new Set(menu.categories.map((c) => c.id));
  const uncategorised = { id: 'ownly-other', name: 'Other', sort: menu.categories.length };
  const stock: Record<string, boolean> = Object.create(null);
  const groups = new Set<string>();
  const itemsByCategory = new Map<string, ReturnType<typeof buildItem>[]>();
  function buildItem(item: PublishedMenu['items'][number], categoryId: string, sortOrder: number) {
    const imageUrl = item.image ? `${imageBase}/${encodeURIComponent(item.image)}` : defaultImage;
    if (!imageUrl) throw new HubError('OWNLY_PHOTO', `Add a menu photo for ${item.name} before sending the Ownly menu.`);
    return {
      id: item.id, categoryId, name: item.name, description: item.description || undefined, imageUrl,
      price: item.price / 100, foodType: item.isVeg ? 'veg' : 'non veg', inStock: item.available,
      addOnGroupIds: item.modifierGroupIds, fulfillmentModes: DELIVERY, sortOrder,
      billComponents: { charges: [], taxIds: taxIdsFor(item.rateBp) },
    };
  }
  for (const item of menu.items) {
    const categoryId = item.categoryId && categoryIds.has(item.categoryId) ? item.categoryId : uncategorised.id;
    const items = itemsByCategory.get(categoryId) ?? [];
    items.push(buildItem(item, categoryId, items.length + 1));
    itemsByCategory.set(categoryId, items);
    stock[item.id] = item.available;
    for (const group of item.modifierGroupIds) groups.add(group);
  }
  const categories = [...menu.categories, uncategorised].filter((c) => itemsByCategory.has(c.id)).map((c) => ({
    id: c.id, name: c.name, sortOrder: c.sort + 1, items: itemsByCategory.get(c.id)!,
  }));
  const addOnGroups = menu.modifierGroups.filter((g) => groups.has(g.id)).map((g, i) => ({
    id: g.id, name: g.name, minimumNeeded: g.minSelect, maximumAllowed: g.maxSelect, sortOrder: i + 1,
    addOns: g.modifiers.map((m, j) => ({
      id: m.id, name: m.name, price: m.price / 100, inStock: true,
      foodType: 'Non-Veg', fulfillmentModes: DELIVERY, sortOrder: j + 1,
    })),
  }));
  const charges = menu.serviceability.packagingFee > 0 && menu.feeTax ? [{
    id: 'packing', name: 'Packing Charge', description: 'Packing Charge', value: menu.serviceability.packagingFee / 100,
    type: 'FIXED', fulfillmentModes: DELIVERY, taxes: taxIdsFor(menu.feeTax.rateBp),
  }] : [];
  const days = Object.entries(menu.serviceability.hours).map(([day, slots]) => ({
    day: DAYS[Number(day)], slots: slots.map(({ open, close }) => ({ startTime: open, endTime: close })),
  }));
  const location = menu.serviceability.location;
  return {
    stock,
    body: {
      restaurant: { id: restaurantId, minPrepTime: menu.options.ownlyPrepMinutes, timings: 'opening-hours' },
      categories, variantGroups: [], variants: [], addOnGroups, timings: [{ id: 'opening-hours', days }],
      billComponents: { charges, taxes: [...taxes.values()] },
      orderBillComponents: { charges: charges.map((c) => c.id) },
      ...(location ? { meta: { rxLocation: { latitude: String(location.lat), longitude: String(location.lng) } } } : {}),
    },
  };
}
