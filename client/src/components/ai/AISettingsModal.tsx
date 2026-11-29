import React, { useEffect, useState } from 'react';
import { useAIStore } from '../../store/aiStore';
import { AIProvider } from '@syncwrite/shared';
import { Modal } from '../common/Modal';
import { Button } from '../common/Button';
import { Input } from '../common/Input';
import { Sparkles, Key, Eye, EyeOff, CheckCircle2, XCircle, Zap } from 'lucide-react';
import toast from 'react-hot-toast';

export const AISettingsModal: React.FC<{ isOpen: boolean; onClose: () => void }> = ({
  isOpen,
  onClose,
}) => {
  const {
    provider,
    setProvider,
    getApiKey,
    setApiKey,
    completionEnabled,
    setCompletionEnabled,
    getAcceptanceRate,
    completionsShown,
  } = useAIStore();

  const [selectedProvider, setSelectedProvider] = useState<AIProvider>(provider);
  const [key, setKey] = useState(getApiKey(provider));
  const [showKey, setShowKey] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<'success' | 'error' | null>(null);

  useEffect(() => {
    if (isOpen) {
      setSelectedProvider(provider);
      setKey(getApiKey(provider));
      setTestResult(null);
    }
  }, [isOpen, provider, getApiKey]);

  const handleProviderChange = (p: AIProvider) => {
    setSelectedProvider(p);
    setKey(getApiKey(p));
    setTestResult(null);
  };

  const handleSave = () => {
    setProvider(selectedProvider);
    setApiKey(selectedProvider, key.trim());
    toast.success(`${selectedProvider.toUpperCase()} API key saved`);
    onClose();
  };

  /**
   * Test Connection: Send a minimal prompt to verify the API key works.
   */
  const handleTestConnection = async () => {
    if (!key.trim()) {
      toast.error('Enter an API key first');
      return;
    }

    setIsTesting(true);
    setTestResult(null);

    try {
      if (selectedProvider === 'openai') {
        const { default: OpenAI } = await import('openai');
        const openai = new OpenAI({ apiKey: key.trim(), dangerouslyAllowBrowser: true });
        await openai.chat.completions.create({
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: 'Reply with "ok"' }],
          max_tokens: 3,
        });
      } else if (selectedProvider === 'groq') {
        const { default: OpenAI } = await import('openai');
        const { GROQ_BASE_URL, GROQ_DEFAULT_MODEL } = await import('./providers/groq');
        const groq = new OpenAI({
          apiKey: key.trim(),
          baseURL: GROQ_BASE_URL,
          dangerouslyAllowBrowser: true,
        });
        await groq.chat.completions.create({
          model: GROQ_DEFAULT_MODEL,
          messages: [{ role: 'user', content: 'Reply with "ok"' }],
          max_completion_tokens: 32,
          reasoning_effort: 'low',
        } as any);
      } else if (selectedProvider === 'gemini') {
        const { GoogleGenerativeAI } = await import('@google/generative-ai');
        const genAI = new GoogleGenerativeAI(key.trim());
        const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash-lite' });
        await model.generateContent('Reply with "ok"');
      } else if (selectedProvider === 'anthropic') {
        const { apiClient } = await import('../../api/client');
        await apiClient.post(
          '/ai/proxy/anthropic',
          {
            payload: {
              model: 'claude-3-5-haiku-20241022',
              max_tokens: 3,
              messages: [{ role: 'user', content: 'Reply with "ok"' }],
            },
          },
          { headers: { 'x-api-key': key.trim() } }
        );
      }

      setTestResult('success');
      toast.success('Connection successful!');
    } catch (err: any) {
      setTestResult('error');
      const msg = err?.message || err?.response?.data?.error?.message || 'Connection failed';
      toast.error(`Test failed: ${msg}`);
    } finally {
      setIsTesting(false);
    }
  };

  const providerInfo: Record<AIProvider, { label: string; hint: string }> = {
    groq: {
      label: 'Groq (Free)',
      hint: 'Uses openai/gpt-oss-120b on Groq (ultra-fast free tier)',
    },
    openai: {
      label: 'OpenAI',
      hint: 'Uses gpt-4o-mini (~$0.15 per 1M input tokens)',
    },
    gemini: {
      label: 'Gemini',
      hint: 'Uses gemini-2.0-flash-lite (free tier available)',
    },
    anthropic: {
      label: 'Anthropic',
      hint: 'Uses claude-3-5-haiku (~$0.25 per 1M input tokens)',
    },
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="AI Intelligence Settings">
      <div className="flex flex-col gap-4">
        {/* Autocomplete toggle */}
        <div className="flex items-center justify-between p-3 bg-surface-sunken rounded border border-border">
          <div className="flex items-center gap-2">
            <Zap className="w-4 h-4 text-accent" />
            <div>
              <p className="text-xs font-semibold text-text-primary">AI Autocomplete</p>
              <p className="text-[10px] text-text-tertiary">
                Inline code suggestions while you type (Alt+\ to trigger)
              </p>
            </div>
          </div>
          <button
            onClick={() => setCompletionEnabled(!completionEnabled)}
            className={`relative w-9 h-5 rounded-full transition-colors ${
              completionEnabled ? 'bg-accent' : 'bg-border'
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform ${
                completionEnabled ? 'translate-x-4' : 'translate-x-0'
              }`}
            />
          </button>
        </div>

        {/* Provider selection */}
        <div>
          <label className="text-xs font-semibold text-text-secondary uppercase tracking-wider block mb-2">
            Select Provider
          </label>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {(['groq', 'openai', 'gemini', 'anthropic'] as AIProvider[]).map((p) => (
              <button
                key={p}
                onClick={() => handleProviderChange(p)}
                className={`py-2 px-2.5 text-xs font-medium rounded border transition-colors ${
                  selectedProvider === p
                    ? 'border-accent bg-accent/10 text-accent font-semibold'
                    : 'border-border bg-surface-raised text-text-secondary hover:text-text-primary'
                }`}
              >
                {providerInfo[p].label}
              </button>
            ))}
          </div>
          <p className="text-[10px] text-text-tertiary mt-1.5">
            {providerInfo[selectedProvider].hint}
          </p>
        </div>

        {/* API Key input */}
        <div className="relative">
          <Input
            label={`${providerInfo[selectedProvider].label} API Key`}
            type={showKey ? 'text' : 'password'}
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              setTestResult(null);
            }}
            placeholder={`Enter your ${selectedProvider} API key...`}
          />
          <button
            type="button"
            onClick={() => setShowKey(!showKey)}
            className="absolute right-3 top-8 text-text-tertiary hover:text-text-primary"
          >
            {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          </button>
        </div>

        {/* Test Connection button */}
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleTestConnection}
            isLoading={isTesting}
            className="text-xs"
          >
            Test Connection
          </Button>
          {testResult === 'success' && (
            <span className="flex items-center gap-1 text-xs text-semantic-success">
              <CheckCircle2 className="w-3.5 h-3.5" /> Connected
            </span>
          )}
          {testResult === 'error' && (
            <span className="flex items-center gap-1 text-xs text-semantic-error">
              <XCircle className="w-3.5 h-3.5" /> Failed
            </span>
          )}
        </div>

        {/* Key storage notice */}
        <p className="text-[11px] text-text-tertiary leading-normal">
          <Key className="w-3.5 h-3.5 inline mr-1 text-accent" />
          Keys are stored <strong>strictly on your local device</strong> via localStorage.
          Requests to Groq, OpenAI, and Gemini are sent directly from your browser. Anthropic
          requests are proxied through the server without storing your key.
        </p>

        {/* Acceptance rate */}
        {completionsShown > 0 && (
          <div className="text-[11px] text-text-tertiary border-t border-border pt-2">
            <Sparkles className="w-3 h-3 inline mr-1 text-accent" />
            Session stats: {getAcceptanceRate()}% acceptance rate ({completionsShown} suggestions
            shown)
          </div>
        )}

        {/* Action buttons */}
        <div className="flex justify-end gap-2 pt-2 border-t border-border">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" onClick={handleSave}>
            Save Key
          </Button>
        </div>
      </div>
    </Modal>
  );
};
