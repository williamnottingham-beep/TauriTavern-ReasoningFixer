const MODULE_NAME = 'reasoning-fixer';
const BUTTON_CLASS = 'mes_fix_reasoning';
const BUTTON_HTML = `<div title="Fix Reasoning" class="mes_button ${BUTTON_CLASS} fa-solid fa-wand-magic-sparkles" data-i18n="[title]Fix Reasoning"></div>`;
const DEFAULT_SETTINGS = {
    autoMode: true,
};

let stSyncMesToSwipe = null;
let stUpdateReasoningUI = null;
const fixingMessageIds = new Set();

function getSettings() {
    const context = SillyTavern.getContext();
    context.extensionSettings[MODULE_NAME] ??= {};
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
        if (context.extensionSettings[MODULE_NAME][key] === undefined) {
            context.extensionSettings[MODULE_NAME][key] = value;
        }
    }
    return context.extensionSettings[MODULE_NAME];
}

function renderSettingsUI() {
    if ($('#reasoning_fixer_settings').length) return;

    const settings = getSettings();
    const html = `
        <div id="reasoning_fixer_settings" class="reasoning-fixer-settings">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>Reasoning Fixer</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <label class="checkbox_label" for="reasoning_fixer_auto_mode">
                        <input id="reasoning_fixer_auto_mode" type="checkbox" ${settings.autoMode ? 'checked' : ''} />
                        <span>Automatic Mode (auto-fix incoming AI messages)</span>
                    </label>
                </div>
            </div>
        </div>
    `;

    $('#extensions_settings').append(html);
    $('#reasoning_fixer_auto_mode').on('change', function () {
        getSettings().autoMode = Boolean($(this).prop('checked'));
        SillyTavern.getContext().saveSettingsDebounced();
    });
}

/**
 * Try loading optional core helpers from SillyTavern.
 * Falls back gracefully if paths or versions differ.
 */
async function loadOptionalHelpers() {
    for (const path of ['../../../../script.js', '../../../script.js']) {
        try {
            const scriptMod = await import(path);
            if (typeof scriptMod.syncMesToSwipe === 'function') {
                stSyncMesToSwipe = scriptMod.syncMesToSwipe;
                break;
            }
        } catch {
            // Try next candidate path; fallback handled in syncSwipeFallback()
        }
    }

    for (const path of ['../../../reasoning.js', '../../reasoning.js']) {
        try {
            const reasoningMod = await import(path);
            if (typeof reasoningMod.updateReasoningUI === 'function') {
                stUpdateReasoningUI = reasoningMod.updateReasoningUI;
                break;
            }
        } catch {
            // Try next candidate path; fallback handled in updateReasoningDomFallback()
        }
    }
}

function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build ordered, deduplicated list of [prefix, suffix] reasoning tag pairs.
 */
function getTagPairs(context) {
    const cfg = context.powerUserSettings?.reasoning ?? {};
    const cfgPrefix = typeof cfg.prefix === 'string' ? cfg.prefix.trim() : '';
    const cfgSuffix = typeof cfg.suffix === 'string' ? cfg.suffix.trim() : '';

    const rawPairs = [];
    if (cfgPrefix || cfgSuffix) {
        rawPairs.push([cfgPrefix || '<think>', cfgSuffix || '</think>']);
    }

    rawPairs.push(
        ['<think>', '</think>'],
        ['<thought>', '</thought>'],
        ['<reasoning>', '</reasoning>'],
        ['[THINK]', '[/THINK]'],
        ['<|begin_of_thought|>', '<|end_of_thought|>'],
    );

    const seen = new Set();
    const pairs = [];
    for (const [p, s] of rawPairs) {
        if (!s) continue;
        const key = `${p.toLowerCase()}||${s.toLowerCase()}`;
        if (!seen.has(key)) {
            seen.add(key);
            pairs.push([p, s]);
        }
    }
    return pairs;
}

function stripLeadingPrefix(text, pairs) {
    let result = text;
    for (const [prefix] of pairs) {
        if (!prefix) continue;
        const re = new RegExp(`^\\s*${escapeRegex(prefix)}\\s*`, 'i');
        if (re.test(result)) {
            result = result.replace(re, '');
            break;
        }
    }
    return result;
}

function joinBodyParts(extracted, existingBody) {
    const cleanExtracted = extracted.replace(/^\s+/, '');
    if (!existingBody || !existingBody.trim()) {
        return cleanExtracted;
    }

    const cleanExisting = existingBody.replace(/^\s+/, '');
    if (cleanExisting.startsWith(cleanExtracted.trim())) {
        return existingBody;
    }

    const separator = /\s$/.test(cleanExtracted) ? '' : '\n\n';
    return `${cleanExtracted}${separator}${cleanExisting}`;
}

