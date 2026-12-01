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
if (!c1Api) {
  throw new Error('Assistant preload unavailable');
}
type C1DialogueView = import('./assistant-dialogue').AssistantDialogueView;
type C1SendStatus = import('./assistant-dialogue').AssistantDialogueStatus;
type C1Draft = import('./surface-api').AssistantC1Draft;
type C1DraftWarning = import('./surface-api').AssistantC1DraftWarning;
type C1Preview = import('./consent-broker').AssistantPreview;

const c1Dialogue = getC1Element('dialogue', HTMLElement);
const c1Draft = getC1Element('draft', HTMLTextAreaElement);
const c1DraftWarning = getC1Element('draft-warning', HTMLElement);
const c1DraftAction = getC1Element('draft-action', HTMLButtonElement);
const c1Selection = getC1Element('key-result', HTMLElement);
const c1SelectionLabel = getC1Element('key-result-label', HTMLElement);
const c1RemoveKeyResult = getC1Element('remove-key-result', HTMLButtonElement);
const c1Status = getC1Element('status', HTMLElement);
const c1Preview = getC1Element('preview', HTMLElement);
const c1Recipient = getC1Element('recipient', HTMLElement);
const c1Body = getC1Element('body', HTMLElement);
const c1Send = getC1Element('send', HTMLButtonElement);
const c1Cancel = getC1Element('cancel', HTMLButtonElement);
const c1Check = getC1Element('check-status', HTMLButtonElement);
const c1Setup = getC1Element('setup', HTMLDetailsElement);
const c1Credential = getC1Element('credential', HTMLInputElement);
const c1SaveCredential = getC1Element('save-credential', HTMLButtonElement);

const c1Manual = 'Ручная работа доступна в основном окне.';
const c1SessionUnavailable = 'Сессия ассистента недоступна.';
const c1AvailabilityMessages = new Map([
  ['adapter-unavailable', 'Адаптер ассистента пока недоступен.'],
  ['credential-unavailable', 'Ключ недоступен в защищённом хранилище.'],
  ['session-unavailable', c1SessionUnavailable],
]);
const c1SendMessages = {
  sent: 'Запрос отправлен.',
  pending: 'Запрос обрабатывается.',
  unknown: 'Исход отправки пока неизвестен.',
  denied: 'Отправка отклонена. Подготовьте новое превью.',
};
const c1FailureMessages = new Map([
  ['redirect', 'Провайдер запросил перенаправление.'],
  ['provider-error', 'Провайдер не принял запрос.'],
  ['invalid-response', 'Ответ не прошёл проверку.'],
]);
const c1DraftMessages = new Map<C1DraftWarning, string>([
  ['unavailable', 'Локальное хранилище черновика недоступно.'],
  ['read-failed', 'Не удалось прочитать черновик на этом устройстве.'],
  ['save-failed', 'Черновик не сохранён на этом устройстве.'],
  [
    'replace-required',
    'Найден предыдущий черновик. Текущий ввод сохранится по вашему выбору.',
  ],
]);
const C1_POLL_INTERVAL_MS = 250;
let c1Version = 0;
let c1InputVersion = 0;
let c1Available = false;
let c1Binding: string | undefined;
let c1HasDialogue = false;
let c1Warning: C1DraftWarning | undefined;
let c1PollTimer: ReturnType<typeof setTimeout> | undefined;

const showC1Error = (): void => {
  c1Send.disabled = true;
  c1Status.textContent = `${c1SessionUnavailable} ${c1Manual}`;
};

