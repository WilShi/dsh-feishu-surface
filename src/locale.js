import { isLocale } from './i18n/index.js';

/** Resolve the surface UI locale: config first, environment second, Chinese by default. */
export function resolveLocale(config) {
    if (config.locale !== undefined)
        return config.locale;
    const env = process.env.FEISHU_LOCALE;
    if (isLocale(env))
        return env;
    return 'zh-CN';
}
