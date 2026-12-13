import React, { useId, useState } from 'react';
import { TouchableOpacity, View } from 'react-native';
import Svg, { Circle, Defs, G, LinearGradient, Line, Path, Stop, Text as SvgText } from 'react-native-svg';
import { area, curveMonotoneX, line } from 'd3-shape';
import { ExpenseMetric, MonthExpense } from '@/lib/expenses';
import { useColorScheme } from '@/lib/useColorScheme';
import { useTranslation } from '@/hooks/useTranslation';

export const metricColors = {
  electricity: { light: '#0891b2', dark: '#22d3ee' },
  rent: { light: '#15803d', dark: '#4ade80' },
  total: { light: '#b45309', dark: '#fbbf24' },
};

export default function ExpenseTrend({ months, metric, selectedMonth, onSelect }: {
  months: MonthExpense[];
  metric: ExpenseMetric;
  selectedMonth: number;
  onSelect(month: number): void;
}) {
  const [width, setWidth] = useState(340);
  const gradient = useId().replace(/:/g, '');
  const { isDarkColorScheme } = useColorScheme();
  const { t, currentLanguage } = useTranslation();
  const color = metricColors[metric][isDarkColorScheme ? 'dark' : 'light'];
  const grid = isDarkColorScheme ? '#27272a' : '#dfe4ea';
  const label = isDarkColorScheme ? '#a1a1aa' : '#52525b';
  const left = 54;
  const right = Math.max(left + 1, width - 12);
  const top = 14;
  const bottom = 200;
  const peak = Math.max(1, ...months.filter(month => month.count > 0).map(month => month[metric]));
  const magnitude = 10 ** Math.floor(Math.log10(peak));
  const ceiling = Math.ceil(peak * 1.12 / magnitude) * magnitude;
  const horizontal = (index: number) => left + index / 11 * (right - left);
  const vertical = (value: number) => bottom - value / ceiling * (bottom - top);
  const hasRecord = (month: MonthExpense) => month.count > 0;
  const curve = line<MonthExpense>().defined(hasRecord)
    .x(month => horizontal(month.month - 1)).y(month => vertical(month[metric])).curve(curveMonotoneX)(months);
  const fill = area<MonthExpense>().defined(hasRecord).x(month => horizontal(month.month - 1))
    .y0(bottom).y1(month => vertical(month[metric])).curve(curveMonotoneX)(months);
  const compact = new Intl.NumberFormat(currentLanguage, { notation: 'compact', maximumFractionDigits: 1 });
  const selected = months[selectedMonth];

  return (
    <View style={{ height: 236, width: '100%', overflow: 'hidden' }} onLayout={event => setWidth(Math.max(100, event.nativeEvent.layout.width))}>
      <Svg width={width} height={236} viewBox={`0 0 ${width} 236`} accessibilityLabel={t('reports.trendChart')}>
        <Defs><LinearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <Stop offset="0" stopColor={color} stopOpacity={0.24} /><Stop offset="1" stopColor={color} stopOpacity={0.01} />
        </LinearGradient></Defs>
        {[0, 0.25, 0.5, 0.75, 1].map(fraction => <G key={fraction}>
          <Line x1={left} x2={right} y1={vertical(fraction * ceiling)} y2={vertical(fraction * ceiling)} stroke={grid} strokeDasharray="3 6" />
          <SvgText x={left - 10} y={vertical(fraction * ceiling) + 4} textAnchor="end" fontSize={10} fill={label}>
            {compact.format(fraction * ceiling)}
          </SvgText>
        </G>)}
        {fill && <Path d={fill} fill={`url(#${gradient})`} />}
        {curve && <Path d={curve} fill="none" stroke={color} strokeWidth={3} strokeLinecap="round" />}
        {selected?.count > 0 && <Line x1={horizontal(selectedMonth)} x2={horizontal(selectedMonth)}
          y1={top} y2={bottom} stroke={color} strokeOpacity={0.45} strokeDasharray="3 4" />}
        {months.map((month, index) => <G key={month.period}>
          {month.count > 0 && <Circle cx={horizontal(index)} cy={vertical(month[metric])}
            r={index === selectedMonth ? 5 : 3.5} fill={color} stroke={isDarkColorScheme ? '#09090b' : '#ffffff'} strokeWidth={2} />}
          <SvgText x={horizontal(index)} y={224} textAnchor="middle" fontSize={11}
            fontWeight={index === selectedMonth ? '700' : '400'} fill={index === selectedMonth ? color : label}>{month.month}</SvgText>
        </G>)}
      </Svg>
      <View style={{ position: 'absolute', top, bottom: 0, left: left - (right - left) / 22,
        width: (right - left) / 11 * 12, flexDirection: 'row' }}>
        {months.map((month, index) => <TouchableOpacity key={month.period} style={{ flex: 1 }}
          accessibilityRole="button" accessibilityLabel={t('reports.selectMonth', { period: month.period })}
          accessibilityState={{ selected: selectedMonth === index }} activeOpacity={1} onPress={() => onSelect(index)} />)}
      </View>
    </View>
  );
}