import { TaskLog } from '../../../core/log';
import { androidInterface } from '../../android/android-interface';
import { generateNotificationId } from '../../android/android-notification-id.util';
import type { Task } from '../task.model';
import type { WeeklyActiveOutcome } from './weekly-active-outcome';

const cancelAlarm = (slot: string): void => {
  try {
    androidInterface.cancelNativeReminder?.(generateNotificationId(slot));
  } catch (error) {
    TaskLog.err('Failed to cancel native reminder:', error);
  }
};

export const cancelWeeklyNativeReminders = (
  task: Task | undefined,
  outcome: WeeklyActiveOutcome,
): void => {
  if (outcome.kind !== 'close' && outcome.kind !== 'cancel') return;
  const { fields, reminderCleanup } = outcome;
  // The reducer installs this exact planning object only when the outcome wins.
  if (!task || !reminderCleanup || task.weeklyPlanning !== fields.weeklyPlanning) return;
  if (reminderCleanup.remindAt && task.remindAt === undefined) cancelAlarm(task.id);
  if (reminderCleanup.deadlineRemindAt && task.deadlineRemindAt === undefined) {
    cancelAlarm(task.id + '_deadline');
  }
};
