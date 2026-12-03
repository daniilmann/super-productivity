const getC1Element = <T extends HTMLElement>(id: string, elementType: new () => T): T => {
  const element = document.getElementById(id);
  if (!(element instanceof elementType)) {
    throw new Error(`Missing assistant element: ${id}`);
  }
  return element;
};

const c1Api = (
  window as Window & { assistantExchange?: import('./surface-api').AssistantC1Api }
).assistantExchange;
if (!c1Api) throw new Error('Assistant preload unavailable');
type C1SendStatus = import('./assistant-dialogue').AssistantDialogueStatus;
type C1Draft = import('./surface-api').AssistantC1Draft;
type C1DraftWarning = import('./surface-api').AssistantC1DraftWarning;
type C1Preview = import('./consent-broker').AssistantPreview;

const c1Dialogue = getC1Element('dialogue', HTMLElement);
const c1Turns = getC1Element('dialogue-turns', HTMLElement);
const c1Draft = getC1Element('draft', HTMLTextAreaElement);
const c1DraftWarning = getC1Element('draft-warning', HTMLElement);
const c1DraftAction = getC1Element('draft-action', HTMLButtonElement);
const c1Surface = getC1Element('assistant-surface', HTMLElement);
const c1Selection = getC1Element('key-result', HTMLElement);
const c1SelectionStatement = getC1Element('key-result-statement', HTMLElement);
const c1SelectionStatus = getC1Element('key-result-status', HTMLElement);
const c1RetrySelection = getC1Element('retry-key-result', HTMLButtonElement);
const c1RemoveKeyResult = getC1Element('remove-key-result', HTMLButtonElement);
const c1Status = getC1Element('status', HTMLElement);
const c1Preview = getC1Element('preview', HTMLElement);
const c1Recipient = getC1Element('recipient', HTMLElement);
const c1Body = getC1Element('body', HTMLElement);
const c1Send = getC1Element('send', HTMLButtonElement);
const c1Cancel = getC1Element('cancel', HTMLButtonElement);
const c1Check = getC1Element('check-status', HTMLButtonElement);
const c1Setup = getC1Element('setup', HTMLDetailsElement);
const c1ChatGpt = getC1Element('chatgpt-sign-in', HTMLButtonElement);
const c1Credential = getC1Element('credential', HTMLInputElement);
const c1SaveCredential = getC1Element('save-credential', HTMLButtonElement);

const c1Manual = 'Ручная работа доступна в основном окне.';
const { c1SurfaceView } = window as C1SurfaceWindow;
const { c1StatusView } = window as C1StatusWindow;
const c1Recovery = c1SurfaceView?.createRecovery(
  c1Api,
  c1Manual,
  {
    section: getC1Element('measurement-recovery', HTMLElement),
    list: getC1Element('recovered-measurements', HTMLElement),
    check: getC1Element('check-recovered-measurements', HTMLButtonElement),
  },
  () => refreshC1Dialogue(c1Version),
);
const { c1DialogueView } = window as C1DialogueWindow;
const c1Measurements =
  c1DialogueView &&
  c1SurfaceView &&
  new c1DialogueView.MeasurementList(
    c1Api,
    c1Manual,
    {
      section: getC1Element('measurements', HTMLElement),
      list: getC1Element('measurement-rows', HTMLOListElement),
      template: getC1Element('measurement-row-template', HTMLTemplateElement),
      message: getC1Element('measurement-message', HTMLElement),
      apply: getC1Element('apply-measurements', HTMLButtonElement),
    },
    c1SurfaceView.createDecisionButtons,
    c1SurfaceView.updateDecisionButtons,
    c1SurfaceView.measurementOutcome,
    c1SurfaceView.focusDecision,
  );
const c1SessionUnavailable = 'Сессия ассистента недоступна.';
const C1_POLL_INTERVAL_MS = 250;
let c1Version = 0;
let c1InputVersion = 0;
let c1Available = false;
let c1AvailabilityVersion = 0;
let c1SelectionReady = true;
let c1RemovingSelection = false;
let c1Binding: string | undefined;
let c1HasDialogue = false;
let c1Warning: C1DraftWarning | undefined;
let c1PollTimer: ReturnType<typeof setTimeout> | undefined;
let c1TransferRef: string | undefined;

