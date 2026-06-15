import api, { route } from '@forge/api';
import Resolver from '@forge/resolver';
import { chat } from '@forge/llm';

// ---------------------------------------------------------------------------
// Smart Fields — Backend
//
// This file contains two entry points:
//   1. The `resolver` function — called by the UIM client to get LLM-powered
//      field suggestions for a Jira issue.
//   2. The `run` function — install trigger that registers the UIM context
//      against Jira so the modification activates on the create screen.
// ---------------------------------------------------------------------------

const resolver = new Resolver();

// Minimum length the summary must reach before we burn LLM tokens on it.
// Kept in sync with the same constant in the frontend client.
const MIN_SUMMARY_LENGTH = 5;

// Minimum description length before we trigger suggestions. The description is
// the trigger field — we wait for the user to actually write something (e.g. a
// stack trace) before calling the LLM. Kept in sync with the frontend.
const MIN_DESCRIPTION_LENGTH = 10;

// Forge LLM model to use. Haiku is fast and cheap — perfect for inline UX.
// Swap to 'claude-sonnet-4-5-20250929' for better quality at higher cost.
const LLM_MODEL = 'claude-haiku-4-5-20251001';

// Single-select custom fields this app suggests values for, keyed by the label
// the LLM sees. The `id` is the Jira customfield id used both to read options
// (GET /field/{id}/context/{contextId}/option) and to set the value in the UIM
// frontend. To reuse this demo on another site, update these ids to match the
// custom fields created there (see the keynote setup notes).
const CUSTOM_FIELDS = [
  { key: 'service',   label: 'Service',    id: 'customfield_10804' },
  { key: 'subsystem', label: 'Sub-system', id: 'customfield_10805' },
  { key: 'team',      label: 'Team',       id: 'customfield_10806' }
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Extracts a JSON object from a possibly-noisy LLM response. Handles common
 * cases where the model wraps the JSON in markdown code fences, adds a
 * preamble, or trails extra text after the closing brace.
 *
 * Returns the parsed object, or throws if no valid JSON can be recovered.
 */
const parseLlmJson = (rawText) => {
  if (!rawText || typeof rawText !== 'string') {
    throw new Error('Empty or non-string LLM response');
  }

  // Strip ```json / ``` fences (any whitespace tolerated)
  let cleaned = rawText
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();

  // Fast path — content is already pure JSON
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    // Fall through to bracket-extraction fallback
  }

  // Fallback — find the first {...} block in the text.
  // This is a simple balanced-brace scan, not a full JSON parser, but it's
  // robust enough for the small structured objects we expect from the model.
  const start = cleaned.indexOf('{');
  if (start === -1) {
    throw new Error('No JSON object found in LLM response');
  }

  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\') { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return JSON.parse(cleaned.slice(start, i + 1));
      }
    }
  }
  throw new Error('Unbalanced braces in LLM response');
};

/**
 * Fetches the project's components, versions, and the global priorities list
 * in parallel. Returns plain string-name arrays for use in the LLM prompt.
 *
 * On any individual fetch failure we default to an empty list rather than
 * crashing the whole request — the LLM will simply have fewer options to
 * choose from for that field.
 */
/**
 * Fetches the active option values for a single-select custom field.
 *
 * Two-step: (1) resolve the field's first context id, (2) list that context's
 * options. Returns an array of { id, value } (the option `id` is what UIM's
 * setValue() expects for a single-select custom field). Returns [] on any
 * failure so one bad field can't break the whole suggestion request.
 */
const fetchCustomFieldOptions = async (fieldId) => {
  try {
    const ctxRes = await api.asUser().requestJira(
      route`/rest/api/3/field/${fieldId}/context`,
      { headers: { Accept: 'application/json' } }
    );
    if (!ctxRes.ok) return [];
    const ctxBody = await ctxRes.json();
    const contextId = ctxBody.values?.[0]?.id;
    if (!contextId) return [];

    const optRes = await api.asUser().requestJira(
      route`/rest/api/3/field/${fieldId}/context/${contextId}/option`,
      { headers: { Accept: 'application/json' } }
    );
    if (!optRes.ok) return [];
    const optBody = await optRes.json();
    // Normalise to { id, name } so it shares the resolver helpers with the
    // built-in fields (single-select options use `value`, not `name`).
    return (optBody.values ?? [])
      .filter(o => !o.disabled)
      .map(o => ({ id: o.id, name: o.value }));
  } catch (err) {
    console.error(`[smart-fields] Failed to fetch options for ${fieldId}:`, err?.message ?? err);
    return [];
  }
};

