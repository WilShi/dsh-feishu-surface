/**
 * Pure orchestration for the setup lifecycle. All I/O and process concerns are
 * supplied by the caller so every branch can be exercised without networking.
 */
const PROFILE_NOT_FOUND_ERROR = 'The requested dsh profile was not found. Create it before running setup.';
const PROXY_INITIALIZATION_ERROR = 'Feishu proxy networking initialization failed.';
const PROXY_CLEANUP_ERROR = 'Feishu proxy networking cleanup failed.';

/**
 * Run the setup lifecycle and return the exit code the CLI should publish.
 * @param {Record<string, unknown>} options
 * @param {import('./main-flow.js').SetupFlowDependencies} deps
 * @returns {Promise<number>}
 */
export async function runSetupFlow(options, deps) {
    if (options.help) {
        await deps.writeHelp();
        return 0;
    }
    if (!options.printEnv && !(await deps.profileExists(options))) {
        await deps.reportError(PROFILE_NOT_FOUND_ERROR);
        return 2;
    }
    let proxyHandle;
    let resolvedProxyUrl;
    try {
        resolvedProxyUrl = await deps.resolveProxy(options);
        proxyHandle = await deps.installProxy(resolvedProxyUrl);
    }
    catch {
        await deps.reportError(PROXY_INITIALIZATION_ERROR);
        return 1;
    }
    let exitCode = 0;
    try {
        const setupOptions = { ...options, resolvedProxyUrl };
        if (options.noAuto) {
            await deps.runManualSetup(setupOptions);
        }
        else {
            await deps.runAutoSetup(setupOptions);
        }
    }
    catch (error) {
        await deps.reportError(error);
        exitCode = 1;
    }
    finally {
        try {
            await proxyHandle.dispose();
        }
        catch {
            await deps.reportError(PROXY_CLEANUP_ERROR);
            if (exitCode === 0)
                exitCode = 1;
        }
    }
    return exitCode;
}
