/**
 * SourNex Peripheral Features & Enhancements Module
 * Houses optional UI/UX enhancements separately from core chat orchestration (app.js)
 * so core chat loads quickly even on weak connections.
 */
(() => {
    const escapeHtml = (str) => {
        if (typeof window.escapeHtml === 'function') return window.escapeHtml(str);
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    };

    // --- 1. ONE-BY-ONE CHAIN OF THOUGHTS LOADER ---
    const THOUGHT_STEPS = [
        'Analyzing your prompt',
        'Reviewing conversation context',
        'Selecting reasoning path',
        'Drafting response'
    ];

    function renderThoughtStepHtml(label, idx, state) {
        const stateClass = state === 'done' ? 'is-done' : 'is-active';
        const marker = state === 'done' ? '&#10003;' : '&#9679;';
        return `<div class="snx-thinking-step ${stateClass}" data-step-index="${idx}"><span class="font-mono text-[11px]">${marker}</span><span>${escapeHtml(label)}</span></div>`;
    }

    function buildThinkingLoaderHtml(uniqueId, headlineText) {
        return `
            <div class="snx-thinking-box" id="${uniqueId}-loader">
                <div class="snx-thinking-header">
                    <span class="snx-thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span>
                    <span id="${uniqueId}-loader-label">${escapeHtml(headlineText || 'Thinking...')}</span>
                </div>
                <div class="snx-thinking-steps" id="${uniqueId}-loader-steps">
                    ${renderThoughtStepHtml(THOUGHT_STEPS[0], 0, 'active')}
                </div>
                <div class="snx-shimmer-stack" aria-hidden="true">
                    <div class="snx-shimmer-line w-[88%]"></div>
                    <div class="snx-shimmer-line w-[64%]"></div>
                </div>
            </div>`;
    }

    function startThoughtStepper(uniqueId, chatThread) {
        let currentStep = 0;
        const timer = setInterval(() => {
            if (currentStep >= THOUGHT_STEPS.length - 1) return;
            const stepsContainer = document.getElementById(`${uniqueId}-loader-steps`);
            if (!stepsContainer) return;

            const prevEl = stepsContainer.querySelector(`.snx-thinking-step[data-step-index="${currentStep}"]`);
            if (prevEl) {
                prevEl.classList.remove('is-active');
                prevEl.classList.add('is-done');
                const markerEl = prevEl.querySelector('span');
                if (markerEl) markerEl.innerHTML = '&#10003;';
            }

            currentStep += 1;
            stepsContainer.insertAdjacentHTML(
                'beforeend',
                renderThoughtStepHtml(THOUGHT_STEPS[currentStep], currentStep, 'active')
            );

            if (chatThread && (chatThread.scrollHeight - chatThread.scrollTop - chatThread.clientHeight) < 120) {
                chatThread.scrollTop = chatThread.scrollHeight;
            }
        }, 950);

        return () => clearInterval(timer);
    }

    // --- 2. MESSAGE-ONLY ZOOM (PINCH / CTRL+WHEEL / KEYBOARD) ---
    function initMessageZoom() {
        const chatThread = document.getElementById('chat-thread');
        if (!chatThread) return;

        const zoomIndicator = document.getElementById('snx-zoom-indicator');
        const zoomLabel = document.getElementById('snx-zoom-label');
        const zoomResetBtn = document.getElementById('snx-zoom-reset-btn');

        const MSG_SCALE_KEY = 'snx_msg_scale';
        const MIN_MSG_SCALE = 0.75;
        const MAX_MSG_SCALE = 1.85;
        let currentMsgScale = 1;
        let zoomHideTimer = null;

        function applyMessageScale(nextScale, showHud = true) {
            const clamped = Math.min(MAX_MSG_SCALE, Math.max(MIN_MSG_SCALE, Math.round(nextScale * 100) / 100));
            currentMsgScale = clamped;
            chatThread.style.setProperty('--snx-msg-scale', String(clamped));
            try {
                localStorage.setItem(MSG_SCALE_KEY, String(clamped));
            } catch {
                // Ignore storage errors
            }

            if (showHud && zoomIndicator && zoomLabel) {
                zoomLabel.textContent = `Messages ${Math.round(clamped * 100)}%`;
                zoomIndicator.classList.add('is-visible');
                if (zoomHideTimer) clearTimeout(zoomHideTimer);
                zoomHideTimer = setTimeout(() => {
                    zoomIndicator.classList.remove('is-visible');
                }, 1500);
            }
        }

        try {
            const savedScale = parseFloat(localStorage.getItem(MSG_SCALE_KEY) || '1');
            if (!Number.isNaN(savedScale) && savedScale >= MIN_MSG_SCALE && savedScale <= MAX_MSG_SCALE) {
                applyMessageScale(savedScale, false);
            }
        } catch {
            // Ignore storage errors
        }

        if (zoomResetBtn) {
            zoomResetBtn.addEventListener('click', () => applyMessageScale(1, true));
        }

        let pinchStartDist = 0;
        let pinchStartScale = 1;

        const getTouchDistance = (touches) => {
            const dx = touches[0].clientX - touches[1].clientX;
            const dy = touches[0].clientY - touches[1].clientY;
            return Math.hypot(dx, dy);
        };

        chatThread.addEventListener('touchstart', (e) => {
            if (e.touches.length === 2) {
                pinchStartDist = getTouchDistance(e.touches);
                pinchStartScale = currentMsgScale;
            }
        }, { passive: true });

        chatThread.addEventListener('touchmove', (e) => {
            if (e.touches.length === 2 && pinchStartDist > 0) {
                e.preventDefault();
                const dist = getTouchDistance(e.touches);
                applyMessageScale(pinchStartScale * (dist / pinchStartDist), true);
            }
        }, { passive: false });

        chatThread.addEventListener('touchend', (e) => {
            if (e.touches.length < 2) {
                pinchStartDist = 0;
            }
        }, { passive: true });

        chatThread.addEventListener('wheel', (e) => {
            if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                const delta = -e.deltaY * 0.0035;
                applyMessageScale(currentMsgScale + delta, true);
            }
        }, { passive: false });

        document.addEventListener('keydown', (e) => {
            if (!(e.ctrlKey || e.metaKey)) return;
            if (e.key === '=' || e.key === '+') {
                e.preventDefault();
                applyMessageScale(currentMsgScale + 0.1, true);
            } else if (e.key === '-' || e.key === '_') {
                e.preventDefault();
                applyMessageScale(currentMsgScale - 0.1, true);
            } else if (e.key === '0') {
                e.preventDefault();
                applyMessageScale(1, true);
            }
        });
    }

    // --- 3. AUTO-EXPANDING COMPOSER INPUT ---
    function initAutoResizeInput() {
        const masterInput = document.getElementById('master-input');
        if (!masterInput) return;

        masterInput.addEventListener('input', () => {
            masterInput.style.height = 'auto';
            masterInput.style.height = `${Math.min(masterInput.scrollHeight, 112)}px`;
        });
    }

    // --- 4. SAVED CHAT HISTORY DRAWER & NEONDB SYNC (AUTHENTICATED USERS) ---
    let currentConversationId = null;
    let cachedConversations = [];

    function formatRelativeTime(isoString) {
        if (!isoString) return '';
        const ts = new Date(isoString).getTime();
        if (Number.isNaN(ts)) return '';
        const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
        if (diffSec < 60) return 'just now';
        if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
        if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
        return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    }

    function setDrawerOpen(open) {
        const drawer = document.getElementById('saved-chats-drawer');
        if (!drawer) return;
        if (open) {
            drawer.classList.remove('hidden');
            drawer.setAttribute('aria-hidden', 'false');
            refreshSavedChats();
        } else {
            drawer.classList.add('hidden');
            drawer.setAttribute('aria-hidden', 'true');
        }
    }

    function renderSavedChatsList(conversations) {
        const listEl = document.getElementById('saved-chats-list');
        if (!listEl) return;

        listEl.innerHTML = '';
        if (!Array.isArray(conversations) || conversations.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'text-xs text-zinc-500 italic px-2 py-3';
            empty.textContent = 'No saved conversations yet. Send a message while signed in to save it here.';
            listEl.appendChild(empty);
            return;
        }

        conversations.forEach((conv) => {
            const row = document.createElement('div');
            const isActive = conv.id === currentConversationId;
            row.className = `group flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl border transition-colors cursor-pointer ${
                isActive
                    ? 'border-luxury-gold/50 bg-luxury-gold/10 text-white'
                    : 'border-zinc-800/80 bg-zinc-950/70 text-zinc-300 hover:border-zinc-700 hover:text-white'
            }`;

            const infoBtn = document.createElement('button');
            infoBtn.type = 'button';
            infoBtn.className = 'flex-1 min-w-0 text-left focus:outline-none cursor-pointer';

            const titleEl = document.createElement('p');
            titleEl.className = 'text-xs font-medium truncate';
            titleEl.textContent = conv.title || 'Untitled Thread';

            const metaEl = document.createElement('p');
            metaEl.className = 'text-[10px] font-mono text-zinc-500 mt-0.5 truncate';
            const msgCount = Number(conv.message_count) || 0;
            const timeLabel = formatRelativeTime(conv.updated_at);
            metaEl.textContent = `${msgCount} ${msgCount === 1 ? 'msg' : 'msgs'}${timeLabel ? ` · ${timeLabel}` : ''}`;

            infoBtn.appendChild(titleEl);
            infoBtn.appendChild(metaEl);

            infoBtn.addEventListener('click', () => {
                openSavedConversation(conv.id);
            });

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.setAttribute('aria-label', 'Delete saved chat');
            delBtn.className = 'shrink-0 px-2 py-1 text-[10px] font-mono uppercase rounded-md text-zinc-500 hover:text-red-400 hover:bg-red-500/10 transition-colors cursor-pointer';
            delBtn.textContent = 'Del';
            delBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const confirmed = window.showConfirmToast
                    ? await window.showConfirmToast('Delete this saved conversation permanently?', 'Delete', 'Cancel')
                    : true;
                if (!confirmed) return;
                await deleteSavedConversation(conv.id);
            });

            row.appendChild(infoBtn);
            row.appendChild(delBtn);
            listEl.appendChild(row);
        });
    }

    async function refreshSavedChats() {
        const listEl = document.getElementById('saved-chats-list');
        if (!window.isUserLoggedIn) {
            cachedConversations = [];
            renderSavedChatsList([]);
            return;
        }
        if (listEl && cachedConversations.length === 0) {
            listEl.innerHTML = '<p class="text-xs text-zinc-500 italic px-2 py-3">Loading saved chats...</p>';
        }
        try {
            const res = await fetch('/api/chats', {
                method: 'GET',
                credentials: 'same-origin'
            });
            if (!res.ok) return;
            const data = await res.json();
            cachedConversations = Array.isArray(data.conversations) ? data.conversations : [];
            renderSavedChatsList(cachedConversations);
        } catch (err) {
            console.warn('Could not load saved chats:', err);
        }
    }

    async function openSavedConversation(convId) {
        if (!window.isUserLoggedIn || !convId) return;
        try {
            const res = await fetch(`/api/chats?id=${encodeURIComponent(convId)}`, {
                method: 'GET',
                credentials: 'same-origin'
            });
            const data = await res.json();
            if (!res.ok || !data.conversation) {
                if (window.showToast) window.showToast(data.error || 'Could not load saved chat.', 'error');
                return;
            }
            currentConversationId = data.conversation.id;
            renderSavedChatsList(cachedConversations);
            if (typeof window.SourNexChatBridge?.loadSavedConversation === 'function') {
                window.SourNexChatBridge.loadSavedConversation(data.conversation, data.messages || []);
            }
            setDrawerOpen(false);
        } catch (err) {
            if (window.showToast) window.showToast(`Load chat failed: ${err.message}`, 'error');
        }
    }

    async function deleteSavedConversation(convId) {
        if (!window.isUserLoggedIn || !convId) return;
        try {
            const res = await fetch(`/api/chats?id=${encodeURIComponent(convId)}`, {
                method: 'DELETE',
                credentials: 'same-origin',
                headers: { 'X-Requested-With': 'SourNex' }
            });
            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                if (window.showToast) window.showToast(data.error || 'Delete failed.', 'error');
                return;
            }
            if (currentConversationId === convId) {
                currentConversationId = null;
                window.SourNexChatBridge?.startNewThread?.();
            }
            cachedConversations = cachedConversations.filter((c) => c.id !== convId);
            renderSavedChatsList(cachedConversations);
            if (window.showToast) window.showToast('Saved conversation deleted.', 'info', 2200);
        } catch (err) {
            if (window.showToast) window.showToast(`Delete failed: ${err.message}`, 'error');
        }
    }

    async function onTurnSaved(payload) {
        if (!window.isUserLoggedIn || !payload) return;
        try {
            const res = await fetch('/api/chats', {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'SourNex'
                },
                body: JSON.stringify({
                    action: 'save_turn',
                    conversationId: currentConversationId || '',
                    userPrompt: payload.promptText,
                    assistantReply: payload.assistantReply,
                    modelId: payload.modelId,
                    modelName: payload.modelName,
                    modelShort: payload.modelShort,
                    layerNum: payload.layerNum,
                    compressedMemory: payload.compressedMemory,
                    isCompressed: payload.isCompressed
                })
            });
            if (!res.ok) return;
            const data = await res.json();
            if (data.conversation?.id) {
                currentConversationId = data.conversation.id;
                refreshSavedChats();
            }
        } catch (err) {
            console.warn('Failed to persist chat turn:', err);
        }
    }

    async function onContextUpdated(payload) {
        if (!window.isUserLoggedIn || !currentConversationId || !payload) return;
        try {
            await fetch('/api/chats', {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'SourNex'
                },
                body: JSON.stringify({
                    action: 'update_context',
                    conversationId: currentConversationId,
                    compressedMemory: payload.compressedMemory,
                    isCompressed: payload.isCompressed,
                    activeModel: payload.activeModel
                })
            });
        } catch {
            // Non-blocking background context sync
        }
    }

    function clearActiveConversation() {
        currentConversationId = null;
        renderSavedChatsList(cachedConversations);
    }

    function syncSavedChatsVisibility() {
        const chatsBtn = document.getElementById('saved-chats-btn');
        if (!chatsBtn) return;

        if (window.isUserLoggedIn) {
            chatsBtn.classList.remove('hidden');
        } else {
            chatsBtn.classList.add('hidden');
            setDrawerOpen(false);
            currentConversationId = null;
            cachedConversations = [];
            renderSavedChatsList([]);
        }
    }

    function initSavedChats() {
        const chatsBtn = document.getElementById('saved-chats-btn');
        const drawer = document.getElementById('saved-chats-drawer');
        const closeBtn = document.getElementById('saved-chats-close-btn');
        const newChatBtn = document.getElementById('new-saved-chat-btn');

        chatsBtn?.addEventListener('click', () => {
            if (!window.isUserLoggedIn) {
                if (typeof window.openAuthModal === 'function') {
                    window.openAuthModal('Sign in to save and revisit your SourNexZ chat history.');
                }
                return;
            }
            setDrawerOpen(true);
        });

        closeBtn?.addEventListener('click', () => setDrawerOpen(false));

        drawer?.addEventListener('click', (e) => {
            if (e.target === drawer) {
                setDrawerOpen(false);
            }
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && drawer && !drawer.classList.contains('hidden')) {
                setDrawerOpen(false);
            }
        });

        newChatBtn?.addEventListener('click', () => {
            currentConversationId = null;
            renderSavedChatsList(cachedConversations);
            window.SourNexChatBridge?.startNewThread?.();
            setDrawerOpen(false);
            if (window.showToast) window.showToast('Started a new chat thread.', 'info', 2000);
        });

        window.addEventListener('snx:authchange', () => {
            syncSavedChatsVisibility();
        });

        syncSavedChatsVisibility();
    }

    window.SourNexFeatures = {
        buildThinkingLoaderHtml,
        startThoughtStepper,
        onTurnSaved,
        onContextUpdated,
        clearActiveConversation,
        refreshSavedChats
    };

    document.addEventListener('DOMContentLoaded', () => {
        initMessageZoom();
        initAutoResizeInput();
        initSavedChats();
    });
})();
