import React from 'react';
import { Sparkles, Loader2 } from 'lucide-react';
import { useAIStore } from '../../store/aiStore';

interface CompletionStatusIndicatorProps {
  isLoading: boolean;
}

export const CompletionStatusIndicator: React.FC<CompletionStatusIndicatorProps> = ({
  isLoading,
}) => {
  const { completionEnabled, provider, getApiKey } = useAIStore();
  const hasKey = !!getApiKey(provider);

  if (!completionEnabled) return null;

  return (
    <div
      className="absolute bottom-2 right-3 z-10 flex items-center gap-1.5 px-2 py-1 rounded bg-surface-raised/80 backdrop-blur-sm border border-border text-[10px] font-mono text-text-tertiary select-none"
      title={
        !hasKey
          ? 'Set an API key in AI Settings to enable completions'
          : isLoading
          ? 'AI completion loading...'
          : `AI completions active (${provider})`
      }
    >
      {isLoading ? (
        <Loader2 className="w-3 h-3 animate-spin text-accent" />
      ) : (
        <Sparkles
          className={`w-3 h-3 ${hasKey ? 'text-accent' : 'text-text-tertiary opacity-50'}`}
        />
      )}
      <span className="uppercase">{provider}</span>
      {!hasKey && <span className="text-semantic-warning">no key</span>}
    </div>
  );
};
