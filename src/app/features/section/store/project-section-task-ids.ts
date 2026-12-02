import type { Update } from '@ngrx/entity';
import { WorkContextType } from '../../work-context/work-context.model';
import type { Section, SectionState } from '../section.model';

/**
 * Walk taskIds once and return null if the original array can be kept.
 */
export const filterRemovingTaskIds = (
  taskIds: string[],
  removedSet: ReadonlySet<string>,
): string[] | null => {
  let next: string[] | null = null;
  for (let i = 0; i < taskIds.length; i++) {
    const id = taskIds[i];
    if (removedSet.has(id)) {
      if (next === null) next = taskIds.slice(0, i);
    } else if (next !== null) {
      next.push(id);
    }
  }
  return next;
};

/** When projectId is omitted, remove references from every project section. */
export const projectSectionTaskRemovals = (
  sectionState: SectionState,
  taskIds: string[],
  projectId?: string,
): Update<Section>[] => {
  const updates: Update<Section>[] = [];
  if (taskIds.length === 0) return updates;
  const taskIdSet = new Set(taskIds);
  for (const id of sectionState.ids) {
    const section = sectionState.entities[id];
    if (section?.contextType !== WorkContextType.PROJECT) continue;
    if (projectId !== undefined && section.contextId !== projectId) continue;
    const filtered = filterRemovingTaskIds(section.taskIds, taskIdSet);
    if (filtered !== null)
      updates.push({ id: section.id, changes: { taskIds: filtered } });
  }
  return updates;
};
