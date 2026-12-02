import type { Project } from '../features/project/project.model';
import { getLwwEntityType } from '../op-log/core/lww-update-action-types';
import {
  ActionType,
  isFullStateOpType,
  isLwwUpdatePayload,
  isMultiEntityPayload,
  OpType,
  type EntityChange,
  type Operation,
} from '../op-log/core/operation.types';
import type { LegacyTaskProjectors } from './legacy-task-projection';

type Scalar = string | number | boolean | null | undefined;
export type Payload = Record<string, unknown>;
export type ProjectPayload = (type: string, payload: Payload) => Payload | undefined;

export const asRecord = (value: unknown): Payload | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Payload)
    : undefined;

const isScalar = (value: unknown): value is Scalar =>
  value == null || ['string', 'number', 'boolean'].includes(typeof value);

export const projectScalars = (
  source: object,
  keys: readonly string[],
): Record<string, Scalar> =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const value = (source as Payload)[key];
      return Object.hasOwn(source, key) && isScalar(value) ? [[key, value] as const] : [];
    }),
  );

// Keep absent properties absent, and keep explicit clears under their original key.
export const projectField = (
  source: object,
  key: string,
  project: (value: unknown) => unknown,
): Payload => {
  if (!Object.hasOwn(source, key)) return {};
  const value = (source as Payload)[key];
  return { [key]: value == null ? value : project(value) };
};

export const projectRecord = (
  value: unknown,
  project: (record: Payload) => unknown,
): unknown => {
  const record = asRecord(value);
  return record && project(record);
};

export const projectArray = (
  value: unknown,
  project: (item: unknown) => unknown,
): unknown[] | undefined =>
  Array.isArray(value) ? (value as unknown[]).map(project) : undefined;

export const projectList = (value: unknown): unknown[] | undefined =>
  projectArray(value, (item) => (isScalar(item) ? item : undefined));

export const projectMap = (
  value: unknown,
  project: (entry: unknown) => unknown,
): unknown =>
  projectRecord(value, (record) =>
    Object.fromEntries(Object.entries(record).map(([id, entry]) => [id, project(entry)])),
  );

export const projectScalarMap = (value: unknown): unknown =>
  projectRecord(value, (record) => projectScalars(record, Object.keys(record)));

export const projectUpdate = (
  source: Payload,
  projectChanges: (value: unknown) => unknown,
): Payload => ({
  ...projectScalars(source, ['id']),
  ...projectField(source, 'changes', projectChanges),
});

const THEME_FIELDS = [
  'isAutoContrast',
  'isDisableBackgroundTint',
  'primary',
  'huePrimary',
  'accent',
  'hueAccent',
  'warn',
  'hueWarn',
  'backgroundImageDark',
  'backgroundImageLight',
  'backgroundOverlayOpacity',
  'backgroundImageBlur',
] as const satisfies readonly (keyof Project['theme'])[];
const WORK_CONTEXT_FIELDS = [
  'id',
  'title',
  'color',
  'created',
  'updated',
  'icon',
] as const;
const PROJECT_FIELDS = [
  ...WORK_CONTEXT_FIELDS,
  'isArchived',
  'isDone',
  'doneOn',
  'isEnableBacklog',
  'isHiddenFromMenu',
] as const satisfies readonly (keyof Project | 'color')[];
const NOTE_FIELDS = [
  'id',
  'projectId',
  'isPinnedToToday',
  'content',
  'imgUrl',
  'backgroundColor',
  'created',
  'modified',
];
const REPEAT_FIELDS = [
  'id',
  'projectId',
  'title',
  'isPaused',
  'repeatCycle',
  'repeatEvery',
  'startDate',
  'startTime',
  'defaultEstimate',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  'lastTaskCreationDay',
  'quickSetting',
  'remindAt',
];
const COUNTER_FIELDS = ['id', 'title', 'type', 'isEnabled', 'isOn'];
const PLANNER_FIELDS = ['addPlannedTasksDialogLastShown'];

const projectPlanner = (source: Payload): Payload => ({
  ...projectScalars(source, PLANNER_FIELDS),
  ...projectField(source, 'days', (days) => projectMap(days, projectList)),
});