const showC1Error = (): void => {
  c1Send.disabled = true;
  c1Status.textContent = `${c1SessionUnavailable} ${c1Manual}`;
};

const refreshC1Availability = async (): Promise<void> => {
  const version = ++c1AvailabilityVersion;
  const availability = await c1Api.availability();
  if (version !== c1AvailabilityVersion) return;
  c1Available = availability?.status === 'available';
  c1Setup.hidden = !availability?.canSetCredential;
  c1StatusView?.renderChatGptAccount(c1ChatGpt, availability?.oauth);
  c1Send.disabled = !c1Available || !c1Binding || !c1SelectionReady;
  if (availability?.status === 'unavailable') {
    c1Status.textContent = `${c1StatusView?.availabilityMessage(availability) ?? c1SessionUnavailable} ${c1Manual}`;
  } else {
    c1Status.textContent = c1Available ? '' : `${c1SessionUnavailable} ${c1Manual}`;
  }
};

const clearC1Preview = (): void => {
  clearTimeout(c1PollTimer);
  delete c1Status.dataset.state;
  c1Binding = undefined;
  c1Send.disabled = true;
  c1Cancel.disabled = true;
  c1Check.hidden = true;
  c1Preview.hidden = true;
  c1Recipient.textContent = '';
  c1Body.textContent = '';
};

const showC1DraftWarning = (warning?: C1DraftWarning): void => {
  c1Warning = warning;
  c1DraftWarning.textContent = warning
    ? `${c1StatusView?.draftMessage(warning) ?? ''} ${c1Manual}`
    : '';
  c1DraftAction.hidden = !warning || warning === 'unavailable';
  c1DraftAction.textContent =
    warning === 'replace-required' ? 'Заменить черновик текущим вводом' : 'Повторить';
};

const showC1Preview = (preview: C1Preview): void => {
  if (c1Available) c1Status.textContent = '';
  c1Binding = preview.bindingId;
  c1Recipient.textContent = `${preview.recipient.providerId} · ${preview.recipient.model} · ${preview.recipient.method} ${preview.recipient.url}${preview.accountLabel ? ` · ${preview.accountLabel}` : ''}`;
  c1Body.textContent = preview.body;
  c1Preview.hidden = false;
  c1Cancel.disabled = false;
  c1Send.disabled =
    !c1Available || !c1SelectionReady || (!c1ChatGpt.hidden && !preview.accountLabel);
};

const prepareC1Preview = async (transferRef?: string | null): Promise<void> => {
  const version = ++c1Version;
  const inputVersion = ++c1InputVersion;
  clearC1Preview();
  const draft = c1Draft.value;
  c1Cancel.disabled = !draft;
  if (c1Warning === 'replace-required') {
    showC1DraftWarning();
  }
  const result = await c1Api.preview(draft, transferRef).catch(() => undefined);
  if (result && inputVersion === c1InputVersion) {
    showC1DraftWarning(result.warning);
  }
  if (version !== c1Version) return;
  if (!result) {
    showC1Error();
    return;
  }
  if (!result.preview) {
    if (draft.trim() && c1Available) {
      c1Status.textContent = `Не удалось подготовить превью. ${c1Manual}`;
    }
    return;
  }
  showC1Preview(result.preview);
};

const applyC1Restore = (result: C1Draft, version: number): void => {
  showC1DraftWarning(result.warning);
  if (result.restored && version === c1Version) {
    c1Draft.value = result.restored.text;
    if (result.restored.preview) showC1Preview(result.restored.preview);
  }
};

const retryC1Draft = async (): Promise<void> => {
  c1DraftAction.disabled = true;
  const version = c1Version;
  const inputVersion = c1InputVersion;
  try {
    if (c1Warning === 'read-failed') {
      const result = await c1Api.retryDraftRead();
      if (result && inputVersion === c1InputVersion) {
        applyC1Restore(result, version);
      } else if (version === c1Version) {
        showC1Error();
      }
      return;
    } else if (c1Warning === 'replace-required') {
      await c1Api.acceptDraftReplacement();
    }
    if (c1Draft.value.trim() && version === c1Version) {
      await prepareC1Preview();
    }
  } catch {
    if (version === c1Version) {
      showC1Error();
    }
  } finally {
    c1DraftAction.disabled = false;
  }
};

