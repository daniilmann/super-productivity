import { ipcRenderer } from 'electron';

export const WEEKLY_PROFILE_BARRIER_CHANNEL = 'WEEKLY_PROFILE_BARRIER';

export const hasWeeklyProfileBarrier = async (): Promise<boolean> => {
  if (!process.isMainFrame) return false;
  try {
    return (await ipcRenderer.invoke(WEEKLY_PROFILE_BARRIER_CHANNEL)) === true;
  } catch {
    return false;
  }
};