const projectSession = (value: unknown): unknown =>
  projectRecord(value, (session) => projectScalars(session, ['s', 'e', 'b', 'bt']));

export const projectTimeTrackingChange = (source: Payload): Payload => ({
  ...projectScalars(source, ['contextType', 'contextId', 'date']),
  ...projectField(source, 'ctx', (value) =>
    projectRecord(value, (context) => projectScalars(context, ['id', 'type'])),
  ),
  ...projectField(source, 'data', projectSession),
  ...projectField(source, 'updates', projectSession),
});

const projectTimeTrackingState = (value: unknown): unknown =>
  projectRecord(value, (state) => {
    const projectContext = (contexts: unknown): unknown =>
      projectMap(contexts, (context) => projectMap(context, projectSession));
    return {
      ...projectField(state, 'project', projectContext),
      ...projectField(state, 'tag', projectContext),
    };
  });

export const projectProjectPatch = (source: Payload): Payload => ({
  ...projectScalars(source, PROJECT_FIELDS),
  ...projectField(source, 'taskIds', projectList),
  ...projectField(source, 'backlogTaskIds', projectList),
  ...projectField(source, 'noteIds', projectList),
  ...projectField(source, 'theme', (value) =>
    projectRecord(value, (theme) => projectScalars(theme, THEME_FIELDS)),
  ),
});

const projectEntity = (
  entityType: string,
  source: Payload,
  task: LegacyTaskProjectors,
): Payload | undefined => {
  switch (entityType) {
    case 'TASK':
      return task.tree(source);
    case 'PROJECT':
      return projectProjectPatch(source);
    case 'TAG':
      return {
        ...projectScalars(source, WORK_CONTEXT_FIELDS),
        ...projectField(source, 'taskIds', projectList),
        ...projectField(source, 'theme', (value) =>
          projectRecord(value, (theme) => projectScalars(theme, THEME_FIELDS)),
        ),
      };
    case 'NOTE':
      return projectScalars(source, NOTE_FIELDS);
    case 'TASK_REPEAT_CFG':
      return {
        ...projectScalars(source, REPEAT_FIELDS),
        ...projectField(source, 'tagIds', projectList),
      };
    case 'SIMPLE_COUNTER':
      return {
        ...projectScalars(source, COUNTER_FIELDS),
        ...projectField(source, 'countOnDay', projectScalarMap),
      };
    case 'PLANNER':
      return projectPlanner(source);
    default:
      return undefined;
  }
};

const ENTITY_SLICES = {
  project: 'PROJECT',
  tag: 'TAG',
  note: 'NOTE',
  taskRepeatCfg: 'TASK_REPEAT_CFG',
  simpleCounter: 'SIMPLE_COUNTER',
} as const;

const projectSnapshot = (source: Payload, task: LegacyTaskProjectors): Payload => {
  const archive = (value: unknown): unknown =>
    projectRecord(value, (part) => ({
      ...projectScalars(part, ['lastTimeTrackingFlush']),
      ...projectField(part, 'task', task.state),
      ...projectField(part, 'timeTracking', projectTimeTrackingState),
    }));
  const result = {
    ...projectScalars(source, ['lastLocalSyncModelChange', 'lastArchiveUpdate']),
    ...projectField(source, 'task', task.state),
    ...projectField(source, 'archiveYoung', archive),
    ...projectField(source, 'archiveOld', archive),
    ...projectField(source, 'taskArchive', task.state),
    ...projectField(source, 'planner', (value) => projectRecord(value, projectPlanner)),
  };
  for (const [slice, entityType] of Object.entries(ENTITY_SLICES)) {
    Object.assign(
      result,
      projectField(source, slice, (value) =>
        projectRecord(value, (state) => ({
          ...projectField(state, 'ids', projectList),
          ...projectField(state, 'entities', (entities) =>
            projectMap(entities, (entity) =>
              projectRecord(entity, (fields) => projectEntity(entityType, fields, task)),
            ),
          ),
        })),
      ),
    );
  }
  return result;
};

