import { IS_ELECTRON, IS_WEB_BROWSER } from '../../../app.constants';

export const readWeeklyBarrier = async (): Promise<() => boolean> => {
  const electronProfileBarrier = IS_ELECTRON
    ? (await window.ea.hasWeeklyProfileBarrier?.()) === true
    : false;
  const hasWebLocks = ({ locks }: { locks?: LockManager }): boolean =>
    IS_WEB_BROWSER && typeof locks?.request === 'function';
  return () => electronProfileBarrier || hasWebLocks(navigator);
};
