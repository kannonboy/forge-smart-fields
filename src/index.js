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

// Forge LLM model to use. Haiku is fast and cheap — perfect for inline UX.
// Swap to 'claude-sonnet-4-5-20250929' for better quality at higher cost.
const LLM_MODEL = 'claude-haiku-4-5-20251001';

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
const fetchFieldOptions = async (projectKey) => {
  const [componentsRes, versionsRes, prioritiesRes] = await Promise.all([
    api.asUser().requestJira(
      route`/rest/api/3/project/${projectKey}/components`,
      { headers: { Accept: 'application/json' } }
    ),
    api.asUser().requestJira(
      route`/rest/api/3/project/${projectKey}/versions`,
      { headers: { Accept: 'application/json' } }
    ),
    api.asUser().requestJira(
      route`/rest/api/3/priority`,
      { headers: { Accept: 'application/json' } }
    )
  ]);

  const components = componentsRes.ok ? await componentsRes.json() : [];
  const versions   = versionsRes.ok   ? await versionsRes.json()   : [];
  const priorities = prioritiesRes.ok ? await prioritiesRes.json() : [];

  // Keep full { id, name } objects so we can resolve the LLM's chosen names
  // back to ids server-side. The UIM client can't rely on getAllowedValues()
  // in the Global Issue Create dialog (it returns [] for priority/fixVersions),
  // so the backend must hand the frontend the ids to set directly.
  return {
    components: components.map(c => ({ id: c.id, name: c.name })),
    // Filter out archived versions — we don't want to suggest them
    fixVersions: versions.filter(v => !v.archived).map(v => ({ id: v.id, name: v.name })),
    priorities: priorities.map(p => ({ id: p.id, name: p.name }))
  };
};

/**
 * Builds the LLM prompt. Kept as a pure function for testability.
 */
const buildPrompt = ({ summary, description, components, fixVersions, priorities }) => {
  const componentNames = components.map(c => c.name);
  const versionNames   = fixVersions.map(v => v.name);
  const priorityNames  = priorities.map(p => p.name);

  const systemPrompt = `You are a Jira issue triage assistant. Your job is to
suggest appropriate field values for a new Jira issue based on its summary and
description. You must respond with a single, valid JSON object and nothing else.
Do not include markdown code fences or any explanation outside the JSON.`;

  const userPrompt = `Based on the following issue details, suggest the most
appropriate values for the available Jira fields listed below.

ISSUE SUMMARY: ${summary}
ISSUE DESCRIPTION: ${description || '(none provided)'}

AVAILABLE FIELD OPTIONS (only suggest values from these lists — if a list is
empty, return an empty array or null for that field):

Components (pick 0-3 most relevant): ${componentNames.length > 0 ? componentNames.join(', ') : 'none available'}
Fix Versions (pick 0-2 most relevant): ${versionNames.length > 0 ? versionNames.join(', ') : 'none available'}
Priority (pick exactly 1): ${priorityNames.length > 0 ? priorityNames.join(', ') : 'none available'}

Respond with a JSON object in this exact shape:
{
  "components": ["Component Name"],
  "fixVersions": ["Version Name"],
  "priority": "Priority Name",
  "reasoning": "One sentence explaining your choices."
}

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
  if (!summary || summary.trim().length < MIN_SUMMARY_LENGTH) {
    return { suggestions: {} };
  }
  if (!projectKey) {
    console.warn('[smart-fields] No projectKey provided — cannot fetch field options.');
    return { suggestions: {}, error: 'Missing projectKey' };
  }

  // Step 1: Fetch field options from Jira (full { id, name } objects)
  const { components, fixVersions, priorities } = await fetchFieldOptions(projectKey);

  // Step 2: Build the prompt and call the LLM
  const { systemPrompt, userPrompt } = buildPrompt({
    summary, description, components, fixVersions, priorities
  });

  let suggestions = {};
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
  } catch (err) {
    // Log only the error message — avoid dumping user content into Forge logs.
    console.error('[smart-fields] LLM call or JSON parse failed:', err?.message ?? err);
    return { suggestions: {}, error: 'LLM suggestion failed' };
  }

  // Step 3: Resolve the LLM's chosen names back to authoritative { id, name }
  // objects. The UIM frontend sets values by id (getAllowedValues() is empty in
  // the Global Issue Create dialog), so we must hand it the ids here. Any name
  // the LLM returns that doesn't match a real option is dropped.
  const resolved = {
    priority: resolveOne(priorities, suggestions.priority),
    components: resolveMany(components, suggestions.components),
    fixVersions: resolveMany(fixVersions, suggestions.fixVersions),
    reasoning: suggestions.reasoning
  };

  return { suggestions: resolved };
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