const showC1SendStatus = (result: C1SendStatus | undefined): void => {
  c1StatusView?.renderSendStatus(c1Status, c1Check, result, c1Manual);
};

const refreshC1Dialogue = async (
  version: number,
): Promise<ReadonlySet<string> | undefined> => {
  const view = await c1Api.dialogue();
  if (view && version === c1Version) {
    c1SurfaceView?.renderTurns(view, c1Turns);
    c1Measurements?.render(view);
    c1Dialogue.hidden = view.turns.length === 0 && view.measurements.length === 0;
    return new Set(view.measurements.map(({ proposalId }) => proposalId));
  }
  return undefined;
};

const checkC1Status = async (bindingId: string, version: number): Promise<void> => {
  clearTimeout(c1PollTimer);
  if (version !== c1Version) return;
  const status = await c1Api.status(bindingId).catch(() => undefined);
  if (version !== c1Version) {
    return;
  }
  showC1SendStatus(status);
  if (status?.status === 'denied' && !c1ChatGpt.hidden) {
    clearC1Preview();
    await refreshC1Availability();
    if (version !== c1Version) return;
    if (c1Available) showC1SendStatus(status);
  }
  if (c1HasDialogue && status?.status === 'pending') {
    scheduleC1Status(bindingId, version);
  } else if (c1HasDialogue) {
    await refreshC1Dialogue(version);
  }
};

const scheduleC1Status = (bindingId: string, version: number): void => {
  clearTimeout(c1PollTimer);
  c1PollTimer = setTimeout(() => {
    void checkC1Status(bindingId, version).catch(showC1Error);
  }, C1_POLL_INTERVAL_MS);
};

c1Draft.addEventListener('input', () => void prepareC1Preview().catch(showC1Error));
c1SurfaceView?.bindClipboard({
  surface: c1Surface,
  draft: c1Draft,
  statement: c1SelectionStatement,
  getTransfer: () => (c1Selection.hidden ? undefined : c1TransferRef),
  prepare: (ref) => {
    void prepareC1Preview(ref).catch(showC1Error);
  },
});
c1DraftAction.addEventListener('click', (event) => {
  if (event.isTrusted) {
    void retryC1Draft();
  }
});
const showC1SelectionStatus = (message: string): void => {
  c1SelectionStatus.textContent = message;
  c1SelectionStatus.hidden = message === '';
};

const authorizeC1Selection = async (): Promise<void> => {
  c1RetrySelection.hidden = true;
  showC1SelectionStatus('Подтверждаем допуск для КР…');
  const accepted = await c1Api.authorizeKeyResult().catch(() => undefined);
  if (c1RemovingSelection || c1Selection.hidden) return;
  c1SelectionReady = accepted === true;
  c1Measurements?.setWriteEnabled(c1SelectionReady);
  c1Send.disabled = !c1Available || !c1Binding || !c1SelectionReady;
  showC1SelectionStatus(c1SelectionReady ? '' : 'Допуск для КР пока не подтверждён.');
  c1RetrySelection.hidden = c1SelectionReady;
};

c1RetrySelection.addEventListener('click', (event) => {
  if (event.isTrusted && !c1RemovingSelection) void authorizeC1Selection();
});

const removeC1Selection = async (): Promise<void> => {
  c1RemovingSelection = true;
  c1SelectionReady = false;
  c1RetrySelection.hidden = true;
  c1RemoveKeyResult.disabled = true;
  c1Send.disabled = true;
  c1Measurements?.setWriteEnabled(false);
  showC1SelectionStatus('Снимаем КР…');
  const removed = await c1Api.removeKeyResult().catch(() => undefined);
  if (removed !== true) {
    showC1SelectionStatus('Снятие КР пока не подтверждено.');
    c1RemoveKeyResult.disabled = false;
    c1RemoveKeyResult.textContent = 'Повторить снятие';
    if (document.activeElement === document.body) c1RemoveKeyResult.focus();
    return;
  }

  c1Selection.hidden = true;
  c1SelectionReady = true;
  c1TransferRef = undefined;
  c1Measurements?.detachSelection();
  if (document.activeElement === document.body) c1Draft.focus();
  await prepareC1Preview();
};

