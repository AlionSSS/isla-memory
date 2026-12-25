import type { EpisodeItem, ForgetPreviewResult, SemanticItem } from '../../types.ts';

export interface EpisodeFormState {
  topic: string;
  summary: string;
  outcome: EpisodeItem['outcome'];
  salienceScore: number;
  reextract: boolean;
}

export interface CreateSemanticFormState {
  scopeType: 'dm' | 'group_member' | 'group';
  chatId: string;
  subjectId: string;
  category: 'user_profile' | 'group_context' | 'domain_fact';
  subCategory: 'identity' | 'personal_fact' | 'preference';
  content: string;
}

export interface ForgetFormState {
  scope: 'private' | 'group';
  chatId: string;
  targetUserId: string;
  keyword: string;
}

export interface MemoriesModalState {
  activeModal: 'editEp' | 'editSem' | 'createSem' | 'forget' | null;
  saving: boolean;
  error: string | null;
  editingEp: EpisodeItem | null;
  epForm: EpisodeFormState;
  editingSem: SemanticItem | null;
  semEditText: string;
  createForm: CreateSemanticFormState;
  forgetForm: ForgetFormState;
  forgetPreview: ForgetPreviewResult | null;
}

export type MemoriesModalAction =
  | { type: 'resetAll' }
  | { type: 'closeModal' }
  | { type: 'openEditEp'; episode: EpisodeItem }
  | { type: 'updateEpForm'; patch: Partial<EpisodeFormState> }
  | { type: 'openEditSem'; semantic: SemanticItem }
  | { type: 'setSemEditText'; text: string }
  | { type: 'openCreateSem' }
  | { type: 'updateCreateForm'; patch: Partial<CreateSemanticFormState> }
  | { type: 'createSemSucceeded' }
  | { type: 'openForget' }
  | { type: 'updateForgetForm'; patch: Partial<ForgetFormState> }
  | { type: 'setForgetPreview'; preview: ForgetPreviewResult | null }
  | { type: 'startRequest' }
  | { type: 'requestError'; error: string }
  | { type: 'finishRequest' };

export const initialMemoriesModalState: MemoriesModalState = {
  activeModal: null,
  saving: false,
  error: null,
  editingEp: null,
  epForm: {
    topic: '',
    summary: '',
    outcome: 'resolved',
    salienceScore: 3,
    reextract: false,
  },
  editingSem: null,
  semEditText: '',
  createForm: {
    scopeType: 'dm',
    chatId: '',
    subjectId: '',
    category: 'user_profile',
    subCategory: 'personal_fact',
    content: '',
  },
  forgetForm: {
    scope: 'group',
    chatId: '',
    targetUserId: '',
    keyword: '',
  },
  forgetPreview: null,
};

export function memoriesModalReducer(
  state: MemoriesModalState,
  action: MemoriesModalAction,
): MemoriesModalState {
  switch (action.type) {
    case 'resetAll':
      return {
        ...initialMemoriesModalState,
        createForm: state.createForm,
        forgetForm: state.forgetForm,
      };
    case 'closeModal':
      return {
        ...state,
        activeModal: null,
        saving: false,
        error: null,
        editingEp: null,
        editingSem: null,
      };
    case 'openEditEp':
      return {
        ...state,
        activeModal: 'editEp',
        saving: false,
        error: null,
        editingEp: action.episode,
        epForm: {
          topic: action.episode.topic,
          summary: action.episode.summary,
          outcome: action.episode.outcome,
          salienceScore: action.episode.salienceScore,
          reextract: false,
        },
      };
    case 'updateEpForm':
      return {
        ...state,
        epForm: { ...state.epForm, ...action.patch },
      };
    case 'openEditSem':
      return {
        ...state,
        activeModal: 'editSem',
        saving: false,
        error: null,
        editingSem: action.semantic,
        semEditText: action.semantic.content,
      };
    case 'setSemEditText':
      return {
        ...state,
        semEditText: action.text,
      };
    case 'openCreateSem':
      return {
        ...state,
        activeModal: 'createSem',
        saving: false,
        error: null,
      };
    case 'updateCreateForm':
      return {
        ...state,
        createForm: { ...state.createForm, ...action.patch },
      };
    case 'createSemSucceeded':
      return {
        ...state,
        activeModal: null,
        saving: false,
        error: null,
        createForm: { ...state.createForm, content: '' },
      };
    case 'openForget':
      return {
        ...state,
        activeModal: 'forget',
        saving: false,
        error: null,
        forgetPreview: null,
      };
    case 'updateForgetForm':
      return {
        ...state,
        forgetForm: { ...state.forgetForm, ...action.patch },
        forgetPreview: null,
        error: null,
      };
    case 'setForgetPreview':
      return {
        ...state,
        forgetPreview: action.preview,
        saving: false,
        error: null,
      };
    case 'startRequest':
      return {
        ...state,
        saving: true,
        error: null,
      };
    case 'requestError':
      return {
        ...state,
        saving: false,
        error: action.error,
      };
    case 'finishRequest':
      return {
        ...state,
        saving: false,
      };
  }
}
