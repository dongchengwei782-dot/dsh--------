// 智慧康养（QGHY）独立界面插件的浏览器半侧，与 elder-care 完全隔离。
// 入口位置：
//   1. 左侧栏底部「智慧康养工作台」按钮（普通 dsh 与 elder-care 模式下均可一键直达）；
//   2. 新会话首屏输入框上方「智慧康养工作台」快捷入口。
// 进入后通过已认证的 qghyCare RPC 读写独立 SQLite（.dsh-home/qghy-care.sqlite），
// 展示概览与周报、老人档案、症状与热力图、情绪与情感需求、个人话题库、定时提醒及陪伴对话。
window.__ModuleLoader__.load({
	id: "dsh-qghy-care",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const ReactDOM = require("react-dom");
		const h = React.createElement;
		const { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } = React;

		const PRESET = "qghy-companion";
		const DEFAULT_PRESET = "standard";
		const STORAGE_ACTIVE = "qghy-ui.active";
		const STORAGE_LAST_NORMAL = "qghy-ui.last-normal-session";

		const QGHY_METHODS = [
			"listElders", "createElder", "updateElder", "deleteElder", "selectElder", "getSessionState",
			"getOverview", "getWeeklyReport",
			"getProfile", "previewHealthTimeline", "saveProfile",
			"getHealthLogs", "getHealthStats",
			"getEmotionNeeds", "getDailyMood", "getEmotionSentences",
			"getTopics", "syncTopics", "upsertTopic", "deleteTopic", "getProactiveContext",
			"listReminders", "addReminder", "deleteReminder", "pollReminders", "acknowledgeReminders",
			"getConversations", "getConversationSummary", "saveConversationSummary"
		];
		exports.QGHY_METHODS = QGHY_METHODS;

		const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
		const CATEGORY_LABELS = { nostalgia: "怀旧", news: "新闻", daily: "日常", relax: "轻松", practical: "实用" };
		const MOOD_Y = { "开心或放松": 28, "平静": 84, "其他": 112, "低落或不安": 140 };
		const MOOD_COLOR = { "开心或放松": "#2B8A6E", "平静": "#4A789C", "低落或不安": "#C95A42", "其他": "#8A94A0" };
		const QUICK_PROMPTS = [
			{ label: "查今天天气", text: "帮我查一下北京今天和明天的天气，出门要注意什么？" },
			{ label: "设吃药提醒", text: "每天早上8点半提醒我吃降压药" },
			{ label: "聊聊天解闷", text: "今天一个人在家有点无聊，陪我聊点有意思的话题吧" },
			{ label: "看近7天周报", text: "帮我总结一下我最近7天的心情、健康和聊天情况" }
		];

		const readSavedActive = () => {
			try {
				const v = window.localStorage?.getItem?.(STORAGE_ACTIVE);
				return v === "1" ? true : v === "0" ? false : null;
			} catch { return null; }
		};
		const writeSavedActive = (on) => {
			try { window.localStorage?.setItem?.(STORAGE_ACTIVE, on ? "1" : "0"); } catch {}
		};
		const readLastNormal = () => {
			try { return window.localStorage?.getItem?.(STORAGE_LAST_NORMAL) || null; } catch { return null; }
		};
		const writeLastNormal = (id) => {
			try { if (id) window.localStorage?.setItem?.(STORAGE_LAST_NORMAL, id); } catch {}
		};

		let snapshot = {
			active: readSavedActive() === true && !document?.body?.dataset?.care,
			page: "overview",
			elders: [],
			activeElderId: null,
			sessionMap: {},
			archivedIds: [],
			sessionId: null,
			error: "",
			creating: false,
			switching: false,
			dueBanner: [],
			refreshTick: 0
		};
		const subscribers = new Set();
		let pollVersion = 0;
		const setQghy = (patch) => {
			if (patch.active === false || ("activeElderId" in patch && patch.activeElderId !== snapshot.activeElderId)) {
				pollVersion++;
				patch = { ...patch, dueBanner: [] };
			}
			snapshot = { ...snapshot, ...patch };
			for (const fn of subscribers) fn();
		};
		const subscribeQghy = (fn) => {
			subscribers.add(fn);
			return () => subscribers.delete(fn);
		};
		const useQghy = () => useSyncExternalStore(subscribeQghy, () => snapshot);

		let qghyApi = null;
		async function rpc(method, request = {}) {
			if (!qghyApi) throw new Error("智慧康养服务正在连接，请稍候刷新。");
			const res = await qghyApi[method](request);
			if (!res.ok) throw new Error(res.error?.message || "请求失败");
			return res.value;
		}

		const beijingToday = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());

		async function pollDue(elderId) {
			const version = ++pollVersion;
			const res = await rpc("pollReminders", { elder_id: elderId, consume: false });
			if (version !== pollVersion || !snapshot.active || snapshot.activeElderId !== elderId) return [];
			const dueBanner = res.triggered.filter((r) => r.elderId === elderId);
			setQghy({ dueBanner });
			return dueBanner;
		}

		function DueBanner({ qghy }) {
			const elderId = qghy.activeElderId;
			const pending = qghy.dueBanner.filter((r) => r.elderId === elderId);
			if (!pending.length) return null;
			const acknowledge = async () => {
				const ids = pending.map((r) => r.id);
				try {
					await rpc("acknowledgeReminders", { elder_id: elderId, ids });
					if (snapshot.activeElderId !== elderId) return;
					pollVersion++;
					setQghy({ dueBanner: snapshot.dueBanner.filter((r) => !ids.includes(r.id)) });
				} catch (err) {
					if (snapshot.activeElderId === elderId) setQghy({ error: err.message });
				}
			};
			return h("div", { className: "qghy-due-banner", role: "alert" },
				h("span", null, "⏰ 待确认提醒：" + pending.map((r) => `${r.scheduledDate} ${r.time} ${r.content}`).join("；")),
				h("button", { type: "button", className: "qghy-btn qghy-btn-sm", onClick: acknowledge }, "知道了"));
		}

		async function refreshRoster(preferredSessionId) {
			if (!qghyApi) return null;
			try {
				const data = await rpc("listElders", {});
				const elders = data.elders || [];
				let activeElderId = (preferredSessionId && data.sessionMap?.[preferredSessionId]) || snapshot.activeElderId;
				if (!activeElderId || !elders.some((e) => e.id === activeElderId)) {
					activeElderId = data.sessionMap?.[snapshot.sessionId] || data.defaultElderId || elders[0]?.id || null;
				}
				setQghy({
					elders,
					activeElderId,
					sessionMap: data.sessionMap || {},
					error: "",
					refreshTick: snapshot.refreshTick + 1
				});
				return { elders, activeElderId, sessionMap: data.sessionMap || {} };
			} catch (err) {
				setQghy({ error: err.message });
				return null;
			}
		}

		function sessionsForQghyElder(listState, sessionMap, archivedIds, elderId, activeSessionId) {
			if (!listState?.ids || !elderId) return [];
			const archived = archivedIds instanceof Set ? archivedIds : new Set(archivedIds || []);
			const rows = [];
			let hasActiveBlank = false;
			const ordered = [...listState.ids].sort((a, b) => (listState.byId?.[b]?.updatedAt ?? 0) - (listState.byId?.[a]?.updatedAt ?? 0));
			for (const id of ordered) {
				const row = listState.byId?.[id];
				if (!row || row.parentId || row.origin === "subagent") continue;
				if (archived.has(id)) continue;
				if (row.projectionValues?.agentPreset !== PRESET) continue;
				if (sessionMap?.[id] !== elderId) continue;
				if (row.blank) {
					if (id === activeSessionId && !hasActiveBlank) {
						hasActiveBlank = true;
						rows.push(row);
					}
					continue;
				}
				rows.push(row);
			}
			rows.sort((a, b) => Number(b.id === activeSessionId && b.blank) - Number(a.id === activeSessionId && a.blank) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
			return rows;
		}
		exports.sessionsForQghyElder = sessionsForQghyElder;

		let qghyRuntime = {
			enter: async () => {},
			leave: () => {},
			switchElder: async () => {},
			newChat: async () => {},
			openSession: () => {},
			archiveSession: async () => {},
			chatWithDraft: async () => {}
		};

		function presetOf(useSessions, sessionId) {
			return useSessions((s) => s.byId?.[sessionId]?.projectionValues?.agentPreset);
		}
		function solidBackground(element) {
			for (let el = element; el !== null; el = el.parentElement) {
				const color = getComputedStyle(el).backgroundColor;
				if (color !== "" && color !== "transparent" && !/rgba\(.*,\s*0\)$/.test(color)) return color;
			}
			return "Canvas";
		}

		// ── 图标 ─────────────────────────────────────────────────────────────────
		function QghyMark({ size = 20 }) {
			return h("svg", { className: "qghy-mark", width: size, height: size, viewBox: "0 0 24 24", "aria-hidden": true },
				h("rect", { x: 2, y: 2, width: 20, height: 20, rx: 6, fill: "var(--qghy-accent)" }),
				h("path", { d: "M12 7c-2.6 0-4.6 1.9-4.6 4.4 0 3.1 4.6 6.2 4.6 6.2s4.6-3.1 4.6-6.2C16.6 8.9 14.6 7 12 7z", fill: "var(--qghy-on-accent)" }),
				h("circle", { cx: 12, cy: 11.2, r: 1.5, fill: "var(--qghy-accent)" }));
		}
		function Badge({ children, tone = "tint" }) {
			return h("span", { className: `qghy-chip qghy-chip-${tone}` }, children);
		}

		// ── 空库/新建老人表单 ────────────────────────────────────────────────────
		function CreateElderCard({ onCreated, onCancel, isFirst }) {
			const [busy, setBusy] = useState(false);
			const [err, setErr] = useState("");
			const [draft, setDraft] = useState({
				name: "",
				age: "",
				gender: "未设置",
				liveAlone: false,
				hasChildren: true,
				workExperience: "",
				fixedInterests: "",
				fixedHabits: "",
				dynamicHealth: ""
			});
			const submit = async (e) => {
				e.preventDefault();
				setBusy(true);
				setErr("");
				try {
					const payload = {
						name: draft.name.trim(),
						age: draft.age === "" ? null : Number(draft.age),
						gender: draft.gender,
						liveAlone: Boolean(draft.liveAlone),
						hasChildren: Boolean(draft.hasChildren),
						workExperience: draft.workExperience.trim(),
						fixedInterests: draft.fixedInterests.trim(),
						fixedHabits: draft.fixedHabits.trim(),
						dynamicHealth: draft.dynamicHealth.trim()
					};
					const res = await rpc("createElder", { elder: payload });
					if (res.elder?.id) {
						await qghyRuntime.switchElder(res.elder.id, { refreshList: true });
					} else {
						await refreshRoster();
					}
					onCreated?.(res.elder);
				} catch (error) {
					setErr(error.message);
				} finally {
					setBusy(false);
				}
			};
			return h("section", { className: "qghy-card qghy-create-card" },
				h("div", { className: "qghy-card-head" },
					h("div", null,
						h("h2", null, isFirst ? "欢迎使用智慧康养工作台" : "新建老人档案"),
						h("p", { className: "qghy-muted" }, isFirst
							? "当前为独立空库（未迁入旧数据）。先创建一位老人档案，即可体验周报、症状热力图、情绪趋势、个人话题库、定时提醒与陪伴对话。"
							: "每位老人的画像、症状时间线、情绪趋势、话题库、提醒与会话记录完全独立。")),
					!isFirst && onCancel ? h("button", { type: "button", className: "qghy-btn", onClick: onCancel }, "取消") : null),
				err ? h("div", { role: "alert", className: "qghy-alert qghy-alert-err" }, err) : null,
				h("form", { className: "qghy-form", onSubmit: submit },
					h("div", { className: "qghy-grid-3" },
						h("label", null, "姓名或称呼 *", h("input", { required: true, maxLength: 60, placeholder: "例如：张爷爷", value: draft.name, onChange: (e) => setDraft({ ...draft, name: e.target.value }) })),
						h("label", null, "年龄", h("input", { type: "number", min: 0, max: 130, placeholder: "例如：76", value: draft.age, onChange: (e) => setDraft({ ...draft, age: e.target.value }) })),
						h("label", null, "性别", h("select", { value: draft.gender, onChange: (e) => setDraft({ ...draft, gender: e.target.value }) },
							["未设置", "男", "女", "其他"].map((g) => h("option", { key: g, value: g }, g))))),
					h("div", { className: "qghy-checks" },
						h("label", { className: "qghy-check" }, h("input", { type: "checkbox", checked: draft.liveAlone, onChange: (e) => setDraft({ ...draft, liveAlone: e.target.checked }) }), "独居"),
						h("label", { className: "qghy-check" }, h("input", { type: "checkbox", checked: draft.hasChildren, onChange: (e) => setDraft({ ...draft, hasChildren: e.target.checked }) }), "有子女")),
					h("div", { className: "qghy-grid-2" },
						h("label", null, "工作经历（选填）", h("input", { maxLength: 200, placeholder: "例如：退休教师、工程师", value: draft.workExperience, onChange: (e) => setDraft({ ...draft, workExperience: e.target.value }) })),
						h("label", null, "兴趣爱好（逗号分隔）", h("input", { maxLength: 300, placeholder: "例如：京剧、养花、下象棋", value: draft.fixedInterests, onChange: (e) => setDraft({ ...draft, fixedInterests: e.target.value }) })),
						h("label", null, "生活习惯（逗号分隔）", h("input", { maxLength: 300, placeholder: "例如：早起散步、午休半小时", value: draft.fixedHabits, onChange: (e) => setDraft({ ...draft, fixedHabits: e.target.value }) })),
						h("label", null, "当前健康状况/症状（选填）", h("input", { maxLength: 300, placeholder: "例如：高血压、偶有失眠", value: draft.dynamicHealth, onChange: (e) => setDraft({ ...draft, dynamicHealth: e.target.value }) }))),
					h("div", { className: "qghy-actions" },
						h("button", { type: "submit", className: "qghy-btn qghy-btn-primary", disabled: busy }, busy ? "创建中…" : "创建并进入工作台"))));
		}

		// ── 视图 1：概览与近 7 天周报 ───────────────────────────────────────────
		function OverviewTab({ elderId, tick, onJump }) {
			const [data, setData] = useState(null);
			const [err, setErr] = useState("");
			useEffect(() => {
				let alive = true;
				Promise.all([
					rpc("getOverview", { elder_id: elderId }),
					rpc("getWeeklyReport", { elder_id: elderId }),
					rpc("getConversations", { elder_id: elderId, limit: 5 })
				]).then(([overview, weekly, convs]) => {
					if (alive) { setData({ overview, weekly, convs: convs.conversations || [] }); setErr(""); }
				}).catch((e) => { if (alive) setErr(e.message); });
				return () => { alive = false; };
			}, [elderId, tick]);

			if (err) return h("div", { className: "qghy-alert qghy-alert-err" }, err);
			if (!data) return h("div", { className: "qghy-empty" }, "正在加载概览与近 7 天周报…");
			const { overview, weekly, convs } = data;
			const maxMoodCount = Math.max(1, ...(weekly.moodCounts || []).map((m) => m.count));

			return h("div", { className: "qghy-stack" },
				h("div", { className: "qghy-kpis" },
					h("button", { type: "button", className: "qghy-kpi", onClick: () => onJump("emotion") },
						h("span", { className: "qghy-kpi-label" }, "最新情绪"),
						h("strong", { className: "qghy-kpi-val" }, overview.latestEmotion || "暂无记录"),
						h("span", { className: "qghy-muted" }, overview.latestEmotionTime || "对话后自动记录")),
					h("button", { type: "button", className: "qghy-kpi", onClick: () => onJump("health") },
						h("span", { className: "qghy-kpi-label" }, "近 7 天健康事件"),
						h("strong", { className: "qghy-kpi-val" }, `${overview.weeklyHealthEventCount} 条`),
						h("span", { className: "qghy-muted qghy-clamp" }, overview.dynamicHealthSummary || "暂无异常")),
					h("button", { type: "button", className: "qghy-kpi", onClick: () => onJump("reminders") },
						h("span", { className: "qghy-kpi-label" }, "有效定时提醒"),
						h("strong", { className: "qghy-kpi-val" }, `${overview.reminderCount} 条`),
						h("span", { className: "qghy-muted" }, "支持单次/每日/每周")),
					h("button", { type: "button", className: "qghy-kpi", onClick: () => onJump("topics") },
						h("span", { className: "qghy-kpi-label" }, "个人话题库"),
						h("strong", { className: "qghy-kpi-val" }, `${overview.topicCount} 个`),
						h("span", { className: "qghy-muted" }, "自动学习与冷却推荐"))),

				h("section", { className: "qghy-card" },
					h("div", { className: "qghy-card-head" },
						h("div", null, h("h2", null, "近 7 天照护周报"), h("div", { className: "qghy-muted" }, weekly.rangeLabel))),
					h("div", { className: "qghy-grid-3" },
						h("div", { className: "qghy-subcard" }, h("div", { className: "qghy-sub-title" }, "心情概览"), h("p", null, weekly.moodSummary)),
						h("div", { className: "qghy-subcard" }, h("div", { className: "qghy-sub-title" }, "健康变化"), h("p", null, weekly.healthSummary)),
						h("div", { className: "qghy-subcard" }, h("div", { className: "qghy-sub-title" }, "聊天互动"), h("p", null, weekly.chatSummary))),
					weekly.moodCounts?.length ? h("div", { className: "qghy-bars" },
						h("h3", { className: "qghy-h3" }, "近 7 天心情分布"),
						weekly.moodCounts.map((m) => h("div", { key: m.mood, className: "qghy-bar-row" },
							h("span", { className: "qghy-bar-label" }, m.mood),
							h("div", { className: "qghy-bar-track" },
								h("div", { className: "qghy-bar-fill", style: { width: `${Math.round((m.count / maxMoodCount) * 100)}%`, background: MOOD_COLOR[m.mood] || "var(--qghy-accent)" } })),
							h("span", { className: "qghy-bar-val" }, `${m.count} 次`)))) : null,
					h("div", { className: "qghy-grid-2" },
						h("div", { className: "qghy-subcard" },
							h("h3", { className: "qghy-h3" }, "健康症状明细"),
							weekly.healthDetails?.length
								? weekly.healthDetails.map((ev, i) => h("div", { key: i, className: "qghy-list-row" },
									h(Badge, { tone: ev.recovery ? "ok" : "warn" }, ev.action),
									h("strong", null, ev.symptom),
									h("span", { className: "qghy-muted" }, ev.date),
									ev.excerpt ? h("span", { className: "qghy-muted qghy-clamp" }, ev.excerpt) : null))
								: h("p", { className: "qghy-muted" }, "最近 7 天暂无症状记录。")),
						h("div", { className: "qghy-subcard" },
							h("h3", { className: "qghy-h3" }, "近期聊天亮点"),
							convs.length
								? convs.map((c) => h("div", { key: c.sessionId, className: "qghy-conv-item" },
									h("div", { className: "qghy-row" }, h("strong", null, c.title || "日常聊天"), h("span", { className: "qghy-muted" }, c.startTime?.slice(5, 16))),
									c.highlights?.length ? h("ul", { className: "qghy-ul" }, c.highlights.map((hl, j) => h("li", { key: j }, hl))) : null))
								: h("p", { className: "qghy-muted" }, "还没有已保存的陪伴对话，可在左侧点击「陪伴对话」开始。"))))) ;
		}

		// ── 视图 2：老人档案与健康时间线编辑 ────────────────────────────────────
		function ProfileTab({ elderId, tick }) {
			const [loaded, setLoaded] = useState(null);
			const [form, setForm] = useState(null);
			const [rows, setRows] = useState([]);
			const [busy, setBusy] = useState(false);
			const [msg, setMsg] = useState("");
			const [err, setErr] = useState("");

			const load = async () => {
				try {
					const data = await rpc("getProfile", { elder_id: elderId });
					setLoaded(data);
					const p = data.profile;
					setForm({
						name: p.name || "",
						age: p.age == null ? "" : String(p.age),
						gender: p.gender || "未设置",
						liveAlone: Boolean(p.liveAlone),
						hasChildren: Boolean(p.hasChildren),
						workExperience: p.workExperience || "",
						fixedInterests: (p.fixedInterests || []).join("、"),
						fixedHabits: (p.fixedHabits || []).join("、"),
						dynamicHealth: (p.dynamicHealth || []).join("、"),
						emotionalNeeds: (p.emotionalNeeds || []).join("、"),
						version: p.version
					});
					setRows((data.editableTimelineRows || []).map((r) => ({ ...r })));
					setErr("");
				} catch (e) { setErr(e.message); }
			};
			useEffect(() => { load(); }, [elderId, tick]);

			const save = async (e) => {
				e.preventDefault();
				setBusy(true); setMsg(""); setErr("");
				try {
					await rpc("saveProfile", {
						elder_id: elderId,
						elder: {
							name: form.name.trim(),
							age: form.age === "" ? null : Number(form.age),
							gender: form.gender,
							liveAlone: form.liveAlone,
							hasChildren: form.hasChildren,
							workExperience: form.workExperience.trim(),
							fixedInterests: form.fixedInterests.trim(),
							fixedHabits: form.fixedHabits.trim(),
							dynamicHealth: form.dynamicHealth.trim(),
							emotionalNeeds: form.emotionalNeeds.trim(),
							version: form.version
						},
						timelineRows: rows.filter((r) => r.symptom.trim()),
						removedSymptoms: loaded.editableTimelineRows
							.map((r) => r.symptom)
							.filter((symptom) => !rows.some((r) => r.symptom.trim() === symptom))
					});
					await refreshRoster();
					await load();
					setMsg("档案与健康时间线已保存。");
				} catch (e2) { setErr(e2.message); }
				finally { setBusy(false); }
			};

			const previewTimeline = async () => {
				try {
					const res = await rpc("previewHealthTimeline", { elder_id: elderId, dynamicHealth: form.dynamicHealth });
					setRows((current) => (res.rows || []).map((r) => {
						const draft = current.find((row) => row.symptom.trim() === r.symptom);
						if (!draft) return r;
						const original = loaded.editableTimelineRows.find((row) => row.symptom === r.symptom);
						if (original && original.status !== r.status && draft.status === original.status) {
							return { ...r, note: draft.note };
						}
						return draft;
					}));
					setMsg("已根据动态健康字段同步时间线编辑行，点击下方保存生效。");
				} catch (e) { setErr(e.message); }
			};

			const removeElder = async () => {
				if (!window.confirm(`确定删除「${loaded?.profile?.name}」及其所有康养记录吗？此操作不可恢复。`)) return;
				setBusy(true);
				try {
					const result = await rpc("deleteElder", { elder_id: elderId });
					if (snapshot.activeElderId !== elderId) {
						await refreshRoster();
						return;
					}
					setQghy({ page: "overview", creating: false, elders: result.elders,
						sessionId: null, sessionMap: {}, activeElderId: null });
					if (result.defaultElderId) await qghyRuntime.switchElder(result.defaultElderId, { refreshList: true });
				} catch (e) { setErr(e.message); }
				finally { setBusy(false); }
			};

			if (!form) return err ? h("div", { className: "qghy-alert qghy-alert-err" }, err) : h("div", { className: "qghy-empty" }, "正在加载老人档案…");

			return h("form", { className: "qghy-stack", onSubmit: save },
				msg ? h("div", { className: "qghy-alert qghy-alert-ok" }, msg) : null,
				err ? h("div", { className: "qghy-alert qghy-alert-err" }, err) : null,
				h("section", { className: "qghy-card" },
					h("div", { className: "qghy-card-head" },
						h("div", null, h("h2", null, "基础画像与陪伴信息"), h("div", { className: "qghy-muted" }, `当前状态：${loaded?.dynamicHealthWithTime || "暂无异常记录"}`)),
						h("button", { type: "button", className: "qghy-btn qghy-btn-danger", disabled: busy, onClick: removeElder }, "删除档案")),
					h("div", { className: "qghy-grid-3" },
						h("label", null, "姓名", h("input", { required: true, value: form.name, onChange: (e) => setForm({ ...form, name: e.target.value }) })),
						h("label", null, "年龄", h("input", { type: "number", min: 0, max: 130, value: form.age, onChange: (e) => setForm({ ...form, age: e.target.value }) })),
						h("label", null, "性别", h("select", { value: form.gender, onChange: (e) => setForm({ ...form, gender: e.target.value }) },
							["未设置", "男", "女", "其他"].map((g) => h("option", { key: g, value: g }, g))))),
					h("div", { className: "qghy-checks" },
						h("label", { className: "qghy-check" }, h("input", { type: "checkbox", checked: form.liveAlone, onChange: (e) => setForm({ ...form, liveAlone: e.target.checked }) }), "独居"),
						h("label", { className: "qghy-check" }, h("input", { type: "checkbox", checked: form.hasChildren, onChange: (e) => setForm({ ...form, hasChildren: e.target.checked }) }), "有子女")),
					h("div", { className: "qghy-grid-2" },
						h("label", null, "工作经历", h("input", { value: form.workExperience, onChange: (e) => setForm({ ...form, workExperience: e.target.value }) })),
						h("label", null, "兴趣爱好（逗号/顿号分隔）", h("input", { value: form.fixedInterests, onChange: (e) => setForm({ ...form, fixedInterests: e.target.value }) })),
						h("label", null, "生活习惯", h("input", { value: form.fixedHabits, onChange: (e) => setForm({ ...form, fixedHabits: e.target.value }) })),
						h("label", null, "情感需求标签", h("input", { value: form.emotionalNeeds, onChange: (e) => setForm({ ...form, emotionalNeeds: e.target.value }) }))),
					h("div", { className: "qghy-inline-field" },
						h("label", { style: { flex: 1 } }, "动态健康/当前症状", h("input", { value: form.dynamicHealth, onChange: (e) => setForm({ ...form, dynamicHealth: e.target.value }) })),
						h("button", { type: "button", className: "qghy-btn", onClick: previewTimeline }, "同步到下方时间线"))),

				h("section", { className: "qghy-card" },
					h("div", { className: "qghy-card-head" },
						h("div", null, h("h2", null, "健康症状时间线手动编辑"), h("div", { className: "qghy-muted" }, "调整症状好转状态与发病日期后点击保存")),
						h("button", { type: "button", className: "qghy-btn", onClick: () => setRows([...rows, { symptom: "", status: "未好转", eventDate: beijingToday(), note: "" }]) }, "＋ 新增一行")),
					rows.length
						? h("div", { className: "qghy-table-wrap" },
							h("table", { className: "qghy-table" },
								h("thead", null, h("tr", null, h("th", null, "症状"), h("th", null, "状态"), h("th", null, "发生/好转日期"), h("th", null, "备注"), h("th", null, "操作"))),
								h("tbody", null, rows.map((r, idx) => h("tr", { key: idx },
									h("td", null, h("input", { value: r.symptom, placeholder: "症状名", onChange: (e) => { const n = [...rows]; n[idx] = { ...r, symptom: e.target.value }; setRows(n); } })),
									h("td", null, h("select", { value: r.status, onChange: (e) => { const n = [...rows]; n[idx] = { ...r, status: e.target.value }; setRows(n); } },
										h("option", { value: "未好转" }, "未好转"), h("option", { value: "已好转" }, "已好转"))),
									h("td", null, h("input", { type: "date", value: r.eventDate || "", onChange: (e) => { const n = [...rows]; n[idx] = { ...r, eventDate: e.target.value }; setRows(n); } })),
									h("td", null, h("input", { value: r.note || "", placeholder: "备注", onChange: (e) => { const n = [...rows]; n[idx] = { ...r, note: e.target.value }; setRows(n); } })),
									h("td", null, h("button", { type: "button", className: "qghy-btn qghy-btn-sm qghy-btn-danger", onClick: () => setRows(rows.filter((_, i) => i !== idx)) }, "移除")))))))
						: h("p", { className: "qghy-muted" }, "暂无症状时间线行，可通过对话自动记录或点击右上角新增。"),
					h("div", { className: "qghy-actions" },
						h("button", { type: "submit", className: "qghy-btn qghy-btn-primary", disabled: busy }, busy ? "保存中…" : "保存档案与时间线"))));
		}

		// ── 视图 3：症状时间线与 15 天热力图 ────────────────────────────────────
		function HealthTab({ elderId, tick }) {
			const [data, setData] = useState(null);
			const [err, setErr] = useState("");
			useEffect(() => {
				let alive = true;
				Promise.all([
					rpc("getHealthLogs", { elder_id: elderId, limit: 100 }),
					rpc("getHealthStats", { elder_id: elderId, windowDays: 15 })
				]).then(([logs, stats]) => {
					if (alive) { setData({ logs, stats }); setErr(""); }
				}).catch((e) => { if (alive) setErr(e.message); });
				return () => { alive = false; };
			}, [elderId, tick]);

			if (err) return h("div", { className: "qghy-alert qghy-alert-err" }, err);
			if (!data) return h("div", { className: "qghy-empty" }, "正在加载症状记录与热力图…");
			const { logs, stats } = data;
			const maxCell = Math.max(1, ...(stats.heatmap?.matrix || []).flat());
			const maxFreq = Math.max(1, ...(stats.frequency || []).map((f) => f.count));

			return h("div", { className: "qghy-stack" },
				h("section", { className: "qghy-card" },
					h("h2", null, "当前未好转症状"),
					logs.unrecovered?.length
						? h("div", { className: "qghy-tags" }, logs.unrecovered.map((s) => h(Badge, { key: s, tone: "warn" }, s)))
						: h("p", { className: "qghy-muted" }, "当前没有未好转的症状记录。")),

				h("section", { className: "qghy-card" },
					h("div", { className: "qghy-card-head" },
						h("div", null, h("h2", null, "近 15 天症状热力图"), h("div", { className: "qghy-muted" }, stats.hasData ? `共 ${stats.totalRecords} 条记录 · 涉及 ${stats.uniqueSymptoms} 种症状` : "对话提及症状或手动编辑后将自动生成"))),
					stats.hasData && stats.heatmap?.symptoms?.length
						? h("div", { className: "qghy-table-wrap" },
							h("table", { className: "qghy-heatmap" },
								h("thead", null, h("tr", null,
									h("th", { className: "qghy-hm-corner" }, "症状 / 日期"),
									stats.heatmap.dates.map((d, i) => h("th", { key: stats.heatmap.fullDates[i], title: stats.heatmap.fullDates[i] }, d)))),
								h("tbody", null, stats.heatmap.symptoms.map((sym, rIdx) => h("tr", { key: sym },
									h("td", { className: "qghy-hm-label" }, sym),
									stats.heatmap.matrix[rIdx].map((val, cIdx) => {
										const alpha = val === 0 ? 0 : Math.min(1, 0.22 + (val / maxCell) * 0.78);
										return h("td", {
											key: cIdx,
											className: "qghy-hm-cell",
											title: `${sym} · ${stats.heatmap.fullDates[cIdx]}：${val} 次`,
											style: val > 0 ? { background: `rgba(43, 110, 91, ${alpha})`, color: alpha > 0.55 ? "#fff" : "var(--qghy-text)" } : undefined
										}, val > 0 ? val : "");
									}))))))
						: h("p", { className: "qghy-muted" }, "暂无近 15 天热力图数据。")),

				stats.hasData ? h("section", { className: "qghy-card" },
					h("h2", null, "症状频次与占比分布"),
					h("div", { className: "qghy-bars" },
						stats.distribution.map((item) => h("div", { key: item.symptom, className: "qghy-bar-row" },
							h("span", { className: "qghy-bar-label" }, item.symptom),
							h("div", { className: "qghy-bar-track" },
								h("div", { className: "qghy-bar-fill", style: { width: `${Math.round((item.count / maxFreq) * 100)}%` } })),
							h("span", { className: "qghy-bar-val" }, `${item.count} 次 (${item.percent}%)`))))) : null,

				h("section", { className: "qghy-card" },
					h("h2", null, "症状病程时间线"),
					logs.groups?.length
						? logs.groups.map((g) => h("div", { key: g.timestamp, className: "qghy-timeline-group" },
							h("div", { className: "qghy-muted qghy-ts" }, g.timestamp),
							g.items.map((it) => h("div", { key: it.id, className: "qghy-list-row" },
								h(Badge, { tone: it.resolved ? "ok" : "warn" }, it.status),
								h("strong", null, it.symptom),
								h("span", { className: "qghy-muted" }, `日期：${it.date}`),
								it.rawText ? h("span", { className: "qghy-muted" }, it.rawText) : null))))
						: h("p", { className: "qghy-muted" }, "暂无症状病程记录。")));
		}

		// ── 视图 4：情绪趋势（2h 分段折线）与 10 类情感需求 ─────────────────────
		function DailyMoodSvg({ day }) {
			if (!day || !day.points?.length) return null;
			const W = 680, H = 172, padL = 96, padR = 24;
			const pts = day.points;
			const span = Math.max(1, pts.length - 1);
			const xOf = (i) => pts.length === 1 ? (padL + W - padR) / 2 : padL + (i / span) * (W - padL - padR);
			const yOf = (mood) => MOOD_Y[mood] ?? 112;

			// 按 segment 分段连线（超 2 小时自动断线）
			const segments = [];
			for (let i = 0; i < pts.length; i++) {
				const seg = pts[i].segment ?? 0;
				if (!segments[seg]) segments[seg] = [];
				segments[seg].push({ x: xOf(i), y: yOf(pts[i].mood), p: pts[i] });
			}

			return h("svg", { className: "qghy-chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `${day.date} 情绪变化趋势` },
				Object.entries(MOOD_Y).map(([label, y]) => h("g", { key: label },
					h("line", { x1: padL, x2: W - padR, y1: y, y2: y, stroke: "var(--qghy-border)", strokeDasharray: "3 4" }),
					h("text", { x: padL - 10, y: y + 4, textAnchor: "end", fontSize: 11, fill: "var(--qghy-muted)" }, label))),
				segments.filter((s) => s && s.length > 1).map((seg, idx) => h("polyline", {
					key: idx,
					fill: "none",
					stroke: "var(--qghy-accent)",
					strokeWidth: 2.2,
					points: seg.map((pt) => `${pt.x},${pt.y}`).join(" ")
				})),
				pts.map((p, i) => {
					const cx = xOf(i), cy = yOf(p.mood);
					return h("g", { key: i },
						h("circle", { cx, cy, r: p.marker ? 7 : 5, fill: MOOD_COLOR[p.mood] || "var(--qghy-accent)", stroke: "var(--qghy-surface)", strokeWidth: 2 },
							h("title", null, `${p.time.slice(11, 16)} · ${p.emotion}（${p.mood}）\n${p.excerpt || ""}`)),
						p.marker ? h("text", { x: cx, y: cy - 11, textAnchor: "middle", fontSize: 10, fontWeight: 700, fill: "var(--qghy-text)" }, p.marker) : null,
						h("text", { x: cx, y: H - 8, textAnchor: "middle", fontSize: 10, fill: "var(--qghy-muted)" }, p.time.slice(11, 16)));
				}));
		}

		function EmotionTab({ elderId, tick }) {
			const [data, setData] = useState(null);
			const [selectedDay, setSelectedDay] = useState("");
			const [emotionFilter, setEmotionFilter] = useState("全部");
			const [err, setErr] = useState("");

			useEffect(() => {
				let alive = true;
				Promise.all([
					rpc("getDailyMood", { elder_id: elderId }),
					rpc("getEmotionNeeds", { elder_id: elderId, days: 15 }),
					rpc("getEmotionSentences", { elder_id: elderId, emotion: emotionFilter })
				]).then(([daily, needs, sentences]) => {
					if (!alive) return;
					setData({ daily, needs, sentences });
					if (!selectedDay && daily.days?.length) setSelectedDay(daily.days[0].date);
					setErr("");
				}).catch((e) => { if (alive) setErr(e.message); });
				return () => { alive = false; };
			}, [elderId, emotionFilter, tick]);

			if (err) return h("div", { className: "qghy-alert qghy-alert-err" }, err);
			if (!data) return h("div", { className: "qghy-empty" }, "正在加载情绪趋势与情感需求…");
			const { daily, needs, sentences } = data;
			const activeDay = (daily.days || []).find((d) => d.date === selectedDay) || daily.days?.[0] || null;
			const maxNeed = Math.max(1, ...(needs.stats || []).map((s) => s.count));

			return h("div", { className: "qghy-stack" },
				h("section", { className: "qghy-card" },
					h("div", { className: "qghy-card-head" },
						h("div", null, h("h2", null, "每日情绪波动趋势"), h("div", { className: "qghy-muted" }, "相邻消息间隔超过 2 小时自动断线分段，数字标出情绪转折点")),
						daily.days?.length
							? h("select", { value: activeDay?.date || "", onChange: (e) => setSelectedDay(e.target.value) },
								daily.days.map((d) => h("option", { key: d.date, value: d.date }, `${d.date}（${d.count} 条）`)))
							: null),
					activeDay
						? h(React.Fragment, null,
							h(DailyMoodSvg, { day: activeDay }),
							activeDay.changes?.length ? h("div", { className: "qghy-subcard" },
								h("h3", { className: "qghy-h3" }, "情绪转折点说明"),
								activeDay.changes.map((c) => h("div", { key: c.marker, className: "qghy-list-row" },
									h(Badge, null, `#${c.marker}`),
									h("span", null, `${c.time.slice(11, 16)}：${c.fromEmotion} → ${c.toEmotion}`),
									c.excerpt ? h("span", { className: "qghy-muted" }, `「${c.excerpt}」`) : null))) : null)
						: h("p", { className: "qghy-muted" }, "暂无情绪记录。与「智慧康养陪伴助手」聊天后会自动记录逐句情绪。")),

				h("section", { className: "qghy-card" },
					h("h2", null, `近 15 天情感需求分布（共 ${needs.total} 次）`),
					needs.stats?.length
						? h("div", { className: "qghy-bars" },
							needs.stats.map((s) => h("div", { key: s.needType, className: "qghy-bar-row" },
								h("span", { className: "qghy-bar-label" }, s.needType),
								h("div", { className: "qghy-bar-track" },
									h("div", { className: "qghy-bar-fill", style: { width: `${Math.round((s.count / maxNeed) * 100)}%` } })),
								h("span", { className: "qghy-bar-val" }, `${s.count} 次 (${s.percent}%)`))))
						: h("p", { className: "qghy-muted" }, "近 15 天暂无情感需求记录。")),

				h("section", { className: "qghy-card" },
					h("div", { className: "qghy-card-head" },
						h("h2", null, "逐句情绪与事件记录"),
						h("div", { className: "qghy-tabs-inline" },
							(sentences.emotionOptions || ["全部"]).map((opt) => h("button", {
								key: opt, type: "button",
								className: `qghy-pill${opt === emotionFilter ? " qghy-pill-on" : ""}`,
								onClick: () => setEmotionFilter(opt)
							}, opt)))),
					sentences.records?.length
						? sentences.records.map((r) => h("div", { key: r.id, className: "qghy-list-row qghy-sentence-row" },
							h(Badge, { tone: r.moodGroup === "开心或放松" ? "ok" : r.moodGroup === "低落或不安" ? "warn" : "tint" }, r.emotion),
							h("span", { className: "qghy-muted" }, r.timestamp.slice(5, 16)),
							h("span", { style: { flex: 1 } }, r.text),
							r.eventText ? h(Badge, { tone: "tint" }, `${r.eventKind === "stated" ? "明确原因" : "相关事件"}：${r.eventText.slice(0, 24)}`) : null))
						: h("p", { className: "qghy-muted" }, "暂无匹配的逐句情绪记录。")));
		}

		// ── 视图 5：个人话题库 ──────────────────────────────────────────────────
		function TopicsTab({ elderId, tick }) {
			const [data, setData] = useState(null);
			const [cat, setCat] = useState("all");
			const [draft, setDraft] = useState({ topicId: "", title: "", starter: "", categoryId: "daily", cooldownDays: 7 });
			const [busy, setBusy] = useState(false);
			const [msg, setMsg] = useState("");
			const [err, setErr] = useState("");

			const load = async () => {
				try {
					setData(await rpc("getTopics", { elder_id: elderId }));
					setErr("");
				} catch (e) { setErr(e.message); }
			};
			useEffect(() => { load(); }, [elderId, tick]);

			const save = async (e) => {
				e.preventDefault(); setBusy(true); setMsg(""); setErr("");
				try {
					await rpc("upsertTopic", {
						elder_id: elderId,
						...(draft.topicId ? { topicId: draft.topicId } : {}),
						title: draft.title.trim(),
						starter: draft.starter.trim(),
						categoryId: draft.categoryId,
						cooldownDays: Number(draft.cooldownDays) || 7
					});
					setDraft({ topicId: "", title: "", starter: "", categoryId: "daily", cooldownDays: 7 });
					setMsg("个人话题已保存。");
					await load();
					await refreshRoster();
				} catch (e2) { setErr(e2.message); }
				finally { setBusy(false); }
			};

			const syncFromChat = async () => {
				setBusy(true); setMsg(""); setErr("");
				try {
					const res = await rpc("syncTopics", { elder_id: elderId });
					setMsg(`已从历史对话与画像同步，新增/更新 ${res.added} 条话题。`);
					await load();
					await refreshRoster();
				} catch (e) { setErr(e.message); }
				finally { setBusy(false); }
			};

			const remove = async (topicId) => {
				setBusy(true); setMsg(""); setErr("");
				try {
					await rpc("deleteTopic", { elder_id: elderId, topicId });
					setMsg("个人话题已删除。");
					await load();
					await refreshRoster();
				} catch (e) { setErr(e.message); }
				finally { setBusy(false); }
			};

			if (!data) return err ? h("div", { className: "qghy-alert qghy-alert-err" }, err) : h("div", { className: "qghy-empty" }, "正在加载个人话题库…");
			const list = (data.recommended?.length ? data.recommended : data.topics || [])
				.filter((t) => cat === "all" || t.categoryId === cat);

			return h("div", { className: "qghy-stack" },
				msg ? h("div", { className: "qghy-alert qghy-alert-ok" }, msg) : null,
				err ? h("div", { className: "qghy-alert qghy-alert-err" }, err) : null,
				h("section", { className: "qghy-card" },
					h("div", { className: "qghy-card-head" },
						h("div", null, h("h2", null, draft.topicId ? "编辑个人话题" : "新增个人话题"), h("div", { className: "qghy-muted" }, "系统会在聊天中自动学习老人喜好的话题，也可手动维护")),
						h("button", { type: "button", className: "qghy-btn", disabled: busy, onClick: syncFromChat }, "从对话与画像同步")),
					h("form", { className: "qghy-form", onSubmit: save },
						h("div", { className: "qghy-grid-3" },
							h("label", null, "话题标题 *", h("input", { required: true, maxLength: 60, placeholder: "例如：听京剧、年轻时在工厂", value: draft.title, onChange: (e) => setDraft({ ...draft, title: e.target.value }) })),
							h("label", null, "分类", h("select", { value: draft.categoryId, onChange: (e) => setDraft({ ...draft, categoryId: e.target.value }) },
								Object.entries(CATEGORY_LABELS).map(([k, v]) => h("option", { key: k, value: k }, v)))),
							h("label", null, "冷却天数", h("input", { type: "number", min: 1, max: 90, value: draft.cooldownDays, onChange: (e) => setDraft({ ...draft, cooldownDays: Number(e.target.value) }) }))),
						h("label", null, "自然开场引子 *", h("input", { required: true, maxLength: 200, placeholder: "例如：想起您平时爱听京剧，最近有没有哪段特别过瘾的？", value: draft.starter, onChange: (e) => setDraft({ ...draft, starter: e.target.value }) })),
						h("div", { className: "qghy-actions" },
							h("button", { type: "submit", className: "qghy-btn qghy-btn-primary", disabled: busy }, draft.topicId ? "保存修改" : "添加话题"),
							draft.topicId ? h("button", { type: "button", className: "qghy-btn", onClick: () => setDraft({ topicId: "", title: "", starter: "", categoryId: "daily", cooldownDays: 7 }) }, "取消编辑") : null))),

				h("section", { className: "qghy-card" },
					h("div", { className: "qghy-card-head" },
						h("h2", null, `推荐话题列表（${list.length}）`),
						h("div", { className: "qghy-tabs-inline" },
							[["all", "全部"], ...Object.entries(CATEGORY_LABELS)].map(([k, v]) => h("button", {
								key: k, type: "button",
								className: `qghy-pill${cat === k ? " qghy-pill-on" : ""}`,
								onClick: () => setCat(k)
							}, v)))),
					list.length
						? list.map((t) => h("div", { key: t.id, className: "qghy-topic-row" },
							h("div", { className: "qghy-row" },
								h("div", { className: "qghy-tags" },
									h("strong", null, t.title),
									h(Badge, null, t.categoryLabel || CATEGORY_LABELS[t.categoryId] || "日常"),
									t.score != null ? h(Badge, { tone: "ok" }, `推荐分 ${t.score}`) : null,
									h("span", { className: "qghy-muted" }, `冷却 ${t.cooldownDays} 天 · 提及 ${t.count} 次`)),
								h("div", { className: "qghy-actions" },
									h("button", { type: "button", className: "qghy-btn qghy-btn-sm", onClick: () => qghyRuntime.chatWithDraft(`我们来聊聊「${t.title}」吧`) }, "去聊这个"),
									h("button", { type: "button", className: "qghy-btn qghy-btn-sm", onClick: () => setDraft({ topicId: t.id, title: t.title, starter: t.starter, categoryId: t.categoryId, cooldownDays: t.cooldownDays }) }, "编辑"),
									h("button", { type: "button", className: "qghy-btn qghy-btn-sm qghy-btn-danger", onClick: () => remove(t.id) }, "删除"))),
							h("p", { className: "qghy-muted" }, `开场引子：${t.starter}`)))
						: h("p", { className: "qghy-muted" }, "该分类下暂无个人话题，可点击上方「从对话与画像同步」或手动添加。")));
		}

		// ── 视图 6：定时提醒与到点轮询 ──────────────────────────────────────────
		function RemindersTab({ elderId, tick }) {
			const [items, setItems] = useState([]);
			const [draft, setDraft] = useState({ time: "08:30", content: "", repeatType: "daily", weekdays: [0, 2, 4], date: beijingToday() });
			const [busy, setBusy] = useState(false);
			const [msg, setMsg] = useState("");
			const [err, setErr] = useState("");

			const load = async () => {
				try {
					const res = await rpc("listReminders", { elder_id: elderId });
					setItems(res.reminders || []);
					setErr("");
				} catch (e) { setErr(e.message); }
			};
			useEffect(() => { load(); }, [elderId, tick]);

			const add = async (e) => {
				e.preventDefault(); setBusy(true); setMsg(""); setErr("");
				try {
					await rpc("addReminder", {
						elder_id: elderId,
						time: draft.time,
						content: draft.content.trim(),
						repeatType: draft.repeatType,
						weekdays: draft.repeatType === "weekly" ? draft.weekdays : [],
						date: draft.repeatType === "none" ? draft.date : null
					});
					setDraft({ ...draft, content: "" });
					setMsg("提醒已添加，后端定时调度会自动监控触发。");
					await load();
					await refreshRoster();
				} catch (e2) { setErr(e2.message); }
				finally { setBusy(false); }
			};

			const remove = async (reminderId) => {
				setBusy(true);
				try {
					await rpc("deleteReminder", { elder_id: elderId, reminderId });
					await load();
					await refreshRoster();
				} catch (e) { setErr(e.message); }
				finally { setBusy(false); }
			};

			const checkDue = async () => {
				setBusy(true); setMsg(""); setErr("");
				try {
					const pending = await pollDue(elderId);
					if (pending.length) {
						setMsg(`检测到 ${pending.length} 条到点提醒。`);
						await load();
					} else {
						setMsg("当前暂无到点提醒。");
					}
				} catch (e) { setErr(e.message); }
				finally { setBusy(false); }
			};

			const toggleDay = (idx) => {
				const has = draft.weekdays.includes(idx);
				setDraft({ ...draft, weekdays: has ? draft.weekdays.filter((d) => d !== idx) : [...draft.weekdays, idx].sort((a, b) => a - b) });
			};

			const scheduleText = (r) => {
				if (r.repeatType === "daily") return `每天 ${r.time}`;
				if (r.repeatType === "weekly") return `每周 ${(r.weekdays || []).map((i) => WEEKDAYS[i]).join("、")} ${r.time}`;
				return `${r.date || "单次"} ${r.time}`;
			};

			return h("div", { className: "qghy-stack" },
				msg ? h("div", { className: "qghy-alert qghy-alert-ok" }, msg) : null,
				err ? h("div", { className: "qghy-alert qghy-alert-err" }, err) : null,
				h("section", { className: "qghy-card" },
					h("div", { className: "qghy-card-head" },
						h("div", null, h("h2", null, "新增定时提醒"), h("div", { className: "qghy-muted" }, "也可在陪伴对话中直接说「明早8点半提醒我吃降压药」自动创建")),
						h("button", { type: "button", className: "qghy-btn", disabled: busy, onClick: checkDue }, "检查到点提醒")),
					h("form", { className: "qghy-form", onSubmit: add },
						h("div", { className: "qghy-grid-3" },
							h("label", null, "时间 *", h("input", { type: "time", required: true, value: draft.time, onChange: (e) => setDraft({ ...draft, time: e.target.value }) })),
							h("label", null, "重复方式", h("select", { value: draft.repeatType, onChange: (e) => setDraft({ ...draft, repeatType: e.target.value }) },
								h("option", { value: "daily" }, "每天重复"),
								h("option", { value: "weekly" }, "每周重复"),
								h("option", { value: "none" }, "单次提醒"))),
							draft.repeatType === "none"
								? h("label", null, "指定日期", h("input", { type: "date", value: draft.date, onChange: (e) => setDraft({ ...draft, date: e.target.value }) }))
								: h("label", null, "提醒内容 *", h("input", { required: true, maxLength: 120, placeholder: "例如：吃降压药、量血压", value: draft.content, onChange: (e) => setDraft({ ...draft, content: e.target.value }) }))),
						draft.repeatType === "none"
							? h("label", null, "提醒内容 *", h("input", { required: true, maxLength: 120, placeholder: "例如：去医院复诊", value: draft.content, onChange: (e) => setDraft({ ...draft, content: e.target.value }) }))
							: null,
						draft.repeatType === "weekly"
							? h("div", { className: "qghy-checks" },
								WEEKDAYS.map((label, idx) => h("label", { key: label, className: "qghy-check" },
									h("input", { type: "checkbox", checked: draft.weekdays.includes(idx), onChange: () => toggleDay(idx) }), label)))
							: null,
						h("div", { className: "qghy-actions" },
							h("button", { type: "submit", className: "qghy-btn qghy-btn-primary", disabled: busy }, "添加提醒")))),

				h("section", { className: "qghy-card" },
					h("h2", null, `当前有效提醒（${items.length}）`),
					items.length
						? items.map((r) => h("div", { key: r.id, className: "qghy-list-row" },
							h(Badge, { tone: "tint" }, scheduleText(r)),
							h("strong", { style: { flex: 1 } }, r.content),
							h("button", { type: "button", className: "qghy-btn qghy-btn-sm qghy-btn-danger", disabled: busy, onClick: () => remove(r.id) }, "删除")))
						: h("p", { className: "qghy-muted" }, "暂无定时提醒。")));
		}

		// ── 左侧导航（插入 dsh 侧边栏）──────────────────────────────────────────
		function QghySidebar({ qghy, sessionId, useSessions, onLeave }) {
			const listState = useSessions((s) => s);
			const activeElder = qghy.elders.find((e) => e.id === qghy.activeElderId) || null;
			const chats = useMemo(
				() => sessionsForQghyElder(listState, qghy.sessionMap, qghy.archivedIds, qghy.activeElderId, sessionId),
				[listState, qghy.sessionMap, qghy.archivedIds, qghy.activeElderId, sessionId]
			);

			const navItems = [
				["overview", "概览与周报"],
				["profile", "老人档案"],
				["health", "症状与热力图"],
				["emotion", "情绪与需求"],
				["topics", "个人话题库"],
				["reminders", "定时提醒"],
				["chat", "陪伴对话"]
			];

			return h("div", { className: "qghy-sidebar" },
				h("div", { className: "qghy-sidebar-elder" },
					h("div", { className: "qghy-sidebar-elder-head" },
						qghy.elders.length
							? h("select", {
								className: "qghy-elder-select",
								"aria-label": "切换老人档案",
								value: qghy.activeElderId || "",
								disabled: qghy.switching,
								onChange: (e) => qghyRuntime.switchElder(e.target.value)
							}, qghy.elders.map((el) => h("option", { key: el.id, value: el.id }, `${el.name}${el.age != null ? ` · ${el.age}岁` : ""}`)))
							: h("span", { className: "qghy-muted", style: { flex: 1, padding: "4px 6px" } }, "暂无老人档案"),
						h("button", {
							type: "button",
							className: "qghy-icon-btn",
							title: "新建老人档案",
							onClick: () => setQghy({ creating: true, page: "overview" })
						}, "＋")),
					activeElder ? h("div", { className: "qghy-muted qghy-elder-sub" }, `${activeElder.liveAlone ? "独居" : "同住"} · 兴趣 ${activeElder.fixedInterests?.length || 0} 项`) : null),

				h("nav", { className: "qghy-nav", "aria-label": "智慧康养导航" },
					navItems.map(([id, label]) => h("button", {
						key: id, type: "button",
						className: `qghy-nav-item${!qghy.creating && qghy.page === id ? " qghy-nav-on" : ""}`,
						disabled: !activeElder && id !== "overview",
						onClick: () => {
							setQghy({ creating: false, page: id });
							if (id === "chat" && activeElder && snapshot.sessionMap[sessionId] !== activeElder.id) {
								qghyRuntime.switchElder(activeElder.id);
							}
						}
					}, label))),

				h("div", { className: "qghy-chat-sec" },
					h("div", { className: "qghy-chat-head" },
						h("span", { className: "qghy-nav-label" }, "康养对话记录"),
						h("button", {
							type: "button",
							className: "qghy-new-chat",
							disabled: !activeElder || qghy.switching,
							onClick: () => qghyRuntime.newChat()
						}, "＋ 新对话")),
					h("div", { className: "qghy-chat-list" },
						chats.length
							? chats.map((row) => h("div", {
								key: row.id,
								className: `qghy-chat-row${row.id === sessionId && qghy.page === "chat" ? " qghy-chat-row-on" : ""}`
							},
								h("button", {
									type: "button",
									className: "qghy-chat-open",
									onClick: () => qghyRuntime.openSession(row.id)
								}, h("span", { className: "qghy-chat-title" }, row.title || "新康养对话")),
								h("button", {
									type: "button",
									className: "qghy-chat-del",
									title: "归档对话",
									onClick: () => qghyRuntime.archiveSession(row.id)
								}, "×")))
							: h("div", { className: "qghy-muted qghy-chat-empty" }, activeElder ? "点击上方新建陪伴对话" : "请先创建老人档案"))),

				h("div", { className: "qghy-sidebar-foot" },
					h("button", { type: "button", className: "qghy-exit-btn", onClick: onLeave }, "退出智慧康养")));
		}

		// ── 工作台主容器 ─────────────────────────────────────────────────────────
		function QghyWorkspace({ qghy, background }) {
			const activeElder = qghy.elders.find((e) => e.id === qghy.activeElderId) || null;
			const tabs = [
				["overview", "概览与周报"],
				["profile", "老人档案"],
				["health", "症状与热力图"],
				["emotion", "情绪与需求"],
				["topics", "个人话题库"],
				["reminders", "定时提醒"]
			];

			return h("div", { className: "qghy-work-overlay", style: { background } },
				h("div", { className: "qghy-work" },
					h("header", { className: "qghy-work-head" },
						h("div", null,
							h("div", { className: "qghy-work-title-row" },
								h(QghyMark, { size: 28 }),
								h("h1", null, activeElder ? `${activeElder.name} · 智慧康养` : "智慧康养工作台")),
							h("p", { className: "qghy-muted" }, "档案 · 症状热力图 · 情绪趋势 · 个人话题 · 定时提醒 · 周报"))),

					h(DueBanner, { qghy }),

					qghy.error ? h("div", { className: "qghy-alert qghy-alert-err" }, qghy.error) : null,

					activeElder && !qghy.creating
						? h("div", { className: "qghy-mobile-tabs" },
							tabs.map(([id, label]) => h("button", {
								key: id, type: "button",
								className: `qghy-pill${qghy.page === id ? " qghy-pill-on" : ""}`,
								onClick: () => setQghy({ page: id })
							}, label)))
						: null,

					qghy.creating || !activeElder
						? h(CreateElderCard, {
							isFirst: !activeElder,
							onCreated: () => setQghy({ creating: false, page: "overview" }),
							onCancel: activeElder ? () => setQghy({ creating: false }) : null
						})
						: qghy.page === "overview" ? h(OverviewTab, { elderId: activeElder.id, tick: qghy.refreshTick, onJump: (p) => setQghy({ page: p }) })
							: qghy.page === "profile" ? h(ProfileTab, { elderId: activeElder.id, tick: qghy.refreshTick })
								: qghy.page === "health" ? h(HealthTab, { elderId: activeElder.id, tick: qghy.refreshTick })
									: qghy.page === "emotion" ? h(EmotionTab, { elderId: activeElder.id, tick: qghy.refreshTick })
										: qghy.page === "topics" ? h(TopicsTab, { elderId: activeElder.id, tick: qghy.refreshTick })
											: qghy.page === "reminders" ? h(RemindersTab, { elderId: activeElder.id, tick: qghy.refreshTick })
												: null));
		}

		// ── 侧栏底部一键入口（在普通 dsh 与 elder-care 下均可见） ────────────────
		function QghySidebarEntry({ wide }) {
			const qghy = useQghy();
			if (qghy.active) return null;
			return h("button", {
				type: "button",
				className: `qghy-footer-entry${wide ? "" : " qghy-footer-entry-rail"}`,
				title: "智慧康养工作台",
				"aria-label": "进入智慧康养工作台",
				onClick: () => qghyRuntime.enter(snapshot.sessionId)
			}, h(QghyMark, { size: 18 }), wide ? h("span", null, "智慧康养") : null);
		}

		// ── 输入框上方插槽组件：模式总控 ─────────────────────────────────────────
		function QghyDock({ sessionId, useSessions, useSession, fill, enter, leave }) {
			const preset = presetOf(useSessions, sessionId);
			const blank = useSession((s) => s.blank === true && !s.running && !s.promptAttempted);
			const qghy = useQghy();
			const anchor = useRef(null);
			const [host, setHost] = useState(null);
			const [navHost, setNavHost] = useState(null);
			const [bg, setBg] = useState("Canvas");
			const isQghy = qghy.active;
			const activeElder = qghy.elders.find((e) => e.id === qghy.activeElderId) || null;

			// 若用户直接从下拉列表选了 qghy-companion，自动激活智慧康养模式
			useEffect(() => {
				if (!qghy.active && preset === PRESET && !document.body.dataset.care) {
					qghyRuntime.enter(sessionId, { keepChat: true });
				}
			}, [preset, sessionId, qghy.active]);

			useEffect(() => {
				if (!isQghy) {
					if (preset && preset !== PRESET && preset !== "care-lead") writeLastNormal(sessionId);
					return undefined;
				}
				document.body.dataset.qghy = sessionId || "active";
				if (!snapshot.switching && snapshot.sessionId !== sessionId) {
					const bound = snapshot.sessionMap[sessionId];
					setQghy({ sessionId, ...(bound ? { activeElderId: bound } : {}) });
				}
				return () => {
					if (!snapshot.active) {
						delete document.body.dataset.qghy;
						delete document.body.dataset.qghyPage;
					}
				};
			}, [isQghy, preset, sessionId]);

			useEffect(() => {
				if (isQghy) document.body.dataset.qghyPage = qghy.page;
			}, [isQghy, qghy.page]);

			// 定时轮询当前老人的到点提醒（每 20 秒）
			useEffect(() => {
				if (!isQghy || !activeElder?.id || !qghyApi) return undefined;
				const poll = async () => {
					try {
						await pollDue(activeElder.id);
					} catch (err) {
						if (snapshot.activeElderId === activeElder.id) setQghy({ error: err.message });
					}
				};
				poll();
				const timer = setInterval(poll, 20000);
				return () => clearInterval(timer);
			}, [isQghy, activeElder?.id]);

			useLayoutEffect(() => {
				if (!isQghy) return undefined;
				const scroller = anchor.current?.closest('[class*="_scrollBody"]') ?? null;
				const root = scroller?.parentElement ?? null;
				setHost(root);
				if (root) setBg(solidBackground(root));
				return undefined;
			}, [isQghy, sessionId]);

			useLayoutEffect(() => {
				if (!isQghy) return undefined;
				const logoRow = document.querySelector('[class*="_sidebarCol"] [class*="_logoRow"]');
				if (!logoRow) return undefined;
				let el = logoRow.parentElement?.querySelector(":scope > .qghy-nav-host") ?? null;
				const created = el === null;
				if (created) {
					el = document.createElement("div");
					el.className = "qghy-nav-host";
					logoRow.insertAdjacentElement("afterend", el);
				}
				setNavHost(el);
				return () => {
					setNavHost(null);
					if (created && !snapshot.active) el.remove();
				};
			}, [isQghy]);

			if (!isQghy) {
				if (!blank || preset === undefined || document.body.dataset.care) return null;
				return h("div", { className: "qghy-entry" },
					h("button", { type: "button", className: "qghy-entry-btn", onClick: enter },
						h(QghyMark, { size: 18 }),
						"智慧康养工作台",
						h("span", { className: "qghy-entry-hint" }, "档案 · 情绪 · 症状热力图 · 话题 · 提醒 · 周报")));
			}

			return h("div", { className: "qghy-dock", ref: anchor },
				blank && qghy.page === "chat" ? h("div", { className: "qghy-hero" },
					h("div", { className: "qghy-hero-title" }, h(QghyMark, { size: 32 }), h("span", null, "智慧康养陪伴助手")),
					h("div", { className: "qghy-muted" }, activeElder ? `当前陪伴对象：${activeElder.name} · 聊天会自动记录情绪、症状、提醒与话题` : "请先在工作台创建一位老人档案"),
					h("div", { className: "qghy-quick" },
						QUICK_PROMPTS.map((q) => h("button", { key: q.label, type: "button", className: "qghy-pill", onClick: () => fill(q.text) }, q.label)))) : null,
				qghy.page === "chat" ? h("div", { className: "qghy-chat-bar" },
					h("button", { type: "button", className: "qghy-btn qghy-btn-sm", onClick: () => { refreshRoster(); setQghy({ page: "overview" }); } }, "← 返回概览")) : null,
				qghy.page === "chat" ? h(DueBanner, { qghy }) : null,
				navHost !== null ? ReactDOM.createPortal(
					h(QghySidebar, { qghy, sessionId, useSessions, onLeave: leave }), navHost) : null,
				host !== null && qghy.page !== "chat" ? ReactDOM.createPortal(
					h(QghyWorkspace, { key: qghy.activeElderId, qghy, background: bg }), host) : null);
		}

		// ── 样式（暖松绿独立视觉，除入口按钮外仅在 body[data-qghy] 下生效） ──────
		const CSS = `
body{--qghy-accent:#2B6E5B;--qghy-on-accent:#FFFFFF;--qghy-tint:#EAF4F0;--qghy-tint-text:#1F5646;--qghy-surface:#FFFFFF;--qghy-border:#D8E4DF;--qghy-warn-bg:#FEF3DC;--qghy-warn-text:#7B4308;--qghy-ok-bg:#E6F6EE;--qghy-ok-text:#1D6344;--qghy-danger:#B42318;--qghy-danger-bg:#FEECEB;--qghy-text:var(--dsw-alias-label-primary,#17231E);--qghy-muted:var(--dsw-alias-label-secondary,#52655D)}
body[data-ds-dark-theme]{--qghy-accent:#6DC6AC;--qghy-on-accent:#0D2820;--qghy-tint:#17352C;--qghy-tint-text:#BFEAD9;--qghy-surface:#1E2422;--qghy-border:#33423C;--qghy-warn-bg:#473211;--qghy-warn-text:#F7D79E;--qghy-ok-bg:#163B2A;--qghy-ok-text:#A9E5C7;--qghy-danger:#F06D61;--qghy-danger-bg:#471E1B}
.qghy-mark{flex:none;display:block}
.qghy-entry{display:flex;padding:0 12px 8px}
.qghy-entry-btn{display:inline-flex;align-items:center;gap:8px;min-height:36px;padding:0 14px;border:1px solid var(--qghy-border);border-radius:999px;background:var(--qghy-surface);color:var(--qghy-text);font:inherit;font-size:14px;cursor:pointer}
.qghy-entry-btn:hover{border-color:var(--qghy-accent);color:var(--qghy-accent)}
.qghy-entry-hint{color:var(--qghy-muted);font-size:13px}
.qghy-footer-entry{display:flex;align-items:center;gap:6px;width:100%;min-height:36px;margin:0 0 4px;padding:0 10px;border:1px solid var(--qghy-border);border-radius:10px;background:var(--qghy-surface);color:var(--qghy-text);font:inherit;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap}
.qghy-footer-entry:hover{border-color:var(--qghy-accent);color:var(--qghy-accent)}
.qghy-footer-entry-rail{width:36px;height:36px;padding:0;justify-content:center}
[class*="_sidebarCol"] [class*="_footer"]{flex-wrap:wrap}
body[data-qghy] .care-entry{display:none!important}
body[data-qghy] [class*="_composerStack"] [class*="_placeholder"]{font-size:0}
body[data-qghy] [class*="_composerStack"] [class*="_placeholder"]::before{content:"和老人聊聊日常、心情、身体情况，或说「明早8点半提醒我吃药」…";font-size:14px}
body[data-qghy] [class*="_sidebarCol"] [class*="_brandMark"]>*,body[data-qghy] [class*="_sidebarCol"] [class*="_brandName"]>*{display:none!important}
body[data-qghy] [class*="_sidebarCol"] [class*="_brandMark"]{width:24px;height:24px;border-radius:6px;background:var(--qghy-accent)}
body[data-qghy] [class*="_sidebarCol"] [class*="_brandName"]::after{content:"智慧康养";font-size:17px;font-weight:700;line-height:24px;color:var(--qghy-text);white-space:nowrap}
body[data-qghy] [class*="_sidebarCol"] [class*="_root"]:not([class*="_collapsed"])>[class*="_newSession"],body[data-qghy] [class*="_sidebarCol"] [class*="_panelList"],body[data-qghy] [class*="_sidebarCol"] [class*="_regionArea"]{display:none!important}
body[data-qghy] [class*="_composerHero"]>[class*="_root"]:first-child{display:none}
.qghy-nav-host{display:none}
[class*="_logoRow"]:has([class*="_wide"])+.qghy-nav-host{display:flex;flex:1;min-height:0;flex-direction:column;overflow:hidden}
.qghy-sidebar{display:flex;flex-direction:column;flex:1;min-height:0;gap:8px;padding:6px 4px 8px;color:var(--qghy-text);font-size:14px;overflow:hidden}
.qghy-sidebar-elder{padding:8px;border:1px solid var(--qghy-border);border-radius:12px;background:var(--qghy-surface)}
.qghy-sidebar-elder-head{display:flex;align-items:center;gap:6px}
.qghy-elder-select{flex:1;min-width:0;padding:5px 6px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--qghy-text);font:inherit;font-weight:700;cursor:pointer}
.qghy-elder-select:hover{border-color:var(--qghy-border);background:var(--qghy-tint)}
.qghy-elder-sub{padding:4px 6px 0;font-size:12px}
.qghy-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:1px solid var(--qghy-border);border-radius:8px;background:var(--qghy-surface);color:var(--qghy-text);cursor:pointer;flex:none}
.qghy-icon-btn:hover{border-color:var(--qghy-accent);color:var(--qghy-accent)}
.qghy-nav{display:flex;flex-direction:column;gap:2px;flex:none}
.qghy-nav-item{display:flex;align-items:center;min-height:36px;padding:0 12px;border:none;border-radius:10px;background:none;color:var(--qghy-text);font:inherit;font-size:14px;text-align:left;cursor:pointer}
.qghy-nav-item:hover:not(:disabled){background:var(--qghy-tint)}
.qghy-nav-item:disabled{opacity:.45;cursor:not-allowed}
.qghy-nav-on{background:var(--qghy-tint);color:var(--qghy-tint-text);font-weight:700}
.qghy-nav-label{font-size:12px;color:var(--qghy-muted);font-weight:600}
.qghy-chat-sec{display:flex;flex-direction:column;flex:1;min-height:0;padding-top:8px;border-top:1px solid var(--qghy-border);overflow:hidden}
.qghy-chat-head{display:flex;align-items:center;justify-content:space-between;padding:0 4px 6px}
.qghy-new-chat{min-height:26px;padding:0 10px;border:1px solid var(--qghy-accent);border-radius:999px;background:var(--qghy-tint);color:var(--qghy-tint-text);font:inherit;font-size:12px;font-weight:600;cursor:pointer}
.qghy-new-chat:hover:not(:disabled){background:var(--qghy-accent);color:var(--qghy-on-accent)}
.qghy-new-chat:disabled{opacity:.42;cursor:not-allowed;border-color:var(--qghy-border);background:transparent;color:var(--qghy-muted)}
.qghy-chat-list{display:flex;flex-direction:column;gap:2px;flex:1;min-height:0;overflow-y:auto}
.qghy-chat-empty{padding:12px 6px;text-align:center;font-size:12px}
.qghy-chat-row{display:flex;align-items:center;border-radius:8px;padding-right:4px}
.qghy-chat-row:hover{background:var(--qghy-tint)}
.qghy-chat-row-on{background:var(--qghy-tint);color:var(--qghy-tint-text);font-weight:600}
.qghy-chat-open{flex:1;min-width:0;min-height:32px;padding:0 8px;border:none;background:none;color:inherit;font:inherit;font-size:13px;text-align:left;cursor:pointer;display:flex;align-items:center}
.qghy-chat-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qghy-chat-del{display:none;width:22px;height:22px;border:none;border-radius:6px;background:none;color:var(--qghy-muted);cursor:pointer}
.qghy-chat-row:hover .qghy-chat-del{display:inline-flex;align-items:center;justify-content:center}
.qghy-chat-del:hover{color:var(--qghy-danger);background:var(--qghy-surface)}
.qghy-sidebar-foot{flex:none;padding-top:8px;border-top:1px solid var(--qghy-border)}
.qghy-exit-btn{width:100%;min-height:36px;border:1px solid var(--qghy-border);border-radius:10px;background:var(--qghy-surface);color:var(--qghy-text);font:inherit;font-size:13px;font-weight:600;cursor:pointer}
.qghy-exit-btn:hover{border-color:var(--qghy-accent);color:var(--qghy-accent)}
.qghy-dock{display:contents;color:var(--qghy-text)}
.qghy-dock>*{width:min(740px,calc(100% - 32px));align-self:center;margin:0 0 8px;box-sizing:border-box}
.qghy-hero{order:-1;display:flex;flex-direction:column;align-items:center;gap:10px;margin-bottom:14px}
.qghy-hero-title{display:flex;align-items:center;gap:10px;font-size:24px;font-weight:700}
.qghy-quick{display:flex;flex-wrap:wrap;justify-content:center;gap:8px}
.qghy-chat-bar{display:flex;justify-content:space-between;align-items:center}
.qghy-link{border:none;background:none;color:var(--qghy-accent);font:inherit;font-size:14px;cursor:pointer;text-decoration:underline;padding:4px 0}
.qghy-work-overlay{position:absolute;inset:0;z-index:25;overflow-y:auto;color:var(--qghy-text);font-size:14px;line-height:1.55}
.qghy-work{max-width:1120px;margin:0 auto;padding:24px 28px 48px;display:flex;flex-direction:column;gap:18px}
.qghy-work-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:12px;padding-bottom:14px;border-bottom:1px solid var(--qghy-border)}
.qghy-work-title-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.qghy-work-head h1{margin:0;font-size:22px;font-weight:700}
.qghy-work-head p{margin:4px 0 0}
.qghy-stack{display:flex;flex-direction:column;gap:16px}
.qghy-card{background:var(--qghy-surface);border:1px solid var(--qghy-border);border-radius:14px;padding:18px 20px;display:flex;flex-direction:column;gap:14px}
.qghy-card h2{margin:0;font-size:16px;font-weight:700}
.qghy-h3{margin:0 0 8px;font-size:14px;font-weight:700}
.qghy-card-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:10px}
.qghy-subcard{background:var(--qghy-tint);border-radius:10px;padding:12px 14px}
.qghy-sub-title{font-size:12px;font-weight:700;color:var(--qghy-tint-text);margin-bottom:4px}
.qghy-subcard p{margin:0}
.qghy-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.qghy-kpi{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:14px 16px;border:1px solid var(--qghy-border);border-radius:14px;background:var(--qghy-surface);color:var(--qghy-text);text-align:left;cursor:pointer;font:inherit}
.qghy-kpi:hover{border-color:var(--qghy-accent)}
.qghy-kpi-label{font-size:12px;color:var(--qghy-muted)}
.qghy-kpi-val{font-size:20px;font-weight:700;color:var(--qghy-accent)}
.qghy-grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.qghy-grid-3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.qghy-form{display:flex;flex-direction:column;gap:12px}
.qghy-form label,.qghy-card label{display:flex;flex-direction:column;gap:4px;font-size:13px;font-weight:500}
.qghy-form input,.qghy-form select,.qghy-card input,.qghy-card select{box-sizing:border-box;height:36px;min-height:36px;padding:6px 10px;border:1px solid var(--qghy-border);border-radius:8px;background:var(--qghy-surface);color:var(--qghy-text);font:inherit;line-height:22px}
.qghy-checks{display:flex;flex-wrap:wrap;gap:14px;align-items:center}
.qghy-check{flex-direction:row!important;align-items:center;gap:6px!important;cursor:pointer}
.qghy-check input{min-height:auto;width:16px;height:16px}
.qghy-inline-field{display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap}
.qghy-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.qghy-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:36px;padding:0 14px;border:1px solid var(--qghy-border);border-radius:9px;background:var(--qghy-surface);color:var(--qghy-text);font:inherit;font-size:13px;font-weight:600;cursor:pointer}
.qghy-btn:hover:not(:disabled){border-color:var(--qghy-accent);color:var(--qghy-accent)}
.qghy-btn:disabled{opacity:.55;cursor:not-allowed}
.qghy-btn-primary{background:var(--qghy-accent);border-color:var(--qghy-accent);color:var(--qghy-on-accent)}
.qghy-btn-primary:hover:not(:disabled){opacity:.92;color:var(--qghy-on-accent)}
.qghy-btn-danger{color:var(--qghy-danger);border-color:color-mix(in srgb,var(--qghy-danger) 40%,var(--qghy-border))}
.qghy-btn-danger:hover:not(:disabled){background:var(--qghy-danger-bg);color:var(--qghy-danger);border-color:var(--qghy-danger)}
.qghy-btn-sm{min-height:28px;padding:0 10px;font-size:12px}
.qghy-chip{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}
.qghy-chip-tint{background:var(--qghy-tint);color:var(--qghy-tint-text)}
.qghy-chip-warn{background:var(--qghy-warn-bg);color:var(--qghy-warn-text)}
.qghy-chip-ok{background:var(--qghy-ok-bg);color:var(--qghy-ok-text)}
.qghy-muted{color:var(--qghy-muted);font-size:13px}
.qghy-clamp{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.qghy-empty{padding:36px 20px;text-align:center;color:var(--qghy-muted)}
.qghy-alert{padding:10px 14px;border-radius:10px;font-size:13px;font-weight:500}
.qghy-alert-ok{background:var(--qghy-ok-bg);color:var(--qghy-ok-text)}
.qghy-alert-err{background:var(--qghy-danger-bg);color:var(--qghy-danger)}
.qghy-due-banner{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 16px;border-radius:12px;background:var(--qghy-warn-bg);color:var(--qghy-warn-text);font-size:14px}
.qghy-row{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
.qghy-tags{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.qghy-list-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 0;border-top:1px solid var(--qghy-border)}
.qghy-list-row:first-child{border-top:none}
.qghy-bars{display:flex;flex-direction:column;gap:8px}
.qghy-bar-row{display:grid;grid-template-columns:100px minmax(0,1fr) 92px;align-items:center;gap:10px}
.qghy-bar-label{font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.qghy-bar-track{height:12px;border-radius:999px;background:var(--qghy-tint);overflow:hidden}
.qghy-bar-fill{height:100%;border-radius:999px;background:var(--qghy-accent);transition:width .25s ease}
.qghy-bar-val{font-size:12px;color:var(--qghy-muted);text-align:right}
.qghy-table-wrap{overflow-x:auto}
.qghy-table{width:100%;border-collapse:collapse;font-size:13px}
.qghy-table th,.qghy-table td{padding:8px 10px;border-bottom:1px solid var(--qghy-border);text-align:left}
.qghy-table td select,.qghy-table td .qghy-btn{white-space:nowrap;min-width:max-content}
.qghy-table th{background:var(--qghy-tint);color:var(--qghy-tint-text);white-space:nowrap}
.qghy-heatmap{width:100%;border-collapse:separate;border-spacing:3px;font-size:12px}
.qghy-heatmap th{padding:4px 4px;color:var(--qghy-muted);font-weight:500;text-align:center;white-space:nowrap}
.qghy-hm-corner{white-space:nowrap;text-align:left!important;padding-right:8px!important}
.qghy-hm-label{font-weight:600;white-space:nowrap;padding-right:8px}
.qghy-hm-cell{width:34px;height:28px;border-radius:6px;background:var(--qghy-tint);text-align:center;font-weight:700}
.qghy-chart{width:100%;max-height:200px;display:block}
.qghy-timeline-group{padding-top:8px;border-top:1px solid var(--qghy-border)}
.qghy-timeline-group:first-of-type{border-top:none}
.qghy-ts{font-size:12px;font-weight:600;margin-bottom:4px}
.qghy-tabs-inline{display:flex;flex-wrap:wrap;gap:6px}
.qghy-pill{min-height:30px;padding:0 12px;border:1px solid var(--qghy-border);border-radius:999px;background:var(--qghy-surface);color:var(--qghy-text);font:inherit;font-size:12px;cursor:pointer}
.qghy-pill:hover{border-color:var(--qghy-accent);color:var(--qghy-accent)}
.qghy-pill-on{background:var(--qghy-accent);border-color:var(--qghy-accent);color:var(--qghy-on-accent)}
.qghy-topic-row{padding:10px 0;border-top:1px solid var(--qghy-border)}
.qghy-topic-row:first-of-type{border-top:none}
.qghy-topic-row p{margin:6px 0 0}
.qghy-conv-item{padding:8px 0;border-top:1px solid var(--qghy-border)}
.qghy-conv-item:first-of-type{border-top:none}
.qghy-ul{margin:6px 0 0;padding-left:18px;font-size:13px}
.qghy-mobile-tabs{display:none;flex-wrap:wrap;gap:6px}
@media(max-width:960px){.qghy-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.qghy-grid-2,.qghy-grid-3{grid-template-columns:minmax(0,1fr)}.qghy-mobile-tabs{display:flex}}
`;

		function mountStyle() {
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-qghy-care";
			tag.textContent = CSS;
			document.head.appendChild(tag);
			return () => tag.remove();
		}

		// ── 插件入口 ─────────────────────────────────────────────────────────────
		const inject = ["slots", "sessions", "workspaces", "uiWorkspace", "typert", "remote", "remote.agentPresets"];

		function apply(ctx) {
			ctx.effect(mountStyle, "qghy-ui: style");

			const sessionsSvc = () => ctx.sessions ?? ctx.get?.("sessions");
			const workspacesSvc = () => ctx.workspaces ?? ctx.get?.("workspaces");
			const uiWorkspaceSvc = () => ctx.uiWorkspace ?? ctx.get?.("uiWorkspace");
			let rpcReadyPromise = null;

			const currentMainId = () => {
				const byId = sessionsSvc()?.list?.getSnapshot?.()?.byId;
				if (!byId) return snapshot.sessionId;
				const main = Object.values(byId).find((row) => (row?.retainedBy?.mainView ?? 0) > 0);
				return main?.id ?? snapshot.sessionId;
			};
			const archivedSet = () => new Set(workspacesSvc()?.list?.getSnapshot?.()?.archivedSessionIds ?? []);
			const pickWorkspaceId = (preferredSessionId) => {
				const ws = workspacesSvc()?.list?.getSnapshot?.();
				if (!ws?.items?.length) return undefined;
				const sid = preferredSessionId || currentMainId();
				if (sid) {
					const owner = ws.items.find((w) => w.sessionIds?.includes(sid));
					if (owner) return owner.workspaceId;
				}
				return ws.items[0].workspaceId;
			};
			const inputOf = (sessionId) => {
				const actx = sessionsSvc()?.scope?.(sessionId);
				const conversation = actx?.get("conversation");
				return conversation === undefined ? undefined : conversation.input.for(actx);
			};

			const ensureQghySession = async (elderId, { forceNew = false, workspaceId } = {}) => {
				const sSvc = sessionsSvc();
				if (!sSvc || !qghyApi || !elderId) throw new Error("会话服务尚未就绪，请稍后重试。");
				const listState = sSvc.list.getSnapshot();
				const archived = archivedSet();
				const map = snapshot.sessionMap || {};
				const owned = (listState?.ids ?? [])
					.map((id) => listState.byId?.[id])
					.filter((row) => row && !row.parentId && row.origin !== "subagent" && !archived.has(row.id) && row.projectionValues?.agentPreset === PRESET && map[row.id] === elderId)
					.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
				if (forceNew) {
					const existingBlank = owned.find((row) => row.blank);
					if (existingBlank) return existingBlank.id;
				} else {
					const recent = owned.find((row) => !row.blank) || owned[0];
					if (recent) return recent.id;
				}
				const wsId = workspaceId ?? pickWorkspaceId();
				const createdId = await sSvc.create({ ...(wsId ? { workspaceId: wsId } : {}), agentPreset: PRESET });
				await rpc("selectElder", { session_id: createdId, elder_id: elderId });
				setQghy({ sessionMap: { ...snapshot.sessionMap, [createdId]: elderId } });
				return createdId;
			};

			// 若当前正处于 elder-care 模式，通过其原生退出按钮优雅退出，避免 React 状态残留和双工作台重叠。
			const yieldElderCareIfActive = async () => {
				try {
					if (!document.body?.dataset?.care) return;
					const exitBtn = document.querySelector(".care-exit-btn");
					if (exitBtn && typeof exitBtn.click === "function") {
						exitBtn.click();
						await new Promise((resolve) => setTimeout(resolve, 90));
					} else {
						window.localStorage?.setItem?.("care-ui.active", "0");
						delete document.body.dataset.care;
						delete document.body.dataset.careWide;
						delete document.body.dataset.carePage;
					}
				} catch {}
			};

			const descriptors = QGHY_METHODS.map((method) => ({
				id: `dsh-qghy-care:qghyCare/${method}`,
				service: "qghyCare",
				namespace: "qghyCare",
				method,
				invocation: { kind: "direct" },
				parameters: [{
					name: "request",
					wire: "request",
					source: "json",
					codec: {
						mode: "strict",
						typeSymbol: `QghyCare.${method}.Request`,
						create: () => ({
							parse(value) {
								if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("请求格式不正确。");
								return value;
							}
						})
					}
				}],
				result: { mode: "src-json" }
			}));

			rpcReadyPromise = Promise.resolve(ctx.effect(async () => {
				const dispose = await ctx.remote.$mount({ package: "dsh-qghy-care", descriptors });
				qghyApi = ctx.get("remote.qghyCare");
				await refreshRoster();
				return () => {
					qghyApi = null;
					return dispose?.();
				};
			}, "qghy-ui: RPC")).catch((err) => setQghy({ error: err.message }));

			// 监控 body[data-care]：如果用户切去 elder-care，智慧康养自动退让。
			ctx.effect(() => {
				if (typeof MutationObserver === "undefined" || typeof document === "undefined") return () => {};
				const obs = new MutationObserver(() => {
					if (document.body.dataset.care && snapshot.active) {
						writeSavedActive(false);
						delete document.body.dataset.qghy;
						delete document.body.dataset.qghyPage;
						document.querySelectorAll(".qghy-nav-host").forEach((el) => el.remove());
						setQghy({ active: false, switching: false });
					}
				});
				obs.observe(document.body, { attributes: true, attributeFilter: ["data-care"] });
				return () => obs.disconnect();
			}, "qghy-ui: coexistence guard");

			// 隔离 qghy-companion 会话，使其不污染普通 dsh 侧边栏。
			ctx.effect(() => {
				if (typeof document === "undefined") return () => {};
				const style = document.createElement("style");
				style.dataset.plugin = "dsh-qghy-care-session-filter";
				document.head.appendChild(style);
				const escCss = (s) => (typeof window !== "undefined" && window.CSS?.escape) ? window.CSS.escape(s) : String(s).replace(/["\\]/g, "\\$&");
				const sync = () => {
					const ws = workspacesSvc()?.list?.getSnapshot?.();
					const nextArchived = ws?.archivedSessionIds ?? [];
					if (nextArchived.length !== snapshot.archivedIds.length || nextArchived.some((id, i) => id !== snapshot.archivedIds[i])) {
						snapshot = { ...snapshot, archivedIds: nextArchived };
						for (const fn of subscribers) fn();
					}
					const listState = sessionsSvc()?.list?.getSnapshot?.();
					const qghyIds = new Set(Object.keys(snapshot.sessionMap || {}));
					for (const id of listState?.ids ?? []) {
						if (listState.byId?.[id]?.projectionValues?.agentPreset === PRESET) qghyIds.add(id);
					}
					style.textContent = [...qghyIds]
						.map((id) => `body:not([data-qghy]) [data-row-key="session:${escCss(id)}"]{display:none!important}`)
						.join("\n");
				};
				const stops = [
					sessionsSvc()?.list?.subscribe?.(sync),
					workspacesSvc()?.list?.subscribe?.(sync),
					subscribeQghy(sync)
				].filter(Boolean);
				sync();
				return () => {
					for (const stop of stops) stop();
					style.remove();
				};
			}, "qghy-ui: session isolation");

			qghyRuntime = {
				enter: async (fromSessionId, opts = {}) => {
					await yieldElderCareIfActive();
					const originId = fromSessionId || currentMainId();
					const originPreset = originId ? sessionsSvc()?.list?.getSnapshot?.()?.byId?.[originId]?.projectionValues?.agentPreset : undefined;
					if (originId && originPreset !== PRESET && originPreset !== "care-lead") writeLastNormal(originId);
					writeSavedActive(true);
					if (typeof document !== "undefined") document.body.dataset.qghy = "active";
					setQghy({ active: true, switching: true, page: opts.keepChat ? "chat" : "overview", error: "", creating: false });
					if (!qghyApi && rpcReadyPromise) await rpcReadyPromise;
					const preferred = originPreset === PRESET && !archivedSet().has(originId) ? originId : null;
					const info = await refreshRoster(preferred);
					const uiWs = uiWorkspaceSvc();
					if (info?.activeElderId && uiWs) {
						try {
							const sid = preferred && info.sessionMap[preferred] === info.activeElderId
								? preferred
								: await ensureQghySession(info.activeElderId, { forceNew: false, workspaceId: pickWorkspaceId(originId) });
							if (sid) {
								if (sid !== currentMainId()) uiWs.openSession(sid);
								setQghy({ sessionId: sid, switching: false });
								return;
							}
						} catch (err) {
							setQghy({ error: err.message });
						}
					}
					setQghy({ switching: false });
				},
				leave: () => {
					writeSavedActive(false);
					setQghy({ active: false, switching: false, page: "overview", creating: false });
					if (typeof document !== "undefined") {
						delete document.body.dataset.qghy;
						delete document.body.dataset.qghyPage;
						document.querySelectorAll(".qghy-nav-host").forEach((el) => el.remove());
					}
					const sSvc = sessionsSvc(), uiWs = uiWorkspaceSvc();
					if (!sSvc || !uiWs) return;
					const listState = sSvc.list.getSnapshot();
					const archived = archivedSet();
					const isNormal = (id) => {
						const row = listState?.byId?.[id];
						return !!row && !row.parentId && row.origin !== "subagent" && !archived.has(id)
							&& row.projectionValues?.agentPreset !== PRESET
							&& row.projectionValues?.agentPreset !== "care-lead";
					};
					const saved = readLastNormal();
					if (saved && isNormal(saved)) { uiWs.openSession(saved); return; }
					const recent = [...(listState?.ids ?? [])]
						.filter(isNormal)
						.sort((a, b) => (listState.byId?.[b]?.updatedAt ?? 0) - (listState.byId?.[a]?.updatedAt ?? 0))[0];
					if (recent) { uiWs.openSession(recent); return; }
					uiWs.startSession(pickWorkspaceId(), { agentPreset: DEFAULT_PRESET });
				},
				switchElder: async (elderId, opts = {}) => {
					if (!elderId) return;
					setQghy({ switching: true, error: "" });
					const uiWs = uiWorkspaceSvc();
					try {
						if (opts.refreshList && qghyApi) {
							const data = await rpc("listElders", {});
							setQghy({ elders: data.elders || [], sessionMap: data.sessionMap || {} });
						}
						const sid = await ensureQghySession(elderId, { forceNew: false });
						if (sid && uiWs && sid !== currentMainId()) uiWs.openSession(sid);
						setQghy({
							activeElderId: elderId,
							sessionId: sid || snapshot.sessionId,
							creating: false,
							switching: false,
							refreshTick: snapshot.refreshTick + 1
						});
					} catch (err) {
						setQghy({ switching: false, error: err.message });
					}
				},
				newChat: async () => {
					const elderId = snapshot.activeElderId;
					if (!elderId) { setQghy({ creating: true, page: "overview" }); return; }
					setQghy({ switching: true, creating: false, error: "" });
					try {
						const sid = await ensureQghySession(elderId, { forceNew: true });
						if (sid) {
							if (sid !== currentMainId()) uiWorkspaceSvc()?.openSession(sid);
							inputOf(sid)?.setDraft?.("");
							setTimeout(() => inputOf(sid)?.setDraft?.(""), 80);
						}
						setQghy({ sessionId: sid || snapshot.sessionId, page: "chat", switching: false });
					} catch (err) {
						setQghy({ switching: false, error: err.message });
					}
				},
				openSession: (sid) => {
					if (!sid || snapshot.sessionMap[sid] !== snapshot.activeElderId) return;
					uiWorkspaceSvc()?.openSession(sid);
					setQghy({ sessionId: sid, page: "chat", creating: false });
				},
				archiveSession: async (sid) => {
					const uiWs = uiWorkspaceSvc();
					if (!uiWs || !sid) return;
					try {
						await uiWs.archiveSession(sid, { stopActivity: true });
						setQghy({ archivedIds: [...new Set([...snapshot.archivedIds, sid])] });
						if (sid === snapshot.sessionId && snapshot.activeElderId) {
							const nextId = await ensureQghySession(snapshot.activeElderId, { forceNew: false });
							if (nextId) { uiWs.openSession(nextId); setQghy({ sessionId: nextId }); }
						}
					} catch (err) {
						setQghy({ error: err.message });
					}
				},
				chatWithDraft: async (text) => {
					const elderId = snapshot.activeElderId;
					if (!elderId) return;
					const sid = await ensureQghySession(elderId, { forceNew: false });
					if (sid) {
						uiWorkspaceSvc()?.openSession(sid);
						setQghy({ sessionId: sid, page: "chat", creating: false });
						setTimeout(() => inputOf(sid)?.setDraft?.(text), 120);
					}
				}
			};
			exports.__qghyRuntime = () => qghyRuntime;

			ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({
				name: "conversation.input.dock",
				id: "qghy",
				order: 31,
				inject: (sessionId) => ({
					fill: (text) => inputOf(sessionId)?.setDraft(text),
					enter: () => qghyRuntime.enter(sessionId),
					leave: () => qghyRuntime.leave(sessionId)
				})
			}, QghyDock));

			ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
				name: "sidebar.footer.action",
				id: "dsh-qghy-care-entry",
				order: 20
			}, QghySidebarEntry));
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
