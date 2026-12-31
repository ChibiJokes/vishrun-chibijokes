import type { SpindleFrontendContext } from 'lumiverse-spindle-types';
import { fetchCharacter, extractRegexScripts, hasTavernHelperScripts } from './lumiverse/fetch-character';
import { setActiveCard, clearActiveCard, getActiveCard } from './state/active-card';
import { installMessageHooks } from './hooks/message-rendered';
import { rebuildCapturesFromContent } from './hooks/tag-interceptor';
import { registerMvuDisplayStrip } from './hooks/mvu-display-strip';
import { installStatusBarInjectHook } from './hooks/status-bar-inject';
import { destroyAllRegisteredWidgetsForMessage } from './render/widget-iframe';
import { shouldRescanForChangedFields } from './core/chat-changed-filter';
import { createScriptsPanel, type ScriptsPanel, type OnReloadScript } from './settings/scripts-panel';
import { ScriptRunner } from './settings/script-runner';
import { loadEnabledScripts, initScriptStorage, getActiveLoomPresetId } from './settings/script-storage';
import { requestRegexTakeover } from './core/regex-takeover-client';
import { createScriptToolsClient } from './core/script-tools-client';

interface ChatChangedPayload {
  chatId?: string | null;
  characterId?: string | null;
  changedFields?: string[];
}

interface MessageEventPayload {
  chatId?: string;
  message?: { id?: string; content?: string };
  action?: string;
  swipeId?: number;
  previousSwipeId?: number;
}

interface ActivatedWorldInfoSummary {
  id: string;
  comment?: string;
  keys?: string[];
  source?: string;
  score?: number;
  bookId?: string;
  bookSource?: string;
}

interface PreGenerationRequest {
  requestId: string;
  chatId: string;
  generationType?: string;
  activatedWorldInfo: ActivatedWorldInfoSummary[];
  getWorldInfoEntries: () => Promise<unknown[]>;
  signal: AbortSignal;
}

type PreGenerationMessagePatchMode = 'append' | 'prepend' | 'replace';

interface PreGenerationMessagePatch {
  sourceMessageId: string;
  content: string;
  mode?: PreGenerationMessagePatchMode;
}

interface PreGenerationResult {
  messagePatches?: PreGenerationMessagePatch[];
}

type PreGenerationHandler = (
  request: PreGenerationRequest,
) => void | PreGenerationResult | Promise<void | PreGenerationResult>;


interface UserMessageProcessRequest {
  requestId: string;
  chatId: string;
  generationType?: string;
  message: { id: string; content: string };
  signal: AbortSignal;
}

interface UserMessageProcessResult {
  content?: string;
  cancelGeneration?: boolean;
  removeMessage?: boolean;
}

type UserMessageProcessHandler = (
  request: UserMessageProcessRequest,
) => void | string | UserMessageProcessResult | Promise<void | string | UserMessageProcessResult>;

type NativeResourceName = 'personas' | 'world_books' | 'chat' | 'message_render' | 'tokens';

