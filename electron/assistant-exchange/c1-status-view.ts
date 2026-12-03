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

const c1DraftMessages = new Map<C1DraftWarning, string>([
  ['unavailable', 'Локальное хранилище черновика недоступно.'],
  ['read-failed', 'Не удалось прочитать черновик на этом устройстве.'],
  ['save-failed', 'Черновик не сохранён на этом устройстве.'],
  [
    'replace-required',
    'Найден предыдущий черновик. Текущий ввод сохранится по вашему выбору.',
  ],
]);
const c1DraftMessage = (warning: C1DraftWarning): string | undefined =>
  c1DraftMessages.get(warning);

const c1StatusPresentation = {
  renderSendStatus: renderC1SendStatus,
  availabilityMessage: c1AvailabilityMessage,
  draftMessage: c1DraftMessage,
  renderChatGptAccount: renderC1ChatGptAccount,
};
type C1StatusWindow = Window & { c1StatusView?: typeof c1StatusPresentation };
(window as C1StatusWindow).c1StatusView = c1StatusPresentation;
