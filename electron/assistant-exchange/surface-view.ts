type C1RecoveryApi = import('./surface-api').AssistantC1Api;

interface C1RecoveryElements {
  section: HTMLElement;
  list: HTMLElement;
  check: HTMLButtonElement;
}

const c1RecoveryMessages = {
  failed: 'Измерение не внесено.',
  unknown: 'Исход предыдущего внесения неизвестен.',
  committed: 'Измерение записано.',
  pending: 'Внесение ожидает подтверждения.',
};
const c1RecoveryDate = new Intl.DateTimeFormat('ru', {
  dateStyle: 'medium',
  timeStyle: 'medium',
});

interface C1RecoveryView {
  show: () => void;
  clear: () => void;
}

const createC1RecoveryView = (
  api: C1RecoveryApi,
  manual: string,
  { section, list, check: checkAll }: C1RecoveryElements,
): C1RecoveryView => {
  let selected = false;
  const isSelected = (): boolean => selected;
  const recoverC1Measurements = async (
    recheck = true,
    attemptId?: string,
  ): Promise<void> => {
    if (!isSelected() || checkAll.disabled) return;
    checkAll.disabled = true;
    try {
      const receipts = await api.recoverMeasurements(attemptId).catch(() => undefined);
      if (!isSelected()) return;
      let checked: HTMLLIElement | undefined;
      const items = receipts?.map((receipt) => {
        const { status, proposedValue, decidedAt } = receipt;
        const item = document.createElement('li');
        const label = `Предложение ${String(proposedValue)}, ${c1RecoveryDate.format(decidedAt)}`;
        item.textContent = `${label}. ${c1RecoveryMessages[status]}`;
        const details = document.createElement('details');
        const title = document.createElement('summary');
        title.textContent = 'Идентификатор попытки';
        details.append(title, receipt.attemptId);
        item.append(details);
        if (status === 'unknown') {
          const check = document.createElement('button');
          check.type = 'button';
          check.textContent = 'Сверить эту попытку';
          check.addEventListener('click', (event) => {
            if (event.isTrusted) void recoverC1Measurements(false, receipt.attemptId);
          });
          item.append(check);
        }
        if (receipt.attemptId === attemptId) checked = item;
        return item;
      });
      if (items) {
        list.replaceChildren(...items);
      } else {
        const item = document.createElement('li');
        item.textContent = `Не удалось сверить предыдущие внесения. ${manual}`;
        list.replaceChildren(item);
      }
      section.hidden = items?.length === 0;
      checkAll.hidden = !!receipts;
      if (checked) {
        checked.tabIndex = -1;
        checked.focus();
      }
      if (!receipts && recheck)
        window.setTimeout(() => void recoverC1Measurements(false), 800);
    } finally {
      checkAll.disabled = false;
    }
  };

  checkAll.addEventListener('click', (event) => {
    if (event.isTrusted) void recoverC1Measurements(false);
  });

  return {
    show: () => {
      selected = true;
      void recoverC1Measurements();
    },
    clear: () => {
      selected = false;
      section.hidden = true;
      list.replaceChildren();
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

const c1SurfacePresentation = {
  initializeProfile: initializeC1Profile,
  createRecovery: createC1RecoveryView,
  bindClipboard: bindC1Clipboard,
};
type C1SurfaceWindow = Window & { c1SurfaceView?: typeof c1SurfacePresentation };
(window as C1SurfaceWindow).c1SurfaceView = c1SurfacePresentation;