function syncSwipeFallback(message) {
    if (!Array.isArray(message.swipes) || typeof message.swipe_id !== 'number') {
        return;
    }
    message.swipes[message.swipe_id] = message.mes;
    if (Array.isArray(message.swipe_info)) {
        message.swipe_info[message.swipe_id] ??= {};
        if (typeof message.swipe_info[message.swipe_id] === 'object') {
            message.swipe_info[message.swipe_id].extra = structuredClone(message.extra ?? {});
        }
    }
}

function updateReasoningDomFallback(messageId, message, context) {
    const mesElement = $(`#chat .mes[mesid="${messageId}"]`);
    if (!mesElement.length) return;

    const reasoningText = (message?.extra?.reasoning ?? '').trim();
    const hasReasoning = Boolean(reasoningText || message?.extra?.reasoning_duration);
    const details = mesElement.find('.mes_reasoning_details');
    const content = mesElement.find('.mes_reasoning');

    mesElement.toggleClass('reasoning', hasReasoning);

    if (content.length) {
        if (typeof context?.messageFormatting === 'function') {
            content.html(context.messageFormatting(reasoningText, '', false, false, messageId, {}, true));
            content.css('white-space', '');
        } else {
            content.text(reasoningText);
            content.css('white-space', 'pre-wrap');
        }
    }

    if (details.length) {
        if (!hasReasoning) {
            details.removeAttr('open').hide();
        } else {
            details.show();
        }
    }
}

/**
 * Analyze and repair reasoning/body issues on a single message.
 */
async function fixMessageReasoning(messageId, { silent = false } = {}) {
    const context = SillyTavern.getContext();
    const chat = context.chat;
    const message = chat?.[messageId];

    if (!message) {
        if (!silent) toastr.error('Message not found.', 'Reasoning Fixer');
        return;
    }

    if (silent && (message.is_user || message.is_system || message.mes === '...')) {
        return;
    }

    const mesElement = $(`#chat .mes[mesid="${messageId}"]`);
    if (mesElement.find('.edit_textarea:visible').length > 0) {
        if (!silent) toastr.warning('Please save or cancel your active edit first.', 'Reasoning Fixer');
        return;
    }

    message.extra ??= {};
    const origReasoning = typeof message.extra.reasoning === 'string' ? message.extra.reasoning : '';
    const origBody = typeof message.mes === 'string' ? message.mes : '';
    const pairs = getTagPairs(context);

    let newReasoning = origReasoning;
    let newBody = origBody;
    let fixSummary = null;

    // 1. Check if extra.reasoning contains a closing tag (e.g., "...thoughts...</think>Actual response")
    if (origReasoning) {
        for (const [, suffix] of pairs) {
            const suffixRegex = new RegExp(`([\\s\\S]*?)${escapeRegex(suffix)}([\\s\\S]*)`, 'i');
            const match = origReasoning.match(suffixRegex);
            if (match) {
                const before = stripLeadingPrefix(match[1], pairs).trim();
                const after = match[2];

                if (after.trim().length > 0) {
                    newReasoning = before;
                    newBody = joinBodyParts(after, origBody);
                    fixSummary = `Split reasoning at ${suffix} and moved response to message body.`;
                } else {
                    newReasoning = before;
                    fixSummary = `Cleaned stray ${suffix} tag from reasoning.`;
                }
                break;
            }
        }
    }

    // 2. Check if message body contains unparsed <prefix>...<suffix> or an orphan </think>
    if (!fixSummary && origBody) {
        for (const [prefix, suffix] of pairs) {
            if (prefix) {
                const fullRegex = new RegExp(
                    `^\\s*${escapeRegex(prefix)}([\\s\\S]*?)${escapeRegex(suffix)}\\s*([\\s\\S]*)$`,
                    'i',
                );
                const fullMatch = origBody.match(fullRegex);
                if (fullMatch) {
                    const extracted = fullMatch[1].trim();
                    const remaining = fullMatch[2].replace(/^\s+/, '');
                    newReasoning = origReasoning ? `${origReasoning.trim()}\n\n${extracted}` : extracted;
                    newBody = remaining;
                    fixSummary = `Extracted ${prefix}...${suffix} block into reasoning.`;
                    break;
                }
            }

            const orphanSuffixRegex = new RegExp(`^([\\s\\S]*?)${escapeRegex(suffix)}\\s*([\\s\\S]*)$`, 'i');
            const orphanMatch = origBody.match(orphanSuffixRegex);
            if (orphanMatch) {
                const extracted = stripLeadingPrefix(orphanMatch[1], pairs).trim();
                const remaining = orphanMatch[2].replace(/^\s+/, '');
                newReasoning = origReasoning ? `${origReasoning.trim()}\n\n${extracted}` : extracted;
                newBody = remaining;
                fixSummary = `Moved text before ${suffix} into reasoning.`;
                break;
            }
        }
    }

    // 3. Entire response trapped in extra.reasoning with empty body (no closing tag present)
    if (!fixSummary && !origBody.trim() && origReasoning.trim()) {
        newBody = stripLeadingPrefix(origReasoning, pairs).trim();
        newReasoning = '';
        delete message.extra.reasoning_type;
        delete message.extra.reasoning_duration;
        fixSummary = 'Moved trapped reasoning into the message body.';
    }

    // 4. Clean up stray opening <think> tag inside extra.reasoning if nothing else matched
    if (!fixSummary && origReasoning) {
        const cleaned = stripLeadingPrefix(origReasoning, pairs).trim();
        if (cleaned !== origReasoning.trim()) {
            newReasoning = cleaned;
            fixSummary = 'Removed stray opening reasoning tag.';
        }
    }

    if (!fixSummary || (newReasoning === origReasoning && newBody === origBody)) {
        if (!silent) toastr.info('No reasoning issues detected on this message.', 'Reasoning Fixer');
        return;
    }

    // Apply updates
    message.mes = newBody;
    message.extra.reasoning = newReasoning;

    if (newReasoning) {
        message.extra.reasoning_type ??= 'parsed';
    } else {
        delete message.extra.reasoning_type;
    }

    // Sync active swipe
    if (stSyncMesToSwipe) {
        stSyncMesToSwipe(messageId);
    } else {
        syncSwipeFallback(message);
    }

    // Persist & re-render
    await context.saveChat();
    context.updateMessageBlock(messageId, message);

    if (stUpdateReasoningUI) {
        stUpdateReasoningUI(messageId);
    } else {
        updateReasoningDomFallback(messageId, message, context);
    }

    const eventSource = context.eventSource;
    const eventTypes = context.eventTypes ?? context.event_types;
    if (eventSource && eventTypes?.MESSAGE_UPDATED) {
        await eventSource.emit(eventTypes.MESSAGE_UPDATED, messageId);
    }

    toastr.success(fixSummary, 'Reasoning Fixer');
}