c1RemoveKeyResult.addEventListener('click', (event) => {
  if (event.isTrusted && !c1RemoveKeyResult.disabled)
    void removeC1Selection().catch(showC1Error);
});
c1Cancel.addEventListener('click', () => {
  const version = ++c1Version;
  clearC1Preview();
  c1Measurements?.clearPreview();
  if (c1Available) {
    c1Status.textContent = 'Превью отменено.';
  }
  void c1Api
    .cancel()
    .then(() => (c1HasDialogue ? refreshC1Dialogue(version) : undefined))
    .catch(() => {
      if (version === c1Version) {
        showC1Error();
      }
    });
});
c1Send.addEventListener('click', (event) => {
  const bindingId = c1Binding;
  if (!event.isTrusted || !bindingId || c1Send.disabled) {
    return;
  }
  const version = c1Version;
  c1Send.disabled = true;
  showC1SendStatus({ status: 'pending' });
  const receipt = c1Api
    .send(bindingId)
    .then(async (result) => {
      if (version !== c1Version && !c1ChatGpt.hidden && result?.status === 'denied')
        await refreshC1Availability();
      return result;
    })
    .catch(() => undefined);
  if (c1HasDialogue) {
    scheduleC1Status(bindingId, version);
  } else {
    void receipt.then((result) => {
      if (version === c1Version) {
        showC1SendStatus(result);
      }
    });
  }
});
c1Check.addEventListener('click', () => {
  if (c1Binding) {
    void checkC1Status(c1Binding, c1Version).catch(showC1Error);
  }
});

const changeC1Account = async (button: HTMLButtonElement): Promise<void> => {
  const oauth = button === c1ChatGpt;
  const credential = c1Credential.value;
  c1Credential.value = '';
  ++c1Version;
  ++c1InputVersion;
  clearC1Preview();
  button.disabled = true;
  c1Draft.disabled = true;
  c1Measurements?.clearPreview();
  try {
    const saved = await (oauth ? c1Api.signInChatGpt() : c1Api.setCredential(credential));
    await refreshC1Availability();
    if (c1HasDialogue) {
      await refreshC1Dialogue(c1Version);
    }
    if (!saved) {
      c1Status.textContent = `${oauth ? 'Вход через ChatGPT не завершён.' : 'Ключ не сохранён.'} ${c1Manual}`;
    }
    if (saved && c1Draft.value.trim()) {
      await prepareC1Preview();
    }
  } finally {
    button.disabled = false;
    c1Draft.disabled = false;
  }
};

for (const button of [c1SaveCredential, c1ChatGpt]) {
  button.addEventListener('click', (event) => {
    if (event.isTrusted) void changeC1Account(button).catch(showC1Error);
  });
}
const initializeC1 = async (): Promise<void> => {
  const version = c1Version;
  try {
    if (await c1SurfaceView?.initializeProfile(c1Api, c1Status, c1Manual)) return;
    const initial = await c1Api.initializeDraft();
    if (!initial) {
      showC1Error();
      return;
    }
    c1HasDialogue = initial.hasDialogue;
    if (initial.selection) {
      c1TransferRef = initial.selection.transferRef;
      c1SelectionStatement.textContent = initial.selection.label ?? 'недоступен.';
      c1Selection.hidden = false;
      if (initial.needsWriteAdmission) {
        c1SelectionReady = false;
        c1Measurements?.setWriteEnabled(false);
        void authorizeC1Selection();
      }
      c1Recovery?.show();
    }
    applyC1Restore(initial, version);
    await refreshC1Availability();
  } finally {
    c1Draft.disabled = false;
  }
};

void initializeC1().catch(showC1Error);
