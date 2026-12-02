import {
  PluginHooks,
  type Hooks,
  type Task as PluginTask,
} from '@super-productivity/plugin-api';
import type { TaskAttachment } from '../features/tasks/task-attachment/task-attachment.model';
import type { TaskCopy, TaskState } from '../features/tasks/task.model';
import { projectLegacyAction } from './legacy-action-projection';
import { asRecord } from './legacy-operation-projection';

const TASK_FIELDS = [
  'id',
  'title',
  'notes',
  'timeEstimate',
  'timeSpent',
  'isDone',
  'projectId',
  'tagIds',
  'parentId',
  'created',
  'updated',
  'subTaskIds',
  'timeSpentOnDay',
  'doneOn',
  'attachments',
  'remindAt',
  'dueDay',
  'dueWithTime',
  'repeatCfgId',
  'issueId',
  'issueProviderId',
  'issueType',
  'issueWasUpdated',
  'issueLastUpdated',
  'issueAttachmentNr',
  'issuePoints',
  '_hideSubTasksMode',
] as const satisfies readonly (keyof PluginTask)[];

const ATTACHMENT_FIELDS = [
  'id',
  'type',
  'title',
  'path',
  'icon',
  'originalImgPath',
] as const satisfies readonly (keyof TaskAttachment)[];

const TASK_STATE_FIELDS = [
  'currentTaskId',
  'selectedTaskId',
  'taskDetailTargetPanel',
  'lastCurrentTaskId',
  'isDataLoaded',
] as const satisfies readonly (keyof TaskState)[];

type PublicTask = Pick<TaskCopy, (typeof TASK_FIELDS)[number]>;
type PublicTaskPatch = Partial<PublicTask>;
type TaskTree = TaskCopy & { subTasks?: readonly TaskCopy[] };
type PublicTaskTree = PublicTask & { subTasks?: PublicTaskTree[] };
type PublicTaskState = Partial<
  Pick<TaskState, (typeof TASK_STATE_FIELDS)[number] | 'ids'> & {
    entities: Record<string, PublicTask>;
  }
>;

const pickOwn = <T extends object, K extends keyof T>(
  source: T,
  keys: readonly K[],
): Pick<T, K> => {
  const result = {} as Pick<T, K>;
  for (const key of keys) {
    if (Object.hasOwn(source, key)) {
      result[key] = source[key];
    }
  }
  return result;
};

const projectTaskFields = <T extends Partial<TaskCopy>>(
  task: T,
): Pick<T, (typeof TASK_FIELDS)[number]> => {
  const projected = pickOwn(task, TASK_FIELDS);
  const fields: PublicTaskPatch = projected;
  if (fields.tagIds) fields.tagIds = [...fields.tagIds];
  if (fields.subTaskIds) fields.subTaskIds = [...fields.subTaskIds];
  if (fields.timeSpentOnDay) fields.timeSpentOnDay = { ...fields.timeSpentOnDay };
  if (fields.attachments) {
    fields.attachments = fields.attachments.map((attachment) =>
      pickOwn(attachment, ATTACHMENT_FIELDS),
    );
  }
  return projected;
};

export const projectPublicTask = (task: TaskCopy): PublicTask => projectTaskFields(task);

export const projectPublicTaskTree = (task: TaskTree): PublicTaskTree => ({
  ...projectPublicTask(task),
  ...(Object.hasOwn(task, 'subTasks') && {
    subTasks: task.subTasks?.map(projectPublicTaskTree),
  }),
});

export const projectNullableTask = (
  task: TaskCopy | null | undefined,
): PublicTask | null => (task == null ? null : projectPublicTask(task));

export const projectPublicTaskPatch = (changes: Partial<TaskCopy>): PublicTaskPatch =>
  projectTaskFields(changes);

export const projectPublicTaskEntities = (
  entities: TaskState['entities'],
): Record<string, PublicTask> =>
  Object.fromEntries(
    Object.entries(entities).flatMap(([id, task]) =>
      task === undefined ? [] : [[id, projectPublicTask(task)] as const],
    ),
  );

