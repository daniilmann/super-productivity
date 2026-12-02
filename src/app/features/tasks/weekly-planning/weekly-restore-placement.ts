import type { ProjectState } from '../../project/project.model';
import type { SectionState } from '../../section/section.model';
import { projectSectionTaskRemovals } from '../../section/store/project-section-task-ids';
import {
  getRestoredTaskIds,
  type RestoreApplication,
  type RestorePlan,
} from './weekly-restore-plan';

export const matchesRestorePlacement = (
  plan: RestorePlan,
  application: RestoreApplication,
  projects: ProjectState,
  sections: SectionState,
): boolean => {
  const restoredIds = getRestoredTaskIds(application);
  if (projectSectionTaskRemovals(sections, restoredIds).length) return false;

  // The lifecycle reducer reindexes only inserts. It adds the inserted root
  // to its project's regular list and removes inserted children from project lists.
  const inserted = new Set(
    plan.participants
      .filter(
        ({ task, expected }) =>
          expected.active === null && application.byId[task.id].active.kind === 'set',
      )
      .map(({ task }) => task.id),
  );
  if (!inserted.size) return true;
  const { rootId } = application;
  const root = application.byId[rootId].active;
  const rootProjectId =
    inserted.has(rootId) && root.kind === 'set' ? root.task.projectId : '';
  return projects.ids.every((id) => {
    const project = projects.entities[id];
    if (!project) return true;
    if (project.backlogTaskIds.some((taskId) => inserted.has(taskId))) return false;
    const indexed = project.taskIds.filter((taskId) => inserted.has(taskId));
    return project.id === rootProjectId
      ? indexed.length === 1 && indexed[0] === rootId
      : indexed.length === 0;
  });
};
