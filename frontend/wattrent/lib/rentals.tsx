import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import apiService from '@/services/api';
import { Rental } from '@/types';
import { useAuth } from '@/lib/auth';
import { setRentalSelection } from '@/lib/rentalSelection';

interface RentalContextValue {
  rentals: Rental[];
  selection: string;
  activeRental: Rental | null;
  readOnly: boolean;
  loading: boolean;
  error: string | null;
  select(selection: string): void;
  refresh(): Promise<Rental[]>;
}

const RentalContext = createContext<RentalContextValue | null>(null);

function RentalSession({ userId, children }: { userId: string | null; children: React.ReactNode }) {
  const [selection, setSelection] = useState(() => {
    setRentalSelection('personal');
    return 'personal';
  });
  const [rentals, setRentals] = useState<Rental[]>([]);
  const [loading, setLoading] = useState(Boolean(userId));
  const [initialized, setInitialized] = useState(!userId);
  const [error, setError] = useState<string | null>(null);
  const selectionRef = useRef(selection);
  const rentalsRef = useRef(rentals);
  const alive = useRef(true);
  const sequence = useRef(0);
  const storageKey = `wattrent:rental-selection:${userId ?? 'anonymous'}`;

  const select = useCallback((value: string) => {
    if (!alive.current) return;
    if (value !== 'personal' && value !== 'all' && !rentalsRef.current.some(rental => rental.id === value)) {
      throw new Error('errors.rental.forbidden');
    }
    selectionRef.current = value;
    setRentalSelection(value);
    setSelection(value);
    if (userId) void AsyncStorage.setItem(storageKey, value).catch(() => undefined);
  }, [storageKey, userId]);

  const refresh = useCallback(async () => {
    if (!userId) return [];
    const request = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      const spaces = await apiService.getRentals();
      if (!alive.current || request !== sequence.current) return spaces;
      rentalsRef.current = spaces;
      setRentals(spaces);
      if (selectionRef.current !== 'all' && selectionRef.current !== 'personal' &&
          !spaces.some(space => space.id === selectionRef.current)) {
        select('personal');
        setError('errors.rental.access_lost');
      }
      return spaces;
    } catch (failure) {
      if (alive.current && request === sequence.current) setError('errors.rental.service_unavailable');
      throw failure;
    } finally {
      if (alive.current && request === sequence.current) setLoading(false);
    }
  }, [select, userId]);

  useEffect(() => {
    alive.current = true;
    void (async () => {
      const saved = userId ? await AsyncStorage.getItem(storageKey).catch(() => null) : null;
      try {
        const spaces = await refresh();
        if (alive.current && saved && (saved === 'personal' || saved === 'all' || spaces.some(space => space.id === saved))) select(saved);
      } catch {
        if (alive.current) select('personal');
      } finally {
        if (alive.current) setInitialized(true);
      }
    })();
    return () => { alive.current = false; sequence.current += 1; };
  }, [refresh, select, storageKey, userId]);

  const activeRental = rentals.find(rental => rental.id === selection) ?? null;
  if (!initialized) return <View className="flex-1 items-center justify-center bg-background"><ActivityIndicator /></View>;
  return (
    <RentalContext.Provider value={{ rentals, selection, activeRental,
      readOnly: selection === 'all' || activeRental?.role === 'viewer' || Boolean(activeRental?.archivedAt || activeRental?.deleting),
      loading, error, select, refresh }}>
      {children}
    </RentalContext.Provider>
  );
}

export function RentalProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  return <RentalSession key={user?.uid ?? 'anonymous'} userId={user?.uid ?? null}>{children}</RentalSession>;
}

export function useRentals(): RentalContextValue {
  const value = useContext(RentalContext);
  if (!value) throw new Error('useRentals requires RentalProvider');
  return value;
}