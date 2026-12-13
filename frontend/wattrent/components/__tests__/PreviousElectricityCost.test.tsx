import React from 'react';
import { render } from '@testing-library/react-native';
import PreviousElectricityCost, { findPreviousBill } from '../PreviousElectricityCost';
import { Bill } from '@/types';

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    currentLanguage: 'en',
    t: (key: string, values: Record<string, string> = {}) => {
      const translations = require('../../locales/en.json');
      const text = key.split('.').reduce((entry, part) => entry[part], translations) as string;
      return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => values[name] ?? '');
    },
  }),
}));
jest.mock('@/lib/period', () => ({ formatPeriod: (period: string) => period }));

const bill = (id: string, createdAt: string): Bill => ({
  id, createdAt, period: '2026-01', meterReading: 100, previousReading: 0,
  electricityUsage: 100, electricityRate: 4, electricityCost: 400,
  rent: 8000, totalAmount: 8400,
});

describe('electricity cost comparison', () => {
  it('labels current electricity separately from the electricity-only difference', () => {
    const previous = bill('previous', '2026-01-01T00:00:00Z');
    const screen = render(<PreviousElectricityCost previous={previous} currentCost={450} />);
    expect(screen.getByText("This period's electricity")).toBeTruthy();
    expect(screen.getByText('$450')).toBeTruthy();
    expect(screen.getByText('Electricity change vs. previous: +$50')).toBeTruthy();
  });

  it('keeps zero electricity visible and does not invent an amount for an invalid reading', () => {
    const screen = render(<PreviousElectricityCost previous={null} currentCost={0} />);
    expect(screen.getByText('$0')).toBeTruthy();
    screen.rerender(<PreviousElectricityCost previous={null} currentCost={Number.NaN} />);
    expect(screen.getByText('Awaiting reading')).toBeTruthy();
  });
});

describe('findPreviousBill', () => {
  const oldest = bill('oldest', '2026-01-01T00:00:00Z');
  const previous = bill('previous', '2026-02-01T00:00:00Z');
  const current = bill('current', '2026-03-01T00:00:00Z');
  const future = bill('future', '2026-04-01T00:00:00Z');

  it('finds the nearest earlier bill independently of list order', () => {
    const records = [future, oldest, current, previous];
    expect(findPreviousBill(current, records)).toBe(previous);
    expect(records).toEqual([future, oldest, current, previous]);
  });

  it('does not use a later bill or itself as the previous bill', () => {
    expect(findPreviousBill(oldest, [future, oldest, current])).toBeNull();
  });

  it('never compares electricity bills from different rental spaces', () => {
    const shared = { ...current, rentalId: 'room-one' };
    expect(findPreviousBill(shared, [{ ...previous, rentalId: 'room-two' }, oldest])).toBeNull();
    expect(findPreviousBill(shared, [{ ...previous, rentalId: 'room-one' }])?.id).toBe('previous');
  });

  it('handles the first bill and invalid historical timestamps', () => {
    expect(findPreviousBill(current, [])).toBeNull();
    expect(findPreviousBill(current, [bill('broken', 'invalid')])).toBeNull();
  });
});