/**
 * Fetches components & fixVersions options from the issue CREATE METADATA, not
 * from /project/{key}/components or /versions.
 *
 * WHY THIS MATTERS (hard-won): the create screen's `components` field can be
 * bound to a different option set than the project's REST component list. We
 * observed a project whose /project/{key}/components returned ids {10161,10162}
 * while the create form only accepted a completely different id set (surfaced
 * by createmeta's allowedValues). Passing the REST ids to UIM's setValue() made
 * Jira reject the whole batch with "Invalid IDs provided". createmeta is the
 * authoritative source for the ids the create form will actually accept, so we
 * resolve components/versions from there.
 *
 * We merge allowedValues across all the project's create-enabled issue types so
 * the suggestion works regardless of which issue type the user picks.
 *
 * Returns { components: [{id,name}], versions: [{id,name}] } (de-duplicated).
 */
const fetchCreateMetaOptions = async (projectKey) => {
  const dedupe = (arr) => {
    const seen = new Set();
    const out = [];
    for (const o of arr) {
      if (o && o.id != null && !seen.has(o.id)) {
        seen.add(o.id);
        out.push(o);
      }
    }
    return out;
  };

  try {
    // 1. List the project's issue types.
    const itRes = await api.asUser().requestJira(
      route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`,
      { headers: { Accept: 'application/json' } }
    );
    if (!itRes.ok) return { components: [], versions: [] };
    const itBody = await itRes.json();
    const issueTypes = itBody.issueTypes ?? itBody.values ?? [];

    // 2. For each issue type, pull its create fields and collect the
    //    components / fixVersions allowedValues.
    const allComponents = [];
    const allVersions = [];      // fixVersions (Fix Version/s)
    const allAffectsVersions = []; // versions (Affects Version/s)
    await Promise.all(issueTypes.map(async (it) => {
      const fRes = await api.asUser().requestJira(
        route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes/${it.id}`,
        { headers: { Accept: 'application/json' } }
      );
      if (!fRes.ok) return;
      const fBody = await fRes.json();
      const fields = fBody.fields ?? fBody.values ?? [];
      for (const f of fields) {
        const fid = f.fieldId ?? f.key;
        if (fid === 'components') {
          for (const a of (f.allowedValues ?? [])) allComponents.push({ id: a.id, name: a.name });
        } else if (fid === 'fixVersions') {
          for (const a of (f.allowedValues ?? [])) allVersions.push({ id: a.id, name: a.name });
        } else if (fid === 'versions') {
          // 'versions' is the built-in Affects Version/s field.
          for (const a of (f.allowedValues ?? [])) allAffectsVersions.push({ id: a.id, name: a.name });
        }
      }
    }));

    return {
      components: dedupe(allComponents),
      versions: dedupe(allVersions),
      affectsVersions: dedupe(allAffectsVersions)
    };
  } catch (err) {
    console.error('[smart-fields] createmeta options fetch failed:', err?.message ?? err);
    return { components: [], versions: [], affectsVersions: [] };
  }
};

