import { inject, Injector } from '@angular/core';
import { SnackService } from '../../../core/snack/snack.service';
import { T } from '../../../t.const';
import type { Task } from '../task.model';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { WeeklyTaskService } from './weekly-task.service';

export const injectWeeklyDoneDateEdit = (): ((task: Task, doneOn: number) => boolean) => {
  const enabled = inject(WEEKLY_TASK_WRITE_ENABLED);
  const injector = inject(Injector);
  return (task, doneOn) => {
    if (!enabled || task.weeklyPlanning === undefined) return false;
    void injector
      .get(WeeklyTaskService)
      .executeNativeDoneDateEdit(task, doneOn)
      .catch(() => {
        injector
          .get(SnackService)
          .open({ type: 'ERROR', msg: T.GLOBAL_SNACK.ACTION_REJECTED });
      });
    return true;
  };
};
