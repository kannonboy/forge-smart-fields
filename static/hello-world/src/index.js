// ---------------------------------------------------------------------------
// Smart Fields — UI Modifications client
//
// This script runs inside the Jira Global Issue Create (GIC) dialog. It uses
// the UI Modifications (UIM) API to watch the summary/description fields and,
// when the user changes them, calls our Forge backend resolver. The resolver
// asks Claude (via Forge LLM) to suggest values for Priority, Components, and
// Fix Versions, which we then apply to the form.
//
// NOTE: UIM scripts are NOT Custom UI. They are plain JS modules injected
// into the Jira page — there is no React, no DOM, no iframe. The build is
// just a single bundled .js file produced by esbuild.
// ---------------------------------------------------------------------------

import { invoke, view, showFlag } from '@forge/bridge';
import { uiModificationsApi } from '@forge/jira-bridge';

const { onInit, onChange } = uiModificationsApi;

// Fields we modify in response to LLM suggestions. Listed once and reused so
// the onInit/onChange "registered fields" callbacks stay in sync.
const REGISTERED_FIELDS = ['priority', 'components', 'fixVersions'];

// Minimum summary length before we bother calling the LLM. Kept in one place
// so it doesn't drift between client and server checks.
const MIN_SUMMARY_LENGTH = 5;

// Debounce window (ms) between LLM calls. Prevents a storm of requests when
// the user is rapidly editing summary/description.
const DEBOUNCE_MS = 800;

// ---------------------------------------------------------------------------
// Backend bridge — calls the Forge resolver
// ---------------------------------------------------------------------------

/**
 * Calls the backend resolver to get LLM-powered field suggestions.
 *
 * @param {string} summary     - Current value of the summary field
 * @param {string} description - Current value of the description field
 * @param {string} projectKey  - The Jira project key (e.g. "ENG")
 * @returns {Promise<object>}  - { components, fixVersions, priority, reasoning }
 */
const fetchSuggestions = async (summary, description, projectKey) => {
  try {
    const result = await invoke('suggestFields', { summary, description, projectKey });
    console.log('[smart-fields] Suggestions received:', result);
    return result?.suggestions ?? {};
  } catch (err) {
    console.error('[smart-fields] invoke failed:', err);
    return {};
  }
};

// ---------------------------------------------------------------------------
// Applying suggestions to form fields
// ---------------------------------------------------------------------------

/**
 * Applies an array-valued suggestion (components, fixVersions) to a field by id.
 *
 * The backend resolves each suggestion to its real { id, name } option, so we
 * can set values by id directly. We deliberately do NOT consult
 * getAllowedValues() — in the Global Issue Create dialog it returns [] for these
 * fields, which previously caused every suggestion to be dropped.
 *
 * @param {Array<{id: string, name: string}>} items - Resolved options from the backend.
 * @returns {string[]} The display names that were actually applied (empty if none).
 */
const applyArrayField = (api, fieldId, items) => {
  if (!Array.isArray(items) || items.length === 0) return [];

  const field = api.getFieldById(fieldId);
  if (!field) return [];

  // NOTE: We intentionally only call setValue here. setDescription is not
  // reliably supported for these fields on the Global Issue Create view, and
  // including it in the change batch causes Jira to reject the *entire* apply
  // ("We encountered an error while applying UI modifications to this form.").
  // The AI signal is surfaced via the success flag instead.
  field.setValue(items.map(v => ({ id: v.id })));
  console.log(`[smart-fields] Set ${fieldId} to:`, items.map(v => v.name));
  return items.map(v => v.name);
};

/**
 * Builds the flag id. A stable-ish unique id avoids the new flag silently
 * replacing a still-visible one while the user keeps editing.
 */
const nextFlagId = () => `smart-fields-${Date.now()}`;

/**
 * Shows a Forge flag summarising the field updates that were just applied.
 * A single consolidated flag is friendlier than one flag per field (flags
 * stack in the same group and would otherwise pile up).
 *
 * @param {string[]} changes - Human-readable descriptions, e.g.
 *                             ["Priority → High", "Components → Mobile, API"]
 */
const showUpdatesFlag = (changes) => {
  if (!changes || changes.length === 0) return;

  showFlag({
    id: nextFlagId(),
    title: 'Smart Fields updated your issue',
    type: 'success',
    description: changes.join('\n'),
    isAutoDismiss: true,
  });
};

/**
 * Applies LLM suggestions to the relevant fields on the create screen, and
 * surfaces a flag describing exactly what was changed.
 */
