type C1RecoveryApi = import('./surface-api').AssistantC1Api;

interface C1RecoveryElements {
  section: HTMLElement;
  list: HTMLElement;
  check: HTMLButtonElement;
}

const c1UnconfirmedMeasurement = 'Не удалось подтвердить запись.';

const c1MeasurementOutcome = (
  row: C1MeasurementControl,
  decision: string | undefined,
  status: C1MeasurementReceipt['status'] | undefined,
  ready: boolean,
  manual: string,
): string => {
  if (row.review === 'unknown' && row.retryFromCard)
    return 'Решение не подтверждено. Откройте ассистента из карточки КР для проверки.';
  if (decision) return decision;
  switch (status) {
    case 'pending':
      return '';
    case 'committed':
      return row.receipt?.saved ? 'Сохранено.' : '';
    case 'failed':
      return `Измерение не внесено. ${manual}`;
    case 'unknown':
      return `${c1UnconfirmedMeasurement} ${manual}`;
    default:
      if (ready) return 'Готово к внесению.';
      return row.include.checked ? 'Открыто.' : 'Открыто · исключено из внесения.';
  }
};

const focusC1Decision = (
  row: C1MeasurementControl,
  action: C1ReviewAction,
  result: C1Review | undefined,
  writable: boolean,
): void => {
  if (result === 'reconsidered') row.include.focus();
  else if (result === 'deferred' && writable) row.decisions.reconsider.focus();
  else if (result === 'unknown') row.check.focus();
  else if (result) row.journal.focus();
  else row.decisions[action].focus();
};

interface C1RecoveryView {
  show: () => void;
}

const createC1RecoveryView = (
  api: C1RecoveryApi,
  manual: string,
  { section, list, check }: C1RecoveryElements,
  showDecisions: () => Promise<ReadonlySet<string> | undefined>,
): C1RecoveryView => {
  let visibleProposals: ReadonlySet<string> | undefined;

  const recover = async (recheck: boolean): Promise<void> => {
    if (check.disabled) return;
    check.disabled = true;
    try {
      const result = await api.recoverMeasurements().catch(() => undefined);
      if (result)
        visibleProposals =
          (await showDecisions().catch(() => undefined)) ?? visibleProposals;
      const complete = result?.completeness === 'complete';
      const hiddenReceipt = result?.receipts.find(
        ({ proposalId, status }) =>
          status !== 'committed' && !visibleProposals?.has(proposalId),
      );
      const needsReview = !complete || hiddenReceipt !== undefined;
      const item = document.createElement('li');
      item.textContent = `${c1UnconfirmedMeasurement} ${manual}`;
      if (needsReview) list.replaceChildren(item);
      else list.replaceChildren();
      section.hidden = !needsReview;
      check.hidden = !needsReview;
      if (!complete && recheck) window.setTimeout(() => void recover(false), 800);
    } finally {
      check.disabled = false;
    }
  };

  check.addEventListener('click', (event) => {
    if (event.isTrusted) void recover(false);
  });

  return {
    show: () => {
      void recover(true);
    },
  };
};

const C1_TRANSFER_TYPE = 'application/x-planner-assistant-transfer';

interface C1ClipboardElements {
  surface: HTMLElement;
  draft: HTMLTextAreaElement;
  statement: HTMLElement;
  getTransfer: () => string | undefined;
  prepare: (ref?: string | null) => void;
}