const fetchFieldOptions = async (projectKey) => {
  const tMeta = Date.now();
  const [metaOptions, prioritiesRes] = await Promise.all([
    fetchCreateMetaOptions(projectKey),
    api.asUser().requestJira(
      route`/rest/api/3/priority`,
      { headers: { Accept: 'application/json' } }
    )
  ]);
  console.log(`[smart-fields][perf] createmeta+priorities: ${Date.now() - tMeta}ms`);

  // Components & versions come from createmeta (the ids the create form accepts).
  const components = metaOptions.components;
  const versions   = metaOptions.versions;        // Fix Version/s
  const affectsVersions = metaOptions.affectsVersions; // Affects Version/s
  const priorities = prioritiesRes.ok ? await prioritiesRes.json() : [];

  // Fetch single-select custom field options in parallel, keyed by field key.
  const tCustom = Date.now();
  const customEntries = await Promise.all(
    CUSTOM_FIELDS.map(async (f) => [f.key, await fetchCustomFieldOptions(f.id)])
  );
  const custom = Object.fromEntries(customEntries);
  console.log(`[smart-fields][perf] custom field options (${CUSTOM_FIELDS.length} fields): ${Date.now() - tCustom}ms`);

  // Keep full { id, name } objects so we can resolve the LLM's chosen names
  // back to ids server-side. The UIM client can't rely on getAllowedValues()
  // in the Global Issue Create dialog (it returns [] for priority/fixVersions),
  // so the backend must hand the frontend the ids to set directly.
  return {
    components: components.map(c => ({ id: c.id, name: c.name })),
    // createmeta already excludes archived/released-as-unavailable versions.
    fixVersions: versions.map(v => ({ id: v.id, name: v.name })),
    affectsVersions: affectsVersions.map(v => ({ id: v.id, name: v.name })),
    priorities: priorities.map(p => ({ id: p.id, name: p.name })),
    // Custom single-select fields: { service: [{id,name}], subsystem: [...], team: [...] }
    custom
  };
};

/**
 * Flattens a description value to plain text for the prompt.
 *
 * On the Global Issue Create screen the description field can be a plain string
 * (default renderer) OR an ADF document (rich-text renderer). We only need the
 * text content for the LLM, so recursively collect every node's `text`.
 */
const descriptionToText = (description) => {
  if (!description) return '';
  if (typeof description === 'string') return description.trim();
  // ADF document: { version, type: 'doc', content: [...] }
  const parts = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.text === 'string') parts.push(node.text);
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  walk(description);
  return parts.join('\n').trim();
};

/**
 * Builds the LLM prompt. Kept as a pure function for testability.
 *
 * `hasSummary` tells the model whether the user already wrote a summary. If not,
 * we ask it to propose a concise one derived from the description.
 */
const buildPrompt = ({ summary, description, fixVersions, affectsVersions, priorities, custom, hasSummary }) => {
  const versionNames   = fixVersions.map(v => v.name);
  const affectsVersionNames = (affectsVersions ?? []).map(v => v.name);
  const priorityNames  = priorities.map(p => p.name);

  // Render each custom single-select field's allowed values as its own line.
  const customLines = CUSTOM_FIELDS.map((f) => {
    const names = (custom?.[f.key] ?? []).map(o => o.name);
    return `${f.label} (pick exactly 1, or null): ${names.length > 0 ? names.join(', ') : 'none available'}`;
  }).join('\n');

  // JSON shape lines for the custom fields, keyed by field key.
  const customShape = CUSTOM_FIELDS.map(f => `  "${f.key}": "Option Name or null"`).join(',\n');

  // Per-field reason shape: one short sentence explaining THAT field's choice.
  const reasonShape = ['priority', 'fixVersions', 'affectsVersions', ...CUSTOM_FIELDS.map(f => f.key)]
    .map(k => `    "${k}": "Why this value fits, specific to this field"`)
    .join(',\n');

  const systemPrompt = `You are a Jira issue triage assistant for an e-commerce
platform. Your job is to suggest appropriate field values for a new Jira issue
based on its summary and (when present) description.

The description often contains a stack trace or error log. When it does, weigh
it HEAVILY — class names, packages, file paths, and error messages are strong
signals for which Service, Sub-system, and Team own the problem, and for how
severe it is. The summary alone gives a first approximation; the stack trace
should let you pin the fields down with much higher confidence.

You must respond with a single, valid JSON object and nothing else. Do not
include markdown code fences or any explanation outside the JSON.`;

  const userPrompt = `Based on the following issue details, suggest the most
appropriate values for the available Jira fields listed below.

ISSUE SUMMARY: ${hasSummary ? summary : '(none provided — please propose one from the description)'}
ISSUE DESCRIPTION: ${description || '(none provided)'}

AVAILABLE FIELD OPTIONS (only suggest values from these lists — if a list is
empty, return an empty array or null for that field):

Affects Versions (the version where the bug is observed; pick 0-2 most relevant): ${affectsVersionNames.length > 0 ? affectsVersionNames.join(', ') : 'none available'}
Fix Versions (the version where the fix should land; pick 0-2 most relevant): ${versionNames.length > 0 ? versionNames.join(', ') : 'none available'}
Priority (pick exactly 1): ${priorityNames.length > 0 ? priorityNames.join(', ') : 'none available'}
${customLines}

Respond with a JSON object in this exact shape:
{
${hasSummary ? '' : '  "summary": "A concise (max ~10 words) issue title derived from the description",\n'}  "affectsVersions": ["Version Name"],
  "fixVersions": ["Version Name"],
  "priority": "Priority Name",
${customShape},
  "reasons": {
${reasonShape}
  },
  "reasoning": "One sentence overall summary, citing the stack trace if one was provided."
}

For "reasons", give a SHORT, field-SPECIFIC justification for each field you set
(one concise sentence each, distinct per field — do not repeat the same sentence).
Only include a reason for a field you actually set a value for; omit or use null
for fields you leave empty. If a stack trace is present, cite the specific class,
package, or error that drove THAT field's value.

Only include field values that actually appear in the lists above. If no
options match the issue context, return empty arrays or null.`;

  return { systemPrompt, userPrompt };
};

