import { Advertiser, Campaign, Creative } from '../domain/types';

export const sampleAdvertisers: Advertiser[] = [
  { id: 'adv-001', name: 'Nike',    isActive: true  },
  { id: 'adv-002', name: 'Samsung', isActive: true  },
  { id: 'adv-003', name: 'Spotify', isActive: false }, // paused advertiser
];

export const sampleCampaigns: Campaign[] = [
  {
    id: 'camp-001',
    advertiserId: 'adv-001',
    name: 'Nike Spring Sale — US Mobile',
    isActive: true,
    targetingRule: {
      countries:   ['US', 'CA'],
      deviceTypes: ['mobile'],
      adSizes:     ['320x50', '300x250'],
      exchanges:   ['appnexus', 'openx'],
      formats:     ['banner'],
    },
    budgetDailyUsd:     5_000,
    targetCpc:          1.20,
    maxBidCpm:          8.00,
    floorPriceCpm:      0.50,
    priority:           8,
    creativeIds:        ['cr-001', 'cr-002'],
    frequencyCapPerDay: 5,
  },
  {
    id: 'camp-002',
    advertiserId: 'adv-002',
    name: 'Samsung Galaxy — US Desktop',
    isActive: true,
    targetingRule: {
      countries:   ['US'],
      deviceTypes: ['desktop'],
      adSizes:     ['728x90', '300x250'],
      exchanges:   ['appnexus', 'rubicon'],
      formats:     ['banner'],
    },
    budgetDailyUsd:     10_000,
    targetCpc:          2.00,
    maxBidCpm:          12.00,
    floorPriceCpm:      0.80,
    priority:           9,
    creativeIds:        ['cr-003'],
    frequencyCapPerDay: 3,
  },
  {
    id: 'camp-003',
    advertiserId: 'adv-001',
    name: 'Nike Running — Global Mobile',
    isActive: true,
    targetingRule: {
      countries:   ['US', 'UK', 'DE', 'FR'],
      deviceTypes: ['mobile', 'tablet'],
      adSizes:     ['300x250', '320x50'],
      exchanges:   ['appnexus', 'openx', 'pubmatic'],
      formats:     ['banner'],
    },
    budgetDailyUsd:     3_000,
    targetCpc:          0.90,
    maxBidCpm:          6.00,
    floorPriceCpm:      0.40,
    priority:           6,
    creativeIds:        ['cr-004'],
    frequencyCapPerDay: 8,
  },
  {
    // Inactive advertiser — will be eliminated by dynamic filter
    id: 'camp-004',
    advertiserId: 'adv-003',
    name: 'Spotify Premium — US',
    isActive: true,
    targetingRule: {
      countries:   ['US'],
      deviceTypes: ['mobile', 'desktop'],
      adSizes:     ['300x250'],
      exchanges:   ['appnexus'],
      formats:     ['banner'],
    },
    budgetDailyUsd:     2_000,
    targetCpc:          1.50,
    maxBidCpm:          10.00,
    floorPriceCpm:      0.60,
    priority:           5,
    creativeIds:        ['cr-005'],
    frequencyCapPerDay: 4,
  },
];

export const sampleCreatives: Creative[] = [
  { id: 'cr-001', advertiserId: 'adv-001', campaignId: 'camp-001', adSize: '320x50',  format: 'banner', url: 'https://cdn.nike.com/cr-001.jpg'    },
  { id: 'cr-002', advertiserId: 'adv-001', campaignId: 'camp-001', adSize: '300x250', format: 'banner', url: 'https://cdn.nike.com/cr-002.jpg'    },
  { id: 'cr-003', advertiserId: 'adv-002', campaignId: 'camp-002', adSize: '728x90',  format: 'banner', url: 'https://cdn.samsung.com/cr-003.jpg' },
  { id: 'cr-004', advertiserId: 'adv-001', campaignId: 'camp-003', adSize: '300x250', format: 'banner', url: 'https://cdn.nike.com/cr-004.jpg'    },
  { id: 'cr-005', advertiserId: 'adv-003', campaignId: 'camp-004', adSize: '300x250', format: 'banner', url: 'https://cdn.spotify.com/cr-005.jpg' },
];