const bindC1Clipboard = ({
  surface,
  draft,
  statement,
  getTransfer,
  prepare,
}: C1ClipboardElements): void => {
  let transferred = false;
  let copiedInternally: string | undefined;
  draft.addEventListener('input', () => {
    if (!draft.value) transferred = false;
  });
  surface.addEventListener('copy', (event) => {
    const clipboard = event.clipboardData;
    const selection = document.getSelection();
    const text =
      event.target === draft
        ? draft.value.slice(draft.selectionStart, draft.selectionEnd)
        : selection?.toString();
    if (!clipboard || !text) return;
    if (event.target === draft && !transferred) {
      copiedInternally = undefined;
      return;
    }
    const selectedStatement =
      event.target !== draft &&
      selection?.anchorNode &&
      statement.contains(selection.anchorNode) &&
      statement.contains(selection.focusNode) &&
      text === statement.textContent;
    clipboard.setData('text/plain', text);
    clipboard.setData(
      C1_TRANSFER_TYPE,
      (selectedStatement && getTransfer()) || 'unknown',
    );
    copiedInternally = text;
    event.preventDefault();
  });
  draft.addEventListener('cut', (event) => {
    if (!transferred) return;
    const clipboard = event.clipboardData;
    const { selectionStart, selectionEnd } = draft;
    if (!event.isTrusted || !clipboard || selectionStart === selectionEnd) return;
    copiedInternally = draft.value.slice(selectionStart, selectionEnd);
    clipboard.setData('text/plain', copiedInternally);
    clipboard.setData(C1_TRANSFER_TYPE, 'unknown');
    event.preventDefault();
    draft.setRangeText('', selectionStart, selectionEnd, 'end');
    if (!draft.value) transferred = false;
    prepare();
  });
  draft.addEventListener('paste', (event) => {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const text = clipboard.getData('text/plain');
    const hasReference = clipboard.types.includes(C1_TRANSFER_TYPE);
    // Keep an observed C1 copy internal even if the clipboard loses its custom type.
    if (!hasReference && text !== copiedInternally) return;
    event.preventDefault();
    draft.setRangeText(text, draft.selectionStart, draft.selectionEnd, 'end');
    transferred = true;
    prepare(hasReference ? clipboard.getData(C1_TRANSFER_TYPE) || null : null);
  });
  surface.addEventListener('dragstart', (event) => {
    event.preventDefault();
  });
  draft.addEventListener('drop', (event) => {
    event.preventDefault();
    transferred = true;
    prepare(null);
  });
};

const initializeC1Profile = async (
  c1Api: import('./surface-api').AssistantC1Api,
  status: HTMLElement,
  manual: string,
): Promise<boolean> => {
  const profileElement = <T extends HTMLElement>(id: string, type: new () => T): T => {
    const element = document.getElementById(id);
    if (!(element instanceof type)) throw new Error('Missing C1 profile element');
    return element;
  };
  const c1ProfileSetup = profileElement('profile-setup', HTMLDetailsElement);
  const c1ChooseProfile = profileElement('choose-profile', HTMLButtonElement);
  const c1RevokeProfile = profileElement('revoke-profile', HTMLButtonElement);
  const c1CreateProfileKey = profileElement('create-profile-key', HTMLButtonElement);
  const c1ProfileResult = profileElement('profile-result', HTMLElement);
  const c1PublicKey = profileElement('profile-public-key', HTMLElement);
  const c1ProfileButtons = [c1ChooseProfile, c1RevokeProfile, c1CreateProfileKey];

  const runC1ProfileAction = async (action: () => Promise<void>): Promise<void> => {
    for (const button of c1ProfileButtons) button.disabled = true;
    c1ProfileResult.textContent = '';
    try {
      await action();
    } catch {
      c1ProfileResult.textContent = 'Не удалось изменить допуск.';
    } finally {
      for (const button of c1ProfileButtons) button.disabled = false;
    }
  };

  c1ChooseProfile.addEventListener('click', (event) => {
    if (!event.isTrusted) return;
    void runC1ProfileAction(async () => {
      if (!(await c1Api.chooseProfile())) {
        c1ProfileResult.textContent =
          'Допуск не изменён. Проверьте файл, аккаунт и исходное состояние SuperSync.';
      }
    });
  });
  c1RevokeProfile.addEventListener('click', (event) => {
    if (!event.isTrusted) return;
    void runC1ProfileAction(async () => {
      if (!(await c1Api.revokeProfile()))
        c1ProfileResult.textContent = 'Допуск не отозван.';
    });
  });
  c1CreateProfileKey.addEventListener('click', (event) => {
    if (!event.isTrusted) return;
    void runC1ProfileAction(async () => {
      const key = await c1Api.createProfileKey();
      if (!key) {
        c1ProfileResult.textContent = 'Ключ профиля не создан.';
        return;
      }
      c1PublicKey.textContent = [
        `Идентификатор ключа: ${key.signerId}`,
        `Открытый ключ SPKI: ${key.publicKeySpki}`,
        `Отпечаток SHA-256: ${key.fingerprint}`,
      ].join('\n');
      c1PublicKey.hidden = false;
    });
  });

  const state = await c1Api.profileState();
  if (!state) return false;
  c1ProfileSetup.hidden = false;
  c1ProfileSetup.open = state.setupOnly;
  c1RevokeProfile.hidden = !state.admitted;
  if (state.setupOnly) {
    profileElement('assistant-controls', HTMLElement).hidden = true;
    status.textContent = `Нет действующего допуска SP Telos. ${manual}`;
  }
  return state.setupOnly;
};

