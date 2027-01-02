import { createContext } from 'react';

/**
 * Counts a write of a section while it is on its way: the settings window stays
 * until it is answered. Only the write goes through it, not the read after it,
 * which nobody has to wait for. Outside the window it counts nothing.
 */
export const SettingsRequestContext = createContext<<T>(request: Promise<T>) => Promise<T>>((request) => request);