type PendingNativeResource = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export function setup(ctx: SpindleFrontendContext) {
  const hooks = installMessageHooks(ctx);
  const unsubMvuDisplayStrip = registerMvuDisplayStrip(ctx);
  const unsubStatusBarInject = installStatusBarInjectHook(ctx);

  // ── Generation relay bridge ──────────────────────────────────────────
  // Exposes window.__vishrunGenerate for injected scripts
  // that need LLM access on hosted Lumiverse (where /generate/raw is
  // localhost-only). Requests go: window → ctx.sendToBackend() → worker
  // → api.generate.raw() over IPC → result back here → resolve promise.
  type PendingGenerate = {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    signal?: AbortSignal;
    abortHandler?: () => void;
  };
  const pendingGenerates = new Map<string, PendingGenerate>();
  const pendingNativeResources = new Map<string, PendingNativeResource>();
  const pendingWorldInfoLookups = new Map<string, { resolve: (entries: unknown[]) => void; reject: (error: Error) => void }>();
  const preGenerationHandlers = new Set<PreGenerationHandler>();
  const preGenerationControllers = new Map<string, { controller: AbortController; chatId: string }>();
  const userMessageHandlers = new Set<UserMessageProcessHandler>();
  const userMessageControllers = new Map<string, { controller: AbortController; chatId: string }>();

  const callNativeResource = (
    resource: NativeResourceName,
    operation: string,
    args: unknown[] = [],
  ): Promise<unknown> => {
    const requestId = ctx.uuid.v4();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pendingNativeResources.has(requestId)) return;
        pendingNativeResources.delete(requestId);
        reject(new Error(`Vishrun native ${resource}.${operation} request timed out`));
      }, 15_000);

      pendingNativeResources.set(requestId, { resolve, reject, timer });
      try {
        ctx.sendToBackend({
          type: 'vsh_native_resource',
          requestId,
          resource,
          operation,
          args,
        });
      } catch (error) {
        clearTimeout(timer);
        pendingNativeResources.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };


  const DISPLAY_OWNER_IDENTIFIER = 'vishrun_chibijokes';

  type LocalMessageRenderHold = {
    id: string;
    chatId: string;
    messageId: string | null;
    overrideContent: string;
    allowedContent?: string;
  };

  const localRenderHolds = new Map<string, LocalMessageRenderHold>();
  const localRenderTargets = new Map<string, string>();
  let displayOwnerReloadRequired = false;

  const renderTargetKey = (chatId: string, messageId: string) => `${chatId}\u0000${messageId}`;

  const invalidateDisplay = () => {
    try { ctx.display?.invalidate(['*']); } catch (_) {}
  };

  const removeLocalRenderHold = (idValue: string) => {
    const id = String(idValue || '');
    const hold = localRenderHolds.get(id);
    if (!hold) return null;
    localRenderHolds.delete(id);
    if (hold.messageId) {
      const key = renderTargetKey(hold.chatId, hold.messageId);
      if (localRenderTargets.get(key) === id) localRenderTargets.delete(key);
    }
    return hold;
  };

  const setLocalRenderHold = (spec: Record<string, unknown>) => {
    const id = String(spec?.id || '').trim();
    const chatId = String(spec?.chatId || '').trim();
    const messageId = spec?.messageId == null ? '' : String(spec.messageId).trim();
    if (!id) throw new Error('Message render hold id is required.');
    if (!chatId) throw new Error('Message render chatId is required.');
    removeLocalRenderHold(id);
    const hold: LocalMessageRenderHold = {
      id,
      chatId,
      messageId: messageId || null,
      overrideContent: String(spec?.content ?? ''),
    };
    localRenderHolds.set(id, hold);
    if (hold.messageId) localRenderTargets.set(renderTargetKey(chatId, hold.messageId), id);
    invalidateDisplay();
    return hold;
  };

  const bindLocalRenderHold = (holdIdValue: string, messageIdValue: string) => {
    const holdId = String(holdIdValue || '').trim();
    const messageId = String(messageIdValue || '').trim();
    const hold = localRenderHolds.get(holdId);
    if (!hold) throw new Error('Message render hold is not active.');
    if (!messageId) throw new Error('Message render messageId is required.');
    if (hold.messageId) {
      const oldKey = renderTargetKey(hold.chatId, hold.messageId);
      if (localRenderTargets.get(oldKey) === hold.id) localRenderTargets.delete(oldKey);
    }
    hold.messageId = messageId;
    localRenderTargets.set(renderTargetKey(hold.chatId, messageId), hold.id);
    invalidateDisplay();
    return hold;
  };

  const localRenderHoldFor = (chatIdValue: unknown, messageIdValue: unknown): LocalMessageRenderHold | null => {
    const chatId = String(chatIdValue || '');
    const messageId = String(messageIdValue || '');
    if (!chatId || !messageId) return null;
    const id = localRenderTargets.get(renderTargetKey(chatId, messageId));
    return id ? localRenderHolds.get(id) ?? null : null;
  };

  const postJson = async (url: string, body: unknown): Promise<any> => {
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      let detail = '';
      try { detail = String(await response.text()).slice(0, 300); } catch (_) {}
      throw new Error(`Display resolver request failed: HTTP ${response.status}${detail ? ` · ${detail}` : ''}`);
    }
    return await response.json();
  };

  const readChatDisplayOwner = async (chatId: string): Promise<string | null> => {
    const response = await fetch(`/api/v1/chats/${encodeURIComponent(chatId)}?messages=false`, {
      credentials: 'include',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`Chat display-owner lookup failed: HTTP ${response.status}`);
    const body = await response.json() as { character_display_owner?: unknown };
    return typeof body.character_display_owner === 'string' && body.character_display_owner
      ? body.character_display_owner
      : null;
  };

  const prepareDisplayOwnership = async (
    options: { chatId?: string; characterId?: string } = {},
  ): Promise<Record<string, unknown>> => {
    if (!ctx.display) return { ready: false, reason: 'display-resolver-unavailable' };

    const active = ctx.getActiveChat();
    const chatId = String(options.chatId || active.chatId || '').trim();
    const characterId = String(options.characterId || active.characterId || '').trim();
    if (!chatId || !characterId) return { ready: false, reason: 'chat-or-character-unavailable' };

    const currentOwner = await readChatDisplayOwner(chatId);
    if (currentOwner && currentOwner !== DISPLAY_OWNER_IDENTIFIER) {
      return { ready: false, conflict: true, owner: currentOwner, chatId, characterId };
    }

    if (currentOwner === DISPLAY_OWNER_IDENTIFIER && !displayOwnerReloadRequired) {
      return { ready: true, owner: currentOwner, chatId, characterId, reloadRequired: false };
    }

    const result = await callNativeResource('message_render', 'ensureOwner', [characterId]) as {
      changed?: boolean;
      owner?: string;
    };

    if (result?.changed === true) displayOwnerReloadRequired = true;
    const owner = await readChatDisplayOwner(chatId);

    return {
      ready: owner === DISPLAY_OWNER_IDENTIFIER && !displayOwnerReloadRequired,
      owner,
      chatId,
      characterId,
      reloadRequired: displayOwnerReloadRequired,
      changed: result?.changed === true,
    };
  };

  const unregisterDisplayResolver = ctx.display?.registerResolver(({
    ready: (_chatId: string) => true,
    finalizeWithoutScripts: true,

    resolveBody: async ({ content, context }: any) => {
      const hold = !context?.isUser
        ? localRenderHoldFor(context?.chatId, context?.messageId)
        : null;

      if (hold) {
        const raw = String(content ?? '');
        if (hold.allowedContent !== undefined && raw === hold.allowedContent) {
          return {
            content: raw,
            processingState: `vsh-allow:${hold.id}`,
            cacheable: false,
          };
        }
        return {
          content: hold.overrideContent,
          processingState: `vsh-hold:${hold.id}`,
          cacheable: false,
        };
      }

      const chatId = String(context?.chatId || '');
      if (!chatId) return { content: String(content ?? ''), cacheable: false };

      const body = await postJson(
        `/api/v1/chats/${encodeURIComponent(chatId)}/display-preprocess`,
        {
          rawContent: String(content ?? ''),
          ...(context?.messageId ? { messageId: String(context.messageId) } : {}),
          ...(typeof context?.messageIndex === 'number' ? { messageIndex: context.messageIndex } : {}),
          ...(context?.role ? { role: String(context.role) } : {}),
        },
      );

      return {
        content: typeof body?.content === 'string' ? body.content : String(content ?? ''),
        cacheable: false,
      };
    },

    resolveTemplates: async ({ templates, context }: any) => {
      const body = await postJson('/api/v1/macros/resolve-batch', {
        templates: templates && typeof templates === 'object' ? templates : {},
        ...(context?.chatId ? { chat_id: String(context.chatId) } : {}),
        ...(context?.characterId ? { character_id: String(context.characterId) } : {}),
        ...(context?.personaId ? { persona_id: String(context.personaId) } : {}),
      });
      return {
        resolved: body?.resolved && typeof body.resolved === 'object' ? body.resolved : { ...(templates || {}) },
        ...(body?.touched_vars && typeof body.touched_vars === 'object' ? { touchedVars: body.touched_vars } : {}),
        ...(body?.cacheable && typeof body.cacheable === 'object' ? { cacheable: body.cacheable } : {}),
      };
    },

    applyScripts: async (args: any) => {
      const processingState = String(args?.processingState || '');
      if (processingState.startsWith('vsh-hold:') || processingState.startsWith('vsh-allow:')) {
        return {
          content: String(args?.content ?? ''),
          processingState,
          cacheable: false,
        };
      }

      const context = args?.context || {};
      const body = await postJson('/api/v1/regex-scripts/apply', {
        content: String(args?.content ?? ''),
        scripts: Array.isArray(args?.scripts) ? args.scripts : [],
        resolved_find_patterns: args?.resolvedFindPatterns || undefined,
        resolved_replacements: args?.resolvedReplacements || undefined,
        dynamic_macros: context?.dynamicMacros || undefined,
        context: {
          chat_id: context?.chatId,
          character_id: context?.characterId,
          persona_id: context?.personaId,
          is_user: context?.isUser === true,
          depth: Number(context?.depth || 0),
          ...(context?.messageId ? { message_id: String(context.messageId) } : {}),
          ...(typeof context?.messageIndex === 'number' ? { message_index: context.messageIndex } : {}),
          ...(context?.role ? { role: String(context.role) } : {}),
        },
      });

      return {
        content: typeof body?.result === 'string' ? body.result : String(args?.content ?? ''),
        ...(Array.isArray(body?.touched_vars) ? { touchedVars: body.touched_vars } : {}),
        ...(typeof body?.cacheable === 'boolean' ? { cacheable: body.cacheable } : {}),
      };
    },
  }) as any) ?? null;

  const personaBridge = Object.freeze({
    list: (options: Record<string, unknown> = {}) => callNativeResource('personas', 'list', [options]),
    get: (personaId: string) => callNativeResource('personas', 'get', [personaId]),
    getDefault: () => callNativeResource('personas', 'getDefault'),
    getActive: () => callNativeResource('personas', 'getActive'),
    create: (input: Record<string, unknown>) => callNativeResource('personas', 'create', [input]),
    update: (personaId: string, input: Record<string, unknown>) => callNativeResource('personas', 'update', [personaId, input]),
    delete: (personaId: string) => callNativeResource('personas', 'delete', [personaId]),
    switchActive: (personaId: string | null) => callNativeResource('personas', 'switchActive', [personaId]),
    getWorldBook: (personaId: string) => callNativeResource('personas', 'getWorldBook', [personaId]),
  });

  const worldBookEntriesBridge = Object.freeze({
    list: (worldBookId: string, options: Record<string, unknown> = {}) =>
      callNativeResource('world_books', 'entries.list', [worldBookId, options]),
    get: (entryId: string) => callNativeResource('world_books', 'entries.get', [entryId]),
    create: (worldBookId: string, input: Record<string, unknown>) =>
      callNativeResource('world_books', 'entries.create', [worldBookId, input]),
    update: (entryId: string, input: Record<string, unknown>) =>
      callNativeResource('world_books', 'entries.update', [entryId, input]),
    delete: (entryId: string) => callNativeResource('world_books', 'entries.delete', [entryId]),
  });

  const worldBooksBridge = Object.freeze({
    list: (options: Record<string, unknown> = {}) => callNativeResource('world_books', 'list', [options]),
    get: (worldBookId: string) => callNativeResource('world_books', 'get', [worldBookId]),
    create: (input: Record<string, unknown>) => callNativeResource('world_books', 'create', [input]),
    update: (worldBookId: string, input: Record<string, unknown>) =>
      callNativeResource('world_books', 'update', [worldBookId, input]),
    delete: (worldBookId: string) => callNativeResource('world_books', 'delete', [worldBookId]),
    getActivated: (chatId: string) => callNativeResource('world_books', 'getActivated', [chatId]),
    getGlobal: () => callNativeResource('world_books', 'getGlobal'),
    setGlobal: (worldBookIds: string[]) => callNativeResource('world_books', 'setGlobal', [worldBookIds]),
    activateGlobal: (worldBookId: string) => callNativeResource('world_books', 'activateGlobal', [worldBookId]),
    deactivateGlobal: (worldBookId: string) => callNativeResource('world_books', 'deactivateGlobal', [worldBookId]),
    entries: worldBookEntriesBridge,
  });

  const chatBridge = Object.freeze({
    getMessages: (chatId: string) => callNativeResource('chat', 'getMessages', [chatId]),
    updateMessage: (chatId: string, messageId: string, patch: Record<string, unknown>) =>
      callNativeResource('chat', 'updateMessage', [chatId, messageId, patch]),
  });

  const eventBridge = Object.freeze({
    on(eventName: string, handler: unknown) {
      if (typeof eventName !== 'string' || !eventName.trim()) {
        throw new TypeError('Event name must be a non-empty string');
      }
      if (typeof handler !== 'function') {
        throw new TypeError('Event handler must be a function');
      }
      return (ctx.events as any).on(eventName, handler);
    },
  });

  const messageRenderBridge = Object.freeze({
    prepare(options: { chatId?: string; characterId?: string } = {}) {
      return prepareDisplayOwnership(options);
    },
    async hold(spec: Record<string, unknown>) {
      const local = setLocalRenderHold(spec);
      try {
        return await callNativeResource('message_render', 'hold', [spec]);
      } catch (error) {
        removeLocalRenderHold(local.id);
        invalidateDisplay();
        throw error;
      }
    },
    async bind(holdId: string, messageId: string) {
      bindLocalRenderHold(holdId, messageId);
      try {
        return await callNativeResource('message_render', 'bind', [holdId, messageId]);
      } catch (error) {
        removeLocalRenderHold(holdId);
        invalidateDisplay();
        throw error;
      }
    },
    async allow(holdId: string, content: string) {
      const hold = localRenderHolds.get(String(holdId || ''));
      if (hold) {
        hold.allowedContent = String(content ?? '');
        invalidateDisplay();
      }
      try {
        return await callNativeResource('message_render', 'allow', [holdId, content]);
      } catch (error) {
        if (hold) {
          delete hold.allowedContent;
          invalidateDisplay();
        }
        throw error;
      }
    },
    async release(holdId: string, options: Record<string, unknown> = {}) {
      const result = await callNativeResource('message_render', 'release', [holdId, options]);
      removeLocalRenderHold(holdId);
      invalidateDisplay();
      return result;
    },
    status(holdId?: string) {
      return callNativeResource('message_render', 'status', holdId ? [holdId] : []);
    },
  });

  const tokensBridge = Object.freeze({
    countText(text: string, options: Record<string, unknown> = {}) {
      return callNativeResource('tokens', 'countText', [text, options]);
    },
  });

  (window as any).__vishrunPersonas = personaBridge;
  (window as any).__vishrunWorldBooks = worldBooksBridge;
  (window as any).__vishrunChat = chatBridge;
  (window as any).__vishrunEvents = eventBridge;
  (window as any).__vishrunMessageRender = messageRenderBridge;
  (window as any).__vishrunTokens = tokensBridge;

  const scriptTools = createScriptToolsClient({ uuid: ctx.uuid, sendToBackend: (message) => ctx.sendToBackend(message) });
  (window as any).__vishrunTools = scriptTools.bridge;

  const syncPreGenerationSubscription = () => {
    ctx.sendToBackend({
      type: 'vsh_pre_generation_subscription',
      active: preGenerationHandlers.size > 0,
    });
  };


  const syncUserMessageSubscription = () => {
    ctx.sendToBackend({
      type: 'vsh_user_message_subscription',
      active: userMessageHandlers.size > 0,
    });
  };

  (window as any).__vishrunRegisterUserMessageProcessor = (handler: unknown) => {
    if (typeof handler !== 'function') throw new TypeError('User-message processor must be a function');
    const typedHandler = handler as UserMessageProcessHandler;
    userMessageHandlers.add(typedHandler);
    syncUserMessageSubscription();
    return () => {
      userMessageHandlers.delete(typedHandler);
      syncUserMessageSubscription();
    };
  };

  (window as any).__vishrunRegisterPreGeneration = (handler: unknown) => {
    if (typeof handler !== 'function') throw new TypeError('Pre-generation handler must be a function');
    const typedHandler = handler as PreGenerationHandler;
    preGenerationHandlers.add(typedHandler);
    syncPreGenerationSubscription();
    return () => {
      preGenerationHandlers.delete(typedHandler);
      syncPreGenerationSubscription();
    };
  };

  const requestWorldInfoEntries = (requestId: string, signal: AbortSignal): Promise<unknown[]> => {
    if (signal.aborted) {
      const reason = signal.reason;
      return Promise.reject(reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError'));
    }

    return new Promise<unknown[]>((resolve, reject) => {
      const onAbort = () => {
        pendingWorldInfoLookups.delete(requestId);
        const reason = signal.reason;
        reject(reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      pendingWorldInfoLookups.set(requestId, {
        resolve: entries => {
          signal.removeEventListener('abort', onAbort);
          resolve(entries);
        },
        reject: error => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      });
      ctx.sendToBackend({ type: 'vsh_pre_generation_world_info_request', requestId });
    });
  };


  const runUserMessageHandlers = async (
    requestId: string,
    chatId: string,
    message: { id: string; content: string },
    generationType?: string,
  ) => {
    const controller = new AbortController();
    userMessageControllers.set(requestId, { controller, chatId });

    let currentContent = message.content;
    let cancelGeneration = false;
    let removeMessage = false;
    let error: string | undefined;

    try {
      for (const handler of Array.from(userMessageHandlers)) {
        if (controller.signal.aborted) break;
        try {
          const result = await handler({
            requestId,
            chatId,
            ...(generationType ? { generationType } : {}),
            message: { id: message.id, content: currentContent },
            signal: controller.signal,
          });

          if (typeof result === 'string') {
            currentContent = result;
          } else if (result && typeof result === 'object') {
            if (typeof result.content === 'string') currentContent = result.content;
            if (result.cancelGeneration === true) cancelGeneration = true;
            if (result.removeMessage === true) removeMessage = true;
          }

          if (cancelGeneration) break;
        } catch (handlerError) {
          if (controller.signal.aborted) break;
          const messageText = handlerError instanceof Error ? handlerError.message : String(handlerError);
          error = error ? `${error}; ${messageText}` : messageText;
        }
      }
    } finally {
      userMessageControllers.delete(requestId);
      if (!controller.signal.aborted) {
        ctx.sendToBackend({
          type: 'vsh_user_message_complete',
          requestId,
          ...(currentContent !== message.content ? { content: currentContent } : {}),
          ...(cancelGeneration ? { cancelGeneration: true } : {}),
          ...(removeMessage ? { removeMessage: true } : {}),
          ...(error ? { error } : {}),
        });
      }
    }
  };

  const normalizePreGenerationMessagePatches = (value: unknown): PreGenerationMessagePatch[] => {
    if (!Array.isArray(value)) return [];
    const out: PreGenerationMessagePatch[] = [];
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const raw = item as Record<string, unknown>;
      const sourceMessageId = typeof raw.sourceMessageId === 'string' ? raw.sourceMessageId.trim() : '';
      const content = typeof raw.content === 'string' ? raw.content : null;
      if (!sourceMessageId || content === null) continue;
      const mode: PreGenerationMessagePatchMode =
        raw.mode === 'prepend' || raw.mode === 'replace' ? raw.mode : 'append';
      out.push({ sourceMessageId, content, mode });
    }
    return out;
  };

  const runPreGenerationHandlers = async (
    requestId: string,
    chatId: string,
    generationType?: string,
    activatedWorldInfo: ActivatedWorldInfoSummary[] = [],
  ) => {
    const controller = new AbortController();
    preGenerationControllers.set(requestId, { controller, chatId });
    let worldInfoPromise: Promise<unknown[]> | null = null;
    const getWorldInfoEntries = () => {
      if (!worldInfoPromise) worldInfoPromise = requestWorldInfoEntries(requestId, controller.signal);
      return worldInfoPromise;
    };

    let error: string | undefined;
    let messagePatches: PreGenerationMessagePatch[] = [];
    try {
      const handlers = Array.from(preGenerationHandlers);
      if (handlers.length > 0) {
        const results = await Promise.allSettled(handlers.map((handler) => handler({
          requestId,
          chatId,
          ...(generationType ? { generationType } : {}),
          activatedWorldInfo,
          getWorldInfoEntries,
          signal: controller.signal,
        })));
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failures.length > 0) {
          error = failures.map((failure) => failure.reason instanceof Error ? failure.reason.message : String(failure.reason)).join('; ');
        }
        messagePatches = results.flatMap((result) =>
          result.status === 'fulfilled' && result.value
            ? normalizePreGenerationMessagePatches(result.value.messagePatches)
            : [],
        );
      }
    } finally {
      preGenerationControllers.delete(requestId);
      const pendingWorldInfo = pendingWorldInfoLookups.get(requestId);
      if (pendingWorldInfo) {
        pendingWorldInfoLookups.delete(requestId);
        pendingWorldInfo.reject(new DOMException('Pre-generation completed', 'AbortError'));
      }
      ctx.sendToBackend({
        type: 'vsh_pre_generation_complete',
        requestId,
        ...(messagePatches.length > 0 ? { messagePatches } : {}),
        ...(error ? { error } : {}),
      });
    }
  };

  const unsubBackendMsg = ctx.onBackendMessage((msg: unknown) => {
    if (!msg || typeof msg !== 'object') return;
    if (scriptTools.receive(msg as { type?: string; requestId?: string })) return;
    const m = msg as { type?: string; requestId?: string; result?: unknown; entries?: unknown[]; error?: string; chatId?: string; generationType?: string; activatedWorldInfo?: ActivatedWorldInfoSummary[]; message?: { id?: string; content?: string } };
    if (m.type === 'vsh_user_message_request' && m.requestId && m.chatId && m.message && typeof m.message.id === 'string' && typeof m.message.content === 'string') {
      void runUserMessageHandlers(
        m.requestId,
        m.chatId,
        { id: m.message.id, content: m.message.content },
        m.generationType,
      );
    } else if (m.type === 'vsh_user_message_cancel' && m.requestId) {
      userMessageControllers.get(m.requestId)?.controller.abort();
      userMessageControllers.delete(m.requestId);
    } else if (m.type === 'vsh_pre_generation_request' && m.requestId && m.chatId) {
      void runPreGenerationHandlers(
        m.requestId,
        m.chatId,
        m.generationType,
        Array.isArray(m.activatedWorldInfo) ? m.activatedWorldInfo : [],
      );
    } else if (m.type === 'vsh_pre_generation_world_info_result' && m.requestId) {
      const pending = pendingWorldInfoLookups.get(m.requestId);
      if (!pending) return;
      pendingWorldInfoLookups.delete(m.requestId);
      if (m.error) pending.reject(new Error(m.error));
      else pending.resolve(Array.isArray(m.entries) ? m.entries : []);
    } else if (m.type === 'vsh_pre_generation_cancel' && m.requestId) {
      preGenerationControllers.get(m.requestId)?.controller.abort();
      preGenerationControllers.delete(m.requestId);
      const pendingWorldInfo = pendingWorldInfoLookups.get(m.requestId);
      if (pendingWorldInfo) {
        pendingWorldInfoLookups.delete(m.requestId);
        pendingWorldInfo.reject(new DOMException('Generation aborted', 'AbortError'));
      }
    } else if (m.type === 'vsh_native_resource_result' && m.requestId) {
      const pending = pendingNativeResources.get(m.requestId);
      if (!pending) return;
      pendingNativeResources.delete(m.requestId);
      clearTimeout(pending.timer);
      pending.resolve(m.result);
    } else if (m.type === 'vsh_native_resource_error' && m.requestId) {
      const pending = pendingNativeResources.get(m.requestId);
      if (!pending) return;
      pendingNativeResources.delete(m.requestId);
      clearTimeout(pending.timer);
      pending.reject(new Error(m.error || 'Vishrun native resource request failed'));
    } else if (m.type === 'vsh_generate_result' && m.requestId) {
      const pending = pendingGenerates.get(m.requestId);
      if (!pending) return;
      pendingGenerates.delete(m.requestId);
      clearTimeout(pending.timer);
      if (pending.signal && pending.abortHandler) pending.signal.removeEventListener('abort', pending.abortHandler);
      pending.resolve(m.result);
    } else if (m.type === 'vsh_generate_error' && m.requestId) {
      const pending = pendingGenerates.get(m.requestId);
      if (!pending) return;
      pendingGenerates.delete(m.requestId);
      clearTimeout(pending.timer);
      if (pending.signal && pending.abortHandler) pending.signal.removeEventListener('abort', pending.abortHandler);
      const err = m.error?.startsWith('AbortError')
        ? new DOMException(m.error.replace(/^AbortError:?\s*/, '') || 'Generation aborted', 'AbortError')
        : new Error(m.error || 'Generation failed');
      pending.reject(err);
    }
  });

  const unsubGenerationStopped = ctx.events.on('GENERATION_STOPPED', (payload: unknown) => {
    const stoppedChatId = (payload as { chatId?: string } | null)?.chatId;
    for (const { controller, chatId } of preGenerationControllers.values()) {
      if (!stoppedChatId || !chatId || String(stoppedChatId) === String(chatId)) controller.abort();
    }
    for (const { controller, chatId } of userMessageControllers.values()) {
      if (!stoppedChatId || !chatId || String(stoppedChatId) === String(chatId)) controller.abort();
    }
  });

  (window as any).__vishrunGenerate = (opts: unknown, signalArg?: AbortSignal) => {
    const requestId = ctx.uuid.v4();
    const raw = (opts && typeof opts === 'object') ? (opts as Record<string, unknown>) : {};
    const embeddedSignal = raw.signal as AbortSignal | undefined;
    const signal = signalArg || embeddedSignal;
    const { signal: _omitSignal, ...serializableOpts } = raw;
    void _omitSignal;

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Generation aborted', 'AbortError'));
        return;
      }

      const timer = setTimeout(() => {
        const pending = pendingGenerates.get(requestId);
        if (!pending) return;
        pendingGenerates.delete(requestId);
        if (pending.signal && pending.abortHandler) pending.signal.removeEventListener('abort', pending.abortHandler);
        ctx.sendToBackend({ type: 'vsh_generate_cancel', requestId });
        pending.reject(new Error('Generation timed out'));
      }, 120000);

      const pending: PendingGenerate = { resolve, reject, timer, signal };
      if (signal) {
        pending.abortHandler = () => {
          const active = pendingGenerates.get(requestId);
          if (!active) return;
          pendingGenerates.delete(requestId);
          clearTimeout(active.timer);
          signal.removeEventListener('abort', pending.abortHandler!);
          ctx.sendToBackend({ type: 'vsh_generate_cancel', requestId });
          active.reject(new DOMException('Generation aborted', 'AbortError'));
        };
        signal.addEventListener('abort', pending.abortHandler, { once: true });
      }

      pendingGenerates.set(requestId, pending);
      ctx.sendToBackend({ type: 'vsh_generate', requestId, ...serializableOpts });
    });
  };

  // ── Script runner — executes enabled scripts as hidden sandbox iframes
  const runner = new ScriptRunner(ctx);

  // Called by the panel after any save. runner.run() will reconcile by content
  // hash — only scripts whose content changed will restart.
  async function reloadRunner(): Promise<void> {
    const active = ctx.getActiveChat();
    const presetId = await getActiveLoomPresetId();
    const enabledScripts = await loadEnabledScripts(ctx, active.characterId ?? null, presetId);
    await runner.run(enabledScripts, active.chatId ?? null);
  }

  // ── Script settings panel (Settings → Extensions) ──────────────────
  const settingsMount = ctx.ui.mount('settings_extensions');
  const onReloadScript: OnReloadScript = (scriptId) => {
    runner.reload(scriptId);
    void reloadRunner();
  };

  let scriptsPanel: ScriptsPanel | null = createScriptsPanel(settingsMount, ctx, () => {
    void reloadRunner();
  }, onReloadScript);

  // Pre-create settings keys so subsequent GETs return 200 instead of 404.
  void initScriptStorage(ctx);

  let inflightCharacterId: string | null = null;
  let lastLoadedCharacterId: string | null = null;

  async function loadFor(characterId: string | null) {
    console.log('[vishrun:diag] loadFor called:', characterId,
      '| inflight:', inflightCharacterId,
      '| lastLoaded:', lastLoadedCharacterId);

    if (!characterId) {
      clearActiveCard();
      lastLoadedCharacterId = null;
      scriptsPanel?.onCharacterChanged(null);
      const presetId = await getActiveLoomPresetId();
      scriptsPanel?.onPresetChanged(presetId);
      // Pass an empty list — runner.run() will tear down character frames
      // (no longer in the incoming list) while leaving globals/presets untouched
      // since they aren't in the frame map under any characterId key.
      const enabledScripts = await loadEnabledScripts(ctx, null, presetId);
      await runner.run(enabledScripts, null);
      hooks.rescanAll();
      return;
    }
    if (inflightCharacterId === characterId) {
      console.warn('[vishrun:diag] loadFor early-exit: already inflight for', characterId);
      return;
    }
    if (lastLoadedCharacterId === characterId && getActiveCard()?.characterId === characterId) {
      // Same character, card already cached — skip the REST fetch.
      // runner.run() will reconcile by content hash; if nothing changed,
      // no frames are touched at all (same as JSLR on a chat switch).
      console.warn('[vishrun:diag] loadFor: same character, re-using cached card');
      hooks.rescanAll();
      const chatId = ctx.getActiveChat().chatId ?? null;
      const enabledScripts = await loadEnabledScripts(ctx, characterId, await getActiveLoomPresetId());
      console.log('[vishrun:diag] loadFor(cache-hit) reconciling', enabledScripts.length, 'scripts, chatId:', chatId);
      await runner.run(enabledScripts, chatId);
      return;
    }
    inflightCharacterId = characterId;
    try {
      const presetId = await getActiveLoomPresetId();
      const [char, enabledScripts] = await Promise.all([
        fetchCharacter(characterId),
        loadEnabledScripts(ctx, characterId, presetId),
      ]);
      console.log('[vishrun:diag] loadEnabledScripts returned', enabledScripts.length, 'scripts:', enabledScripts.map(s => s.name));
      const scripts = extractRegexScripts(char);
      const name = (char.name as string | undefined) ?? null;
      const chatId = ctx.getActiveChat().chatId ?? null;
      console.log('[vishrun:diag] chatId:', chatId, '| regex scripts:', scripts.length);

      if (scripts.length > 0) {
        const firstMes = typeof char.first_mes === 'string' ? char.first_mes : null;
        const alternateGreetings = Array.isArray(char.alternate_greetings)
          ? char.alternate_greetings.filter((g): g is string => typeof g === 'string')
          : [];
        setActiveCard({ characterId, characterName: name, scripts, firstMes, alternateGreetings });
      } else {
        clearActiveCard();
      }

      lastLoadedCharacterId = characterId;
      scriptsPanel?.onCharacterChanged(characterId);
      scriptsPanel?.onPresetChanged(presetId);
      scriptsPanel?.setHasTavernHelperScripts(hasTavernHelperScripts(char));

      console.log('[vishrun:diag] calling runner.run with', enabledScripts.length, 'scripts, chatId:', chatId);
      await runner.run(enabledScripts, chatId);

      hooks.rescanAll();
      void requestRegexTakeover(ctx, characterId, scripts).then((disabled) => {
        if (disabled === 0) return;
        (ctx as { display?: { invalidate?: (vars: string[]) => void } }).display?.invalidate?.(['*']);
        hooks.rescanAll();
      });
    } catch (err) {
      console.error('[vishrun:diag] loadFor FAILED:', err);
    } finally {
      if (inflightCharacterId === characterId) inflightCharacterId = null;
    }
  }

  // The host sets activeChatId before activeCharacterId when a chat is opened
  // without a navigation snapshot, so SETTINGS_UPDATED can arrive while the
  // character is still unknown. Resolve it from the chat record in that case.
  async function resolveActiveCharacterId(): Promise<string | null> {
    const active = ctx.getActiveChat();
    if (active.characterId || !active.chatId) return active.characterId ?? null;
    try {
      const r = await fetch(`/api/v1/chats/${encodeURIComponent(active.chatId)}?messages=false`, { credentials: 'same-origin' });
      if (!r.ok) return null;
      const chat = (await r.json()) as { character_id?: string | null };
      const now = ctx.getActiveChat();
      if (now.chatId !== active.chatId) return now.characterId ?? null;
      return now.characterId ?? chat.character_id ?? null;
    } catch {
      return null;
    }
  }

  const unsubChatChanged = ctx.events.on('CHAT_CHANGED', (payload: unknown) => {
    const p = (payload || {}) as ChatChangedPayload;
    const pass = shouldRescanForChangedFields(p.changedFields);
    console.log('[vishrun:diag] CHAT_CHANGED fired, changedFields:', p.changedFields, '| passes filter:', pass, '| characterId:', p.characterId);
    if (!pass) return;
    void loadFor(
      p.characterId ??
      ctx.getActiveChat().characterId ??
      getActiveCard()?.characterId ??
      null
    );
  });

  function handleMessageMutation(eventName: 'MESSAGE_EDITED' | 'MESSAGE_SWIPED', payload: unknown): void {
    const p = (payload || {}) as MessageEventPayload;
    const msg = p.message;
    if (!msg || typeof msg.id !== 'string' || typeof msg.content !== 'string') return;
    const active = ctx.getActiveChat();
    if (active.chatId && p.chatId && active.chatId !== p.chatId) return;
    const destroyReason = eventName === 'MESSAGE_EDITED' ? 'message-edited' : 'message-swiped';
    destroyAllRegisteredWidgetsForMessage(msg.id, destroyReason);
    const compiled = hooks.compiledForActiveCard();
    if (!compiled) return;
    rebuildCapturesFromContent(msg.id, msg.content, compiled, eventName);
    hooks.processMessageById(msg.id);
  }

  const unsubMessageSwiped = ctx.events.on('MESSAGE_SWIPED', (p) => handleMessageMutation('MESSAGE_SWIPED', p));
  const unsubMessageEdited = ctx.events.on('MESSAGE_EDITED', (p) => handleMessageMutation('MESSAGE_EDITED', p));

  let lastPresetId: string = '__default__';

  // Tracks cleanup for a deferred loadFor when activeChatId changes but
  // characterId isn't populated yet (Lumiverse calls setActiveCharacter()
  // after the chat API fetch completes, emitting no WS event). Cancelled on
  // teardown and on any subsequent navigation that supersedes the deferred one.
  let cancelPendingNavLoad: (() => void) | null = null;

  function scheduleDeferredLoadFor(expectedChatId: string): void {
    if (cancelPendingNavLoad) {
      cancelPendingNavLoad();
      cancelPendingNavLoad = null;
    }

    let cancelled = false;
    cancelPendingNavLoad = () => { cancelled = true; cancelPendingNavLoad = null; };

    // Poll ctx.getActiveChat().characterId every 50ms. Lumiverse sets it via
    // setActiveCharacter() shortly after the chat API fetch completes, but
    // emits no WS event, so polling is the only reliable way to observe it.
    void (async () => {
      const POLL_MS = 50;
      const TIMEOUT_MS = 3000;
      const start = Date.now();

      while (!cancelled && Date.now() - start < TIMEOUT_MS) {
        await new Promise<void>(resolve => setTimeout(resolve, POLL_MS));
        if (cancelled) return;
        const active = ctx.getActiveChat();
        if (active.chatId !== expectedChatId) return; // navigated away
        if (active.characterId) {
          cancelPendingNavLoad = null;
          console.log('[vishrun:diag] deferred loadFor resolved, characterId:', active.characterId);
          void loadFor(active.characterId);
          return;
        }
      }

      // Timeout — load with whatever we have (may be null).
      if (!cancelled) {
        cancelPendingNavLoad = null;
        const fallbackCharacterId = await resolveActiveCharacterId();
        if (!cancelled && ctx.getActiveChat().chatId === expectedChatId) void loadFor(fallbackCharacterId);
      }
    })();
  }

  const unsubSettingsUpdated = ctx.events.on('SETTINGS_UPDATED', (payload: unknown) => {
    const p = (payload || {}) as { key?: string };
    if (p.key === 'activeChatId' || p.key === 'activeCharacterId') {
      // Cancel any in-flight deferred load from a previous navigation.
      if (cancelPendingNavLoad) cancelPendingNavLoad();

      const { characterId, chatId } = ctx.getActiveChat();

      if (!chatId) {
        // Navigating away from all chats — clear immediately.
        void loadFor(null);
        return;
      }

      if (characterId) {
        // Character already known (navigation snapshot was staged, or the
        // activeCharacterId setting changed directly). Load immediately.
        void loadFor(characterId);
        return;
      }

      // chatId is set but characterId is null. This is the post-update path:
      // Lumiverse calls setActiveChat(chatId, null) then asynchronously fetches
      // the chat and calls setActiveCharacter(id) — with no WS event in between.
      // Poll until characterId is available.
      console.log('[vishrun:diag] SETTINGS_UPDATED activeChatId with null characterId — polling for characterId');
      scheduleDeferredLoadFor(chatId);
      return;
    }
    // Bare WS event (no key) = batch settings flush. Fires when user switches
    // looms. Re-read the loom ID and update the panel + runner if it changed.
    if (p.key === undefined) {
      void (async () => {
        const newPresetId = await getActiveLoomPresetId();
        if (newPresetId !== lastPresetId) {
          lastPresetId = newPresetId;
          scriptsPanel?.onPresetChanged(newPresetId);
          const active = ctx.getActiveChat();
          const enabledScripts = await loadEnabledScripts(ctx, active.characterId ?? null, newPresetId);
          await runner.run(enabledScripts, active.chatId ?? null);
        }
      })();
    }
  });

  const active = ctx.getActiveChat();
  console.log('[vishrun:diag] setup() initial state — characterId:', active.characterId, 'chatId:', active.chatId);
  if (active.characterId) {
    void loadFor(active.characterId);
  } else {
    if (active.chatId) {
      void resolveActiveCharacterId().then((id) => { if (id && ctx.getActiveChat().chatId === active.chatId) void loadFor(id); });
    }
    void (async () => {
      const presetId = await getActiveLoomPresetId();
      lastPresetId = presetId;
      scriptsPanel?.onPresetChanged(presetId);
      void reloadRunner();
    })();
  }

  return () => {
    if (cancelPendingNavLoad) {
      cancelPendingNavLoad();
    }
    unsubChatChanged();
    unsubSettingsUpdated();
    unsubMessageSwiped();
    unsubMessageEdited();
    unsubMvuDisplayStrip();
    unsubStatusBarInject();
    ctx.sendToBackend({ type: 'vsh_pre_generation_subscription', active: false });
    ctx.sendToBackend({ type: 'vsh_user_message_subscription', active: false });
    preGenerationHandlers.clear();
    userMessageHandlers.clear();
    for (const { controller } of preGenerationControllers.values()) controller.abort();
    preGenerationControllers.clear();
    for (const { controller } of userMessageControllers.values()) controller.abort();
    userMessageControllers.clear();
    for (const pending of pendingWorldInfoLookups.values()) pending.reject(new DOMException('Vishrun disposed', 'AbortError'));
    pendingWorldInfoLookups.clear();
    unsubGenerationStopped();
    for (const [requestId, pending] of pendingGenerates) {
      clearTimeout(pending.timer);
      if (pending.signal && pending.abortHandler) pending.signal.removeEventListener('abort', pending.abortHandler);
      ctx.sendToBackend({ type: 'vsh_generate_cancel', requestId });
      pending.reject(new DOMException('Extension stopped', 'AbortError'));
    }
    pendingGenerates.clear();
    for (const pending of pendingNativeResources.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Vishrun disposed'));
    }
    pendingNativeResources.clear();
    scriptTools.dispose();
    try { unregisterDisplayResolver?.(); } catch (_) {}
    localRenderHolds.clear();
    localRenderTargets.clear();
    unsubBackendMsg();
    delete (window as any).__vishrunPersonas;
    delete (window as any).__vishrunWorldBooks;
    delete (window as any).__vishrunChat;
    delete (window as any).__vishrunEvents;
    delete (window as any).__vishrunMessageRender;
    delete (window as any).__vishrunTokens;
    delete (window as any).__vishrunTools;
    delete (window as any).__vishrunRegisterPreGeneration;
    delete (window as any).__vishrunRegisterUserMessageProcessor;
    delete (window as any).__vishrunGenerate;
    hooks.dispose();
    ctx.dom.cleanup();
    clearActiveCard();
    scriptsPanel?.destroy();
    scriptsPanel = null;
    runner.destroy();
  };
}