const renderC1Text = (tag: 'p' | 'li', text: string): HTMLElement => {
  const element = document.createElement(tag);
  element.className = 'dialogue-text';
  element.textContent = text;
  return element;
};

const renderC1Turns = (
  { turns, measurementState }: C1MeasurementView,
  container: HTMLElement,
): void => {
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
    for (const { krRef, value } of measurementState ? [] : response.proposals) {
      const proposal = renderC1Text('p', `Предложенное измерение · ${String(value)}`);
      proposal.dataset.testid = 'assistant-dialogue-proposal';
      proposal.dataset.krRef = krRef;
      article.append(proposal);
    }
    return article;
  });
  container.replaceChildren(...articles);
};

type C1DecisionButtons = Record<C1ReviewAction, HTMLButtonElement>;

const createC1DecisionButtons = (
  run: (action: C1ReviewAction) => void,
): C1DecisionButtons => {
  const button = (action: C1ReviewAction, label: string): HTMLButtonElement => {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.hidden = true;
    element.addEventListener('click', (event) => {
      if (event.isTrusted) run(action);
    });
    return element;
  };
  return {
    rejected: button('rejected', 'Отклонить'),
    deferred: button('deferred', 'Отложить'),
    reconsider: button('reconsider', 'Рассмотреть снова'),
  };
};

const updateC1DecisionButtons = (
  buttons: C1DecisionButtons,
  review: C1Review | undefined,
  pending: boolean,
  available: boolean,
  reconsiderBlocked: boolean,
): string | undefined => {
  buttons.rejected.hidden =
    !available || (review !== undefined && review !== 'reconsidered');
  buttons.deferred.hidden = !available || review !== undefined;
  buttons.reconsider.hidden = !available || review !== 'deferred' || reconsiderBlocked;
  for (const button of Object.values(buttons)) button.disabled = pending;
  if (pending) return 'Исход решения пока неизвестен.';
  if (review === 'rejected') return 'Отклонено.';
  if (review === 'deferred') return 'Отложено.';
  if (review === 'unknown') return 'Исход решения пока неизвестен.';
  return undefined;
};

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
  ['incomplete-response', 'Ответ оборвался. Ввод сохранён.'],
]);
const renderC1SendStatus = (
  statusElement: HTMLElement,
  check: HTMLButtonElement,
  result: C1SendStatus | undefined,
  manual: string,
): void => {
  const status = result?.status ?? 'unknown';
  const message =
    result?.status === 'failed'
      ? (c1FailureMessages.get(result.reason) ?? 'Сессия ассистента недоступна.')
      : c1SendMessages[result?.status ?? 'unknown'];
  statusElement.dataset.state = status;
  statusElement.textContent = `${message} ${manual}`;
  check.hidden = status !== 'pending' && status !== 'unknown';
};

const c1AvailabilityMessages = new Map([
  ['adapter-unavailable', 'Адаптер ассистента пока недоступен.'],
  ['credential-unavailable', 'Ключ недоступен в защищённом хранилище.'],
  ['session-unavailable', 'Сессия ассистента недоступна.'],
]);
type C1Availability = import('./surface-api').AssistantC1Availability;
const c1AvailabilityMessage = (
  availability: Extract<C1Availability, { status: 'unavailable' }>,
): string | undefined =>
  availability.oauth?.canSignIn
    ? 'Войдите через ChatGPT.'
    : c1AvailabilityMessages.get(availability.reason);

const renderC1ChatGptAccount = (
  button: HTMLButtonElement,
  oauth: C1Availability['oauth'],
): void => {
  button.hidden = !oauth?.canSignIn;
  button.textContent = oauth?.account
    ? `Сменить аккаунт ChatGPT · ${oauth.account}`
    : 'Войти через ChatGPT';
};

const c1SurfacePresentation = {
  renderSendStatus: renderC1SendStatus,
  availabilityMessage: c1AvailabilityMessage,
  renderChatGptAccount: renderC1ChatGptAccount,
  initializeProfile: initializeC1Profile,
  createRecovery: createC1RecoveryView,
  bindClipboard: bindC1Clipboard,
  renderTurns: renderC1Turns,
  createDecisionButtons: createC1DecisionButtons,
  updateDecisionButtons: updateC1DecisionButtons,
  measurementOutcome: c1MeasurementOutcome,
  focusDecision: focusC1Decision,
};
type C1SurfaceWindow = Window & { c1SurfaceView?: typeof c1SurfacePresentation };
(window as C1SurfaceWindow).c1SurfaceView = c1SurfacePresentation;
