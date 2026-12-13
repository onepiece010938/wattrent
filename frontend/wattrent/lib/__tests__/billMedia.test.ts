import { Platform, Share } from 'react-native';
import * as MediaLibrary from 'expo-media-library';
import * as FileSystem from 'expo-file-system/legacy';
import * as Crypto from 'expo-crypto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NativeShare from 'react-native-share';
import * as Clipboard from 'expo-clipboard';
import { clearBillImages, getBillImages, keepBillImage, removeBillImage, saveMeterPhotoToAlbum, shareBillImages } from '../billMedia';

jest.mock('react-native', () => ({ Platform: { OS: 'android', Version: 35 }, Share: { share: jest.fn() } }));
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///private/', cacheDirectory: 'file:///cache/',
  FileSystemSessionType: { FOREGROUND: 1 },
  makeDirectoryAsync: jest.fn(), copyAsync: jest.fn(), deleteAsync: jest.fn(),
  getInfoAsync: jest.fn(async () => ({ exists: true })), downloadAsync: jest.fn(),
}));
jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: jest.fn(async (_algorithm: string, value: string) => `hash-${value}`),
  randomUUID: jest.fn(() => 'unique-id'),
}));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('react-native-share', () => ({ __esModule: true, default: { open: jest.fn() } }));
jest.mock('expo-media-library', () => ({
  getPermissionsAsync: jest.fn(),
  requestPermissionsAsync: jest.fn(),
  saveToLibraryAsync: jest.fn(),
}));

describe('saveMeterPhotoToAlbum', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(Platform, { OS: 'android', Version: 35 });
    jest.mocked(MediaLibrary.saveToLibraryAsync).mockResolvedValue(undefined);
  });

  it('saves on modern Android without asking to read the photo library', async () => {
    expect(await saveMeterPhotoToAlbum('file:///meter.jpg')).toBe('saved');
    expect(MediaLibrary.saveToLibraryAsync).toHaveBeenCalledWith('file:///meter.jpg');
    expect(MediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
  });

  it('uses add-only permission on iOS', async () => {
    Object.assign(Platform, { OS: 'ios' });
    jest.mocked(MediaLibrary.getPermissionsAsync).mockResolvedValue({ granted: false, canAskAgain: true } as MediaLibrary.PermissionResponse);
    jest.mocked(MediaLibrary.requestPermissionsAsync).mockResolvedValue({ granted: true } as MediaLibrary.PermissionResponse);
    expect(await saveMeterPhotoToAlbum('file:///meter.jpg')).toBe('saved');
    expect(MediaLibrary.requestPermissionsAsync).toHaveBeenCalledWith(true, ['photo']);
  });

  it('does not save or repeatedly request when permission cannot be requested', async () => {
    Object.assign(Platform, { Version: 28 });
    jest.mocked(MediaLibrary.getPermissionsAsync).mockResolvedValue({ granted: false, canAskAgain: false } as MediaLibrary.PermissionResponse);
    expect(await saveMeterPhotoToAlbum('file:///meter.jpg')).toBe('denied');
    expect(MediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(MediaLibrary.saveToLibraryAsync).not.toHaveBeenCalled();
  });

  it('reports failure without preventing OCR', async () => {
    jest.mocked(MediaLibrary.saveToLibraryAsync).mockRejectedValue(new Error('disk full'));
    expect(await saveMeterPhotoToAlbum('file:///meter.jpg')).toBe('failed');
  });

  it('does not pretend a browser capture was saved to a phone album', async () => {
    Object.assign(Platform, { OS: 'web' });
    expect(await saveMeterPhotoToAlbum('blob:meter')).toBe('unsupported');
    expect(MediaLibrary.saveToLibraryAsync).not.toHaveBeenCalled();
  });
});

