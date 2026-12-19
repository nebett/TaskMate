import AsyncStorage from '@react-native-async-storage/async-storage';
import { createTaskStorage } from './storageCore';

export * from './storageCore';

/** Penyimpanan tugas yang terhubung ke AsyncStorage (localStorage di web). */
export const taskStorage = createTaskStorage(AsyncStorage);
