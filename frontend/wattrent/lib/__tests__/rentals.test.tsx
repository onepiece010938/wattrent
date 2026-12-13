import React from 'react';
import { Text } from 'react-native';
import { act, render, waitFor } from '@testing-library/react-native';
import { RentalProvider, useRentals } from '../rentals';
import { getRentalSelection } from '../rentalSelection';
import apiService from '@/services/api';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Rental } from '@/types';

let mockUser = { uid: 'alice' };
jest.mock('@/lib/auth', () => ({ useAuth: () => ({ user: mockUser }) }));
jest.mock('@/services/api', () => ({ __esModule: true, default: { getRentals: jest.fn() } }));

let context: ReturnType<typeof useRentals>;
function Probe() {
  context = useRentals();
  return <Text>{context.selection}</Text>;
}
const rental = { id: 'room-one', name: 'Room One', role: 'editor', ownerUid: 'owner', memberCount: 2, createdAt: '2026-01-01' } as Rental;

describe('rental session selection', () => {
  beforeEach(async () => {
    mockUser = { uid: 'alice' };
    await AsyncStorage.clear();
    jest.mocked(apiService.getRentals).mockResolvedValue([rental]);
  });

  it('switches scopes and resets to personal when membership is revoked', async () => {
    const screen = render(<RentalProvider><Probe /></RentalProvider>);
    await screen.findByText('personal');
    act(() => context.select('room-one'));
    expect(getRentalSelection()).toBe('room-one');
    expect(context.readOnly).toBe(false);
    jest.mocked(apiService.getRentals).mockResolvedValue([]);
    await act(async () => { await context.refresh(); });
    expect(getRentalSelection()).toBe('personal');
    expect(context.error).toBe('errors.rental.access_lost');
  });

  it('does not reuse another account selection', async () => {
    const screen = render(<RentalProvider><Probe /></RentalProvider>);
    await screen.findByText('personal');
    act(() => context.select('room-one'));
    mockUser = { uid: 'bob' };
    jest.mocked(apiService.getRentals).mockResolvedValue([]);
    screen.rerender(<RentalProvider><Probe /></RentalProvider>);
    await waitFor(() => expect(context.selection).toBe('personal'));
    expect(getRentalSelection()).toBe('personal');
  });

  it('treats aggregate and viewer scopes as read-only', async () => {
    jest.mocked(apiService.getRentals).mockResolvedValue([{ ...rental, role: 'viewer' }]);
    const screen = render(<RentalProvider><Probe /></RentalProvider>);
    await screen.findByText('personal');
    act(() => context.select('room-one'));
    expect(context.readOnly).toBe(true);
    act(() => context.select('all'));
    expect(context.readOnly).toBe(true);
  });
});