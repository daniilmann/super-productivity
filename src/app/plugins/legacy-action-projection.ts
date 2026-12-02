import { PlannerActions } from '../features/planner/store/planner.actions';
import { setCurrentTask, setSelectedTask } from '../features/tasks/store/task.actions';
import { bulkApplyOperations } from '../op-log/apply/bulk-hydration.action';
import { ActionType } from '../op-log/core/action-types.enum';
import type { Operation } from '../op-log/core/operation.types';
import {
  asRecord,
  projectArray,
  projectField,
  projectFullState,
  projectList,
  projectMap,
  projectOperation,
  projectProjectPatch,
  projectRecord,
  projectScalarMap,
  projectScalars,
  projectTimeTrackingChange,
  projectUpdate,
  type Payload,
} from './legacy-operation-projection';
import type { LegacyTaskProjectors } from './legacy-task-projection';

const A: Readonly<Record<keyof typeof ActionType, string>> = ActionType;

// Scalar and scalar-list fields shared by live actions and their recorded payloads.
const SIMPLE_ACTIONS = new Map<
  string,
  { fields: readonly string[]; lists?: readonly string[] }
>([
  [setCurrentTask.type, { fields: ['id'] }],
  [setSelectedTask.type, { fields: ['id', 'taskDetailTargetPanel', 'isSkipToggle'] }],
  [A.TASK_SHARED_CONVERT_TO_SUB, { fields: ['taskId', 'targetParentId', 'afterTaskId'] }],
  [
    A.TASK_SHARED_UNSCHEDULE,
    { fields: ['id', 'isSkipToast', 'isLeaveInToday', 'today'] },
  ],
  [A.TASK_SHARED_DISMISS_REMINDER, { fields: ['id', 'isSkipSnack'] }],
  [
    A.TASK_SHARED_SET_DEADLINE,
    {
      fields: [
        'taskId',
        'deadlineDay',
        'deadlineWithTime',
        'deadlineRemindAt',
        'autoPlanToday',
        'autoPlanStartOfNextDayDiffMs',
        'isSkipSnack',
      ],
    },
  ],
  [
    A.TASK_SHARED_PLAN_DEADLINE_FOR_TODAY,
    { fields: ['today', 'startOfNextDayDiffMs'], lists: ['taskIds'] },
  ],
  [A.TASK_SHARED_REMOVE_DEADLINE, { fields: ['taskId', 'isSkipSnack'] }],
  [A.TASK_SHARED_CLEAR_DEADLINE_REMINDER, { fields: ['taskId'] }],
  [A.TASK_SHARED_REMOVE_FROM_TODAY, { fields: [], lists: ['taskIds'] }],
  [A.TASK_SHARED_ADD_TAG, { fields: ['taskId', 'tagId'] }],
  [A.TASK_SHARED_REMOVE_TAGS_ALL, { fields: [], lists: ['tagIdsToRemove'] }],
  [A.TASK_SHARED_MOVE_IN_TODAY, { fields: ['toTaskId', 'fromTaskId'] }],
  [A.TASK_MOVE_SUB, { fields: ['taskId', 'srcTaskId', 'targetTaskId', 'afterTaskId'] }],
  [A.TASK_MOVE_UP, { fields: ['id', 'parentId'] }],
  [A.TASK_MOVE_DOWN, { fields: ['id', 'parentId'] }],
  [A.TASK_MOVE_TOP, { fields: ['id', 'parentId'] }],
  [A.TASK_MOVE_BOTTOM, { fields: ['id', 'parentId'] }],
  [A.TASK_REMOVE_TIME_SPENT, { fields: ['id', 'date', 'duration'] }],
  [A.TIME_TRACKING_SYNC_TIME_SPENT, { fields: ['taskId', 'date', 'duration'] }],
  [
    A.TASK_ROUND_TIME_SPENT,
    { fields: ['day', 'roundTo', 'isRoundUp', 'projectId'], lists: ['taskIds'] },
  ],
  [A.TASK_ADD_TAGS_SHORT_SYNTAX, { fields: ['taskId'], lists: ['newTitles'] }],
  [A.PLANNER_UPSERT_DAY, { fields: ['day'], lists: ['taskIds'] }],
  [A.PLANNER_MOVE_IN_LIST, { fields: ['targetDay', 'fromIndex', 'toIndex'] }],
  [
    PlannerActions.cleanupOldAndUndefinedPlannerTasks.type,
    { fields: ['today'], lists: ['allTaskIds'] },
  ],
  [PlannerActions.updatePlannerDialogLastShown.type, { fields: ['today'] }],
  [A.ATTACHMENT_DELETE, { fields: ['taskId', 'id'] }],
]);