// ---------------------------------------------------------------------------
// Resolver — handles calls from the UIM frontend via invoke()
// ---------------------------------------------------------------------------

/**
 * "suggestFields" resolver
 *
 * Receives the current summary/description text and the project key, then:
 *   1. Fetches the project's available components, fix-versions, and priorities.
 *   2. Calls the Forge LLM API (Claude) with a structured prompt.
 *   3. Returns the parsed suggestions to the frontend.
 */
resolver.define('suggestFields', async ({ payload }) => {
  const { summary, description, projectKey } = payload ?? {};

  // Defensive validation — the frontend already checks these, but a bad
  // caller (or future change) shouldn't slip through.
  //
  // The DESCRIPTION is the trigger now: we only suggest once the user has
  // written a description (which often carries the stack trace). The summary
  // is optional — if it's empty we ask the LLM to propose one.
  //
  // NOTE: `description` may be a plain string OR an ADF document, so we MUST
  // flatten it to text BEFORE measuring/length-checking it (calling .trim() on
  // an ADF object throws "description.trim is not a function").
  const descriptionText = descriptionToText(description);
  if (descriptionText.length < MIN_DESCRIPTION_LENGTH) {
    return { suggestions: {} };
  }
  if (!projectKey) {
    console.warn('[smart-fields] No projectKey provided — cannot fetch field options.');
    return { suggestions: {}, error: 'Missing projectKey' };
  }

  // Decide whether the user already supplied a usable summary. Summary is always
  // a plain string, but guard the type anyway.
  const hasSummary = !!(typeof summary === 'string' && summary.trim().length >= MIN_SUMMARY_LENGTH);

  // --- profiling ---
  const tResolverStart = Date.now();

  // Step 1: Fetch field options from Jira (full { id, name } objects)
  const tOptionsStart = Date.now();
  const { fixVersions, affectsVersions, priorities, custom } = await fetchFieldOptions(projectKey);
  const optionsMs = Date.now() - tOptionsStart;

  // Step 2: Build the prompt and call the LLM
  const { systemPrompt, userPrompt } = buildPrompt({
    summary, description: descriptionText, fixVersions, affectsVersions, priorities, custom, hasSummary
  });

  let suggestions = {};
  let llmMs = 0;
  const tLlmStart = Date.now();
  try {
    const response = await chat({
      model: LLM_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user',   content: userPrompt }
      ]
    });

    // Response content can be a plain string OR an array of typed text blocks.
    // Normalise both shapes into a single string.
    const message = response.choices?.[0]?.message?.content ?? '';
    const rawText = Array.isArray(message)
      ? message.map(block => block.text ?? '').join('')
      : message;

    suggestions = parseLlmJson(rawText);
    llmMs = Date.now() - tLlmStart;
  } catch (err) {
    llmMs = Date.now() - tLlmStart;
    // Log only the error message — avoid dumping user content into Forge logs.
    console.error('[smart-fields] LLM call or JSON parse failed:', err?.message ?? err);
    return { suggestions: {}, error: 'LLM suggestion failed' };
  }

  // Step 3: Resolve the LLM's chosen names back to authoritative { id, name }
  // objects. The UIM frontend sets values by id (getAllowedValues() is empty in
  // the Global Issue Create dialog), so we must hand it the ids here. Any name
  // the LLM returns that doesn't match a real option is dropped.
  // Per-field reasons (object keyed by field key). Fall back to {} if the LLM
  // didn't return them, so the frontend can safely look up by key.
  const reasons = (suggestions.reasons && typeof suggestions.reasons === 'object')
    ? suggestions.reasons
    : {};

  const resolved = {
    // Only surface a suggested summary when the user hasn't written one. The
    // frontend sets it only if the summary field is still empty (never clobbers
    // user-typed text).
    summary: hasSummary ? null : (typeof suggestions.summary === 'string' ? suggestions.summary.trim() : null),
    priority: resolveOne(priorities, suggestions.priority),
    fixVersions: resolveMany(fixVersions, suggestions.fixVersions),
    affectsVersions: resolveMany(affectsVersions, suggestions.affectsVersions),
    // Per-field reasons keyed by built-in field id, so the frontend can set
    // each field's ✨ description to its own specific justification.
    reasons: {
      priority: reasons.priority,
      fixVersions: reasons.fixVersions,
      affectsVersions: reasons.affectsVersions
    },
    // Overall one-liner kept for the console log / fallback.
    reasoning: suggestions.reasoning
  };

  // Resolve each custom single-select field's chosen name to an option, keyed
  // by its customfield id so the frontend can setValue() directly. Only fields
  // the LLM actually matched to a real option are included.
  const customResolved = {};
  for (const f of CUSTOM_FIELDS) {
    const option = resolveOne(custom?.[f.key] ?? [], suggestions[f.key]);
    if (option) {
      customResolved[f.id] = {
        id: option.id,
        name: option.name,
        label: f.label,
        // This field's own specific reason (falls back on the frontend).
        reason: reasons[f.key]
      };
    }
  }
  resolved.custom = customResolved;

  // --- profiling summary ---
  const totalMs = Date.now() - tResolverStart;
  const timings = { optionsMs, llmMs, resolveMs: totalMs - optionsMs - llmMs, totalMs };
  console.log('[smart-fields][perf] resolver timings (ms):', JSON.stringify(timings));

  return { suggestions: resolved, timings };
});

