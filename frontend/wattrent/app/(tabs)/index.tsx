import React, { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Image, RefreshControl, Text, View, ScrollView, TouchableOpacity } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useRouter } from 'expo-router';
import { useColorScheme } from '~/lib/useColorScheme';
import { useTranslation } from '@/hooks/useTranslation';
import AdBanner from '@/components/AdBanner';
import RentalSelector from '@/components/RentalSelector';
import ExpenseTrend, { metricColors } from '@/components/ExpenseTrend';
import { useRentals } from '@/lib/rentals';
import apiService from '@/services/api';
import { Bill } from '@/types';
import { buildExpenseAnalytics, ExpenseAnalytics, ExpenseMetric, monthlyExpenseChange } from '@/lib/expenses';
import { formatMoney } from '@/lib/format';
import { formatPeriod } from '@/lib/period';

export default function HomeScreen() {
  const router = useRouter();
  const { isDarkColorScheme } = useColorScheme();
  const { t, currentLanguage } = useTranslation();
  const { selection, readOnly, select } = useRentals();
  const [year, setYear] = useState(new Date().getFullYear());
  const [metric, setMetric] = useState<ExpenseMetric>('electricity');
  const [selectedMonth, setSelectedMonth] = useState(new Date().getMonth());
  const [report, setReport] = useState<{ key: string; analytics: ExpenseAnalytics; bills: Bill[]; updatedAt: Date } | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<string | null>(null);
  const sequence = useRef(0);
  const loadedKey = useRef('');
  const key = `${selection}:${year}`;

  const load = useCallback(async () => {
    const request = ++sequence.current;
    const targetKey = `${selection}:${year}`;
    setLoading(true);
    setFailure(null);
    try {
      const response = await apiService.getExpenseReport(year, selection);
      const analytics = buildExpenseAnalytics(response.bills, year);
      if (request !== sequence.current) return;
      if (loadedKey.current !== targetKey) {
        const latest = analytics.months.findLastIndex(month => month.count > 0);
        setSelectedMonth(latest >= 0 ? latest : new Date().getMonth());
      }
      loadedKey.current = targetKey;
      setReport({ key: targetKey, analytics, bills: response.bills, updatedAt: new Date() });
    } catch (error) {
      if (request !== sequence.current) return;
      setFailure(error instanceof Error && error.message === 'reports.invalidData' ? 'reports.invalidData' : 'reports.loadFailed');
      setReport(null);
    } finally {
      if (request === sequence.current) setLoading(false);
    }
  }, [selection, year]);

  useFocusEffect(useCallback(() => {
    void load();
    return () => { sequence.current += 1; };
  }, [load]));

  const data = report?.key === key ? report.analytics : null;
  const current = data?.months[selectedMonth];
  const change = current ? monthlyExpenseChange(current, data?.months[selectedMonth - 1]) : null;
  const accent = isDarkColorScheme ? '#22d3ee' : '#0891b2';
  const muted = isDarkColorScheme ? '#a1a1aa' : '#52525b';
  const money = (value?: number) => value === undefined ? t('reports.unavailable') : formatMoney(value, currentLanguage);
  const monthBills = report?.key === key ? report.bills.filter(bill => bill.period === current?.period).slice(0, 5) : [];
  const isPending = loading || (!data && !failure);

  return (
    <SafeAreaView className="flex-1 bg-background" edges={['top']}>
      <ScrollView className="flex-1" showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingBottom: 32 }}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor={accent} />}>
        <View className="px-5 pt-4 gap-5" style={{ width: '100%', maxWidth: 1180, alignSelf: 'center' }}>
          <View className="flex-row items-center gap-3">
            <Image source={require('../../assets/icon.png')} style={{ width: 34, height: 34, borderRadius: 8 }} />
            <View className="flex-1 gap-1"><Text className="text-xl font-bold text-foreground" style={{ fontFamily: 'SpaceMono' }}>WattRent</Text>
              <Text className="text-xs text-muted-foreground">{t('reports.title')}</Text></View>
            <TouchableOpacity accessibilityLabel={t('home.captureMeter')} disabled={readOnly && selection !== 'all'}
              onPress={() => router.push('/(tabs)/capture')} className="bg-primary rounded-lg p-3">
              <Ionicons name="camera-outline" size={22} color="#ffffff" />
            </TouchableOpacity>
          </View>
          <RentalSelector />
          <View className="flex-row items-center justify-between gap-3">
            <View className="gap-1"><Text className="text-xs text-muted-foreground">{t('reports.billYear')}</Text>
              <Text className="text-base font-semibold text-foreground">{t('reports.annualOverview')}</Text></View>
            <View className="flex-row items-center gap-3">
              <TouchableOpacity disabled={year <= 1900 || loading} onPress={() => setYear(value => value - 1)} accessibilityLabel={t('reports.previousYear')} className="p-2">
                <Ionicons name="chevron-back" size={20} color={accent} /></TouchableOpacity>
              <Text className="text-base text-foreground" style={{ fontFamily: 'SpaceMono' }}>{year}</Text>
              <TouchableOpacity disabled={year >= new Date().getFullYear() + 1 || loading} onPress={() => setYear(value => value + 1)} accessibilityLabel={t('reports.nextYear')} className="p-2">
                <Ionicons name="chevron-forward" size={20} color={accent} /></TouchableOpacity>
            </View>
          </View>
          {failure ? <View className="gap-3 border-l-2 border-destructive pl-4 py-4">
            <Text accessibilityRole="alert" className="text-base text-foreground">{t(failure)}</Text>
            <TouchableOpacity onPress={load} className="flex-row items-center gap-2"><Ionicons name="refresh" size={18} color={accent} /><Text className="text-primary font-semibold">{t('common.retry')}</Text></TouchableOpacity>
          </View> : <>
            <View className="border-b border-border pb-5 gap-3">
              <View className="flex-row items-center gap-2"><View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: accent }} />
                <Text className="text-xs font-semibold text-muted-foreground">{t('reports.annualBilled')} · TWD</Text></View>
              <Text adjustsFontSizeToFit minimumFontScale={0.6} numberOfLines={1} className="font-bold text-foreground"
                style={{ fontSize: 36, fontFamily: 'SpaceMono' }}>{money(data?.count ? data.total : undefined)}</Text>
              <View className="flex-row items-center justify-between gap-2">
                <Text className="text-xs text-muted-foreground">{t('reports.coverage', { count: data?.count ?? 0, months: data?.coveredMonths ?? 0 })}</Text>
                {isPending ? <ActivityIndicator size="small" color={accent} /> : <Text className="text-xs text-muted-foreground">{t('reports.updated', { time: report?.updatedAt.toLocaleTimeString(currentLanguage, { hour: '2-digit', minute: '2-digit' }) })}</Text>}
              </View>
              <View className="flex-row gap-1">{Array.from({ length: 12 }, (_unused, index) => <View key={index}
                style={{ height: 4, flex: 1, backgroundColor: data?.months[index].count ? accent : isDarkColorScheme ? '#27272a' : '#d4d4d8' }} />)}</View>
            </View>
            <View className="flex-row flex-wrap gap-4">
              {([
                { name: 'electricity', value: data?.electricity, color: metricColors.electricity[isDarkColorScheme ? 'dark' : 'light'], icon: 'flash-outline' },
                { name: 'rent', value: data?.rent, color: metricColors.rent[isDarkColorScheme ? 'dark' : 'light'], icon: 'home-outline' },
                { name: 'paid', value: data?.paid, color: isDarkColorScheme ? '#4ade80' : '#15803d', icon: 'checkmark-circle-outline' },
                { name: 'unpaid', value: data?.unpaid, color: isDarkColorScheme ? '#fb7185' : '#be123c', icon: 'time-outline' },
              ] as const).map(item => <View key={item.name} className="gap-2 py-2 pl-3" style={{ flex: 1, flexBasis: 140, minWidth: 130, borderLeftWidth: 2, borderLeftColor: item.color }}>
                <View className="flex-row items-center gap-2"><Ionicons name={item.icon} size={15} color={item.color} /><Text className="text-xs text-muted-foreground">{t(`reports.${item.name}`)}</Text></View>
                <Text numberOfLines={1} adjustsFontSizeToFit className="text-lg font-semibold text-foreground" style={{ fontFamily: 'SpaceMono' }}>{money(data?.count ? item.value : undefined)}</Text>
              </View>)}
            </View>
            {data?.count ? <>
              <View className="gap-6 lg:flex-row">
                <View className="flex-1 gap-4" style={{ minWidth: 0 }}>
                  <View className="flex-row items-center justify-between"><Text className="text-lg font-bold text-foreground">{t('reports.trend')}</Text><Text className="text-xs text-muted-foreground">TWD</Text></View>
                  <View className="flex-row gap-2">{(['electricity', 'rent', 'total'] as const).map(value => <TouchableOpacity key={value}
                    accessibilityRole="tab" accessibilityState={{ selected: metric === value }} onPress={() => setMetric(value)}
                    className={`flex-1 rounded-md border py-2 items-center ${metric === value ? 'bg-card border-primary' : 'border-border'}`}>
                    <Text className="text-sm font-semibold" style={{ color: metricColors[value][isDarkColorScheme ? 'dark' : 'light'] }}>{t(`reports.${value}`)}</Text>
                  </TouchableOpacity>)}</View>
                  <ExpenseTrend months={data.months} metric={metric} selectedMonth={selectedMonth} onSelect={setSelectedMonth} />
                </View>
                <View className="gap-4 border-t border-border pt-4 lg:w-80">
                  <View className="flex-row items-center justify-between gap-2">
                    <TouchableOpacity disabled={selectedMonth <= 0} onPress={() => setSelectedMonth(value => value - 1)} accessibilityLabel={t('reports.previousMonth')} className="p-2"><Ionicons name="chevron-back" size={19} color={accent} /></TouchableOpacity>
                    <Text className="text-base font-semibold text-foreground">{formatPeriod(current!.period, currentLanguage)}</Text>
                    <TouchableOpacity disabled={selectedMonth >= 11} onPress={() => setSelectedMonth(value => value + 1)} accessibilityLabel={t('reports.nextMonth')} className="p-2"><Ionicons name="chevron-forward" size={19} color={accent} /></TouchableOpacity>
                  </View>
                  {current!.count ? <>
                    <View className="flex-row gap-3">{(['electricity', 'rent', 'total'] as const).map(value => <View key={value} className="flex-1 gap-2">
                      <Text className="text-xs text-muted-foreground" style={{ minHeight: 32 }}>{t(`reports.${value}`)}</Text>
                      <Text adjustsFontSizeToFit numberOfLines={1} className="text-base font-bold text-foreground" style={{ fontFamily: 'SpaceMono' }}>{money(current![value])}</Text>
                    </View>)}</View>
                    <View className="border-y border-border py-3 gap-1">
                      <Text className="text-xs text-muted-foreground">{t('reports.electricityChange')}</Text>
                      <Text className="text-base font-semibold text-foreground">{change ? `${change.amount > 0 ? '+' : change.amount < 0 ? '-' : ''}${money(Math.abs(change.amount))}${change.percentage !== null ? ` (${change.percentage > 0 ? '+' : ''}${change.percentage.toFixed(1)}%)` : ''}` : t('reports.noComparison')}</Text>
                    </View>
                    <Text className="text-xs text-muted-foreground">{t('reports.monthRecords', { count: current!.count, usage: current!.usage })}</Text>
                    {monthBills.map(bill => <TouchableOpacity key={`${bill.rentalId}:${bill.id}`} className="flex-row items-center gap-3 py-2" onPress={() => router.push({ pathname: '/bill/[id]', params: { id: bill.id, rentalId: bill.rentalId ?? 'personal' } })}>
                      <View className="flex-1 gap-1"><Text className="text-sm text-foreground" numberOfLines={1}>{bill.rentalName ?? t('rentals.personal')}</Text><Text className="text-xs text-muted-foreground">{t(bill.paidAt ? 'history.paid' : 'history.pendingPayment')}</Text></View>
                      <Text className="text-sm font-semibold text-foreground">{money(bill.totalAmount)}</Text><Ionicons name="chevron-forward" size={16} color={muted} />
                    </TouchableOpacity>)}
                  </> : <Text className="text-sm text-muted-foreground py-5">{t('reports.emptyMonth')}</Text>}
                </View>
              </View>
              <View className="gap-4 border-t border-border pt-5">
                <Text className="text-lg font-bold text-foreground">{t('reports.bySpace')}</Text>
                {data.rentals.map((rental, index) => <TouchableOpacity key={rental.id} onPress={() => select(rental.id)} className="gap-2 py-2">
                  <View className="flex-row items-center gap-3"><Text className="text-xs text-muted-foreground" style={{ fontFamily: 'SpaceMono' }}>{String(index + 1).padStart(2, '0')}</Text>
                    <Text numberOfLines={1} className="flex-1 text-sm font-semibold text-foreground">{rental.name ?? t('rentals.personal')}</Text><Text className="text-sm text-foreground" style={{ fontFamily: 'SpaceMono' }}>{money(rental.total)}</Text></View>
                  <View className="h-1 bg-border"><View style={{ height: 4, width: `${data.total > 0 ? rental.total / data.total * 100 : 0}%`, backgroundColor: [accent, metricColors.rent[isDarkColorScheme ? 'dark' : 'light'], metricColors.total[isDarkColorScheme ? 'dark' : 'light']][index % 3] }} /></View>
                </TouchableOpacity>)}
              </View>
            </> : !isPending && <View className="items-center gap-3 py-10">
              <Ionicons name="stats-chart-outline" size={44} color={accent} /><Text className="text-base font-semibold text-foreground">{t('reports.emptyYear', { year })}</Text>
              <TouchableOpacity onPress={() => router.push('/(tabs)/capture')} className="flex-row items-center gap-2 py-3"><Ionicons name="camera-outline" size={20} color={accent} /><Text className="text-primary font-semibold">{t('home.captureMeter')}</Text></TouchableOpacity>
            </View>}
          </>}
          <View className="flex-row gap-5 border-t border-border py-4">
            <TouchableOpacity onPress={() => router.push('/(tabs)/history')} className="flex-row items-center gap-2 py-2"><Ionicons name="receipt-outline" size={19} color={accent} /><Text className="font-semibold text-primary">{t('home.billHistory')}</Text></TouchableOpacity>
            <TouchableOpacity onPress={() => router.push('/(tabs)/settings')} className="flex-row items-center gap-2 py-2"><Ionicons name="settings-outline" size={19} color={accent} /><Text className="font-semibold text-primary">{t('home.settings')}</Text></TouchableOpacity>
          </View>
        </View>
      </ScrollView>
      <AdBanner />
    </SafeAreaView>
  );
}