/**
 * Inject the button into the message template and all currently rendered messages.
 */
function injectButtons() {
    const templateExtras = $('#message_template .mes .extraMesButtons');
    if (templateExtras.length && !templateExtras.find(`.${BUTTON_CLASS}`).length) {
        templateExtras.append(BUTTON_HTML);
    }

    $('#chat .mes .extraMesButtons').each(function () {
        const $extras = $(this);
        if (!$extras.find(`.${BUTTON_CLASS}`).length) {
            $extras.append(BUTTON_HTML);
        }
    });
}

async function handleAutoFix(messageId, meta) {
    const settings = getSettings();
    if (!settings.autoMode) return;
    if (meta && typeof meta === 'object' && meta.pendingGeneration) return;

    const id = Number(messageId);
    if (Number.isNaN(id) || fixingMessageIds.has(id)) return;

    fixingMessageIds.add(id);
    try {
        await fixMessageReasoning(id, { silent: true });
    } catch (err) {
        console.error(`[${MODULE_NAME}] Auto-fix failed:`, err);
    } finally {
        fixingMessageIds.delete(id);
    }
}

jQuery(async () => {
    await loadOptionalHelpers();
    injectButtons();
    renderSettingsUI();

    // Delegated click handler for all current & future messages
    $(document).on('click', `.${BUTTON_CLASS}`, async function (e) {
        e.stopPropagation();
        const mesElement = $(this).closest('.mes');
        const messageId = Number(mesElement.attr('mesid'));
        if (Number.isNaN(messageId) || fixingMessageIds.has(messageId)) return;

        fixingMessageIds.add(messageId);
        try {
            await fixMessageReasoning(messageId);
        } catch (err) {
            console.error(`[${MODULE_NAME}] Failed to fix reasoning:`, err);
            toastr.error('Failed to fix reasoning. Check browser console for details.', 'Reasoning Fixer');
        } finally {
            fixingMessageIds.delete(messageId);
        }
    });

    const context = SillyTavern.getContext();
    const eventSource = context.eventSource;
    const eventTypes = context.eventTypes ?? context.event_types;

    if (eventSource && eventTypes) {
        const eventsToRefresh = [
            eventTypes.APP_READY,
            eventTypes.CHAT_CHANGED,
            eventTypes.CHARACTER_MESSAGE_RENDERED,
            eventTypes.USER_MESSAGE_RENDERED,
            eventTypes.MORE_MESSAGES_LOADED,
        ].filter(Boolean);

        for (const evt of eventsToRefresh) {
            eventSource.on(evt, injectButtons);
        }

        if (eventTypes.APP_READY) {
            eventSource.on(eventTypes.APP_READY, renderSettingsUI);
        }
        if (eventTypes.CHARACTER_MESSAGE_RENDERED) {
            eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, handleAutoFix);
        }
        if (eventTypes.MESSAGE_SWIPED) {
            eventSource.on(eventTypes.MESSAGE_SWIPED, handleAutoFix);
        }
    }
});
