/**
 * RC2 Agent-preset compatibility for Feishu-owned sessions.
 *
 * Agent presets must be mounted during the registry factory's unpublished
 * `setup` window. Mounting later leaves the Agent visible with an empty tool,
 * prompt, and Skill layer. Persisted sessions keep the preset recorded by the
 * session projection; legacy sessions without that projection fall back to the
 * configured/default preset.
 */

/** Resolve a preset and return the fields accepted by Agent create/resume. */
export async function resolveAgentComposition(ctx, requestedPreset) {
    const presets = ctx.get('agentPresets');
    if (presets === undefined) return {};
    const resolved = await presets.resolve(requestedPreset);
    return {
        agentPreset: resolved.id,
        setup: async (agentCtx) => {
            await presets.mount(agentCtx, resolved.id);
        },
    };
}

/**
 * Read the current preset from a persisted RC2 Session observation.
 *
 * Inspection is best-effort: a missing legacy projection, an older storage
 * backend, or a not-found session all return undefined. The caller still lets
 * the Agent registry perform the authoritative resume and report its error.
 */
export async function storedAgentPreset(ctx, sessionId, logger) {
    const sessionQuery = ctx.get('sessionQuery');
    if (sessionQuery?.observeSession === undefined) return undefined;
    let observation;
    try {
        observation = await sessionQuery.observeSession(sessionId);
        const value = observation.projections?.values?.agentPreset;
        return typeof value === 'string' && value.length > 0 ? value : undefined;
    }
    catch (error) {
        logger?.debug(`[feishu] could not inspect preset for session ${String(sessionId)}: ${String(error)}`);
        return undefined;
    }
    finally {
        try {
            observation?.[Symbol.dispose]?.();
        }
        catch (error) {
            logger?.debug(`[feishu] could not release preset observation for session ${String(sessionId)}: ${String(error)}`);
        }
    }
}
