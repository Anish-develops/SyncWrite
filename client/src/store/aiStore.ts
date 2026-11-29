import { create } from 'zustand';
import { AIProvider, ReviewComment } from '@syncwrite/shared';

interface AIState {
  provider: AIProvider;
  completionEnabled: boolean;
  isReviewing: boolean;
  activeReviewComments: ReviewComment[];
  completionsShown: number;
  completionsAccepted: number;

  setProvider: (provider: AIProvider) => void;
  getApiKey: (provider?: AIProvider) => string;
  setApiKey: (provider: AIProvider, key: string) => void;
  setCompletionEnabled: (enabled: boolean) => void;
  setReviewing: (reviewing: boolean) => void;
  setReviewComments: (comments: ReviewComment[]) => void;
  dismissComment: (index: number) => void;
  trackCompletionShown: () => void;
  trackCompletionAccepted: () => void;
  getAcceptanceRate: () => number;
}

function getEnvApiKey(provider: AIProvider): string {
  if (provider === 'groq') {
    return import.meta.env.VITE_GROQ_API_KEY || '';
  }
  return '';
}

function resolveInitialProvider(): AIProvider {
  const stored = localStorage.getItem('syncwrite_ai_provider') as AIProvider | null;
  const envDefault = import.meta.env.VITE_DEFAULT_AI_PROVIDER as AIProvider | undefined;

  if (stored) {
    // If user hasn't configured a key for the stored provider, prefer a preconfigured local test provider
    const hasStoredKey =
      !!localStorage.getItem(`syncwrite_ai_key_${stored}`) || !!getEnvApiKey(stored);
    if (!hasStoredKey && envDefault && getEnvApiKey(envDefault)) {
      return envDefault;
    }
    return stored;
  }

  return envDefault || 'openai';
}

export const useAIStore = create<AIState>((set, get) => ({
  provider: resolveInitialProvider(),
  completionEnabled:
    localStorage.getItem('syncwrite_completion_enabled') !== 'false',
  isReviewing: false,
  activeReviewComments: [],
  completionsShown: 0,
  completionsAccepted: 0,

  setProvider: (provider) => {
    localStorage.setItem('syncwrite_ai_provider', provider);
    set({ provider });
  },

  getApiKey: (prov) => {
    const target = prov || get().provider;
    return localStorage.getItem(`syncwrite_ai_key_${target}`) || getEnvApiKey(target);
  },

  setApiKey: (prov, key) => {
    localStorage.setItem(`syncwrite_ai_key_${prov}`, key);
  },

  setCompletionEnabled: (enabled) => {
    localStorage.setItem('syncwrite_completion_enabled', String(enabled));
    set({ completionEnabled: enabled });
  },

  setReviewing: (isReviewing) => set({ isReviewing }),
  setReviewComments: (activeReviewComments) => set({ activeReviewComments }),

  dismissComment: (index) => {
    const current = [...get().activeReviewComments];
    current.splice(index, 1);
    set({ activeReviewComments: current });
  },

  trackCompletionShown: () => {
    set({ completionsShown: get().completionsShown + 1 });
  },

  trackCompletionAccepted: () => {
    set({ completionsAccepted: get().completionsAccepted + 1 });
  },

  getAcceptanceRate: () => {
    const { completionsShown, completionsAccepted } = get();
    if (completionsShown === 0) return 0;
    return Math.round((completionsAccepted / completionsShown) * 100);
  },
}));