const BATCH_FIELDS = ['title', 'notes', 'isDone', 'parentId', 'timeEstimate'];
const projectProjectBatchItem = (value: unknown): unknown =>
  projectRecord(value, (operation) => {
    switch (operation['type']) {
      case 'create':
        return {
          ...projectScalars(operation, ['type', 'tempId']),
          ...projectField(operation, 'data', (data) =>
            projectRecord(data, (fields) => projectScalars(fields, BATCH_FIELDS)),
          ),
        };
      case 'update':
        return {
          ...projectScalars(operation, ['type', 'taskId']),
          ...projectField(operation, 'updates', (updates) =>
            projectRecord(updates, (fields) => ({
              ...projectScalars(fields, BATCH_FIELDS),
              ...projectField(fields, 'subTaskIds', projectList),
            })),
          ),
        };
      case 'delete':
        return projectScalars(operation, ['type', 'taskId']);
      case 'reorder':
        return {
          ...projectScalars(operation, ['type']),
          ...projectField(operation, 'taskIds', projectList),
        };
      default:
        return undefined;
    }
  });

const projectIssue = (value: unknown): unknown =>
  projectRecord(value, (issue) => ({
    ...projectScalars(issue, [
      'id',
      'title',
      'summary',
      'url',
      'status',
      'assignee',
      'start',
      'dueWithTime',
      'duration',
      'isAllDay',
      'description',
      'color',
    ]),
    ...projectField(issue, 'labels', projectList),
  }));

const projectUpdateTask = (source: Payload, task: LegacyTaskProjectors): Payload => ({
  ...projectUpdate(source, task.patch), // Legacy replay can place id/changes at the root.
  ...projectScalars(source, ['isIgnoreShortSyntax']),
  ...projectField(source, 'task', (value) =>
    projectRecord(value, (update) => projectUpdate(update, task.patch)),
  ),
  ...projectField(source, 'projectMoveSubTaskIds', projectList),
  ...projectField(source, 'clearedFields', (value) =>
    projectList(value)?.filter(
      (key) => typeof key === 'string' && task.isPatchField(key),
    ),
  ),
});

const projectTaskUpdates = (
  source: Payload,
  key: 'tasks' | 'taskUpdates',
  task: LegacyTaskProjectors,
): Payload => ({
  ...projectScalars(source, ['isIgnoreShortSyntax']),
  ...projectField(source, key, (items) =>
    projectArray(items, (item) =>
      projectRecord(item, (update) => projectUpdate(update, task.patch)),
    ),
  ),
});

