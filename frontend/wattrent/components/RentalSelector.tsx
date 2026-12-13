import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Modal, Platform, ScrollView, Share, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { useRouter } from 'expo-router';
import apiService from '@/services/api';
import { useRentals } from '@/lib/rentals';
import { useAuth } from '@/lib/auth';
import { useTranslation } from '@/hooks/useTranslation';
import { useColorScheme } from '@/lib/useColorScheme';
import { RentalInvite, RentalMember } from '@/types';

export default function RentalSelector({ allowAll = true, disabled = false, beforeChange }: {
  allowAll?: boolean;
  disabled?: boolean;
  beforeChange?: () => Promise<boolean>;
}) {
  const { rentals, selection, activeRental, loading, error: rentalError, select, refresh } = useRentals();
  const { user, mode: authMode, sendVerification, refreshIdentity } = useAuth();
  const { t } = useTranslation();
  const { isDarkColorScheme } = useColorScheme();
  const router = useRouter();
  const [visible, setVisible] = useState(false);
  const [mode, setMode] = useState<'select' | 'create' | 'join'>('select');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'editor' | 'viewer'>('editor');
  const [members, setMembers] = useState<RentalMember[]>([]);
  const [invites, setInvites] = useState<RentalInvite[]>([]);
  const [issued, setIssued] = useState<{ room: string; code: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const detailSequence = useRef(0);
  const accent = isDarkColorScheme ? '#67e8f9' : '#0e7490';
  const currentName = selection === 'all' ? t('rentals.all') : activeRental?.name ?? t('rentals.personal');

  useEffect(() => { setDraftName(activeRental?.name ?? ''); }, [activeRental?.id, activeRental?.name]);

  const loadMembers = useCallback(async () => {
    const request = ++detailSequence.current;
    setMembers([]);
    setInvites([]);
    if (!activeRental) return;
    const [people, pending] = await Promise.all([
      apiService.getRentalMembers(activeRental.id),
      activeRental.role === 'owner' ? apiService.getRentalInvites(activeRental.id) : Promise.resolve([]),
    ]);
    if (request === detailSequence.current) { setMembers(people); setInvites(pending); }
  }, [activeRental?.id, activeRental?.role]);

  useEffect(() => {
    if (visible && activeRental) void loadMembers().catch(() => setFailure(t('rentals.loadFailed')));
    else { setMembers([]); setInvites([]); }
    return () => { detailSequence.current += 1; };
  }, [visible, activeRental?.id, activeRental?.role, loadMembers, t]);

  const run = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    setMessage(null);
    try { await operation(); } catch (error) {
      const key = error instanceof Error && error.message.startsWith('errors.rental.') ? error.message : 'rentals.actionFailed';
      setFailure(t(key));
    } finally { setBusy(false); }
  };

  const close = () => {
    if (busy) return;
    detailSequence.current += 1;
    setVisible(false);
    setIssued(null);
    setCode('');
    setFailure(null);
    setMessage(null);
  };

  const confirm = (title: string, operation: () => Promise<void>) => {
    if (Platform.OS === 'web') {
      if (globalThis.confirm(title)) void run(operation);
    } else Alert.alert(title, undefined, [
      { text: t('common.cancel'), style: 'cancel' },
      { text: t('common.confirm'), style: 'destructive', onPress: () => { void run(operation); } },
    ]);
  };

  const selectSpace = async (id: string, stayOpen = false) => {
    if (busy || (beforeChange && !await beforeChange())) return;
    select(id);
    setIssued(null);
    setFailure(null);
    if (!stayOpen) close();
  };

  const inputStyle = 'border border-border rounded-lg px-4 py-3 bg-card text-foreground';
  const buttonStyle = 'flex-row items-center justify-center gap-2 rounded-lg bg-primary px-4 py-3';
  const actionText = 'text-primary font-semibold text-sm';

  return (
    <>
      <TouchableOpacity disabled={disabled} accessibilityLabel={t('rentals.switch')}
        onPress={() => { setVisible(true); setMode('select'); void run(async () => { await refresh(); }); }}
        className={`flex-row items-center gap-3 border-b border-border py-3 ${disabled ? 'opacity-50' : ''}`}>
        <Ionicons name={selection === 'all' ? 'grid-outline' : 'home-outline'} size={21} color={accent} />
        <View className="flex-1">
          <Text className="text-xs text-muted-foreground">{t('rentals.scope')}</Text>
          <Text className="text-base font-semibold text-foreground" numberOfLines={1}>{currentName}</Text>
        </View>
        {loading ? <ActivityIndicator size="small" /> : <Ionicons name="chevron-down" size={18} color={accent} />}
      </TouchableOpacity>
      <Modal visible={visible} animationType="slide" onRequestClose={close}>
        <SafeAreaView className="flex-1 bg-background" edges={['top', 'bottom']}>
          <View className="flex-row items-center justify-between border-b border-border px-5 py-3">
            <Text className="text-xl font-bold text-foreground">{t('rentals.title')}</Text>
            <TouchableOpacity disabled={busy} onPress={close} accessibilityLabel={t('common.close')} className="p-2">
              <Ionicons name="close" size={25} color={accent} />
            </TouchableOpacity>
          </View>
          <View className="mx-5 my-4 flex-row rounded-lg bg-muted p-1 gap-1">
            {(['select', 'create', 'join'] as const).map(value => (
              <TouchableOpacity key={value} disabled={busy} onPress={() => { setMode(value); setFailure(null); setMessage(null); }}
                accessibilityRole="tab" accessibilityState={{ selected: mode === value }}
                className={`flex-1 items-center rounded-md px-2 py-2 ${mode === value ? 'bg-card' : ''}`}>
                <Text className={`text-sm font-semibold ${mode === value ? 'text-primary' : 'text-muted-foreground'}`}>{t(`rentals.${value}`)}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <ScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 32 }} keyboardShouldPersistTaps="handled">
            {(failure || rentalError) && <Text accessibilityRole="alert" className="text-sm text-destructive mb-3">{failure ?? t(rentalError!)}</Text>}
            {message && <Text accessibilityLiveRegion="polite" className="text-sm text-primary mb-3">{message}</Text>}
            {busy && <ActivityIndicator className="mb-3" />}
            {mode === 'create' && <View className="gap-4">
              <Text className="text-sm text-muted-foreground">{t('rentals.name')}</Text>
              <TextInput value={name} onChangeText={setName} maxLength={80} editable={!busy} className={inputStyle}
                accessibilityLabel={t('rentals.name')} placeholder={t('rentals.namePlaceholder')} />
              <TouchableOpacity disabled={busy || !name.trim()} className={buttonStyle} onPress={() => run(async () => {
                if (beforeChange && !await beforeChange()) return;
                const rental = await apiService.createRental(name.trim());
                await refresh(); select(rental.id); setName(''); setVisible(false);
                router.push('/(tabs)/settings');
              })}>
                <Ionicons name="add" size={20} color="#ffffff" /><Text className="text-primary-foreground font-semibold">{t('rentals.create')}</Text>
              </TouchableOpacity>
            </View>}
            {mode === 'join' && <View className="gap-4">
              <Text className="text-sm text-muted-foreground">{user?.email}</Text>
              <Text className="text-sm font-medium text-foreground">{t('rentals.inviteCode')}</Text>
              <View className="flex-row items-center gap-2">
                <TextInput value={code} onChangeText={setCode} editable={!busy} autoCapitalize="none" autoCorrect={false}
                  accessibilityLabel={t('rentals.inviteCode')} className={`${inputStyle} flex-1`} />
                <TouchableOpacity accessibilityLabel={t('rentals.paste')} disabled={busy} className="p-3"
                  onPress={() => run(async () => { setCode((await Clipboard.getStringAsync()).trim()); })}>
                  <Ionicons name="clipboard-outline" size={22} color={accent} />
                </TouchableOpacity>
              </View>
              {authMode === 'firebase' && !user?.emailVerified && <View className="gap-3 border-l-2 border-primary pl-3">
                <Text className="text-sm text-foreground">{t('rentals.verificationRequired')}</Text>
                <TouchableOpacity disabled={busy} onPress={() => run(async () => { await sendVerification(); setMessage(t('rentals.verificationSent')); })}>
                  <Text className={actionText}>{t('rentals.sendVerification')}</Text>
                </TouchableOpacity>
                <TouchableOpacity disabled={busy} onPress={() => run(refreshIdentity)}><Text className={actionText}>{t('rentals.refreshIdentity')}</Text></TouchableOpacity>
              </View>}
              <TouchableOpacity disabled={busy || !code.trim()} className={buttonStyle} onPress={() => run(async () => {
                if (beforeChange && !await beforeChange()) return;
                await refreshIdentity();
                const rental = await apiService.acceptRentalInvite(code.trim());
                await refresh(); select(rental.id); setCode(''); setMode('select');
                setMessage(t('rentals.joined', { name: rental.name }));
              })}><Ionicons name="people-outline" size={20} color="#ffffff" /><Text className="text-primary-foreground font-semibold">{t('rentals.join')}</Text></TouchableOpacity>
            </View>}
            {mode === 'select' && <>
              <TouchableOpacity disabled={busy} onPress={() => selectSpace('personal')} className="flex-row items-center gap-3 border-b border-border py-4">
                <Ionicons name="person-outline" size={22} color={accent} /><Text className="flex-1 text-base text-foreground">{t('rentals.personal')}</Text>
                {selection === 'personal' && <Ionicons name="checkmark-circle" size={22} color={accent} />}
              </TouchableOpacity>
              {allowAll && <TouchableOpacity disabled={busy} onPress={() => selectSpace('all')} className="flex-row items-center gap-3 border-b border-border py-4">
                <Ionicons name="grid-outline" size={22} color={accent} /><Text className="flex-1 text-base text-foreground">{t('rentals.all')}</Text>
                {selection === 'all' && <Ionicons name="checkmark-circle" size={22} color={accent} />}
              </TouchableOpacity>}
              {rentals.map(rental => <View key={rental.id} className="border-b border-border py-3">
                <TouchableOpacity disabled={busy} onPress={() => selectSpace(rental.id, true)} className="flex-row items-center gap-3 py-1">
                  <Ionicons name="home-outline" size={22} color={accent} />
                  <View className="flex-1 gap-1"><Text className="text-base font-semibold text-foreground">{rental.name}</Text>
                    <Text className="text-xs text-muted-foreground">{t(`rentals.roles.${rental.role}`)} · {t('rentals.memberCount', { count: rental.memberCount })}{rental.archivedAt ? ` · ${t('rentals.archived')}` : ''}</Text>
                  </View>
                  {selection === rental.id && <Ionicons name="checkmark-circle" size={22} color={accent} />}
                </TouchableOpacity>
                {selection === rental.id && <TouchableOpacity disabled={busy} className="self-start py-2 pl-9" onPress={close}>
                  <Text className={actionText}>{t('rentals.useSpace')}</Text>
                </TouchableOpacity>}
              </View>)}
              <TouchableOpacity disabled={busy} className="flex-row items-center gap-2 py-4" onPress={() => run(async () => { await refresh(); await loadMembers(); })}>
                <Ionicons name="refresh" size={18} color={accent} /><Text className={actionText}>{t('common.refresh')}</Text>
              </TouchableOpacity>
              {activeRental && <View className="gap-4 border-t border-border pt-5">
                <Text className="text-lg font-bold text-foreground">{activeRental.name}</Text>
                <Text className="text-sm font-semibold text-muted-foreground">{t('rentals.members')}</Text>
                {members.map(member => <View key={member.uid} className="flex-row items-center gap-3 py-2">
                  <Ionicons name="person-circle-outline" size={32} color={accent} />
                  <View className="flex-1 gap-1"><Text className="text-sm font-semibold text-foreground">{member.name || member.email}</Text>
                    <Text className="text-xs text-muted-foreground">{member.email}</Text><Text className="text-xs text-muted-foreground">{t(`rentals.roles.${member.role}`)}</Text>
                  </View>
                  {activeRental.role === 'owner' && member.uid !== user?.uid && <>
                    <TouchableOpacity disabled={busy} accessibilityLabel={t('rentals.changeRole')} className="p-2" onPress={() => confirm(t('rentals.changeRoleConfirm', { name: member.name || member.email }), async () => {
                      await apiService.setRentalMemberRole(activeRental.id, member.uid, member.role === 'viewer' ? 'editor' : 'viewer'); await loadMembers();
                    })}><Ionicons name="options-outline" size={20} color={accent} /></TouchableOpacity>
                    <TouchableOpacity disabled={busy} accessibilityLabel={t('rentals.transfer')} className="p-2" onPress={() => confirm(t('rentals.transferConfirm', { name: member.name || member.email }), async () => {
                      await apiService.transferRental(activeRental.id, member.uid); await refresh(); await loadMembers();
                    })}><Ionicons name="key-outline" size={20} color={accent} /></TouchableOpacity>
                    <TouchableOpacity disabled={busy} accessibilityLabel={t('rentals.removeMember')} className="p-2" onPress={() => confirm(t('rentals.removeMemberConfirm', { name: member.name || member.email }), async () => {
                      await apiService.removeRentalMember(activeRental.id, member.uid); await refresh(); await loadMembers();
                    })}><Ionicons name="person-remove-outline" size={20} color="#dc2626" /></TouchableOpacity>
                  </>}
                </View>)}
                {activeRental.role === 'owner' ? <>
                  <View className="gap-3 border-t border-border pt-4">
                    <Text className="text-sm font-semibold text-foreground">{t('rentals.invite')}</Text>
                    <TextInput value={email} onChangeText={setEmail} editable={!busy} keyboardType="email-address" autoCapitalize="none" autoCorrect={false}
                      className={inputStyle} accessibilityLabel={t('rentals.inviteEmail')} placeholder={t('rentals.inviteEmail')} />
                    <View className="flex-row gap-2">{(['editor', 'viewer'] as const).map(value => <TouchableOpacity key={value} disabled={busy}
                      onPress={() => setRole(value)} accessibilityRole="radio" accessibilityState={{ checked: role === value }}
                      className={`flex-1 rounded-md border px-3 py-2 items-center ${role === value ? 'border-primary bg-primary/10' : 'border-border'}`}>
                      <Text className="text-sm text-foreground">{t(`rentals.roles.${value}`)}</Text>
                    </TouchableOpacity>)}</View>
                    <TouchableOpacity disabled={busy || !email.trim() || Boolean(activeRental.archivedAt)} className={buttonStyle} onPress={() => run(async () => {
                      const result = await apiService.createRentalInvite(activeRental.id, email.trim(), role);
                      setIssued({ room: activeRental.id, code: result.code }); setEmail(''); await loadMembers();
                    })}><Ionicons name="person-add-outline" size={20} color="#ffffff" /><Text className="text-primary-foreground font-semibold">{t('rentals.createInvite')}</Text></TouchableOpacity>
                    {issued?.room === activeRental.id && <View className="gap-3 py-3">
                      <Text selectable style={{ fontFamily: 'SpaceMono' }} className="text-sm text-foreground">{issued.code}</Text>
                      <View className="flex-row gap-5"><TouchableOpacity disabled={busy} onPress={() => run(async () => { await Clipboard.setStringAsync(issued.code); setMessage(t('rentals.codeCopied')); })}>
                        <Text className={actionText}>{t('rentals.copyCode')}</Text></TouchableOpacity>
                        <TouchableOpacity disabled={busy} onPress={() => run(async () => { await Share.share({ message: t('rentals.invitationText', { name: activeRental.name, code: issued.code }) }); })}>
                          <Text className={actionText}>{t('common.share')}</Text></TouchableOpacity></View>
                    </View>}
                    {invites.map(invite => <View key={invite.id} className="flex-row items-center gap-3 py-2">
                      <View className="flex-1 gap-1"><Text className="text-sm text-foreground">{invite.email}</Text>
                        <Text className="text-xs text-muted-foreground">{invite.acceptedBy ? t('rentals.accepted') : invite.revoked ? t('rentals.revoked') : Date.parse(invite.expiresAt) <= Date.now() ? t('rentals.expired') : t('rentals.expires', { date: new Date(invite.expiresAt).toLocaleDateString() })}</Text>
                      </View>
                      {!invite.acceptedBy && !invite.revoked && <TouchableOpacity disabled={busy} accessibilityLabel={t('rentals.revoke')}
                        onPress={() => confirm(t('rentals.revokeConfirm'), async () => { await apiService.revokeRentalInvite(activeRental.id, invite.id); await loadMembers(); })} className="p-2">
                        <Ionicons name="close-circle-outline" size={22} color="#dc2626" /></TouchableOpacity>}
                    </View>)}
                  </View>
                  <Text className="text-sm font-semibold text-muted-foreground mt-3">{t('rentals.manage')}</Text>
                  <View className="flex-row items-center gap-2"><TextInput value={draftName} onChangeText={setDraftName} editable={!busy} maxLength={80}
                    className={`${inputStyle} flex-1`} accessibilityLabel={t('rentals.name')} />
                    <TouchableOpacity disabled={busy || !draftName.trim()} accessibilityLabel={t('common.save')} className="p-3" onPress={() => run(async () => { await apiService.updateRental(activeRental.id, { name: draftName.trim() }); await refresh(); })}>
                      <Ionicons name="checkmark" size={23} color={accent} /></TouchableOpacity></View>
                  <TouchableOpacity disabled={busy} onPress={() => confirm(t(activeRental.archivedAt ? 'rentals.restoreConfirm' : 'rentals.archiveConfirm'), async () => {
                    await apiService.updateRental(activeRental.id, { archived: !activeRental.archivedAt }); await refresh();
                  })}><Text className={actionText}>{t(activeRental.archivedAt ? 'rentals.restore' : 'rentals.archive')}</Text></TouchableOpacity>
                  <TouchableOpacity disabled={busy} onPress={() => confirm(t('rentals.deleteConfirm', { name: activeRental.name }), async () => {
                    await apiService.deleteRental(activeRental.id); await refresh(); setIssued(null);
                  })}><Text className="text-destructive font-semibold py-2">{t('rentals.delete')}</Text></TouchableOpacity>
                </> : <TouchableOpacity disabled={busy} onPress={() => confirm(t('rentals.leaveConfirm'), async () => {
                  if (user?.uid) await apiService.removeRentalMember(activeRental.id, user.uid); await refresh();
                })}><Text className="text-destructive font-semibold py-3">{t('rentals.leave')}</Text></TouchableOpacity>}
              </View>}
            </>}
          </ScrollView>
        </SafeAreaView>
      </Modal>
    </>
  );
}