export const projectFullState = (
  source: Payload,
  task: LegacyTaskProjectors,
): Payload => {
  if (!Object.hasOwn(source, 'appDataComplete')) return projectSnapshot(source, task);
  return {
    ...projectField(source, 'appDataComplete', (value) =>
      projectRecord(value, (snapshot) => projectSnapshot(snapshot, task)),
    ),
    ...projectScalars(source, ['repairBaseServerSeq']),
    ...projectField(source, 'repairSummary', (value) =>
      projectRecord(value, (summary) =>
        projectScalars(summary, [
          'entityStateFixed',
          'orphanedEntitiesRestored',
          'invalidReferencesRemoved',
          'relationshipsFixed',
          'structureRepaired',
          'typeErrorsFixed',
        ]),
      ),
    ),
  };
};

const projectEntityChangesData = (
  entry: EntityChange,
  source: Payload,
  actionType: Operation['actionType'],
  task: LegacyTaskProjectors,
): Payload | undefined => {
  if (entry.opType === OpType.Delete) return projectScalars(source, ['id']);
  if (entry.entityType === 'TIME_TRACKING') return projectTimeTrackingChange(source);
  if (entry.entityType === 'TASK' && entry.opType === OpType.Update) {
    return actionType === ActionType.TIME_TRACKING_SYNC_TIME_SPENT
      ? projectScalars(source, ['taskId', 'date', 'duration'])
      : task.patch(source);
  }
  return projectEntity(entry.entityType, source, task);
};

const projectEntityChange = (
  entry: EntityChange,
  actionType: Operation['actionType'],
  task: LegacyTaskProjectors,
): Payload => ({
  entityType: entry.entityType,
  entityId: entry.entityId,
  opType: entry.opType,
  ...projectField(entry, 'changes', (value) =>
    projectRecord(value, (source) =>
      projectEntityChangesData(entry, source, actionType, task),
    ),
  ),
});

const isPublicEntityField = (
  entityType: string,
  key: string,
  task: LegacyTaskProjectors,
): boolean => {
  if (entityType === 'TASK') return task.isPatchField(key);
  const projected = projectEntity(entityType, { [key]: undefined }, task);
  return projected !== undefined && Object.hasOwn(projected, key);
};

const projectReplayPayload = (
  operation: Operation,
  projectAction: ProjectPayload,
  task: LegacyTaskProjectors,
): Payload | undefined => {
  const { actionType, opType, payload } = operation;
  const lww = isLwwUpdatePayload(payload) ? payload : undefined;
  const project = (source: Payload): Payload | undefined => {
    if (isFullStateOpType(opType)) return projectFullState(source, task);
    const entityType = getLwwEntityType(actionType);
    if (entityType === undefined) return projectAction(actionType, source);
    if (entityType === 'TASK' && lww?.lwwUpdateMode === 'patch')
      return task.patch(source);
    return projectEntity(entityType, source, task);
  };
  if (isMultiEntityPayload(payload)) {
    const actionPayload = projectRecord(payload.actionPayload, project);
    if (actionPayload === undefined && payload.entityChanges.length === 0 && !lww)
      return undefined;
    return {
      ...(actionPayload !== undefined && { actionPayload }),
      entityChanges: payload.entityChanges.map((entry) =>
        projectEntityChange(entry, actionType, task),
      ),
      ...(lww && {
        ...projectScalars(lww, ['lwwUpdateMode', 'recreatesEntityAfterDelete']),
        ...projectField(lww, 'projectMoveFootprint', projectList),
        ...projectField(lww, 'clearedFields', (value) =>
          projectList(value)?.filter(
            (key) =>
              typeof key === 'string' &&
              isPublicEntityField(operation.entityType, key, task),
          ),
        ),
      }),
    };
  }
  const source = asRecord(payload);
  return source && project(source);
};

export const projectOperation = (
  operation: Operation,
  projectAction: ProjectPayload,
  task: LegacyTaskProjectors,
): Payload => {
  const payload = projectReplayPayload(operation, projectAction, task);
  return {
    ...projectScalars(operation, [
      'id',
      'actionType',
      'opType',
      'entityType',
      'entityId',
      'clientId',
      'timestamp',
      'schemaVersion',
      'syncImportReason',
      'repairBaseServerSeq',
    ]),
    ...projectField(operation, 'entityIds', projectList),
    ...projectField(operation, 'vectorClock', projectScalarMap),
    ...(payload !== undefined && { payload }),
  };
};