const projectTaskAction = (
  type: string,
  source: Payload,
  task: LegacyTaskProjectors,
): Payload | undefined => {
  switch (type) {
    case A.TASK_SHARED_UPDATE:
    case A.TASK_UPDATE_UI:
      return projectUpdateTask(source, task);
    case A.TASK_SHARED_UPDATE_MULTIPLE:
      return projectTaskUpdates(source, 'tasks', task);
    case A.TASK_UPDATE_MULTIPLE_SIMPLE:
      return projectTaskUpdates(source, 'taskUpdates', task);
    case A.TASK_SHARED_ADD:
      return {
        ...projectScalars(source, [
          'workContextId',
          'workContextType',
          'isAddToBacklog',
          'isAddToBottom',
          'isIgnoreShortSyntax',
          'autoPlanToday',
          'autoPlanStartOfNextDayDiffMs',
          'isExampleTask',
        ]),
        ...projectField(source, 'task', task.tree),
        ...projectField(source, 'issue', projectIssue),
      };
    case A.TASK_ADD_SUB:
      return {
        ...projectScalars(source, ['parentId', 'isIgnoreShortSyntax']),
        ...projectField(source, 'task', task.tree),
      };
    case A.TASK_SHARED_RESTORE:
      return {
        ...projectField(source, 'task', task.tree),
        ...projectField(source, 'subTasks', (subTasks) =>
          projectArray(subTasks, task.tree),
        ),
        ...projectField(source, 'restoreToToday', (value) =>
          projectRecord(value, (placement) =>
            projectScalars(placement, ['today', 'startOfNextDayDiffMs']),
          ),
        ),
      };
    case A.TASK_SHARED_MOVE_TO_ARCHIVE:
      return projectField(source, 'tasks', (tasks) => projectArray(tasks, task.tree));
    case A.TASK_SHARED_DELETE:
      return projectField(source, 'task', task.tree);
    case A.TASK_SHARED_RESTORE_DELETED:
      return {
        ...projectField(source, 'task', task.tree),
        ...projectField(source, 'projectContext', (value) =>
          projectRecord(value, (context) => ({
            ...projectScalars(context, ['projectId']),
            ...projectField(context, 'taskIdsForProject', projectList),
            ...projectField(context, 'taskIdsForProjectBacklog', projectList),
          })),
        ),
        ...projectField(source, 'parentContext', (value) =>
          projectRecord(value, (context) => ({
            ...projectScalars(context, ['parentTaskId']),
            ...projectField(context, 'subTaskIds', projectList),
          })),
        ),
        ...projectField(source, 'tagTaskIdMap', (value) =>
          projectMap(value, projectList),
        ),
        ...projectField(source, 'deletedTaskEntities', (value) =>
          projectMap(value, task.tree),
        ),
      };
    case A.TASK_SHARED_DELETE_MULTIPLE:
      return {
        ...projectField(source, 'taskIds', projectList),
        ...projectField(source, 'tasks', (tasks) => projectArray(tasks, task.tree)),
      };
    case A.TASK_SHARED_MOVE_TO_PROJECT:
      return {
        ...projectScalars(source, ['targetProjectId']),
        ...projectField(source, 'task', task.tree),
      };
    case A.TASK_SHARED_CONVERT_TO_MAIN:
      return {
        ...projectScalars(source, [
          'isPlanForToday',
          'afterTaskId',
          'isDone',
          'today',
          'doneOn',
          'modified',
        ]),
        ...projectField(source, 'task', task.tree),
        ...projectField(source, 'parentTagIds', projectList),
      };
    case A.TASK_SHARED_PLAN_FOR_TODAY:
      return {
        ...projectScalars(source, [
          'today',
          'startOfNextDayDiffMs',
          'isShowSnack',
          'isSkipRemoveReminder',
          'isClearScheduledTime',
        ]),
        ...projectField(source, 'taskIds', projectList),
        ...projectField(source, 'parentTaskMap', projectScalarMap),
      };
    case A.TASK_SHARED_SCHEDULE_WITH_TIME:
    case A.TASK_SHARED_RESCHEDULE_WITH_TIME:
      return {
        ...projectScalars(source, [
          'dueWithTime',
          'remindAt',
          'isMoveToBacklog',
          'isSkipAutoRemoveFromToday',
        ]),
        ...projectField(source, 'task', task.tree),
      };
    case A.TASK_SHARED_APPLY_SHORT_SYNTAX:
      return {
        ...projectScalars(source, [
          'targetProjectId',
          'autoPlanToday',
          'autoPlanStartOfNextDayDiffMs',
        ]),
        ...projectField(source, 'task', task.tree),
        ...projectField(source, 'taskChanges', task.patch),
        ...projectField(source, 'schedulingInfo', (value) =>
          projectRecord(value, (fields) =>
            projectScalars(fields, [
              'day',
              'isAddToTop',
              'dueWithTime',
              'remindAt',
              'isMoveToBacklog',
            ]),
          ),
        ),
      };
    case A.ATTACHMENT_ADD:
      return {
        ...projectScalars(source, ['taskId']),
        ...projectField(source, 'taskAttachment', task.attachment),
      };
    case A.ATTACHMENT_UPDATE:
      return {
        ...projectScalars(source, ['taskId']),
        ...projectField(source, 'taskAttachment', (value) =>
          projectRecord(value, (update) => projectUpdate(update, task.attachment)),
        ),
      };
    default:
      return undefined;
  }
};