export const projectPublicTaskState = (state: Partial<TaskState>): PublicTaskState => ({
  ...pickOwn(state, TASK_STATE_FIELDS),
  ...(Object.hasOwn(state, 'ids') && { ids: state.ids && [...state.ids] }),
  ...(Object.hasOwn(state, 'entities') && {
    entities: state.entities && projectPublicTaskEntities(state.entities),
  }),
});

const projectors = {
  tree: (value: unknown) =>
    asRecord(value) ? projectPublicTaskTree(value as TaskTree) : undefined,
  patch: (value: unknown) =>
    asRecord(value) ? projectPublicTaskPatch(value as Partial<TaskCopy>) : undefined,
  state: (value: unknown) =>
    asRecord(value) ? projectPublicTaskState(value as Partial<TaskState>) : undefined,
  attachment: (value: unknown) =>
    asRecord(value)
      ? pickOwn(value as Partial<TaskAttachment>, ATTACHMENT_FIELDS)
      : undefined,
  isPatchField: (key: string) => TASK_FIELDS.some((field) => field === key),
};

export type LegacyTaskProjectors = typeof projectors;

interface TaskEvent {
  taskId: string;
  task: TaskCopy;
}

interface TaskUpdateEvent extends TaskEvent {
  changes: Partial<TaskCopy>;
}

interface AnyTaskUpdateEvent {
  action: string;
  taskId?: string;
  task?: TaskCopy;
  changes?: Partial<TaskCopy>;
  taskState?: TaskState;
}

interface CurrentTaskChangeEvent {
  current: TaskCopy | null;
  previous: TaskCopy | null;
}

const projectTaskUpdate = ({
  taskId,
  task,
  changes,
}: TaskUpdateEvent): TaskUpdateEvent => {
  const patch: PublicTaskPatch & { reminderId?: undefined } =
    projectPublicTaskPatch(changes);
  // Unscheduling publishes these two explicit clears together.
  if (
    Object.hasOwn(changes, 'dueWithTime') &&
    changes.dueWithTime === undefined &&
    Object.hasOwn(changes, 'reminderId') &&
    changes.reminderId === undefined
  ) {
    patch.reminderId = undefined;
  }
  return { taskId, task: projectPublicTask(task), changes: patch };
};

const projectAnyTaskUpdate = (
  payload: AnyTaskUpdateEvent,
): Omit<AnyTaskUpdateEvent, 'taskState'> & { taskState?: PublicTaskState } => ({
  ...pickOwn(payload, ['action', 'taskId']),
  ...(Object.hasOwn(payload, 'task') && {
    task: payload.task && projectPublicTask(payload.task),
  }),
  ...(Object.hasOwn(payload, 'changes') && {
    changes: payload.changes && projectPublicTaskPatch(payload.changes),
  }),
  ...(Object.hasOwn(payload, 'taskState') && {
    taskState: payload.taskState && projectPublicTaskState(payload.taskState),
  }),
});

export const projectLegacyHook = (hook: Hooks, payload: unknown): unknown => {
  if (payload == null) return payload;
  switch (hook) {
    case PluginHooks.ACTION: {
      const { action } = payload as { action: { type: string } };
      return { action: projectLegacyAction(action, projectors) };
    }
    case PluginHooks.TASK_CREATED:
    case PluginHooks.TASK_COMPLETE: {
      const { taskId, task } = payload as TaskEvent;
      return { taskId, task: projectPublicTask(task) };
    }
    case PluginHooks.TASK_UPDATE:
      return projectTaskUpdate(payload as TaskUpdateEvent);
    case PluginHooks.ANY_TASK_UPDATE:
      return projectAnyTaskUpdate(payload as AnyTaskUpdateEvent);
    case PluginHooks.CURRENT_TASK_CHANGE: {
      const { current, previous } = payload as CurrentTaskChangeEvent;
      return {
        current: projectNullableTask(current),
        previous: projectNullableTask(previous),
      };
    }
    default:
      return payload;
  }
};
