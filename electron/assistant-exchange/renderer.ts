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
const c1Draft = getC1Element('draft', HTMLTextAreaElement);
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
let c1Version = 0;
let c1Available = false;
let c1Binding: string | undefined;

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
  c1Binding = undefined;
  c1Send.disabled = true;
  c1Cancel.disabled = true;
  c1Check.hidden = true;
  c1Preview.hidden = true;
  c1Recipient.textContent = '';
  c1Body.textContent = '';
};

const prepareC1Preview = async (): Promise<void> => {
  const version = ++c1Version;
  clearC1Preview();
  const draft = c1Draft.value;
  c1Cancel.disabled = !draft;
  const preview = await c1Api.preview(draft);
  if (version !== c1Version) {
    return;
  }
  if (!preview) {
    if (draft.trim() && c1Available) {
      c1Status.textContent = `Не удалось подготовить превью. ${c1Manual}`;
    }
    return;
  }
  c1Status.textContent = '';
  c1Binding = preview.bindingId;
  c1Recipient.textContent = `${preview.recipient.providerId} · ${preview.recipient.model} · ${preview.recipient.method} ${preview.recipient.url}`;
  c1Body.textContent = preview.body;
  c1Preview.hidden = false;
  c1Send.disabled = !c1Available;
};

const showC1SendStatus = (
  result: import('./consent-broker').AssistantSendResult | undefined,
): void => {
  const status = result?.status ?? 'unknown';
  c1Status.textContent = `${c1SendMessages[status]} ${c1Manual}`;
  c1Check.hidden = status !== 'pending' && status !== 'unknown';
};

c1Draft.addEventListener('input', () => void prepareC1Preview().catch(showC1Error));
c1Cancel.addEventListener('click', () => {
  ++c1Version;
  clearC1Preview();
  if (c1Available) {
    c1Status.textContent = 'Превью отменено.';
  }
  void c1Api.cancel().catch(showC1Error);
});
c1Send.addEventListener('click', (event) => {
  const bindingId = c1Binding;
  if (!event.isTrusted || !bindingId || c1Send.disabled) {
    return;
  }
  const version = c1Version;
  c1Send.disabled = true;
  showC1SendStatus({ status: 'pending' });
  void c1Api.send(bindingId).then(
    (result) => {
      if (version === c1Version) {
        showC1SendStatus(result);
      }
    },
    () => {
      if (version === c1Version) {
        showC1SendStatus(undefined);
      }
    },
  );
});
c1Check.addEventListener('click', () => {
  const bindingId = c1Binding;
  const version = c1Version;
  if (bindingId) {
    void c1Api.status(bindingId).then(
      (result) => {
        if (version === c1Version) {
          showC1SendStatus(result);
        }
      },
      () => {
        if (version === c1Version) {
          showC1SendStatus(undefined);
        }
      },
    );
  }
});

const saveC1Credential = async (): Promise<void> => {
  const credential = c1Credential.value;
  c1Credential.value = '';
  ++c1Version;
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
void refreshC1Availability().catch(showC1Error);
