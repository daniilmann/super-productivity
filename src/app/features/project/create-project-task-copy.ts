import type { Task, TaskCopy } from '../tasks/task.model';
import type { TaskService } from '../tasks/task.service';
import { isWontDoTask } from '../tasks/util/is-wont-do-task';
import { WorkContextType } from '../work-context/work-context.model';

export const createProjectTaskCopy = (
  taskService: Pick<TaskService, 'createNewTaskWithDefaults'>,
  source: Task,
  projectId: string,
): Task => {
  const additional: Partial<TaskCopy> = { ...source };
  delete additional.id;
  delete additional.parentId;
  delete additional.subTaskIds;
  delete additional.projectId;
  delete additional.created;
  delete additional.timeSpent;
  delete additional.timeSpentOnDay;
  delete additional.repeatCfgId;
  delete additional.weeklyPlanning;
  delete additional.weeklyReturnNotes;
  delete additional.weeklyFieldOrigins;
  if (isWontDoTask(source)) {
    additional.isDone = false;
    delete additional.doneOn;
    delete additional.wontDoOn;
  }
  return taskService.createNewTaskWithDefaults({
    title: source.title,
    additional,
    workContextType: WorkContextType.PROJECT,
    workContextId: projectId,
  });
};
