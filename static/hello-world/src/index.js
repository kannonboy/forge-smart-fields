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

const { onInit, onChange, onError } = uiModificationsApi;

// Single-select custom fields we modify, keyed by their Jira customfield id.
// The backend returns resolved options under suggestions.custom[<id>]. These
// ids must match the fields created on the site (see backend CUSTOM_FIELDS).
// A UIM script can ONLY modify fields it registers (see REGISTERED_FIELDS),
// so every id here must also appear in that list.
const CUSTOM_FIELD_IDS = [
  'customfield_10804', // Service
  'customfield_10805', // Sub-system
  'customfield_10806', // Team
];

// Fields we modify in response to LLM suggestions. Listed once and reused so
// the onInit/onChange "registered fields" callbacks stay in sync. Custom fields
// must be registered here too, or setValue() on them is silently ignored.
// 'project' is included so we can read the currently-selected project via
// getFieldById('project').getValue() inside onChange (the user can switch
// projects in the GIC dialog after it opens).
// 'summary' is registered so we can read it (to know whether the user already
// wrote one) and set it when the LLM proposes a title.
const REGISTERED_FIELDS = ['project', 'summary', 'priority', 'versions', 'fixVersions', ...CUSTOM_FIELD_IDS];

// Minimum summary length before we consider it "already filled in". Kept in one
// place so it doesn't drift between client and server checks.
const MIN_SUMMARY_LENGTH = 5;

// Minimum description length before we trigger suggestions. The description is
// the trigger field now — we wait until the user has actually written something
// (often a stack trace) before calling the LLM. Kept in sync with the backend.
const MIN_DESCRIPTION_LENGTH = 10;

// Debounce window (ms) between LLM calls. Prevents a storm of requests when
// the user is rapidly editing summary/description.
const DEBOUNCE_MS = 800;

// Prefix on every AI-set field description, so it's visually clear the value
// was populated by Smart Fields rather than typed by the user.
const AI_PREFIX = '✨ ';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Returns the trimmed plain-text length of a field value that may be a plain
 * string OR an ADF document (the description field uses either, depending on
 * the renderer). Used only to decide whether enough has been typed to act on.
 */
const textLength = (value) => {
  if (!value) return 0;
  if (typeof value === 'string') return value.trim().length;
  // ADF doc — recursively sum text node lengths.
  let len = 0;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.text === 'string') len += node.text.trim().length;
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  walk(value);
  return len;
};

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
 * Safely sets a field's description to the AI reasoning (prefixed with ✨).
 *
 * setDescription isn't supported on every field/view combination, and an
 * unsupported call can throw. We isolate it in its own try/catch so it can
 * NEVER break the setValue batch — the value update is what matters most; the
 * description is a nice-to-have signal.
 *
 * @param {object} field     - The FieldAPI object from getFieldById.
 * @param {string} reasoning - The LLM's reasoning text (may be undefined).
 */
const safeSetDescription = (field, reasoning) => {
  if (!field || typeof field.setDescription !== 'function') return;
  const text = reasoning
    ? `${AI_PREFIX}${reasoning}`
    : `${AI_PREFIX}Suggested by Smart Fields`;
  try {
    field.setDescription(text);
  } catch (err) {
    // Non-fatal — just log and carry on; the value was still set.
    console.warn('[smart-fields] setDescription not applied:', err?.message ?? err);
  }
};

/**
 * Applies an array-valued suggestion (components, fixVersions) to a field by id.
 *
 * The backend resolves each suggestion to its real { id, name } option, so we
 * can set values by id directly. We deliberately do NOT consult
 * getAllowedValues() — in the Global Issue Create dialog it returns [] for these
 * fields, which previously caused every suggestion to be dropped.
 *
 * @param {Array<{id: string, name: string}>} items - Resolved options from the backend.
 * @param {string} reasoning - LLM reasoning, set as the field description (✨).
 * @returns {string[]} The display names that were actually applied (empty if none).
 */