const applySuggestions = (api, suggestions) => {
  const { components, fixVersions, priority, reasoning } = suggestions;

  if (reasoning) {
    console.log('[smart-fields] LLM reasoning:', reasoning);
  }

  // Accumulate human-readable descriptions of each applied change so we can
  // show one consolidated flag at the end.
  const changes = [];

  // --- Priority (single object value) ---
  // `priority` is a resolved { id, name } object from the backend (or null).
  if (priority?.id) {
    const priorityField = api.getFieldById('priority');
    if (priorityField) {
      priorityField.setValue({ id: priority.id });
      console.log(`[smart-fields] Set priority to: ${priority.name} (id: ${priority.id})`);
      changes.push(`Priority → ${priority.name}`);
    }
  }

  // --- Components & Fix Versions (array values) ---
  const appliedComponents = applyArrayField(api, 'components', components);
  if (appliedComponents.length > 0) {
    changes.push(`Components → ${appliedComponents.join(', ')}`);
  }

  const appliedFixVersions = applyArrayField(api, 'fixVersions', fixVersions);
  if (appliedFixVersions.length > 0) {
    changes.push(`Fix versions → ${appliedFixVersions.join(', ')}`);
  }

  // Surface a single flag describing all the updates we made.
  showUpdatesFlag(changes);
};

// ---------------------------------------------------------------------------
// Debounce + duplicate-request suppression
//
// We keep the most recent inputs we processed so we can short-circuit when
// the user moves focus around without actually changing summary/description.
// ---------------------------------------------------------------------------

let lastProcessedKey = null;
let pendingTimer = null;

/**
 * Returns a Promise that resolves after DEBOUNCE_MS ms or earlier if a newer
 * call supersedes this one (in which case it resolves to `null`).
 */
const debounce = () => new Promise(resolve => {
  if (pendingTimer) {
    clearTimeout(pendingTimer.timer);
    pendingTimer.resolve(null); // supersede the previous waiter
  }
  const timer = setTimeout(() => {
    pendingTimer = null;
    resolve(true);
  }, DEBOUNCE_MS);
  pendingTimer = { timer, resolve };
});

// ---------------------------------------------------------------------------
// UI Modifications hooks
// ---------------------------------------------------------------------------

onInit(
  ({ api }) => {
    // Nothing to do at open time — we just wait for the user to type.
    console.log('[smart-fields] GIC opened. Awaiting summary/description input...');
  },
  () => REGISTERED_FIELDS
);

onChange(
  async ({ api, change }) => {
    const changedFieldId = change.current.getId();

    // Only react to summary/description edits — ignore other field changes
    // (including the priority/components/fixVersions we modify ourselves,
    // which would otherwise cause an infinite loop).
    if (changedFieldId !== 'summary' && changedFieldId !== 'description') {
      return;
    }

    const summary = api.getFieldById('summary')?.getValue() ?? '';
    const description = api.getFieldById('description')?.getValue() ?? '';

    if (!summary || summary.trim().length < MIN_SUMMARY_LENGTH) {
      console.log('[smart-fields] Summary too short, skipping suggestions.');
      return;
    }

    // Suppress duplicate runs when the value hasn't actually changed since
    // we last processed it (e.g. blur events without edits).
    const inputKey = `${summary}\u0000${description}`;
    if (inputKey === lastProcessedKey) {
      return;
    }

    // Debounce — wait for input to settle before calling the LLM.
    const shouldProceed = await debounce();
    if (!shouldProceed) {
      // A newer onChange superseded this one
      return;
    }
    lastProcessedKey = inputKey;

    // Resolve the project key via the official UIM context. This is robust
    // and doesn't rely on parsing the URL.
    let projectKey = null;
    try {
      const context = await view.getContext();
      projectKey = context?.extension?.project?.key ?? null;
    } catch (err) {
      console.warn('[smart-fields] view.getContext() failed:', err);
    }

    if (!projectKey) {
      console.warn('[smart-fields] Project key unavailable — aborting suggestion call.');
      return;
    }

    console.log(`[smart-fields] Fetching suggestions for project "${projectKey}"...`);
    const suggestions = await fetchSuggestions(summary, description, projectKey);

    if (suggestions && Object.keys(suggestions).length > 0) {
      applySuggestions(api, suggestions);
    } else {
      console.log('[smart-fields] No suggestions returned.');
    }
  },
  () => REGISTERED_FIELDS
);
