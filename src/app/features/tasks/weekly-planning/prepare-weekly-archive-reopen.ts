import type { WeeklyTaskCommand } from '@super-productivity/plugin-api';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import type { RestoreArchives } from '../../archive/weekly-restore-archive';
import type { TaskState } from '../task.model';
import type { PrepareWeeklyAction } from './prepare-weekly-active-lifecycle';
import type { WeeklyCommandReceipt } from './weekly-command-receipt';
import type { WeeklyOverviewTokenEncoder } from './weekly-overview-token';
import { withRestoreApplication } from './weekly-restore-action';
import { applyAcceptedRestore, planRestore } from './weekly-restore-plan';
import { encodeLifecycle } from './weekly-task-overview';
import { getWeeklyToken, type WeeklyTime } from './weekly-task-state';

export type ArchiveReopenCommand = Omit<
  Extract<WeeklyTaskCommand, { kind: 'reopen' }>,
  'version'
>;

export const prepareArchiveReopen = async (
  command: ArchiveReopenCommand,
  active: TaskState,
  { young, old }: RestoreArchives,
  shownTime: WeeklyTime,
  encode: WeeklyOverviewTokenEncoder,
  receipt?: WeeklyCommandReceipt,
): Promise<PrepareWeeklyAction> => {
  const { taskId, requestId, expectedToken, restoreToken } = command;
  if (!active.isDataLoaded) throw new Error('incompleteSnapshot');
  if (Object.hasOwn(active.entities, taskId)) throw new Error('staleTask');

  const shown = planRestore(taskId, active, young, old, shownTime);
  if (!shown.ok) throw new Error(shown.error);
  const location = Object.hasOwn(young.entities, taskId) ? 'young' : 'old';
  const root = (location === 'young' ? young : old).entities[taskId];
  if (!root) throw new Error('missingTask');
  const [lifecycleToken, treeToken] = await Promise.all([
    encodeLifecycle(encode, getWeeklyToken(root, location)),
    restoreToken === undefined ? undefined : encode('restore', shown.value.token),
  ]);
  if (lifecycleToken !== expectedToken || treeToken !== restoreToken) {
    throw new Error('staleTask');
  }
  if (restoreToken === undefined && shown.value.participants.length !== 1) {
    throw new Error('staleTask');
  }

  return ({ clientId, opId }, time) => {
    const accepted = planRestore(taskId, active, young, old, time, { clientId, opId });
    if (!accepted.ok) throw new Error(accepted.error);
    if (accepted.value.token !== shown.value.token) throw new Error('staleTask');
    const application = applyAcceptedRestore(accepted.value, active, young, old);
    const activeRoot = application.byId[taskId].active;
    if (activeRoot.kind !== 'set') throw new Error('staleTask');
    const subTasks = accepted.value.participants.flatMap(({ task }) =>
      task.id !== taskId && application.byId[task.id].active.kind === 'set' ? [task] : [],
    );
    const action = TaskSharedActions.restoreTask({ task: activeRoot.task, subTasks });
    return withRestoreApplication(
      {
        ...action,
        weeklyOutcome: { ...accepted.value, ...(receipt && { requestId }) },
        ...(receipt && { weeklyCommandReceipt: receipt }),
      },
      application,
    );
  };
};