const projectPayload = (
  type: string,
  source: Payload,
  task: LegacyTaskProjectors,
): Payload | undefined => {
  const simple = SIMPLE_ACTIONS.get(type);
  if (simple) {
    const result = projectScalars(source, simple.fields);
    for (const list of simple.lists ?? [])
      Object.assign(result, projectField(source, list, projectList));
    return result;
  }
  switch (type) {
    case A.LOAD_ALL_DATA:
      return projectFullState(source, task);
    case A.TIME_TRACKING_SYNC_SESSIONS:
    case A.TIME_TRACKING_UPDATE_CONTEXT_DATA:
      return projectTimeTrackingChange(source);
    case A.PROJECT_UPDATE: {
      const projectChanges = (value: unknown): unknown =>
        projectRecord(value, projectProjectPatch);
      return {
        ...projectUpdate(source, projectChanges),
        ...projectScalars(source, ['isSkipSnack']),
        ...projectField(source, 'project', (value) =>
          projectRecord(value, (update) => projectUpdate(update, projectChanges)),
        ),
      };
    }
    case A.TASK_SHARED_BATCH_UPDATE_PROJECT:
      return {
        ...projectScalars(source, ['projectId', 'createdTaskTimestamp']),
        ...projectField(source, 'createdTaskIds', projectScalarMap),
        ...projectField(source, 'operations', (items) =>
          projectArray(items, projectProjectBatchItem),
        ),
      };
    case A.PLANNER_TRANSFER_TASK:
      return {
        ...projectScalars(source, [
          'prevDay',
          'newDay',
          'targetIndex',
          'targetTaskId',
          'today',
        ]),
        ...projectField(source, 'task', task.tree),
      };
    case A.PLANNER_MOVE_BEFORE_TASK:
      return {
        ...projectScalars(source, ['toTaskId']),
        ...projectField(source, 'fromTask', task.tree),
      };
    case A.PLANNER_PLAN_TASK_FOR_DAY:
      return {
        ...projectScalars(source, ['day', 'isAddToTop', 'isShowSnack']),
        ...projectField(source, 'task', task.tree),
      };
    default:
      return projectTaskAction(type, source, task);
  }
};

export const projectLegacyAction = (
  action: { type: string },
  task: LegacyTaskProjectors,
): Payload => {
  const { type } = action;
  const source = asRecord(action) ?? {};
  if (type !== bulkApplyOperations.type)
    return { type, ...projectPayload(type, source, task) };
  return {
    type,
    ...projectScalars(source, ['localClientId', 'isReplayFromEmptyBaseline']),
    ...projectField(source, 'atomicReplayGroups', (groups) =>
      projectArray(groups, projectList),
    ),
    ...projectField(source, 'operations', (items) =>
      (items as Operation[]).map((operation) =>
        projectOperation(
          operation,
          (actionType, payload) => projectPayload(actionType, payload, task),
          task,
        ),
      ),
    ),
  };
};
