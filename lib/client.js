window.__ModuleLoader__.load({
	id: "@deepseek-ai/dsh-feishu-surface",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		//#region src-client/api.ts
		/** Browser transport for the Feishu onboarding settings page. */
		const PREFIX = "/feishu-setup-api";
		/** Stable setup API error surfaced as localized browser copy. */
		var FeishuSetupApiError = class extends Error {
			code;
			constructor(code) {
				super(code);
				this.code = code;
			}
		};
		async function request(path, init) {
			const headers = new Headers(init?.headers);
			if (init?.body !== void 0) headers.set("content-type", "application/json");
			const response = await fetch(`${PREFIX}${path}`, {
				...init,
				headers
			});
			const value = await response.json();
			if (!response.ok || !value.ok) throw new FeishuSetupApiError(value.code ?? "internal");
			return value;
		}
		/** Create a same-origin API client. */
		function createFeishuSetupApi() {
			return {
				async status() {
					const value = await request("/status");
					return {
						config: value.config,
						...value.task === void 0 ? {} : { task: value.task }
					};
				},
				async save(input) {
					return (await request("/manual", {
						method: "POST",
						body: JSON.stringify(input)
					})).config;
				},
				async start(input) {
					return (await request("/automatic/start", {
						method: "POST",
						body: JSON.stringify(input)
					})).task;
				},
				async configure(taskId, appId) {
					return (await request("/automatic/configure", {
						method: "POST",
						body: JSON.stringify({
							taskId,
							appId
						})
					})).task;
				},
				async cancel(taskId) {
					return (await request("/automatic/cancel", {
						method: "POST",
						body: JSON.stringify({ taskId })
					})).task;
				}
			};
		}
		//#endregion
		//#region src-client/styles.ts
		/** Theme-aware styles for the Feishu settings surface. */
		const feishuSettingsStyles = String.raw`
.dsh-feishu-settings{height:100%;overflow:auto;padding:20px 22px 36px;color:var(--dsw-alias-label-primary);box-sizing:border-box}.dsh-feishu-settings *{box-sizing:border-box}.dsh-feishu-page{width:min(940px,100%);margin:0 auto;display:grid;gap:16px}.dsh-feishu-heading{display:flex;justify-content:space-between;align-items:flex-start;gap:18px}.dsh-feishu-heading h2,.dsh-feishu-card h3{margin:0}.dsh-feishu-heading h2{font-size:20px}.dsh-feishu-heading p,.dsh-feishu-card-heading p,.dsh-feishu-hint{margin:5px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6}.dsh-feishu-status{display:flex;align-items:center;gap:9px;padding:8px 11px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);font-size:12px}.dsh-feishu-dot{width:8px;height:8px;border-radius:50%;background:#a8adb8}.dsh-feishu-status[data-ready=true] .dsh-feishu-dot{background:#28a879;box-shadow:0 0 0 4px color-mix(in srgb,#28a879 15%,transparent)}.dsh-feishu-status small{display:block;color:var(--dsw-alias-label-tertiary);margin-top:2px}.dsh-feishu-tabs{display:flex;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l2)}.dsh-feishu-tabs button{border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);padding:10px 14px;cursor:pointer}.dsh-feishu-tabs button[aria-selected=true]{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-state-business-primary)}.dsh-feishu-card{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;padding:17px 18px;background:var(--dsw-alias-bg-layer-1);display:grid;gap:15px}.dsh-feishu-card-heading{display:flex;justify-content:space-between;align-items:flex-start;gap:14px}.dsh-feishu-mode{display:grid;grid-template-columns:1fr 1fr;gap:10px}.dsh-feishu-mode button,.dsh-feishu-app{padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:inherit;text-align:left;cursor:pointer}.dsh-feishu-mode button[data-active=true]{border-color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 9%,var(--dsw-alias-bg-layer-2))}.dsh-feishu-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px}.dsh-feishu-form label{display:grid;gap:6px;color:var(--dsw-alias-label-secondary);font-size:11px}.dsh-feishu-form .dsh-feishu-wide{grid-column:1/-1}.dsh-feishu-form input,.dsh-feishu-form select,.dsh-feishu-form textarea{width:100%;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:9px 10px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;outline:none}.dsh-feishu-form input:focus,.dsh-feishu-form select:focus,.dsh-feishu-form textarea:focus{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 var(--dsw-focus-ring-width) var(--dsw-focus-ring-color)}.dsh-feishu-form textarea{min-height:82px;resize:vertical}.dsh-feishu-check{display:flex!important;grid-auto-flow:column;grid-template-columns:auto 1fr!important;justify-content:start;align-items:center;gap:9px!important}.dsh-feishu-check input{width:auto}.dsh-feishu-actions{display:flex;align-items:center;gap:10px;justify-content:flex-end}.dsh-feishu-button{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:8px 13px;background:var(--dsw-alias-bg-layer-2);color:inherit;cursor:pointer}.dsh-feishu-button[data-primary=true]{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-inverted);font-weight:600}.dsh-feishu-button:disabled{opacity:.55;cursor:default}.dsh-feishu-notice,.dsh-feishu-error{padding:10px 12px;border-radius:9px;font-size:12px}.dsh-feishu-notice{background:color-mix(in srgb,#3488db 12%,transparent);border:1px solid color-mix(in srgb,#3488db 30%,transparent)}.dsh-feishu-error{background:color-mix(in srgb,#dc4c57 12%,transparent);border:1px solid color-mix(in srgb,#dc4c57 30%,transparent)}.dsh-feishu-task{display:grid;gap:14px;place-items:center;text-align:center;padding:10px}.dsh-feishu-task img{width:min(320px,80vw);border-radius:14px;background:#fff;padding:9px}.dsh-feishu-task strong{font-size:14px}.dsh-feishu-task p{margin:4px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px}.dsh-feishu-spinner{width:28px;height:28px;border-radius:50%;border:3px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-state-business-primary);animation:dsh-feishu-spin .8s linear infinite}@keyframes dsh-feishu-spin{to{transform:rotate(360deg)}}.dsh-feishu-apps{width:100%;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}.dsh-feishu-app{display:flex;align-items:center;justify-content:space-between;gap:10px}.dsh-feishu-app span{min-width:0}.dsh-feishu-app b,.dsh-feishu-app small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dsh-feishu-app small{color:var(--dsw-alias-label-tertiary);margin-top:3px}.dsh-feishu-app:hover{border-color:var(--dsw-alias-state-business-primary)}
.dsh-feishu-field{display:grid;gap:6px;color:var(--dsw-alias-label-secondary);font-size:11px}
@media(max-width:680px){.dsh-feishu-settings{padding:14px}.dsh-feishu-heading{display:grid}.dsh-feishu-status{justify-self:start}.dsh-feishu-form,.dsh-feishu-mode,.dsh-feishu-apps{grid-template-columns:1fr}.dsh-feishu-form .dsh-feishu-wide{grid-column:auto}}
`;
		//#endregion
		//#region src-client/FeishuSettings.tsx
		function phaseText(phase, t) {
			switch (phase) {
				case "starting": return t("phaseStarting");
				case "awaiting_scan": return t("phaseAwaitingScan");
				case "scan_confirm": return t("phaseScanConfirm");
				case "creating": return t("phaseCreating");
				case "choosing": return t("phaseChoosing");
				case "configuring": return t("phaseConfiguring");
				case "succeeded": return t("phaseSucceeded");
				case "failed": return t("phaseFailed");
				case "cancelled": return t("phaseCancelled");
			}
		}
		function failureText(failure, t) {
			switch (failure) {
				case "busy": return t("errorBusy");
				case "invalid_request": return t("errorInvalid");
				case "credentials_rejected": return t("errorCredentials");
				case "network": return t("errorNetwork");
				case "login_timeout": return t("errorLoginTimeout");
				case "login_expired": return t("errorLoginExpired");
				case "login_failed": return t("errorLogin");
				case "app_creation_failed": return t("errorCreate");
				case "app_configuration_failed": return t("errorConfigure");
				case "profile_write_failed": return t("errorProfile");
				case "cancelled": return t("errorCancelled");
				default: return t("errorInternal");
			}
		}
		function errorText(error, t) {
			return error instanceof FeishuSetupApiError ? failureText(error.code, t) : t("errorInternal");
		}
		const emptyConfig = {
			configured: false,
			hasSecret: false,
			proxyUrl: "",
			locale: "zh-CN",
			groupMentionMode: "always",
			requireWorkingDir: true,
			sessionVisibility: "workspace",
			repoRoots: []
		};
		/** Complete Feishu onboarding and behavior settings page. */
		function FeishuSettings({ api, t }) {
			const [tab, setTab] = (0, react.useState)("automatic");
			const [mode, setMode] = (0, react.useState)("new");
			const [config, setConfig] = (0, react.useState)(emptyConfig);
			const [task, setTask] = (0, react.useState)();
			const [loading, setLoading] = (0, react.useState)(true);
			const [busy, setBusy] = (0, react.useState)(false);
			const [error, setError] = (0, react.useState)();
			const [notice, setNotice] = (0, react.useState)();
			const [appId, setAppId] = (0, react.useState)("");
			const [appSecret, setAppSecret] = (0, react.useState)("");
			const [proxyUrl, setProxyUrl] = (0, react.useState)(emptyConfig.proxyUrl);
			const [locale, setLocale] = (0, react.useState)("zh-CN");
			const [mentionMode, setMentionMode] = (0, react.useState)("always");
			const [visibility, setVisibility] = (0, react.useState)("workspace");
			const [requireWorkspace, setRequireWorkspace] = (0, react.useState)(true);
			const [repoRoots, setRepoRoots] = (0, react.useState)("");
			const [appName, setAppName] = (0, react.useState)("");
			const [description, setDescription] = (0, react.useState)("");
			const applyConfig = (next) => {
				setConfig(next);
				setAppId(next.appId ?? "");
				setProxyUrl(next.proxyUrl);
				setLocale(next.locale);
				setMentionMode(next.groupMentionMode);
				setVisibility(next.sessionVisibility);
				setRequireWorkspace(next.requireWorkingDir);
				setRepoRoots(next.repoRoots.join("\n"));
			};
			const load = async () => {
				try {
					const next = await api.status();
					applyConfig(next.config);
					setTask(next.task);
					setError(void 0);
				} catch (cause) {
					setError(errorText(cause, t));
				} finally {
					setLoading(false);
				}
			};
			(0, react.useEffect)(() => {
				load();
			}, [api]);
			(0, react.useEffect)(() => {
				const style = document.createElement("style");
				style.dataset.feishuHideComposer = "";
				style.textContent = "[data-composer-seat]{display:none!important}";
				document.head.appendChild(style);
				return () => style.remove();
			}, []);
			(0, react.useEffect)(() => {
				if (task === void 0 || [
					"succeeded",
					"failed",
					"cancelled"
				].includes(task.phase)) return;
				const timer = window.setInterval(() => {
					api.status().then((next) => {
						setTask(next.task);
						applyConfig(next.config);
					}).catch(() => void 0);
				}, 800);
				return () => window.clearInterval(timer);
			}, [
				api,
				task?.id,
				task?.phase
			]);
			const settings = () => ({
				proxyUrl: proxyUrl.trim(),
				locale,
				groupMentionMode: mentionMode,
				sessionVisibility: visibility,
				requireWorkingDir: requireWorkspace,
				repoRoots: repoRoots.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)
			});
			const save = async () => {
				setBusy(true);
				setError(void 0);
				setNotice(void 0);
				try {
					applyConfig(await api.save({
						...settings(),
						appId: appId.trim(),
						...appSecret.trim() === "" ? {} : { appSecret: appSecret.trim() }
					}));
					setAppSecret("");
					setNotice(t("saved"));
				} catch (cause) {
					setError(errorText(cause, t));
				} finally {
					setBusy(false);
				}
			};
			const start = async () => {
				setBusy(true);
				setError(void 0);
				setNotice(void 0);
				try {
					setTask(await api.start({
						...settings(),
						mode,
						...appName.trim() === "" ? {} : { appName: appName.trim() },
						...description.trim() === "" ? {} : { description: description.trim() }
					}));
				} catch (cause) {
					setError(errorText(cause, t));
				} finally {
					setBusy(false);
				}
			};
			const choose = async (chosenAppId) => {
				if (task === void 0) return;
				setBusy(true);
				setError(void 0);
				try {
					setTask(await api.configure(task.id, chosenAppId));
				} catch (cause) {
					setError(errorText(cause, t));
				} finally {
					setBusy(false);
				}
			};
			const cancel = async () => {
				if (task === void 0) return;
				setBusy(true);
				try {
					setTask(await api.cancel(task.id));
				} catch (cause) {
					setError(errorText(cause, t));
				} finally {
					setBusy(false);
				}
			};
			const taskActive = task !== void 0 && ![
				"succeeded",
				"failed",
				"cancelled"
			].includes(task.phase);
			const taskPanel = task === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dsh-feishu-task",
				"data-feishu-setup-task": true,
				"data-phase": task.phase,
				children: [task.qrDataUrl !== void 0 && (task.phase === "awaiting_scan" || task.phase === "scan_confirm") ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("img", {
					src: task.qrDataUrl,
					alt: t("qrTitle")
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: t("qrTitle") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: t("qrHint") })] })] }) : task.phase === "choosing" ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: t("chooseApp") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "dsh-feishu-apps",
					children: task.apps?.length ? task.apps.map((app) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
						className: "dsh-feishu-app",
						onClick: () => {
							choose(app.appId);
						},
						disabled: busy,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("b", { children: app.name }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("small", { children: app.appId })] }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [t("configureApp"), " →"] })]
					}, app.appId)) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: t("noApps") })
				})] }) : [
					"failed",
					"cancelled",
					"succeeded"
				].includes(task.phase) ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: phaseText(task.phase, t) }), task.failure !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: failureText(task.failure, t) })] }) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", { className: "dsh-feishu-spinner" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: phaseText(task.phase, t) })] }), taskActive && task.phase !== "choosing" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					className: "dsh-feishu-button",
					onClick: () => {
						cancel();
					},
					disabled: busy,
					children: t("cancel")
				})]
			});
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dsh-feishu-settings",
				"data-feishu-settings": true,
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("style", {
					"data-feishu-settings-styles": true,
					children: feishuSettingsStyles
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("main", {
					className: "dsh-feishu-page",
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", {
							className: "dsh-feishu-heading",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h2", { children: t("title") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: t("subtitle") })] }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "dsh-feishu-status",
								"data-ready": config.configured,
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { className: "dsh-feishu-dot" }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("b", { children: config.configured ? t("configured") : t("unconfigured") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("small", { children: config.appId ?? (config.hasSecret ? t("secretSaved") : t("noSecret")) })] })]
							})]
						}),
						error !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "dsh-feishu-error",
							role: "alert",
							children: error
						}),
						notice !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "dsh-feishu-notice",
							role: "status",
							children: notice
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("nav", {
							className: "dsh-feishu-tabs",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								"aria-selected": tab === "automatic",
								onClick: () => setTab("automatic"),
								children: t("automatic")
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								"aria-selected": tab === "manual",
								onClick: () => setTab("manual"),
								children: t("manual")
							})]
						}),
						tab === "automatic" ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
							className: "dsh-feishu-card",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
								className: "dsh-feishu-card-heading",
								children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h3", { children: t("automatic") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: t("automaticIntro") })] })
							}), taskActive || task !== void 0 && [
								"succeeded",
								"failed",
								"cancelled"
							].includes(task.phase) ? taskPanel : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "dsh-feishu-mode",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										"data-active": mode === "new",
										onClick: () => setMode("new"),
										children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("b", { children: t("newApp") })
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										"data-active": mode === "select",
										onClick: () => setMode("select"),
										children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("b", { children: t("existingApp") })
									})]
								}),
								mode === "new" && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "dsh-feishu-form",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", { children: [t("appName"), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
										value: appName,
										placeholder: t("appNamePlaceholder"),
										onChange: (event) => setAppName(event.target.value)
									})] }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", { children: [t("appDescription"), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
										value: description,
										placeholder: t("appDescriptionPlaceholder"),
										onChange: (event) => setDescription(event.target.value)
									})] })]
								}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									    className: "dsh-feishu-form",
									    children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									        className: "dsh-feishu-field dsh-feishu-wide",
									        children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("label", { htmlFor: "dsh-feishu-automatic-proxy-url", children: t("proxyUrl") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									            id: "dsh-feishu-automatic-proxy-url",
									            value: proxyUrl,
									            placeholder: "http://127.0.0.1:7890",
									            onChange: (event) => setProxyUrl(event.target.value)
									        }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { className: "dsh-feishu-hint", children: t("proxyHint") })]
									    })]
									}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									className: "dsh-feishu-actions",
									children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										className: "dsh-feishu-button",
										"data-primary": true,
										onClick: () => {
											start();
										},
										disabled: busy || loading,
										children: mode === "new" ? t("startNew") : t("startExisting")
									})
								})
							] })]
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
							className: "dsh-feishu-card",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "dsh-feishu-card-heading",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h3", { children: t("manual") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: t("manualIntro") })] }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										className: "dsh-feishu-button",
										onClick: () => {
											load();
										},
										children: t("refresh")
									})]
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "dsh-feishu-form",
									children: [
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
											className: "dsh-feishu-field",
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("label", {
												htmlFor: "dsh-feishu-app-id",
												children: t("appId")
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
												id: "dsh-feishu-app-id",
												value: appId,
												onChange: (event) => setAppId(event.target.value),
												placeholder: t("appIdPlaceholder")
											})]
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
											className: "dsh-feishu-field",
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("label", {
												htmlFor: "dsh-feishu-app-secret",
												children: t("appSecret")
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
												id: "dsh-feishu-app-secret",
												type: "password",
												value: appSecret,
												onChange: (event) => setAppSecret(event.target.value),
												placeholder: config.hasSecret ? t("secretKeep") : "",
												autoComplete: "new-password"
											})]
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
											className: "dsh-feishu-field dsh-feishu-wide",
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("label", {
												htmlFor: "dsh-feishu-proxy-url",
												children: t("proxyUrl")
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
												id: "dsh-feishu-proxy-url",
												value: proxyUrl,
												onChange: (event) => setProxyUrl(event.target.value)
											})]
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
											className: "dsh-feishu-field",
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("label", {
												htmlFor: "dsh-feishu-locale",
												children: t("locale")
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
												id: "dsh-feishu-locale",
												value: locale,
												onChange: (event) => setLocale(event.target.value === "en-US" ? "en-US" : "zh-CN"),
												children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
													value: "zh-CN",
													children: t("localeZh")
												}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
													value: "en-US",
													children: t("localeEn")
												})]
											})]
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
											className: "dsh-feishu-field",
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("label", {
												htmlFor: "dsh-feishu-mention-mode",
												children: t("mentionMode")
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
												id: "dsh-feishu-mention-mode",
												value: mentionMode,
												onChange: (event) => setMentionMode(event.target.value),
												children: [
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
														value: "always",
														children: t("mentionAlways")
													}),
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
														value: "never",
														children: t("mentionNever")
													}),
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
														value: "ambient",
														children: t("mentionAmbient")
													}),
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
														value: "topic",
														children: t("mentionTopic")
													})
												]
											})]
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
											className: "dsh-feishu-field",
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("label", {
												htmlFor: "dsh-feishu-session-visibility",
												children: t("visibility")
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
												id: "dsh-feishu-session-visibility",
												value: visibility,
												onChange: (event) => setVisibility(event.target.value),
												children: [
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
														value: "chat",
														children: t("visibilityChat")
													}),
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
														value: "workspace",
														children: t("visibilityWorkspace")
													}),
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
														value: "all",
														children: t("visibilityAll")
													})
												]
											})]
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
											className: "dsh-feishu-check",
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
												type: "checkbox",
												checked: requireWorkspace,
												onChange: (event) => setRequireWorkspace(event.target.checked)
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("requireWorkspace") })]
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
											className: "dsh-feishu-field dsh-feishu-wide",
											children: [
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)("label", {
													htmlFor: "dsh-feishu-repo-roots",
													children: t("repoRoots")
												}),
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)("textarea", {
													id: "dsh-feishu-repo-roots",
													value: repoRoots,
													onChange: (event) => setRepoRoots(event.target.value)
												}),
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
													className: "dsh-feishu-hint",
													children: t("repoRootsHint")
												})
											]
										})
									]
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									className: "dsh-feishu-actions",
									children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										className: "dsh-feishu-button",
										"data-primary": true,
										onClick: () => {
											save();
										},
										disabled: busy || loading || appId.trim() === "",
										children: busy ? t("saving") : t("save")
									})
								})
							]
						})
					]
				})]
			});
		}
		//#endregion
		//#region src-client/locales.ts
		/** Chinese copy for Feishu setup and command discovery. */
		const zh = {
			"command.status.label": "飞书状态",
			"command.status.description": "查看飞书授权和连接状态。",
			nav: "飞书",
			title: "飞书客户端",
			subtitle: "把 DSH 连接到飞书，在聊天卡片里切换工作区、恢复会话并确认工具操作。",
			configured: "已连接",
			unconfigured: "未连接",
			appId: "应用 ID",
			appIdPlaceholder: "cli_...",
			secretSaved: "密钥已安全保存",
			noSecret: "尚未保存密钥",
			automatic: "一键配置",
			manual: "手动配置",
			automaticIntro: "扫描一次飞书二维码，DSH 会创建或完善应用、权限、事件和卡片回调。",
			newApp: "创建新应用",
			existingApp: "配置已有应用",
			appName: "机器人名称",
			appDescription: "机器人说明",
			appNamePlaceholder: "DSH 助手",
			appDescriptionPlaceholder: "在飞书中使用 DSH",
			startNew: "扫码创建并启用",
			startExisting: "扫码读取应用列表",
			qrTitle: "请使用飞书扫码",
			qrHint: "在手机上确认登录后，本页会自动继续。",
			cancel: "取消",
			chooseApp: "选择要接入的应用",
			configureApp: "配置并接入",
			noApps: "当前账号下没有可管理的自建应用。",
			manualIntro: "已有飞书自建应用时，填写 App ID 和 App Secret。保存前会先验证，不会覆盖其他插件配置。",
			appSecret: "App Secret",
			secretKeep: "留空则保留已保存的密钥",
			proxyUrl: "网络代理（留空直连）",
			proxyHint: "可选。留空直接连接飞书；需要代理时填 http://host:port 或 https://host:port。",
			locale: "界面语言",
			localeZh: "简体中文",
			localeEn: "English",
			mentionMode: "群聊响应方式",
			mentionAlways: "仅被 @ 时回复",
			mentionNever: "每条消息都回复",
			mentionAmbient: "智能跟随群聊",
			mentionTopic: "话题模式",
			visibility: "可见会话范围",
			visibilityChat: "仅当前飞书聊天",
			visibilityWorkspace: "当前工作区",
			visibilityAll: "全部会话（仅限私人机器人）",
			requireWorkspace: "开始任务前必须先选择工作区",
			repoRoots: "工作区扫描目录",
			repoRootsHint: "每行一个本地目录；飞书中的“选择工作区”会从这些目录读取。",
			save: "验证并保存",
			saving: "正在验证…",
			saved: "配置已保存，飞书客户端会自动重新连接。",
			refresh: "刷新状态",
			phaseStarting: "正在检查登录状态…",
			phaseAwaitingScan: "等待扫码",
			phaseScanConfirm: "已扫码，请在手机上确认",
			phaseCreating: "正在创建并启用应用…",
			phaseChoosing: "请选择应用",
			phaseConfiguring: "正在完善权限和事件订阅…",
			phaseSucceeded: "配置完成",
			phaseFailed: "配置未完成",
			phaseCancelled: "已取消",
			errorBusy: "已有一个配置任务正在进行。",
			errorInvalid: "请检查必填项和格式。",
			errorCredentials: "App ID 或 App Secret 验证失败。",
			errorNetwork: "无法连接飞书开放平台，请检查代理和网络。",
			errorLoginTimeout: "扫码等待超时，请重新开始。",
			errorLoginExpired: "二维码已过期，请重新开始。",
			errorLogin: "飞书登录没有完成，请重试。",
			errorCreate: "创建应用失败，请检查账号是否有创建权限。",
			errorConfigure: "应用权限或事件配置未能完成。",
			errorProfile: "配置文件写入失败，原文件已保留。",
			errorCancelled: "配置已取消。",
			errorInternal: "配置过程中出现异常，请重试。"
		};
		/** English copy for Feishu setup and command discovery. */
		const en = {
			"command.status.label": "Feishu status",
			"command.status.description": "Check Feishu authorization and connection status.",
			nav: "Feishu",
			title: "Feishu client",
			subtitle: "Connect DSH to Feishu for workspace switching, Session resume, and tool confirmations in chat cards.",
			configured: "Connected",
			unconfigured: "Not connected",
			appId: "App ID",
			appIdPlaceholder: "cli_...",
			secretSaved: "Secret stored securely",
			noSecret: "No secret saved",
			automatic: "Guided setup",
			manual: "Manual setup",
			automaticIntro: "Scan one Feishu QR code. DSH creates or completes the app, permissions, events, and card callbacks.",
			newApp: "Create app",
			existingApp: "Configure existing app",
			appName: "Bot name",
			appDescription: "Bot description",
			appNamePlaceholder: "DSH Assistant",
			appDescriptionPlaceholder: "Use DSH from Feishu",
			startNew: "Scan and create",
			startExisting: "Scan and list apps",
			qrTitle: "Scan with Feishu",
			qrHint: "Confirm the login on your phone. This page continues automatically.",
			cancel: "Cancel",
			chooseApp: "Choose an app",
			configureApp: "Configure and connect",
			noApps: "No manageable custom app was found for this account.",
			manualIntro: "Enter an existing custom app ID and secret. DSH validates them before saving and preserves all unrelated plugin configuration.",
			appSecret: "App Secret",
			secretKeep: "Leave blank to keep the saved secret",
			proxyUrl: "Network proxy (blank = direct)",
			proxyHint: "Optional. Leave blank to connect directly; enter http://host:port if a proxy is required.",
			locale: "Language",
			localeZh: "简体中文",
			localeEn: "English",
			mentionMode: "Group response mode",
			mentionAlways: "Reply only when mentioned",
			mentionNever: "Reply to every message",
			mentionAmbient: "Follow the conversation",
			mentionTopic: "Topic mode",
			visibility: "Visible Session scope",
			visibilityChat: "Current Feishu chat only",
			visibilityWorkspace: "Current workspace",
			visibilityAll: "All Sessions (private bots only)",
			requireWorkspace: "Require a workspace before starting work",
			repoRoots: "Workspace scan roots",
			repoRootsHint: "One local directory per line. The Feishu workspace picker reads these directories.",
			save: "Validate and save",
			saving: "Validating…",
			saved: "Configuration saved. The Feishu client will reconnect automatically.",
			refresh: "Refresh",
			phaseStarting: "Checking the login Session…",
			phaseAwaitingScan: "Waiting for scan",
			phaseScanConfirm: "Scanned; confirm on your phone",
			phaseCreating: "Creating and enabling the app…",
			phaseChoosing: "Choose an app",
			phaseConfiguring: "Applying permissions and event subscriptions…",
			phaseSucceeded: "Setup complete",
			phaseFailed: "Setup incomplete",
			phaseCancelled: "Cancelled",
			errorBusy: "Another setup task is already running.",
			errorInvalid: "Check the required values and their format.",
			errorCredentials: "The App ID or App Secret was rejected.",
			errorNetwork: "The Feishu Open Platform is unreachable. Check the proxy and network.",
			errorLoginTimeout: "The QR login timed out. Start again.",
			errorLoginExpired: "The QR code expired. Start again.",
			errorLogin: "The Feishu login did not complete. Try again.",
			errorCreate: "The app could not be created. Check account permissions.",
			errorConfigure: "App permissions or event subscriptions could not be completed.",
			errorProfile: "The profile update failed; the original file was preserved.",
			errorCancelled: "Setup was cancelled.",
			errorInternal: "Setup failed unexpectedly. Try again."
		};
		//#endregion
		//#region src-client/index.tsx
		const name = "@deepseek-ai/dsh-feishu-surface";
		const inject = [
			"slots",
			"locale",
			"commandUi"
		];
		/** Register Feishu settings and localized Host command discovery. */
		function apply(ctx) {
			ctx.effect(() => ctx.locale.register("settings.feishu", {
				zh,
				en
			}), "feishu settings: dictionaries");
			const t = ctx.locale.bind("settings.feishu");
			// 0.3 removed commandUi.present; keep the 0.2 localization when available.
			if (typeof ctx.commandUi?.present === "function") {
				ctx.commandUi.present({
					name: "feishu-status",
					label: () => t("command.status.label"),
					description: () => t("command.status.description")
				});
			}
			const api = createFeishuSetupApi();
			ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "feishu",
				order: 47,
				label: () => t("nav"),
				locale: "settings.feishu",
				inject: () => ({ api })
			}, FeishuSettings));
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		exports.name = name;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map