/**
 * Resolve a single suggested name to its { id, name } option (case-insensitive).
 * Returns null if there is no exact name match.
 */
const resolveOne = (options, name) => {
  if (!name) return null;
  const match = options.find(
    o => o.name.toLowerCase() === String(name).toLowerCase()
  );
  return match ? { id: match.id, name: match.name } : null;
};

/**
 * Resolve an array of suggested names to { id, name } options, dropping any
 * that don't match a real option.
 */
const resolveMany = (options, names) => {
  if (!Array.isArray(names)) return [];
  return names
    .map(name => resolveOne(options, name))
    .filter(Boolean);
};

// Export the resolver handler for the manifest's "resolver" function key
export const handler = resolver.getDefinitions();

// ---------------------------------------------------------------------------
// Install trigger — registers the UI modification context for all projects
// ---------------------------------------------------------------------------

const UI_MODIFICATIONS_NAME = 'smart-fields-ui-modification';

/**
 * Registers the UI modification without scoping to a specific project/issue
 * type, so it applies to all GIC (Global Issue Create) contexts.
 *
 * This is idempotent — on repeat installs/upgrades we check for an existing
 * modification with the same name and skip creation if one is found.
 */
/**
 * Build a list of GIC (Global Issue Create) wildcard contexts — one per project.
 * A "wildcard" context = projectId set + issueTypeId null → matches every issue
 * type in that project. Empty contexts array means the UIM doesn't bind to any
 * view, which is why nothing was firing for us before.
 */
