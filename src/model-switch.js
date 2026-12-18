/**
 * Surface-local read cache for native per-Session model selection.
 *
 * The DSH Session controller owns model validation, durable projection and
 * prompt routing. Feishu records the accepted value here only so cards can
 * redraw immediately without importing or duplicating the Host Agent runtime.
 *
 * @module src/model-switch
 */
const refs = new WeakMap();

/** Return the cache for one live Agent context, creating it on first write. */
export function sessionSelectionFor(agentCtx) {
    let ref = refs.get(agentCtx);
    if (ref === undefined) {
        ref = { current: undefined, assembled: undefined };
        refs.set(agentCtx, ref);
    }
    return ref;
}

/** Read a previously accepted selection without creating cache state. */
export function sessionSelection(agentCtx) {
    if (agentCtx === undefined)
        return undefined;
    return refs.get(agentCtx);
}

/** Record a selection after the native Session controller accepts it. */
export function applySessionModelSwitch(agentCtx, selection, logger) {
    if (agentCtx === undefined)
        return;
    sessionSelectionFor(agentCtx).current = selection;
    logger?.debug(`[feishu] native model switch accepted ${selection.provider}/${selection.model}`);
}
