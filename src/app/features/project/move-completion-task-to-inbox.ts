import { inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { TaskWithSubTasks } from '../tasks/task.model';
import type { TaskService } from '../tasks/task.service';
import { WEEKLY_TASK_WRITE_ENABLED } from '../tasks/weekly-planning/weekly-task-write-gate';
import { INBOX_PROJECT } from './project.const';

export const injectMoveCompletionTask = (
  tasks: Pick<TaskService, 'getByIdWithSubTaskData$' | 'moveToProject' | 'setUnDone'>,
) => {
  const weeklyEnabled = inject(WEEKLY_TASK_WRITE_ENABLED);
  return async (task: TaskWithSubTasks): Promise<boolean> => {
    if (weeklyEnabled && task.weeklyPlanning !== undefined) {
      // Even an open task must pass admission before an irreversible follow-up:
      // the live Store can still contain an uncommitted reopen.
      const reopened = tasks.setUnDone(task.id);
      if (!reopened || !(await reopened)) return false;
      const current = await firstValueFrom(tasks.getByIdWithSubTaskData$(task.id));
      if (current && !current.parentId && current.projectId === task.projectId) {
        if (current.isDone) return false;
        tasks.moveToProject(current, INBOX_PROJECT.id);
      }
    } else {
      tasks.moveToProject(task, INBOX_PROJECT.id);
      if (task.isDone) void tasks.setUnDone(task.id);
    }
    return true;
  };
};