const refreshC1Availability = async (): Promise<void> => {
  const availability = await c1Api.availability();
  c1Available = availability?.status === 'available';
  c1Setup.hidden = !availability?.canSetCredential;
  c1Send.disabled = !c1Available || !c1Binding;
  if (availability?.status === 'unavailable') {
    const message =
      c1AvailabilityMessages.get(availability.reason) ?? c1SessionUnavailable;
    c1Status.textContent = `${message} ${c1Manual}`;
  } else if (c1Available) {
    c1Status.textContent = '';
  } else {
    showC1Error();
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
    ? `${c1DraftMessages.get(warning) ?? ''} ${c1Manual}`
    : '';
  c1DraftAction.hidden = !warning || warning === 'unavailable';
  c1DraftAction.textContent =
    warning === 'replace-required' ? 'Заменить черновик текущим вводом' : 'Повторить';
};

const showC1Preview = (preview: C1Preview): void => {
  c1Status.textContent = '';
  c1Binding = preview.bindingId;
  c1Recipient.textContent = `${preview.recipient.providerId} · ${preview.recipient.model} · ${preview.recipient.method} ${preview.recipient.url}`;
  c1Body.textContent = preview.body;
  c1Preview.hidden = false;
  c1Cancel.disabled = false;
  c1Send.disabled = !c1Available;
};

const prepareC1Preview = async (): Promise<void> => {
  const version = ++c1Version;
  const inputVersion = ++c1InputVersion;
  clearC1Preview();
  const draft = c1Draft.value;
  c1Cancel.disabled = !draft;
  if (c1Warning === 'replace-required') {
    showC1DraftWarning();
  }
  const result = await c1Api.preview(draft).catch(() => undefined);
  if (result && inputVersion === c1InputVersion) {
    showC1DraftWarning(result.warning);
  }
  if (version !== c1Version) {
    return;
  }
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
    showC1Preview(result.restored.preview);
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
  const status = result?.status ?? 'unknown';
  const message =
    result?.status === 'failed'
      ? (c1FailureMessages.get(result.reason) ?? c1SessionUnavailable)
      : c1SendMessages[result?.status ?? 'unknown'];
  c1Status.dataset.state = status;
  c1Status.textContent = `${message} ${c1Manual}`;
  c1Check.hidden = status !== 'pending' && status !== 'unknown';
};

const renderC1Text = (tag: 'p' | 'li', text: string): HTMLElement => {
  const element = document.createElement(tag);
  element.className = 'dialogue-text';
  element.textContent = text;
  return element;
};

const renderC1Dialogue = ({ turns }: C1DialogueView): void => {
  const articles = turns.map(({ turnId, input, response }) => {
    const article = document.createElement('article');
    article.dataset.testid = 'assistant-dialogue-turn';
    article.append(renderC1Text('p', input));
    if (!response) {
      return article;
    }
    const observations = document.createElement('ul');
    observations.dataset.testid = 'assistant-dialogue-observations';
    observations.setAttribute('aria-label', 'Наблюдения');
    for (const [index, { text, sourceRef }] of response.observations.entries()) {
      const item = renderC1Text('li', text);
      const citation = document.createElement('span');
      citation.id = `source-${turnId}-${String(index)}`;
      citation.hidden = true;
      citation.textContent = ` ${sourceRef}`;
      const link = document.createElement('a');
      link.href = `#${citation.id}`;
      link.textContent = 'Источник';
      link.dataset.sourceRef = sourceRef;
      link.setAttribute('aria-controls', citation.id);
      link.setAttribute('aria-expanded', 'false');
      link.addEventListener('click', (event) => {
        event.preventDefault();
        citation.hidden = !citation.hidden;
        link.setAttribute('aria-expanded', String(!citation.hidden));
      });
      item.append(' ', link, citation);
      observations.append(item);
    }
    const assumptions = document.createElement('ul');
    assumptions.dataset.testid = 'assistant-dialogue-assumptions';
    assumptions.setAttribute('aria-label', 'Предположения');
    for (const { text } of response.assumptions) {
      assumptions.append(renderC1Text('li', text));
    }
    if (observations.childElementCount) {
      article.append(observations);
    }
    if (assumptions.childElementCount) {
      article.append(assumptions);
    }
    for (const { krRef, value } of response.proposals) {
      const proposal = renderC1Text('p', `Предложенное измерение · ${String(value)}`);
      proposal.dataset.testid = 'assistant-dialogue-proposal';
      proposal.dataset.krRef = krRef;
      article.append(proposal);
    }
    return article;
  });
  c1Dialogue.replaceChildren(...articles);
  c1Dialogue.hidden = articles.length === 0;
};

const refreshC1Dialogue = async (version: number): Promise<void> => {
  const view = await c1Api.dialogue();
  if (view && version === c1Version) {
    renderC1Dialogue(view);
  }
};

const checkC1Status = async (bindingId: string, version: number): Promise<void> => {
  clearTimeout(c1PollTimer);
  if (version !== c1Version) {
    return;
  }
  const status = await c1Api.status(bindingId).catch(() => undefined);
  if (version !== c1Version) {
    return;
  }
  showC1SendStatus(status);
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
c1DraftAction.addEventListener('click', (event) => {
  if (event.isTrusted) {
    void retryC1Draft();
  }
});
c1RemoveKeyResult.addEventListener('click', (event) => {
  if (!event.isTrusted) {
    return;
  }
  const version = ++c1Version;
  ++c1InputVersion;
  clearC1Preview();
  c1Selection.hidden = true;
  c1Draft.focus();
  void c1Api
    .removeKeyResult()
    .then(() => {
      if (version === c1Version) {
        return prepareC1Preview();
      }
      return undefined;
    })
    .catch(showC1Error);
});
c1Cancel.addEventListener('click', () => {
  const version = ++c1Version;
  clearC1Preview();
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
  const receipt = c1Api.send(bindingId).catch(() => undefined);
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

const saveC1Credential = async (): Promise<void> => {
  const credential = c1Credential.value;
  c1Credential.value = '';
  ++c1Version;
  ++c1InputVersion;
  clearC1Preview();
  c1SaveCredential.disabled = true;
  c1Draft.disabled = true;
  try {
    const saved = await c1Api.setCredential(credential);
    await refreshC1Availability();
    if (!saved) {
      c1Status.textContent = `Ключ не сохранён. ${c1Manual}`;
    }
    if (saved && c1Draft.value.trim()) {
      await prepareC1Preview();
    }
  } finally {
    c1SaveCredential.disabled = false;
    c1Draft.disabled = false;
  }
};

c1SaveCredential.addEventListener('click', (event) => {
  if (event.isTrusted) {
    void saveC1Credential().catch(showC1Error);
  }
});
const initializeC1 = async (): Promise<void> => {
  const version = c1Version;
  try {
    const initial = await c1Api.initializeDraft();
    if (!initial) {
      showC1Error();
      return;
    }
    c1HasDialogue = initial.hasDialogue;
    if (initial.selection) {
      c1SelectionLabel.textContent =
        initial.selection.label === undefined
          ? 'Выбранный ключевой результат недоступен.'
          : `Ключевой результат: ${initial.selection.label}`;
      c1Selection.hidden = false;
    }
    applyC1Restore(initial, version);
    await refreshC1Availability();
  } finally {
    c1Draft.disabled = false;
  }
};

void initializeC1().catch(showC1Error);
