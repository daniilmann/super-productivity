import { contextBridge, ipcRenderer } from 'electron';
import type { AssistantC1Api } from './surface-api';

const api: AssistantC1Api = {
  initializeDraft: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'initialize-draft') as ReturnType<
      AssistantC1Api['initializeDraft']
    >,
  retryDraftRead: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'retry-draft-read') as ReturnType<
      AssistantC1Api['retryDraftRead']
    >,
  acceptDraftReplacement: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'accept-draft-replacement') as ReturnType<
      AssistantC1Api['acceptDraftReplacement']
    >,
  authorizeKeyResult: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'authorize-key-result') as ReturnType<
      AssistantC1Api['authorizeKeyResult']
    >,
  removeKeyResult: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'remove-key-result') as ReturnType<
      AssistantC1Api['removeKeyResult']
    >,
  openJournal: (proposalId) =>
    ipcRenderer.invoke('assistant-exchange:c1', 'open-journal', proposalId) as ReturnType<
      AssistantC1Api['openJournal']
    >,
  dialogue: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'dialogue') as ReturnType<
      AssistantC1Api['dialogue']
    >,
  availability: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'availability') as ReturnType<
      AssistantC1Api['availability']
    >,
  preview: (text, transferRef) =>
    ipcRenderer.invoke(
      'assistant-exchange:c1',
      'preview',
      transferRef === undefined ? text : { text, transferRef },
    ) as ReturnType<AssistantC1Api['preview']>,
  cancel: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'cancel') as ReturnType<
      AssistantC1Api['cancel']
    >,
  send: (id) =>
    ipcRenderer.invoke('assistant-exchange:c1', 'send', id) as ReturnType<
      AssistantC1Api['send']
    >,
  status: (id) =>
    ipcRenderer.invoke('assistant-exchange:c1', 'status', id) as ReturnType<
      AssistantC1Api['status']
    >,
  previewMeasurements: (choices) =>
    ipcRenderer.invoke(
      'assistant-exchange:c1',
      'preview-measurements',
      choices,
    ) as ReturnType<AssistantC1Api['previewMeasurements']>,
  applyMeasurements: (preview) =>
    ipcRenderer.invoke(
      'assistant-exchange:c1',
      'apply-measurements',
      preview,
    ) as ReturnType<AssistantC1Api['applyMeasurements']>,
  reviewMeasurement: (proposalId, action) =>
    ipcRenderer.invoke('assistant-exchange:c1', 'review-measurement', {
      proposalId,
      action,
    }) as ReturnType<AssistantC1Api['reviewMeasurement']>,
  checkMeasurementDecision: (proposalId) =>
    ipcRenderer.invoke(
      'assistant-exchange:c1',
      'check-measurement-decision',
      proposalId,
    ) as ReturnType<AssistantC1Api['checkMeasurementDecision']>,
  measurementStatus: (attemptId) =>
    ipcRenderer.invoke(
      'assistant-exchange:c1',
      'measurement-status',
      attemptId,
    ) as ReturnType<AssistantC1Api['measurementStatus']>,
  recoverMeasurements: (attemptId) =>
    ipcRenderer.invoke(
      'assistant-exchange:c1',
      'recover-measurements',
      attemptId,
    ) as ReturnType<AssistantC1Api['recoverMeasurements']>,
  profileState: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'profile-state') as ReturnType<
      AssistantC1Api['profileState']
    >,
  chooseProfile: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'choose-profile') as ReturnType<
      AssistantC1Api['chooseProfile']
    >,
  revokeProfile: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'revoke-profile') as ReturnType<
      AssistantC1Api['revokeProfile']
    >,
  createProfileKey: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'create-profile-key') as ReturnType<
      AssistantC1Api['createProfileKey']
    >,
  signInChatGpt: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'chatgpt-sign-in') as ReturnType<
      AssistantC1Api['signInChatGpt']
    >,
  setCredential: (credential) =>
    ipcRenderer.invoke(
      'assistant-exchange:c1',
      'set-credential',
      credential,
    ) as ReturnType<AssistantC1Api['setCredential']>,
};

contextBridge.exposeInMainWorld('assistantExchange', api);