/**
 * Polls field.getAllowedValues() until it's populated (or we time out).
 *
 * WHY: In the Global Issue Create dialog, when the user switches project AFTER
 * opening the dialog, the project-scoped option lists (components, fix versions)
 * load asynchronously. If we call setValue() before they've loaded, UIM has no
 * allowed-values to validate against and rejects every id with
 * "Invalid IDs provided" — failing the whole apply batch. Waiting for the
 * options to load lets us (a) confirm the field is ready and (b) match the
 * suggestion names to the ids UIM will actually accept.
 *
 * @returns {Promise<Array>} the populated allowed values, or [] if it never loaded.
 */
const waitForAllowedValues = async (field, { tries = 10, intervalMs = 250 } = {}) => {
  for (let i = 0; i < tries; i++) {
    let allowed = [];
    try {
      allowed = field.getAllowedValues?.() ?? [];
    } catch (_) {
      allowed = [];
    }
    if (Array.isArray(allowed) && allowed.length > 0) return allowed;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return [];
};

const applyArrayField = async (api, fieldId, items, reasoning) => {
  if (!Array.isArray(items) || items.length === 0) return [];

  const field = api.getFieldById(fieldId);
  if (!field) return [];

  // IMPORTANT: components / fixVersions expect setValue(ids: string[]) — an
  // array of bare string ids. But the ids MUST come from the field's in-form
  // allowed values, NOT from the REST API. They can differ: Jira's UIM
  // validates against the field's own option ids and rejects the whole batch
  // ("Invalid IDs provided: …") if we pass REST component/version ids that it
  // doesn't recognise on this screen.
  //
  // Strategy: match each suggested option BY NAME against getAllowedValues()
  // and use the allowed-value id. Fall back to the backend id only when the
  // allowed-values list is empty/unavailable (some fields return [] in GIC).
  // Wait for the field's option list to load (project-scoped options lazy-load
  // when the project is switched after the dialog opens). If they never load,
  // we fall back to the backend ids below.
  const allowed = await waitForAllowedValues(field);
  console.log(`[smart-fields][debug] ${fieldId} allowedValues =`, JSON.stringify(allowed));

  const norm = (s) => String(s ?? '').trim().toLowerCase();
  const appliedNames = [];
  const idArr = [];

  for (const item of items) {
    // Allowed values expose a name via .name (components/versions) or .value.
    const match = allowed.find(
      (a) => norm(a.name ?? a.value) === norm(item.name)
    );
    if (match) {
      idArr.push(String(match.id));
      appliedNames.push(match.name ?? match.value ?? item.name);
    } else if (allowed.length === 0) {
      // No allowed-values list to validate against — trust the backend id.
      idArr.push(String(item.id));
      appliedNames.push(item.name);
    } else {
      // Allowed values exist but this suggestion isn't among them — skip it
      // rather than poison the whole batch with an invalid id.
      console.warn(`[smart-fields] "${item.name}" not in ${fieldId} allowed values — skipping.`);
    }
  }

  if (idArr.length === 0) return [];

  console.log(`[smart-fields][debug] ${fieldId} setValue arg =`, JSON.stringify(idArr));
  field.setValue(idArr);
  // Description is isolated in its own try/catch so it can't break setValue.
  safeSetDescription(field, reasoning);
  console.log(`[smart-fields] Set ${fieldId} to:`, appliedNames);
  return appliedNames;
};

/**
 * Applies a single-select field (priority, or a single-select custom field) by id.
 *
 * Single-select fields expect setValue(id: string) — a bare string option id,
 * NOT an { id } object (objects make Jira reject the whole apply batch).
 *
 * @param {object} option - Resolved { id, name } option from the backend (or null).
 * @returns {string|null} The display name applied, or null if nothing was set.
 */
const applySingleSelect = (api, fieldId, option, reasoning, allowDescription = true) => {
  if (!option?.id) return null;
  const field = api.getFieldById(fieldId);
  if (!field) return null;

  field.setValue(String(option.id));
  // Description is isolated in its own try/catch so it can't break setValue.
  // NOTE: on the Global Issue Create view, setDescription on *custom* select
  // fields can make Jira reject the entire apply batch (the JS call appears to
  // succeed, but the form shows "We encountered an error while applying UI
  // modifications to this form."). We therefore gate description application
  // per call — system fields (priority) keep it; custom fields opt out.
  if (allowDescription) {
    safeSetDescription(field, reasoning);
  }
  console.log(`[smart-fields] Set ${fieldId} to: ${option.name} (id: ${option.id})`);
  return option.name;
};

/**
 * Builds the flag id. A stable-ish unique id avoids the new flag silently
 * replacing a still-visible one while the user keeps editing.
 */
const nextFlagId = () => `smart-fields-${Date.now()}`;

/**
 * Shows a transient "analysing" flag while we wait on the LLM resolver.
 * The round-trip can take a few seconds, so this reassures the user that
 * something is happening rather than the form feeling frozen. It auto-dismisses
 * (and is also superseded by the success flag, which uses a different id).
 */
const showAnalysingFlag = () => {
  showFlag({
    id: nextFlagId(),
    title: 'Smart Fields is analysing your issue…',
    type: 'info',
    description: 'Reading your description to suggest fields.',
    isAutoDismiss: true,
  });
};

/**
 * Shows a Forge flag listing which fields Smart Fields updated.
 * A single consolidated flag is friendlier than one flag per field (flags
 * stack in the same group and would otherwise pile up).
 *
 * @param {string[]} fields - Names of the fields that were updated, e.g.
 *                            ["Priority", "Components", "Fix versions"]
 */
const showUpdatesFlag = (fields) => {
  if (!fields || fields.length === 0) return;

  // A simple comma-delimited list of field names reads cleanly in the flag's
  // plain-text description (which collapses newlines and has no rich format).
  const summary = fields.join(', ');

  showFlag({
    id: nextFlagId(),
    title: 'Smart Fields updated your issue',
    type: 'success',
    description: `Updated ${summary}.`,
    isAutoDismiss: true,
  });
};

/**
 * Applies LLM suggestions to the relevant fields on the create screen, and
 * surfaces a flag describing exactly what was changed.
 */
const applySuggestions = async (api, suggestions) => {
  const { summary, affectsVersions, fixVersions, priority, custom, reasoning, reasons } = suggestions;

  if (reasoning) {
    console.log('[smart-fields] LLM reasoning:', reasoning);
  }

  // Pick the most specific reason available for a given field: its own per-field
  // reason if the LLM provided one, otherwise the overall summary reasoning.
  const reasonFor = (key) => (reasons && reasons[key]) || reasoning;

  // Accumulate the names of the fields we updated so we can show one
  // consolidated flag at the end (e.g. "Updated Priority, Fix versions.").
  const changes = [];

  // --- Summary (single-line text) ---
  // The backend only returns a `summary` when the user hadn't written one. Even
  // so, we double-check the live value here and NEVER overwrite user-typed text.
  if (typeof summary === 'string' && summary.trim()) {
    const summaryField = api.getFieldById('summary');
    const current = summaryField?.getValue?.() ?? '';
    if (summaryField && (!current || !String(current).trim())) {
      summaryField.setValue(summary.trim());
      safeSetDescription(summaryField, reasonFor('summary'));
      console.log('[smart-fields] Set summary to:', summary.trim());
      changes.push('Summary');
    }
  }

  // --- Priority (single-select) ---
  if (applySingleSelect(api, 'priority', priority, reasonFor('priority'))) {
    changes.push('Priority');
  }

  // --- Affects / Fix Versions (array values) ---
  // NOTE: Components is intentionally NOT applied. The built-in Components field
  // is removed from the create screen for this project; Service & Sub-system
  // custom fields capture that information more precisely. (Leaving it in would
  // trigger APPLY_CHANGES_FOR_UNREGISTERED_FIELD errors via onError.)

  // Affects Version/s — the built-in 'versions' field (where the bug is seen).
  const appliedAffectsVersions = await applyArrayField(api, 'versions', affectsVersions, reasonFor('affectsVersions'));
  if (appliedAffectsVersions.length > 0) {
    changes.push('Affects versions');
  }

  const appliedFixVersions = await applyArrayField(api, 'fixVersions', fixVersions, reasonFor('fixVersions'));
  if (appliedFixVersions.length > 0) {
    changes.push('Fix versions');
  }

  // --- Custom single-select fields (Service, Sub-system, Team) ---
  // The backend keys these by customfield id and includes the human label,
  // so the flag can show the real field name without a lookup table here.
  if (custom && typeof custom === 'object') {
    for (const fieldId of Object.keys(custom)) {
      const option = custom[fieldId];
      // setDescription is a Common FieldAPI method supported on custom single
      // selects too (per the UIM bridge docs). The earlier batch failures were
      // actually caused by invalid component ids (stale project) failing the
      // whole batch — now fixed — so we can safely set the ✨ per-field reason
      // as the custom field's description.
      if (applySingleSelect(api, fieldId, option, option.reason ?? reasoning, true)) {
        changes.push(option.label ?? fieldId);
      }
    }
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

    // The DESCRIPTION is the trigger: only react to description edits. We ignore
    // summary edits (and the fields we set ourselves, which would otherwise
    // cause an infinite loop). The user fills in the description — often with a
    // stack trace — and we suggest everything (including a summary) from that.
    if (changedFieldId !== 'description') {
      return;
    }

    const summary = api.getFieldById('summary')?.getValue() ?? '';
    const description = api.getFieldById('description')?.getValue() ?? '';

    // The description field may be a plain string OR an ADF doc. Flatten to text
    // just to measure whether the user has written enough to act on.
    const descriptionText = textLength(description);
    if (descriptionText < MIN_DESCRIPTION_LENGTH) {
      console.log('[smart-fields] Description too short, skipping suggestions.');
      return;
    }

    // Suppress duplicate runs when the value hasn't actually changed since
    // we last processed it (e.g. blur events without edits).
    const inputKey = `${summary}\u0000${JSON.stringify(description)}`;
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

    // Resolve the project key from the LIVE form value, not view.getContext().
    //
    // CRITICAL: view.getContext() reflects the project that was selected when
    // the UIM module initialised. In the Global Issue Create dialog the user
    // can switch projects after opening it — getContext() does NOT update, so
    // it returns a stale project. We then resolve components/versions/options
    // against the wrong project, and Jira rejects the apply batch with
    // "Invalid IDs provided". Reading the form's own `project` picker gives us
    // the project that is actually selected right now.
    let projectKey = null;
    try {
      const projectValue = api.getFieldById('project')?.getValue();
      // The project picker value shape is { id, key } (or similar). Prefer key.
      projectKey = projectValue?.key ?? null;
      if (!projectKey && projectValue?.id) {
        // Some payloads expose only the id; pass it through — the backend
        // accepts a project id or key for option resolution.
        projectKey = String(projectValue.id);
      }
    } catch (err) {
      console.warn('[smart-fields] reading project field failed:', err);
    }

    // Fallback to the static context only if the live field is unavailable.
    if (!projectKey) {
      try {
        const context = await view.getContext();
        projectKey = context?.extension?.project?.key ?? null;
      } catch (err) {
        console.warn('[smart-fields] view.getContext() failed:', err);
      }
    }

    if (!projectKey) {
      console.warn('[smart-fields] Project key unavailable — aborting suggestion call.');
      return;
    }

    console.log(`[smart-fields] Fetching suggestions for project "${projectKey}"...`);
    // Reassure the user before the (potentially multi-second) LLM round-trip.
    showAnalysingFlag();
    const suggestions = await fetchSuggestions(summary, description, projectKey);

    if (suggestions && Object.keys(suggestions).length > 0) {
      await applySuggestions(api, suggestions);
    } else {
      console.log('[smart-fields] No suggestions returned.');
    }
  },
  () => REGISTERED_FIELDS
);

// ---------------------------------------------------------------------------
// Error handling — surfaces the precise reason Jira rejected a modification.
// Without this, the only signal is Jira's generic banner ("We encountered an
// error while applying UI modifications to this form."). The onError callback
// reports per-field validation errors, multi-app conflicts, and attempts to
// modify unregistered fields — each with the field id, type, method, and a
// human-readable message.
// ---------------------------------------------------------------------------

onError(({ errors }) => {
  for (const error of errors) {
    console.error('[smart-fields][onError]', JSON.stringify(error));
  }
});
