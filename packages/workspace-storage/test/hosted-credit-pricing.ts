const credit = 1_000_000_000_000n;

export const hostedCreditPricingExtension = {
  name: 'test-hosted-credit-pricing',
  register(slots) {
    slots.creditPricing({ unitsPerPicoUsd: 150n, round: units => ((units + credit - 1n) / credit) * credit });
  },
};