const buildGlobalContexts = async () => {
  const projects = [];
  let startAt = 0;
  // Page through every project the app can see.
  while (true) {
    const res = await api.asApp().requestJira(
      route`/rest/api/3/project/search?startAt=${startAt}&maxResults=50`,
      { headers: { Accept: 'application/json' } }
    );
    if (!res.ok) {
      console.error(`[smart-fields] Project list failed: ${res.status}`);
      break;
    }
    const page = await res.json();
    projects.push(...(page.values ?? []));
    if (page.isLast || !page.values?.length) break;
    startAt += page.values.length;
  }
  console.log(`[smart-fields] Building wildcard contexts for ${projects.length} project(s).`);
  return projects.map(p => ({
    projectId: p.id,
    issueTypeId: null, // wildcard — every issue type
    viewType: 'GIC'    // Global Issue Create
  }));
};

const registerUiModification = async () => {
  const contexts = await buildGlobalContexts();
  if (contexts.length === 0) {
    console.error('[smart-fields] No projects visible to the app — cannot register UIM.');
    return { action: 'none', contexts: 0, reason: 'no-visible-projects' };
  }

  // Check for an existing registration so reinstalls don't pile up duplicates.
  const listRes = await api.asApp().requestJira(route`/rest/api/3/uiModifications`, {
    headers: { Accept: 'application/json' }
  });

  if (listRes.ok) {
    const list = await listRes.json();
    // The API returns paged results — `values` is the canonical key, but
    // some older docs show `uiModifications`. Handle both for safety.
    const items = list.values ?? list.uiModifications ?? [];
    const existing = items.find(m => m.name === UI_MODIFICATIONS_NAME);
    if (existing) {
      // Update existing registration with the current project list — projects
      // may have been added since the last install trigger fired.
      const putRes = await api.asApp().requestJira(
        route`/rest/api/3/uiModifications/${existing.id}`,
        {
          method: 'PUT',
          body: JSON.stringify({ name: UI_MODIFICATIONS_NAME, contexts }),
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' }
        }
      );
      if (putRes.ok) {
        console.log(`[smart-fields] UIM ${existing.id} updated with ${contexts.length} context(s).`);
        return { action: 'updated', id: existing.id, contexts: contexts.length };
      }
      const errorText = await putRes.text();
      console.error(`[smart-fields] Failed to update UIM: ${errorText}`);
      throw new Error(`Failed to update UIM (${putRes.status}): ${errorText}`);
    }
  }

  const createRes = await api.asApp().requestJira(route`/rest/api/3/uiModifications`, {
    method: 'POST',
    body: JSON.stringify({ name: UI_MODIFICATIONS_NAME, contexts }),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' }
  });

  if (createRes.ok) {
    const body = await createRes.json();
    console.log(`[smart-fields] UIM registered (id: ${body.id}) with ${contexts.length} context(s).`);
    return { action: 'created', id: body.id, contexts: contexts.length };
  }
  const errorText = await createRes.text();
  console.error(`[smart-fields] Failed to register UIM: ${errorText}`);
  throw new Error(`Failed to register UIM (${createRes.status}): ${errorText}`);
};

export async function run() {
  console.log('[smart-fields] App installed — registering UI modification context...');
  // This handler backs two entry points:
  //   1. The install/upgrade lifecycle triggers (return value ignored).
  //   2. The `register-uim` web trigger (expects a `{ statusCode, body }`
  //      web response — returning `undefined` makes the trigger reply 424).
  // Returning a proper web response satisfies the web trigger while remaining
  // harmless for the lifecycle triggers.
  try {
    const result = await registerUiModification();
    return {
      statusCode: 200,
      headers: { 'Content-Type': ['application/json'] },
      body: JSON.stringify({ ok: true, ...(result ?? {}) })
    };
  } catch (e) {
    const message = e?.message ?? String(e);
    console.error('[smart-fields] Error during install trigger:', message);
    return {
      statusCode: 500,
      headers: { 'Content-Type': ['application/json'] },
      body: JSON.stringify({ ok: false, error: message })
    };
  }
}