describe('private bill attachments and sharing', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
    Object.assign(Platform, { OS: 'android', Version: 35 });
    jest.mocked(Crypto.digestStringAsync).mockImplementation(async (_algorithm, value) => `hash-${value}`);
    jest.mocked(Crypto.randomUUID).mockReturnValue('unique-id');
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({ exists: true } as FileSystem.FileInfo);
    jest.mocked(FileSystem.copyAsync).mockResolvedValue(undefined);
    jest.mocked(FileSystem.deleteAsync).mockResolvedValue(undefined);
    jest.mocked(NativeShare.open).mockResolvedValue({ success: true, message: '' });
  });

  it('keeps a selected receipt isolated by account and bill', async () => {
    const uri = await keepBillImage('alice', 'bill-one', 'receipt', 'file:///selected.png');
    expect(await getBillImages('alice', 'bill-one')).toEqual({ receipt: uri });
    expect(await getBillImages('bob', 'bill-one')).toEqual({});
    expect(await getBillImages('alice', 'bill-two')).toEqual({});
  });

  it('does not replace the old receipt if copying its replacement fails', async () => {
    const uri = await keepBillImage('alice', 'bill-one', 'receipt', 'file:///first.jpg');
    jest.mocked(FileSystem.copyAsync).mockRejectedValueOnce(new Error('disk full'));
    await expect(keepBillImage('alice', 'bill-one', 'receipt', 'file:///second.jpg')).rejects.toThrow();
    expect(await getBillImages('alice', 'bill-one')).toEqual({ receipt: uri });
  });

  it('removes just the selected receipt, preserving the meter photo', async () => {
    const meter = await keepBillImage('alice', 'bill-one', 'meter', 'file:///meter.jpg');
    await keepBillImage('alice', 'bill-one', 'receipt', 'file:///receipt.jpg');
    await removeBillImage('alice', 'bill-one', 'receipt');
    expect(await getBillImages('alice', 'bill-one')).toEqual({ meter });
  });

  it('clears only the signed-in account attachment index', async () => {
    await keepBillImage('alice', 'bill-one', 'receipt', 'file:///receipt.jpg');
    const other = await keepBillImage('bob', 'bill-one', 'receipt', 'file:///receipt.jpg');
    await clearBillImages('alice');
    expect(await getBillImages('alice', 'bill-one')).toEqual({});
    expect(await getBillImages('bob', 'bill-one')).toEqual({ receipt: other });
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///cache/bill-media/hash-alice/', { idempotent: true });
  });

  it('keeps the receipt manageable when deleting the local file fails', async () => {
    const receipt = await keepBillImage('alice', 'bill-one', 'receipt', 'file:///receipt.jpg');
    jest.mocked(FileSystem.deleteAsync).mockRejectedValueOnce(new Error('locked'));
    await expect(removeBillImage('alice', 'bill-one', 'receipt')).rejects.toThrow();
    expect(await getBillImages('alice', 'bill-one')).toEqual({ receipt });
  });

  it('shares both images and the text through one native share sheet', async () => {
    await shareBillImages('bill text', ['file:///meter.jpg', 'file:///receipt.jpg'], 'Bill',
      { userId: 'alice', billId: 'bill-one' });
    const directory = 'file:///cache/bill-media/hash-alice/hash-bill-one/unique-id/';
    expect(FileSystem.copyAsync).toHaveBeenCalledWith({ from: 'file:///meter.jpg', to: `${directory}photo-1.jpg` });
    expect(FileSystem.copyAsync).toHaveBeenCalledWith({ from: 'file:///receipt.jpg', to: `${directory}photo-2.jpg` });
    expect(NativeShare.open).toHaveBeenCalledWith(expect.objectContaining({
      message: 'bill text', urls: [`${directory}photo-1.jpg`, `${directory}photo-2.jpg`],
      useInternalStorage: true, failOnCancel: false,
    }));
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith('bill text');
  });

  it('includes a readable text image even when a receiving app ignores the message field', async () => {
    await shareBillImages('amount due 8450', ['file:///meter.jpg'], 'Bill',
      { userId: 'alice', billId: 'bill-one', textImage: 'file:///text-report.jpg' });
    expect(FileSystem.copyAsync).toHaveBeenCalledWith({
      from: 'file:///text-report.jpg',
      to: 'file:///cache/bill-media/hash-alice/hash-bill-one/unique-id/photo-1.jpg',
    });
    expect(NativeShare.open).toHaveBeenCalledWith(expect.objectContaining({
      urls: expect.arrayContaining(['file:///cache/bill-media/hash-alice/hash-bill-one/unique-id/photo-2.jpg']),
    }));
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith('amount due 8450');
  });

  it('does not open a native share sheet if its readable cache copy cannot be created', async () => {
    jest.mocked(FileSystem.copyAsync).mockRejectedValueOnce(new Error('disk full'));
    await expect(shareBillImages('bill text', ['file:///receipt.jpg'], 'Bill',
      { userId: 'alice', billId: 'bill-one' })).rejects.toThrow('billMedia.shareFailed');
    expect(NativeShare.open).not.toHaveBeenCalled();
  });

  it('preserves the text-only share action', async () => {
    await shareBillImages('bill text', [], 'Bill');
    expect(Share.share).toHaveBeenCalledWith({ message: 'bill text', title: 'Bill' });
    expect(NativeShare.open).not.toHaveBeenCalled();
  });

  it('does not silently drop attachments when web file sharing is unsupported', async () => {
    Object.assign(Platform, { OS: 'web' });
    await expect(shareBillImages('bill text', ['blob:receipt'], 'Bill')).rejects.toThrow('billMedia.shareUnavailable');
    expect(Share.share).not.toHaveBeenCalled();
  });
});